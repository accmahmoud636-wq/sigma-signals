// =====================================================================
//  Sahm Bot — تنفيذ إشارات منصة MILLIONAIRE على سهم (السوق الأمريكي)
//  - بيسمع قاعدة البيانات لحظياً: أول ما إشارة BUY توصل المنصة → ينفذ
//  - أمر محدد (Limit) + أمر مرفق: جني الربح / وقف الخسارة
//  - DRY_RUN=true: يملا الأمر ويصوره من غير ما يضغط "إرسال الأمر"
//  - لإيقاف التنفيذ فوراً: اعمل ملف اسمه PAUSE في نفس الفولدر
// =====================================================================
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const https = require('https');
const mongoose = require('mongoose');
const { chromium } = require('playwright');

// الإعدادات بتتقرا من منصة MILLIONAIRE (صفحة 🤖 بوت سهم) قبل كل إشارة
const DEFAULTS = { paused: false, dryRun: true, amount: 100, offsetPct: 0.5, tpPct: 5, slPct: 3, tpSource: 'signal', tpTolPct: 1.5, tp1On: true, tp1Pct: 50, tp1BE: true, tradePin: '', trailOn: false, trailStart: 5, trailPct: 2, newsFilter: true,
                   minPrice: 3, maxPrice: 5, maxPerDay: 5, session: '', broker: 'sahm',
                   sizeMode: 'fixed', sizePct: 10, market: 'US', orderType: 'market', fundAccount: '', dailyProfitTarget: 0, dailyLossLimit: 0, autoBracket: true };
let C = { ...DEFAULTS };
let Settings; // collection botsettings
async function refreshSettings() {
  const s = await Settings.findOne({ key: 'sahm' });
  C = { ...DEFAULTS, ...(s || {}) };
  C.dry = C.dryRun !== false;
  return C;
}
const URL_PORTFOLIO = 'https://app.sahmcapital.com/portfolios';

// ===== نسخة واحدة بس من البوت =====
const LOCK = path.join(__dirname, 'bot.lock');
try {
  const old = parseInt(fs.readFileSync(LOCK, 'utf8'), 10);
  if (old && old !== process.pid) { process.kill(old, 0); console.log('⚠️ البوت شغال بالفعل في نافذة تانية — اقفل النافذة دي'); process.exit(0); }
} catch (_) { /* مفيش نسخة شغالة */ }
fs.writeFileSync(LOCK, String(process.pid));
process.on('exit', () => { try { fs.unlinkSync(LOCK); } catch (_) {} });
process.on('SIGINT', () => process.exit(0));
const SHOTS = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

// ---------- تليجرام ----------
let Logs; // collection botlogs (سجل التطبيق في المنصة)
function log(msg, level = 'info') {
  console.log(level === 'error' ? '✖' : '•', msg);
  if (Logs) Logs.insertOne({ level, msg: String(msg).replace(/<[^>]+>/g, ''), at: new Date() }).catch(() => {});
}
function tg(text, level) {
  log(text, level);
  const token = C.tgToken || process.env.TG_TOKEN, chat = C.tgChatId || process.env.TG_CHAT_ID;
  if (!token || !chat) return;
  const p = `/bot${token}/sendMessage?chat_id=${chat}&parse_mode=HTML&text=${encodeURIComponent(text)}`;
  https.get({ hostname: 'api.telegram.org', path: p }).on('error', () => {});
}
// Telegram message with inline buttons: rows = [[{text, data}], ...] (presses are handled by the platform webhook)
function tgButtons(text, rows) {
  log(text);
  const token = C.tgToken || process.env.TG_TOKEN, chat = C.tgChatId || process.env.TG_CHAT_ID;
  if (!token || !chat) return;
  const kb = JSON.stringify({ inline_keyboard: rows.map((r) => r.map((x) => ({ text: x.text, callback_data: x.data }))) });
  const p = `/bot${token}/sendMessage?chat_id=${chat}&parse_mode=HTML&text=${encodeURIComponent(text)}&reply_markup=${encodeURIComponent(kb)}`;
  https.get({ hostname: 'api.telegram.org', path: p }).on('error', () => {});
}
const posButtons = (id) => [[{ text: '🔴 بيع الآن', data: `pos:${id}:sell` }, { text: '✂️ بيع النص', data: `pos:${id}:half` }], [{ text: '🛡️ الوقف على الدخول', data: `pos:${id}:be` }]];

// ---------- حالة اليوم (عدد الصفقات والأسهم) ----------
const STATE_FILE = path.join(__dirname, 'state.json');
function loadState() {
  const today = new Date().toISOString().slice(0, 10);
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (s.day === today) return s;
  } catch (_) {}
  return { day: today, trades: 0, symbols: [] };
}
const saveState = (s) => fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));

// ---------- أدوات ----------
const round = (p) => (p >= 1 ? Math.round(p * 100) / 100 : Math.round(p * 10000) / 10000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- المتصفح ----------
let ctx, page;
async function openBrowser() {
  // ملف شخصي دائم: بتسجل الدخول مرة واحدة وبيفضل محفوظ
  // على السيرفر (Linux) بيشتغل من غير شاشة — على ويندوز بتظهر نافذة
  const headless = process.env.HEADLESS ? process.env.HEADLESS === 'true' : process.platform === 'linux';
  ctx = await chromium.launchPersistentContext(path.join(__dirname, 'sahm-profile'), {
    headless,
    viewport: { width: 1400, height: 900 },
    locale: 'ar-SA',
    timezoneId: 'Asia/Riyadh',
    // بعض المواقع بترفض المتصفح لما يبان إنه "Headless"
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    args: ['--disable-blink-features=AutomationControlled'],
  });
  // أي ضغطة/تحميل ليه حد أقصى — من غيره ممكن البوت يستنى للأبد ويقف
  ctx.setDefaultTimeout(10000); ctx.setDefaultNavigationTimeout(45000);
  await preloadSession().catch((e) => console.log('preload:', e.message));
  page = ctx.pages()[0] || (await ctx.newPage());
  page.on('crash', () => log('💥 صفحة سهم وقعت (crash)', 'warn'));
  // تسجيل طلب "إرسال الأمر" الحقيقي (العنوان + البيانات) — عشان نبني التنفيذ المباشر الأسرع
  page.on('request', async (rq) => {
    try {
      const u = rq.url();
      const watching = Date.now() < orderWatchUntil && rq.method() !== 'GET' && /sahmcapital\.com/.test(u) && !/query|heart|log|track|collect|coupon|available-list|sentry/i.test(u);
      if (watching && /trade|order|entrust|pwd|password|unlock|verify/i.test(u)) log('📤 طلب اتبعت لسهم بعد الإرسال: ' + u.replace(/^https?:\/\//, '').split('?')[0]);
      if (!watching && (rq.method() === 'GET' || !/sahmcapital\.com/.test(u) || !/trade\/order/i.test(u) || /query/i.test(u))) return;
      const h = rq.headers(); for (const k of Object.keys(h)) if (/cookie|authorization|token/i.test(k)) h[k] = '(موجود)';
      await mongoose.connection.collection('sahmorderreq').insertOne({ url: u, method: rq.method(), headers: h, post: (rq.postData() || '').slice(0, 3000), at: new Date() });
      if (/trade\/order/i.test(u)) log('🧩 اتسجّل طلب الأمر: ' + u.replace(/^https?:\/\//, '').split('?')[0]);
    } catch (_) {}
  });
  ctx.on('close', () => log('المتصفح اتقفل', 'warn'));
  // نسجّل بيانات الحساب اللي سهم بتجيبها (المحفظة، الأسهم، الرصيد) — عشان نعرضها في المنصة
  page.on('response', async (r) => {
    try {
      if (Date.now() < orderWatchUntil && r.request().method() !== 'GET' && /sahmcapital\.com/.test(r.url()) && !/query|heart|log|track|collect|coupon|available-list|sentry/i.test(r.url())) {
        const body = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
        if (/trade|order|entrust|pwd|password|unlock|verify/i.test(r.url())) log(`📥 رد سهم على الأمر (${r.status()}): ${body}`);
        if (body) lastOrderReply = body;   // رد فاضي (زي تتبع/إحصائيات) ما يمسحش رد الأمر الحقيقي
        if (/trade\/order\/entrust/i.test(r.url())) lastEntrustReply = body || '(فاضي)';
      }
      const u = r.url();
      if (!/sahmcapital\.com/.test(u) || /quoteapi|recaptcha|\/hq\//.test(u)) return;
      const t = r.request().resourceType(); if (t !== 'xhr' && t !== 'fetch') return;
      const body = await r.text(); if (!body || body[0] !== '{' || body.length > 200000) return;
      const p = u.replace(/^https?:\/\//, '').split('?')[0];
      const query = u.split('?')[1] || '', req = (r.request().postData() || '').slice(0, 1000);
      // محفظتي: نحفظ بيانات كل سوق لوحده (SA / US) عشان المنصة تعرضها
      const pm = p.match(/(queryAllAsset|queryHoldsList|queryTodayProfitLoss|queryTodayOrder|queryAssetInfo|queryAccountAsset)$/);
      if (pm) {
        const ex = (req.match(/exchangeType=(\w+)/) || [])[1] || lastExchange;
        const mk = ex ? (ex === 'S' ? 'SA' : 'US') : null;
        let data = null; try { data = JSON.parse(body).data; } catch (_) {}
        const fundOf = (req.match(/fundAccount=(\d+)/) || query.match(/fundAccount=(\d+)/) || [])[1] || lastFund;
        // بيانات محفظة تانية (زي التجريبي) ما نخلطهاش ببيانات المحفظة الحقيقية
        const wrongFund = C.fundAccount && fundOf && String(fundOf) !== String(C.fundAccount);
        if (mk && data && !wrongFund) {
          const set = { [`${mk}.${pm[1]}`]: data, [`${mk}.at`]: new Date(), [`${mk}.fund`]: fundOf };
          // متوسط تكلفة كل سهم بنحفظه دايماً — عشان نحسب ربح/خسارة البيع بعد ما السهم يخرج من المحفظة
          for (const h of (data.holdsList || [])) if (h.stockCode && Number(h.costPrice) > 0) set[`${mk}.costs.${String(h.stockCode).replace(/\./g, '_')}`] = Number(h.costPrice);
          await mongoose.connection.collection('sahmportfolio').updateOne({ key: 'sahm' }, { $set: set }, { upsert: true });
        }
      }
      // سجل الأوامر (اليوم + سجل الأوامر القديم لو اتفتح): بنحفظ كل أمر مرة واحدة للتحليلات
      if (/order/i.test(p) && !/Statistic/i.test(p)) {
        let d = null; try { d = JSON.parse(body).data; } catch (_) {}
        const list = d && (Array.isArray(d) ? d : d.dataList || d.list || d.records);
        if (Array.isArray(list) && list.length && (list[0].orderInfo || list[0].entrustBs || list[0].stockCode)) {
          const ex = (req.match(/exchangeType=(\w+)/) || [])[1] || lastExchange;
          await storeOrders(list, ex ? (ex === 'S' ? 'SA' : 'US') : 'US').catch(() => {});
        }
      }
      if (/queryAllAsset/.test(p) && /"code":"10000000"/.test(body)) lastAssetAt = Date.now();
      if (/queryAllAsset/.test(p)) { lastExchange = (req.match(/exchangeType=(\w+)/) || [])[1] || lastExchange; lastFund = (req.match(/fundAccount=(\d+)/) || [])[1] || lastFund; }
      await mongoose.connection.collection('sahmapi').updateOne({ path: p }, { $set: { path: p, body, query, req, method: r.request().method(), at: new Date() } }, { upsert: true });
    } catch (_) {}
  });
  await page.goto(URL_PORTFOLIO, { waitUntil: 'domcontentloaded' });
}

// السوق المختار من المنصة: US أمريكي / SA سعودي
// بنعرف الصفحة على أنهي سوق من طلبات سهم نفسها (exchangeType=S يعني السعودي)
let lastExchange = null, lastFund = null, lastAssetAt = 0;
const onMarket = (want) => lastExchange && (want === 'SA' ? lastExchange === 'S' : lastExchange !== 'S');
async function ensureUSMarket() {
  const okMarket = await ensureMarketOnly();
  if (!okMarket) return false;
  return ensureFund();
}
// اختيار المحفظة المحددة في المنصة (مثلاً 800906239 الهامش) من قائمة المحافظ في صفحة سهم
const isDemo = async () => (await page.getByText('التداول التجريبي').locator('visible=true').count().catch(() => 0)) > 0;
async function ensureFund() {
  const want = String(C.fundAccount || '').trim();
  // ممنوع نفضل على "التداول التجريبي" — لو مفيش رقم محفظة محدد بنختار أول محفظة حقيقية
  if (!want) {
    if (!(await isDemo())) return true;
    const cur = lastFund ? page.getByText(lastFund).locator('visible=true').first() : null;
    if (cur && await cur.count()) {
      await cur.click().catch(() => {}); await sleep(1000);
      const real = page.locator(':is(li,div,span,a,button):visible', { hasText: /\d{8,10}/ }).filter({ hasNotText: 'التجريبي' }).last();
      if (await real.count()) await real.click().catch(() => {});
      await sleep(4000);
    }
    const ok = !(await isDemo());
    log(ok ? `💼 خرجت من التداول التجريبي — المحفظة ${lastFund}` : '⚠️ الصفحة على التداول التجريبي ومش قادر أطلع منه', ok ? 'info' : 'warn');
    return ok;
  }
  if (lastFund === want && !(await isDemo())) return true;
  const before = lastFund;
  const cur = before ? page.getByText(before).locator('visible=true').first() : null;
  if (cur && await cur.count()) {
    await cur.click().catch(() => {}); await sleep(1000);
    const opt = page.locator(':is(li,div,span,a,button):visible', { hasText: want }).last();
    if (await opt.count()) await opt.click().catch(() => {});
    for (let i = 0; i < 10 && lastFund !== want; i++) await sleep(1000);
  }
  const ok = lastFund === want;
  log(ok ? `💼 اتحوّلت للمحفظة ${want}` : `⚠️ ما قدرتش أختار المحفظة ${want} (الحالية ${lastFund})`, ok ? 'info' : 'warn');
  if (!ok) { await page.keyboard.press('Escape').catch(() => {}); await pushShot('فشل اختيار المحفظة ' + want); }
  return ok;
}
async function ensureMarketOnly() {
  const want = C.market === 'SA' ? 'SA' : 'US', other = want === 'US' ? 'SA' : 'US';
  if (onMarket(want)) return true;
  if (!lastExchange) { await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {}); await sleep(6000); if (onMarket(want)) return true; }
  const before = `${lastExchange}/${lastFund}`;
  // زرار السوق فوق في الهيدر: "SA ⇆" — الضغط عليه بيبدّل السوق
  const label = page.getByText(new RegExp('^\\s*' + other + '\\s*$')).locator('visible=true').first();
  if (await label.count()) {
    // نضغط على الحاوية (العلم + SA + ⇆) مش النص بس
    const box = label.locator('xpath=ancestor::*[self::div or self::button][1]');
    await (await box.count() ? box : label).click().catch(() => {});
    await sleep(2500);
    if (!onMarket(want)) {
      // لو فتحت قائمة: نختار السوق المطلوب منها
      const o = page.locator(':is(li,div,span,a,button):visible', { hasText: new RegExp('^\\s*(' + (want === 'US' ? 'US|الأمريكي|السوق الأمريكي|الولايات المتحدة' : 'SA|السعودي|السوق السعودي') + ')\\s*$') }).last();
      if (await o.count()) await o.click().catch(() => {});
    }
    for (let i = 0; i < 8 && !onMarket(want); i++) await sleep(1000);
  }
  if (onMarket(want)) { log(`${want === 'US' ? '🇺🇸' : '🇸🇦'} اتحوّلت لسوق ${want} — المحفظة ${lastFund}`); await pushShot('اتحوّلت لـ ' + want); return true; }
  log(`⚠️ ما قدرتش أتحوّل لسوق ${want} | كان ${before} بقى ${lastExchange}/${lastFund}`, 'warn');
  await pushShot('فشل التحويل لـ ' + want);
  await page.keyboard.press('Escape').catch(() => {});
  return false;
}

// لقطة شاشة من صفحة سهم على السيرفر — بتظهر في المنصة (عشان نشوف البوت شايف إيه)
async function pushShot(note) {
  try {
    if (!page || page.isClosed()) return;
    const buf = await page.screenshot({ type: 'jpeg', quality: 55 });
    await mongoose.connection.collection('botshots').updateOne({ key: 'sahm' },
      { $set: { key: 'sahm', img: buf.toString('base64'), url: page.url(), note: note || '', market: `${lastExchange || '?'}/${lastFund || '?'}`, at: new Date() } }, { upsert: true });
  } catch (_) {}
}

// تحميل الجلسة المحفوظة قبل أول فتح للصفحة → البوت يفتح سهم مسجّل دخول على طول (من غير ما يستنى)
async function preloadSession() {
  if (mongoose.connection.readyState !== 1) return;
  const doc = await mongoose.connection.collection('sahmsessions').findOne({ key: 'sahm' });
  if (!doc || !doc.state) return;
  const st = doc.state;
  if (st.cookies && st.cookies.length) await ctx.addCookies(st.cookies);
  const ls = (st.origins || []).filter((o) => /sahmcapital\.com/.test(o.origin) && o.localStorage && o.localStorage.length).map((o) => ({ origin: o.origin, items: o.localStorage }));
  if (ls.length) await ctx.addInitScript((data) => {
    const d = data.find((x) => x.origin === location.origin);
    if (d && !sessionStorage.getItem('__mm_ls')) { for (const { name, value } of d.items) localStorage.setItem(name, value); sessionStorage.setItem('__mm_ls', '1'); }
  }, ls);
  lastSession = String(new Date(doc.at).getTime());
}

// فحص بدون تنقل: هل فيه زرار "تسجيل الخروج" (يعني مسجل دخول)
async function isLoggedIn() {
  // سهم ردّت ببيانات الحساب بنجاح في آخر 3 دقايق = الجلسة شغالة (أدق من البحث عن زرار في الصفحة)
  if (typeof lastAssetAt === 'number' && Date.now() - lastAssetAt < 3 * 60 * 1000) return true;
  try { return (await page.getByText('تسجيل الخروج').count()) > 0; } catch (_) { return false; }
}

// لو نافذة المتصفح اتقفلت: نفتحها تاني (الجلسة محفوظة في الملف الشخصي)
async function ensureBrowser() {
  if (page && !page.isClosed()) return;
  log('🔄 نافذة المتصفح كانت مقفولة — بفتحها تاني', 'warn');
  try { if (ctx) await ctx.close(); } catch (_) {}
  await openBrowser();
  lastSession = null; // نرجّع الجلسة المحفوظة على المتصفح الجديد
  await applySession().catch((e) => log('نقل الجلسة: ' + e.message, 'warn'));
}

async function ensureLoggedIn() {
  await ensureBrowser();
  if (!page.url().startsWith(URL_PORTFOLIO)) await page.goto(URL_PORTFOLIO, { waitUntil: 'domcontentloaded' });
  // زرار التداول بيظهر حتى من غير تسجيل دخول، فبنعتمد على وجود "تسجيل الخروج"
  for (let i = 0; i < 4; i++) {
    if (await isLoggedIn()) return true;
    await sleep(2000);
  }
  return false;
}

// قفل الجولات التعريفية والنوافذ المنبثقة في سهم
// نقفل أي نافذة/رسالة مفتوحة فوق التذكرة (زي "تم إرسال الأمر") — في خطوة واحدة سريعة
async function closeDialogs() {
  await page.evaluate(() => {
    const vis = (e) => e && e.getClientRects().length;
    // النوافذ المفتوحة ما عدا تذكرة التداول نفسها (اللي فيها "إرسال الأمر")
    const boxes = [...document.querySelectorAll('.n-modal, .n-dialog, [role=dialog]')].filter((d) => vis(d) && !/إرسال الأمر/.test(d.innerText));
    for (const d of boxes) {
      const ok = [...d.querySelectorAll('button')].filter(vis).find((b) => /^\s*(حسناً|حسنا|تم|موافق|إغلاق|اغلاق|فهمت|OK|Close)\s*$/i.test(b.innerText));
      if (ok) { ok.click(); continue; }
      const x = d.querySelector('.n-dialog__close, .n-card-header__close, .n-base-close');
      if (vis(x)) x.click();
    }
  }).catch(() => {});
}
async function dismissPopups() {
  for (let i = 0; i < 5; i++) {
    const skip = page.getByRole('button', { name: /^\s*(تخطي|حسناً|فهمت|تم)\s*$/ }).locator('visible=true').first();
    if (!(await skip.count())) break;
    await skip.click().catch(() => {});
    await sleep(400);
  }
  await page.keyboard.press('Escape').catch(() => {});
}

// اختيار من قائمة Naive UI (n-select) بالترتيب داخل نموذج الأمر
async function pickSelect(index, optionText) {
  const sel = page.locator('.n-select').nth(index);
  await sel.click();
  const opt = page.locator('.n-base-select-option', { hasText: optionText }).first();
  await opt.waitFor({ state: 'visible', timeout: 5000 });
  await opt.click();
  await sleep(300);
}

async function listSelectOptions(index) {
  await page.locator('.n-select').nth(index).click();
  await sleep(500);
  const opts = await page.locator('.n-base-select-option').allInnerTexts();
  await page.keyboard.press('Escape');
  return opts.map((s) => s.trim()).filter(Boolean);
}

// خانات سهم (Naive UI): الـ placeholder مش attribute — بيبقى span جوه .n-input
// فبنلاقي الخانة بالـ placeholder لو موجود، أو بالـ span، أو بالعنوان اللي جنبها (السعر / الكمية)
async function phInput(scope, re) {
  const a = scope.getByPlaceholder(re).locator('visible=true').first();
  if (await a.count()) return a;
  const b = scope.locator('.n-input:visible', { hasText: re }).locator('input').first();
  if (await b.count()) return b;
  return null;
}
function fieldByLabel(panel, label) {
  return panel.locator(`xpath=.//*[normalize-space(text())="${label}"]/ancestor::*[.//input][1]//input`).locator('visible=true').first();
}

// فتح تذكرة التداول ولقي خانة البحث عن السهم (بأكتر من شكل) — ولو فشل: صورة + أسماء الخانات في السجل
async function openTicketSearch() {
  const ph = /(رمز أو اسم الشركة|رمز|اسم الشركة|ابحث|بحث|Symbol|Search)/;
  const find = async () => { if (await ticketPanel()) return (await ticketPanel()).locator('input:visible').first(); for (const f of page.frames()) { const l = await phInput(f, ph); if (l) return l; } return null; };
  let el = await find(); if (el) return el;
  const triggers = [page.getByRole('button', { name: /^(trade|تداول)$/i }), page.locator('button.trade-button'), page.locator('[class*=trade-button],[class*=tradeButton],[class*=trade-btn]'), page.getByRole('button', { name: /تداول|Trade/ })];
  for (const t of triggers) {
    const b = t.locator('visible=true').first();
    if (!(await b.count())) continue;
    await b.click().catch(() => {});
    for (let i = 0; i < 8 && !el; i++) { await sleep(1000); el = await find(); }
    if (el) return el;
  }
  // الدايرة الخضرا فوق على الشمال (زرار التداول) — بنضغط على مكانها مباشرة
  for (const [x, y] of [[42, 40], [40, 38], [44, 42]]) {
    await page.mouse.click(x, y).catch(() => {});
    for (let i = 0; i < 6 && !el; i++) { await sleep(1000); el = await find(); }
    if (el) { log('🎫 فتحت التذكرة من الدايرة الخضرا'); return el; }
  }
  const inputs = [];
  for (const f of page.frames()) { const ins = f.locator('input:visible'); const n = Math.min(await ins.count(), 15);
    for (let i = 0; i < n; i++) inputs.push((await ins.nth(i).getAttribute('placeholder').catch(() => '')) || '(بدون)'); }
  const btns = (await page.locator('button:visible').allInnerTexts().catch(() => [])).map((x) => x.trim()).filter(Boolean).slice(0, 25);
  log(`🔍 تذكرة التداول: الخانات الظاهرة: ${inputs.join(' ¦ ')} | الأزرار: ${btns.join(' ¦ ')}`, 'warn');
  await pushShot('تذكرة التداول ما فتحتش');
  throw new Error('خانة البحث عن السهم ما ظهرتش في تذكرة التداول');
}

// الجلسة الأمريكية العادية (9:30 – 16:00 نيويورك، الإثنين–الجمعة) — أمر السوق بيشتغل فيها بس
function usRegularSession() {
  const ny = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const d = ny.getDay(), m = ny.getHours() * 60 + ny.getMinutes();
  return d >= 1 && d <= 5 && m >= 9 * 60 + 30 && m < 16 * 60;
}
// أمر محدد دايماً (شراء وبيع) — عشان يشتغل في البري ماركت والافتر ماركت كمان
// الشراء: سعر الإشارة + offsetPct (افتراضي 0.5%) | البيع: السعر الحالي - 1% عشان يتنفذ على طول
const useMarketOrder = () => false;

// ---------- الخروج التلقائي: بيع سوق فوراً عند الهدف الأول أو الوقف ----------
// السعر اللحظي من Yahoo (كل ثانيتين) — مع ما قبل/بعد الافتتاح
// News filter: skip a signal when the stock has dilution / distress news in the last 36h (Yahoo news search)
const BAD_NEWS = /offering|priced|registered direct|private placement|at-the-market|ATM program|shelf registration|warrants?\b|reverse (stock )?split|dilut|delist|bankrupt|chapter 11|going concern|nasdaq (notice|deficiency)/i;
function badNews(symbol) {
  return new Promise((resolve) => {
    const req = https.get({ hostname: 'query1.finance.yahoo.com', path: `/v1/finance/search?q=${encodeURIComponent(symbol)}&quotesCount=0&newsCount=10`,
      headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 3000 }, (r) => {
      let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => {
        try {
          const since = Date.now() / 1000 - 36 * 3600;
          const hit = (JSON.parse(d).news || []).find((n) => (n.providerPublishTime || 0) >= since && BAD_NEWS.test(n.title || '')
            && (!n.relatedTickers || n.relatedTickers.map((t) => String(t).toUpperCase()).includes(symbol)));
          resolve(hit ? hit.title : null);
        } catch (_) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function livePrice(symbol) {
  return new Promise((resolve) => {
    const req = https.get({ hostname: 'query1.finance.yahoo.com', path: `/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d&includePrePost=true`,
      headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 3000 }, (r) => {
      let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => {
        try {
          const x = JSON.parse(d).chart.result[0];
          const closes = (x.indicators.quote[0].close || []).filter((v) => v != null);
          resolve(closes.length ? closes[closes.length - 1] : x.meta.regularMarketPrice || null);
        } catch (_) { resolve(null); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

// بيع فوري بسعر السوق: في الجلسة الرسمية أمر "السوق" (بيتنفذ بالسعر الحالي على طول)
// برّا الجلسة الرسمية سهم ما بتقبلش أمر سوق ← محدد تحت آخر سعر لحظي بـ 2% (بيتنفذ على طول بأحسن سعر طلب، مش بسعر الليمت)
async function sellNow(symbol, qty, price) {
  if (apiOn()) return apiSellNow(symbol, qty, price);
  const t0 = Date.now();
  const live = await livePrice(symbol).catch(() => null);
  if (live > 0) price = live;
  await closeDialogs();
  const panel = await freshTicketWithSymbol(symbol);
  await setSide(panel, 'بيع');
  await setTradingSession(panel);
  // اختيار "السوق" في تذكرة سهم كان بيمنع وصول الأمر — فبنبيع محدد تحت آخر سعر لحظي بـ 2%:
  // أمر بيع محدد تحت السعر الحالي بيتنفذ فوراً بأحسن سعر طلب (يعني بسعر السوق)، مش بسعر الليمت
  const mkt = false;
  await pickIn(panel, 1, /المحدد/).catch(() => {});
  await (await priceField(panel)).fill(String(round(price * 0.98)));
  await (await qtyField(panel)).fill(String(qty));
  if (await isDemo()) throw new Error('الصفحة على التداول التجريبي — البيع اتلغى');
  await assertRealFund(panel);
  orderWatchUntil = Date.now() + 40000; lastOrderReply = ''; lastEntrustReply = '';
  pinJustAccepted = false;
  await submitOrder(panel, 'بيع');
  await confirmOrder();
  if (pinJustAccepted) {
    // the password only unlocks trading - Sahm needs the order submitted again after unlocking
    pinJustAccepted = false;
    log('Trading unlocked - submitting the order again');
    await sleep(600);
    orderWatchUntil = Date.now() + 20000; lastOrderReply = ''; lastEntrustReply = '';
    await submitOrder((await ticketPanel()) || panel, 'بيع').catch((e) => { if (!/Submit button not found/.test(e.message)) throw e; log('ℹ️ بعد رمز التداول التذكرة اتقفلت — الأمر غالباً اتبعت بالفعل، بكمّل والتأكيد من المحفظة', 'warn'); });
    await confirmOrder();
  }
  await retryIfTradeTimeout(panel, 'بيع');
  if (!(await verifySent(symbol))) throw new Error('ضغطت إرسال البيع بس مفيش طلب وصل لسهم' + (lastTicketWhy ? ' — سهم بتقول: ' + lastTicketWhy : ''));
  { const rej = orderRejection(lastEntrustReply || lastOrderReply); if (rej) throw new Error('سهم رفضت أمر البيع: ' + rej); }
  log(`⚡ بيع بسعر السوق (محدد @ ${round(price * 0.98)}) ${qty} ${symbol} (آخر سعر ${price}) — اتبعت بعد ${((Date.now() - t0) / 1000).toFixed(1)} ث`);
  pushShot(`بعد بيع ${qty} ${symbol}`).catch(() => {});
  // نرجّع التذكرة جاهزة للشراء (محدد + شراء)
  (async () => { await pickIn(panel, 1, /المحدد/).catch(() => {}); await setSide(panel, 'شراء').catch(() => {}); })();
  return { mkt, price };
}

// أمر الشراء بيفضل "pending" لحد ما السهم يظهر فعلاً في محفظة سهم — ساعتها بس البوت يبدأ يراقب الهدف/الوقف
async function holdsOf(mkt) {
  const pf = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' }, { projection: { [`${mkt}.queryHoldsList`]: 1, [`${mkt}.fund`]: 1 } });
  if (pf && pf[mkt] && C.fundAccount && pf[mkt].fund && String(pf[mkt].fund) !== String(C.fundAccount)) return null; // مش المحفظة الحقيقية
  const l = pf && pf[mkt] && pf[mkt].queryHoldsList && pf[mkt].queryHoldsList.holdsList;
  return Array.isArray(l) ? l : null;
}
// سعر التنفيذ الحقيقي لآخر أمر شراء اتنفذ على السهم (من أوامر اليوم) — أدق من متوسط التكلفة اللي ساعات بيرجع فاضي
async function execBuyPrice(mkt, sym, since) {
  const pf = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' }, { projection: { [`${mkt}.queryTodayOrder`]: 1 } });
  const l = pf && pf[mkt] && pf[mkt].queryTodayOrder;
  if (!Array.isArray(l)) return null;
  const t0 = since ? new Date(since).getTime() - 120000 : 0;
  const hit = l.filter((o) => String(o.stockCode).toUpperCase() === sym && String(o.entrustBs) === '1' && Number(o.businessAmount) > 0 && Number(o.businessPrice) > 0 && (!o.originalEntrustTime || o.originalEntrustTime >= t0))
    .sort((a, b) => (b.originalEntrustTime || 0) - (a.originalEntrustTime || 0));
  return hit.length ? Number(hit[0].businessPrice) : null;
}
// أوامر البيع اللي اتبعت: بنتأكد من المحفظة الحقيقية إنها اتنفذت فعلاً قبل ما نقول "اتباع"
async function pfAt(mkt) {
  const pf = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' }, { projection: { [`${mkt}.at`]: 1 } });
  return pf && pf[mkt] && pf[mkt].at ? new Date(pf[mkt].at).getTime() : 0;
}
async function checkSelling(col) {
  // 1) صفقات اتقفلت آخر 24 ساعة على إنها "اتباعت" بس السهم لسه في المحفظة (الخلل القديم) — نرجّعها للمتابعة
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const wrong = await col.find({ status: 'closed', exitPrice: { $ne: null }, dry: { $ne: true }, closedAt: { $gte: since }, recheckedSell: { $ne: true } }).toArray();
  for (const p of wrong) {
    if (String(p.reason || '').startsWith('✋')) continue;   // انت قفلتها بنفسك (✋ بعتها بنفسي) — ما نرجّعهاش
    const holds = await holdsOf(p.market); if (!holds) continue;
    if ((await pfAt(p.market)) < new Date(p.closedAt).getTime() + 30000) continue; // بيانات المحفظة لازم تكون أحدث من البيع
    await col.updateOne({ _id: p._id }, { $set: { recheckedSell: true } });
    const busy = await col.countDocuments({ symbol: p.symbol, market: p.market, status: { $in: ['open', 'closing', 'selling'] } });
    const h = holds.find((x) => String(x.stockCode).toUpperCase() === p.symbol);
    const cur = h ? Number(h.currentAmount || 0) : 0;
    if (busy || cur < (Number(p.qty) || 1)) continue;
    // لو كان فيه أسهم قبل البيع (يدوي)، الصفقة اتباعت لو الكمية نزلت عن اللي كانت ساعة البيع
    if (p.holdBefore != null && cur < Number(p.holdBefore)) continue;
    if (p.buyHold > 0 && cur <= Number(p.buyHold)) continue;
    const avail = Number(h.enableAmount != null ? h.enableAmount : cur);
    await col.updateOne({ _id: p._id }, { $set: avail > 0 ? { status: 'open', tries: 0 } : { status: 'selling', sellSentAt: p.closedAt, sellQty: p.qty, holdBefore: cur, sellWarned: false },
                                         $unset: { closedAt: '', pnl: '', pct: '' } });
    tgButtons(`⚠️ <b>${p.symbol}: البيع ما اتنفذش في سهم</b> — السهم لسه معاك (${cur} سهم)\n` + (avail > 0 ? 'رجعت أتابعه بالهدف والوقف' : 'أمر البيع لسه معلق في سهم — هبلغك لما يتنفذ'), posButtons(p._id));
  }
  // 2) أوامر بيع مستنية التنفيذ
  const list = await col.find({ status: 'selling' }).toArray();
  for (const p of list) {
    const holds = await holdsOf(p.market); if (!holds) continue;
    const sentAt = new Date(p.sellSentAt || Date.now()).getTime();
    if ((await pfAt(p.market)) < sentAt + 5000) continue; // لسه مفيش قراءة للمحفظة بعد البيع
    const h = holds.find((x) => String(x.stockCode).toUpperCase() === p.symbol);
    const cur = h ? Number(h.currentAmount || 0) : 0;
    const avail = h ? Number(h.enableAmount != null ? h.enableAmount : cur) : 0;
    const left = Math.max(0, (Number(p.holdBefore) || Number(p.sellQty)) - Number(p.sellQty));
    const mins = (Date.now() - sentAt) / 60000;
    let sold = cur <= left, gone = avail >= Number(p.sellQty) && mins > 2, partEx = 0;
    // ➕ فيه صفقة تانية على نفس السهم (متوسط): الكمية المجمعة ممكن تتغير بسببها — بنحكم من أمر البيع بتاع الصفقة دي نفسه
    const othersN = await col.countDocuments({ _id: { $ne: p._id }, symbol: p.symbol, market: p.market, status: { $in: ['open', 'closing', 'selling', 'pending'] } });
    if (p.sellOrderId) {                       // (من غير رقم أمر — زي البيع من المتصفح — بنفضل على الطريقة القديمة)
      const pfo = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' }, { projection: { [`${p.market}.queryTodayOrder`]: 1 } });
      const orders = pfo && pfo[p.market] && pfo[p.market].queryTodayOrder;
      const so = Array.isArray(orders) ? orders.find((o) => String(o.id) === String(p.sellOrderId)) : null;
      if (!so) { if (mins > 3 && !p.sellWarned) { await col.updateOne({ _id: p._id }, { $set: { sellWarned: true } }); tgButtons(`⏳ <b>${p.symbol}: مش لاقي أمر البيع في أوامر اليوم</b> — اتأكد من سهم ← الأوامر`, posButtons(p._id), 'warn'); } continue; }
      sold = Number(so.businessAmount) >= Number(p.sellQty);
      gone = !sold && /cancel|reject|expire|fail|مبطل|ملغ|مرفوض|منته/i.test(String(so.statusDesc || '') + ' ' + String(so.status || ''));
      if (gone) partEx = Number(so.businessAmount) || 0;   // جزء اتباع قبل ما الأمر يتلغي
    }
    if (sold) {
      const px = Number(p.exitPrice) || Number(p.lastPrice) || Number(p.entry);
      const pnl = (px - p.entry) * p.sellQty + (Number(p.halfPnl) || 0), pct = ((px - p.entry) / p.entry) * 100;
      await col.updateOne({ _id: p._id }, { $set: { status: 'closed', closedAt: new Date(), pnl, pct } });
      const r = p.reason || '';
      tg(`${r === '🛑 الوقف' ? '🛑' : r.startsWith('📈') ? '📈' : '✅'} <b>اتباع فعلاً: ${p.symbol}</b> — ${r}\nكمية ${p.sellQty} | دخول ${p.entry} → خروج ~${px}\n${pnl >= 0 ? '🟢' : '🔴'} ${pnl.toFixed(2)}$ (${pct.toFixed(2)}%) تقريبي قبل العمولة`);
    } else if (gone) {
      // الأسهم مش محجوزة لأمر بيع = الأمر اترفض أو اتلغى في سهم → نرجع نتابعها
      await col.updateOne({ _id: p._id }, { $set: { status: 'open', tries: (p.tries || 0) + 1, ...(partEx > 0 ? { qty: Math.max(1, Number(p.sellQty) - partEx) } : {}) }, $unset: { sellSentAt: '', sellOrderId: '' } });
      tgButtons(`⚠️ <b>${p.symbol}: أمر البيع اتلغى أو اترفض في سهم</b> — السهم لسه معاك (${cur} سهم)\nرجعت أتابعه بالهدف والوقف`, posButtons(p._id), 'warn');
    } else if (mins > 3 && !p.sellWarned) {
      await col.updateOne({ _id: p._id }, { $set: { sellWarned: true } });
      tgButtons(`⏳ <b>${p.symbol}: أمر البيع لسه ما اتنفذش</b> (${Math.round(mins)} د)\nالأمر معلق في سهم بسعر ${p.sellLimit || '—'} — غالباً السعر نزل تحته.\nالغيه من سهم ← الأوامر وبيع من المنصة بسعر السوق`, posButtons(p._id), 'warn');
    }
  }
}

// الكمية اللي اتنفذت فعلاً من أمر الشراء بتاع الصفقة (null = الأمر مش ظاهر في أوامر اليوم)
async function buyOrderFill(p) {
  if (!p.buyOrderId) return null;
  const pfo = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' }, { projection: { [`${p.market}.queryTodayOrder`]: 1 } });
  const orders = pfo && pfo[p.market] && pfo[p.market].queryTodayOrder;
  if (!Array.isArray(orders)) return null;
  const o = orders.find((x) => String(x.id) === String(p.buyOrderId));
  return o ? Number(o.businessAmount) || 0 : null;
}
// أمر الشراء اتلغى / اترفض / اختفى من أوامر اليوم في سهم؟ (من آخر قراءة للأوامر، لازم تكون حديثة)
async function buyOrderGone(p, age) {
  const at = await pfAt(p.market);
  if (Date.now() - at > 90000 || at < new Date(p.openedAt).getTime() + 60000) return false;
  const pfo = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' }, { projection: { [`${p.market}.queryTodayOrder`]: 1 } });
  const orders = pfo && pfo[p.market] && pfo[p.market].queryTodayOrder;
  if (!Array.isArray(orders) || !orders.length) return false;
  const o = orders.find((x) => String(x.id) === String(p.buyOrderId));
  if (!o) {
    // أوامر اليوم بتتمسح مع يوم جديد — يبقى نحكم بس لو الأمر من النهارده وعدّى عليه 10 دقايق
    if (age < 10 || new Date(p.openedAt).toDateString() !== new Date().toDateString()) return false;
    p._goneWhy = 'مش موجود في أوامر سهم'; return true;
  }
  if (Number(o.businessAmount) > 0) return false;          // فيه جزء اتنفذ — فحص المحفظة هو اللي يحكم
  if (!orderDone(o.statusDesc + ' ' + (o.status || ''))) return false;
  p._goneWhy = 'اتلغى أو اترفض في سهم (' + (o.statusDesc || o.status || '—') + ')'; return true;
}
async function checkPending(col) {
  await checkSelling(col).catch((e) => log('checkSelling: ' + e.message, 'warn'));
  const pend = await col.find({ status: { $in: ['pending', 'unfilled', 'rejected'] } }).sort({ openedAt: -1 }).toArray();
  // الكمية اللي في المحفظة بتتوزع على الأوامر — نفس السهم ممكن يكون ليه كذا أمر قديم ما اتنفذش،
  // فمش كل أمر معلّق على نفس الرمز يتحسب "اتنفذ" لمجرد إن السهم ظهر في المحفظة
  const freeBy = {};
  const free = async (mkt, sym, holds) => {
    const k = mkt + ':' + sym;
    if (freeBy[k] == null) {
      const h = holds.find((x) => String(x.stockCode).toUpperCase() === sym);
      const have = h ? Number(h.currentAmount || h.enableAmount || 0) : 0;
      const open = await col.find({ symbol: sym, market: mkt, status: { $in: ['open', 'closing', 'selling'] } }).toArray();
      freeBy[k] = have - open.reduce((a, o) => a + (Number(o.qty) || 0), 0);
    }
    return k;
  };
  for (const p of pend) {
    const holds = await holdsOf(p.market);
    if (!holds) continue;
    const h = holds.find((x) => String(x.stockCode).toUpperCase() === p.symbol);
    const k = await free(p.market, p.symbol, holds);
    let avail = freeBy[k];
    const age = (Date.now() - new Date(p.openedAt)) / 60000;
    // ✅ لو أمر الشراء ظاهر في أوامر اليوم: الكمية المنفذة منه هي الحكم — مش المحفظة
    const bo = await buyOrderFill(p);
    if (bo != null) avail = Math.min(avail, bo);
    // من غير رقم أمر: بنحسب بس الزيادة فوق اللي كان في المحفظة قبل الأمر
    else if (p.buyHold != null) avail = Math.min(avail, (h ? Number(h.currentAmount || h.enableAmount || 0) : 0) - Number(p.buyHold));
    if (h && avail > 0) {
      const q = Math.min(avail, Number(p.qty) || avail);
      freeBy[k] -= q;
      // سعر التنفيذ الحقيقي: من الأمر نفسه ← متوسط التكلفة ← (آخر حل) سعر الأمر
      const ex = await execBuyPrice(p.market, p.symbol, p.openedAt).catch(() => null);
      const entry = ex || Number(h.costPrice) || p.entry;
      if (!ex && !(Number(h.costPrice) > 0)) log(`⚠️ ${p.symbol}: ما لقيتش سعر التنفيذ الحقيقي — استخدمت سعر الأمر ${p.entry}`, 'warn');
      // هدف ووقف المؤشر = مستويات ثابتة على الشارت (بيفضلوا زي ما هما) — نسب المنصة بتتحسب من سعر التنفيذ الحقيقي
      const sig = (p.tpSrc === 'signal' || p.tpSrc === 'manual') && p.tp > entry && p.sl > 0 && p.sl < entry;
      const tp = sig ? p.tp : round(entry * (1 + (C.tpPct || 5) / 100)), sl = sig ? p.sl : round(entry * (1 - (C.slPct || 3) / 100));
      const pc = (x) => ((x / entry - 1) * 100).toFixed(1);
      // الهدف الأول يتعاد حسابه من سعر التنفيذ الحقيقي (إلا لو انت ضابطه بإيدك من الشارت)
      const tps = sig && p.tpSrc === 'signal' ? okTps(p.tps, entry) : null;
      const tp1 = tps ? null : p.tp1Manual ? (p.tp1 > entry && p.tp1 < tp && q >= 2 ? p.tp1 : null) : tp1Price(entry, tp, q);
      await col.updateOne({ _id: p._id }, { $set: { status: 'open', qty: q, entry, tp, tp1, tp1Done: false, tps, tpsDone: 0, qty0: q, sl, filledAt: new Date(), buyQtyReq: Number(p.qty) || q } });
      if (apiOn() && !C.dry && !C.trailOn && C.restOn !== false) placeRest({ ...p, qty: q, entry, tp, tp1, tps }, col).catch((e) => log('📌 أمر الهدف: ' + e.message, 'warn'));
      tgButtons(`✅ <b>اتنفذ فعلاً: ${p.symbol}</b> — ${q} سهم @ ${entry}\n${tps ? tpsTxt(tps, entry) + ' — بيع ' + Math.round(100 / tps.length) + '% عند كل هدف' : tp1 ? '🎯1 ' + tp1 + ' (+' + pc(tp1) + '%) بيع النص → 🎯2 ' + tp + ' (+' + pc(tp) + '%)' : '🎯 ' + tp + ' (+' + pc(tp) + '%)'} | 🛑 ${sl} (${pc(sl)}%)${sig ? ' — من المؤشر' : ''}`, posButtons(p._id));
    } else if (p.buyOrderId && await buyOrderGone(p, age)) {
      // أمر الشراء مش موجود في سهم أو اتلغى/اترفض من غير ما يتنفذ — ما نفضلش "مستنيينه"
      const why = p._goneWhy;
      await col.updateOne({ _id: p._id }, { $set: { status: 'expired', closedAt: new Date(), reason: why } });
      tg(`🗑️ <b>${p.symbol}: أمر الشراء ${why}</b> — ما اتنفذش، والبوت بطّل يستناه (الكاش مش محجوز)`);
      log(`🗑️ ${p.symbol}: أمر الشراء ${p.buyOrderId} ${why} — اتشال من الانتظار`);
    } else if (p.status === 'pending' && age > 15) {
      // مش تحذير: أمر الليمت لسه قاعد في سهم مستني السعر — البوت متابعه لحد 6 ساعات
      await col.updateOne({ _id: p._id }, { $set: { status: 'unfilled' } });
      tg(`⏳ أمر شراء ${p.symbol} @ ${p.orderPrice || p.entry} <b>لسه مستني التنفيذ</b> (عدّى 15 دقيقة)\nالأمر قاعد في سهم والبوت متابعه لحد 6 ساعات — لو السعر وصل واتنفذ هيبعتلك ✅ ويبدأ يراقب الهدف والوقف.\nلو مش عاوزه تاني: الغيه من سهم ← الأوامر`);
    } else if ((p.status === 'unfilled' || p.status === 'rejected') && age > 360) {
      await col.updateOne({ _id: p._id }, { $set: { status: 'expired' } });
    }
  }
  // تنضيف: لو فيه صفقات مفتوحة على نفس السهم كميتها أكتر من اللي في المحفظة (اتحسبت أكتر من مرة)
  // نشيل الزيادة من المتابعة من غير بيع — عشان البوت ما يبيعش نفس الأسهم مرتين
  const open = await col.find({ status: 'open' }).sort({ openedAt: 1 }).toArray();
  const seen = {};
  // ➕ سهم عليه صفقات من استراتيجيات مختلفة (متوسط): الكمية المجمعة بتتوزع بأوامر الهدف — ما نلمسهاش هنا
  const stratsBy = {};
  for (const o of open) { const k = o.market + ':' + o.symbol; (stratsBy[k] = stratsBy[k] || new Set()).add(o.strategy || ''); }
  for (const o of open) {
    const holds = await holdsOf(o.market);
    if (!holds) continue;
    const k = o.market + ':' + o.symbol;
    if (stratsBy[k].size > 1) continue;
    if (seen[k] == null) {
      const h = holds.find((x) => String(x.stockCode).toUpperCase() === o.symbol);
      seen[k] = h ? Number(h.currentAmount || h.enableAmount || 0) : 0;
      if (seen[k] <= 0) seen[k] = -1;
    }
    if (seen[k] === -1) continue; // السهم مش في المحفظة خالص — ده شغل البيع (بيقفلها لوحده)، مش تكرار
    if (seen[k] >= (Number(o.qty) || 0)) { seen[k] -= Number(o.qty) || 0; continue; }
    if (seen[k] > 0) { await col.updateOne({ _id: o._id }, { $set: { qty: seen[k] } }); seen[k] = 0; continue; }
    await col.updateOne({ _id: o._id }, { $set: { status: 'closed', closedAt: new Date(), reason: 'مكررة — نفس الأسهم متابعة في صفقة تانية' } });
    tg(`🧹 ${o.symbol}: شلت صفقة مكررة من المتابعة (من غير بيع) — الأسهم اللي في المحفظة متابعة في صفقة واحدة بس`);
  }
  await mergeSameSymbol(col).catch((e) => log('mergeSameSymbol: ' + e.message, 'warn'));
  await growPartial(col).catch((e) => log('growPartial: ' + e.message, 'warn'));
  await adoptUntracked(col).catch((e) => log('adoptUntracked: ' + e.message, 'warn'));
}

// ➕ أمر شراء اتنفذ جزء منه والباقي اتنفذ بعدين: نزوّد نفس الصفقة (بدل ما تطلع صفقة تانية "مش متابعها")
async function growPartial(col) {
  const list = await col.find({ status: 'open', buyOrderId: { $ne: null }, buyQtyReq: { $gt: 0 } }).toArray();
  for (const p of list) {
    if (!(Number(p.qty0) < Number(p.buyQtyReq))) continue;
    if (Number(p.qty) !== Number(p.qty0) || p.tp1Done || (p.tpsDone || 0) > 0) continue;   // اتباع منها جزء — ما نلمسهاش
    const fill = await buyOrderFill(p);
    if (!(fill > Number(p.qty0))) continue;
    const add = Math.min(fill, Number(p.buyQtyReq)) - Number(p.qty0);
    if (add <= 0) continue;
    const ex = await execBuyPrice(p.market, p.symbol, p.openedAt).catch(() => null);
    const entry = ex || p.entry, q = Number(p.qty0) + add;
    const tp1 = p.tps ? null : p.tp1Manual ? p.tp1 : tp1Price(entry, p.tp, q);
    const hadRest = p.restOn;
    if (hadRest) await cancelRest(p, col);
    await col.updateOne({ _id: p._id }, { $set: { qty: q, qty0: q, entry, tp1 } });
    log(`➕ ${p.symbol}: باقي أمر الشراء اتنفذ — الصفقة بقت ${q} سهم @ ${entry}`);
    tg(`➕ <b>${p.symbol}</b>: باقي أمر الشراء اتنفذ (+${add}) — الصفقة بقت ${q} سهم @ ${entry}`);
    if (hadRest && apiOn() && !C.dry && !C.trailOn && C.restOn !== false) placeRest({ ...p, qty: q, entry, tp1 }, col).catch((e) => log('📌 أمر الهدف: ' + e.message, 'warn'));
  }
}
// 🔄 مطابقة دايمة مع المحفظة الحقيقية: أي سهم موجود في محفظتك والبوت مش متابعه (اتقفل غلط / اتشرى من غير ما يتسجل)
// بيرجع يتابعه بنفس هدف ووقف آخر صفقة عليه (أو نسب الإعدادات) — من غير ما يشتري أو يبيع حاجة
const adoptSeen = new Map();
async function adoptUntracked(col) {
  if (C.dry) return;
  const mkt = C.market === 'SA' ? 'SA' : 'US';
  const holds = await holdsOf(mkt);
  if (!holds) return;
  const at = await pfAt(mkt);
  if (Date.now() - at > 90000) return;                        // بيانات قديمة — نستنى التحديث
  for (const h of holds) {
    const sym = String(h.stockCode || '').toUpperCase();
    const cur = Number(h.currentAmount || 0);
    if (!sym || !(cur > 0)) continue;
    const docs = await col.find({ symbol: sym, market: mkt }).sort({ openedAt: -1 }).limit(30).toArray();
    // فيه حاجة شغالة على السهم (بيع مستني / أمر شراء مستني) — نسيبها للفحص بتاعها
    if (docs.some((d) => ['closing', 'selling', 'pending', 'unfilled', 'rejected', 'error'].includes(d.status))) { adoptSeen.delete(sym); continue; }
    // بس الأسهم اللي البوت اتعامل معاها آخر 24 ساعة — الأسهم اللي انت شاريها بإيدك ما بيلمسهاش
    if (!docs.some((d) => Date.now() - new Date(d.openedAt || 0).getTime() < 24 * 3600 * 1000)) continue;
    // آخر صفقة عليه انت قفلتها بإيدك (✋ بعتها بنفسي) — الأسهم اللي فاضلة بتاعتك، ما نتبناهاش
    if (docs[0] && docs[0].status === 'closed' && String(docs[0].reason || '').startsWith('✋')) { adoptSeen.delete(sym); continue; }
    const tracked = docs.filter((d) => d.status === 'open').reduce((a, d) => a + (Number(d.qty) || 0), 0);
    // 🧷 أسهم كانت معاك قبل أوامر البوت (يدوي) — مش بتاعة البوت
    const manual = Math.max(0, ...docs.filter((d) => Date.now() - new Date(d.openedAt || 0).getTime() < 24 * 3600 * 1000).map((d) => Number(d.buyHold) || 0));
    // صفقة لسه أمر شرائها بيتنفذ على دفعات — growPartial هو اللي يحسبها
    if (docs.some((d) => d.status === 'open' && d.buyOrderId && Number(d.qty0) < Number(d.buyQtyReq))) {
      let growing = false;
      for (const d of docs) if (d.status === 'open' && d.buyOrderId && Number(d.qty0) < Number(d.buyQtyReq) && (await buyOrderFill(d)) > Number(d.qty0)) growing = true;
      if (growing) { adoptSeen.delete(sym); continue; }
    }
    const extra = cur - tracked - manual;
    if (extra <= 0) { adoptSeen.delete(sym); continue; }
    // البيانات لازم تكون بعد آخر بيع/قفل على السهم
    const lastTouch = Math.max(0, ...docs.map((d) => Math.max(new Date(d.closedAt || 0).getTime(), new Date(d.sellSentAt || 0).getTime())));
    if (at < lastTouch + 30000) continue;
    // لازم نشوفها مرتين بفرق 20 ثانية على الأقل (من قراءتين مختلفتين للمحفظة) قبل ما نتبناها
    const seen = adoptSeen.get(sym);
    if (!seen || seen.extra !== extra) { adoptSeen.set(sym, { t: Date.now(), at, extra }); continue; }
    if (Date.now() - seen.t < 20000 || at <= seen.at) continue;
    adoptSeen.delete(sym);
    const entry = round(Number(h.costPrice) || Number(docs[0] && docs[0].entry) || 0);
    if (!(entry > 0)) continue;
    const base = docs.find((d) => (Number(d.tp) > entry) && Number(d.sl) > 0 && Number(d.sl) < entry && Date.now() - new Date(d.openedAt || 0).getTime() < 24 * 3600 * 1000);
    const tp = base ? base.tp : round(entry * (1 + (C.tpPct || 5) / 100));
    const sl = base ? base.sl : round(entry * (1 - (C.slPct || 3) / 100));
    const tps = base ? okTps(base.tps, entry) : null;
    await col.insertOne({ symbol: sym, qty: extra, qty0: extra, entry, tp: tps ? tps[tps.length - 1] : tp, tps, tpsDone: 0, tp1: null, tp1Done: true, sl,
      tpSrc: base ? (base.tpSrc || 'signal') : 'settings', signalId: base ? base.signalId : null, market: mkt, status: 'open',
      openedAt: new Date(), filledAt: new Date(), orderPrice: entry, adopted: true, strategy: (base && base.strategy) || ((docs.find((d) => d.strategy) || {}).strategy) || null });
    const pc = (x) => ((x / entry - 1) * 100).toFixed(1);
    tg(`🔄 <b>${sym}: لقيته في محفظتك والبوت مش متابعه</b> — ${extra} سهم @ ${entry}\nرجعت أتابعه: 🎯 ${tp} (+${pc(tp)}%) | 🛑 ${sl} (${pc(sl)}%)${base ? ' — من آخر صفقة عليه' : ' — من نسب الإعدادات'}`);
    log(`🔄 متابعة سهم كان في المحفظة من غير متابعة: ${sym} ${extra} @ ${entry}`);
  }
}

// دمج الصفقات المفتوحة على نفس السهم في صفقة واحدة:
// الكمية = المجموع ، الدخول = متوسط مرجّح (أو متوسط التكلفة من سهم لو متاح) ، الهدف والوقف من المتوسط
// كده خط واحد على الشارت ، والبيع بيبيع الكمية كلها مرة واحدة عند الهدف/الوقف
async function mergeSameSymbol(col) {
  const open = await col.find({ status: 'open' }).sort({ openedAt: 1 }).toArray();
  const groups = {};
  // ➕ صفقات من استراتيجيات مختلفة على نفس السهم (متوسط) ما بتتدمجش — كل واحدة بهدفها ووقفها
  // صفقة "اتبناها" البوت من المحفظة من غير استراتيجية (زي باقي أمر اتنفذ متأخر) بتنضم لاستراتيجية السهم لو هي واحدة بس
  const stratOf = {};
  for (const o of open) if (o.strategy) { const sk = o.market + ':' + o.symbol; (stratOf[sk] = stratOf[sk] || new Set()).add(o.strategy); }
  for (const o of open) {
    const sk = o.market + ':' + o.symbol, ss = stratOf[sk];
    const st = o.strategy || (o.adopted && ss && ss.size === 1 ? [...ss][0] : '');
    const k = sk + ':' + st; (groups[k] = groups[k] || []).push(o);
  }
  for (const k of Object.keys(groups)) {
    const g = groups[k];
    if (g.length < 2) continue;
    const [base, ...rest] = g;
    if (g.some((o) => closingNow.has(String(o._id)))) continue; // فيه بيع شغال على السهم — نستنى
    // 📌 عليها أوامر هدف مستنية: نلغيها الأول، وبعد الدمج نحط أمر واحد للكمية كلها
    const hadRest = g.some((o) => o.restOn);
    if (hadRest && (!apiOn() || C.dry)) continue;
    for (const o of g) if (o.restOn) await cancelRest(o, col);
    const qty = g.reduce((a, o) => a + (Number(o.qty) || 0), 0);
    if (!(qty > 0)) continue;
    let entry = g.reduce((a, o) => a + (Number(o.entry) || 0) * (Number(o.qty) || 0), 0) / qty;
    // متوسط التكلفة الحقيقي من محفظة سهم لو الكمية مطابقة
    const holds = await holdsOf(base.market);
    const h = holds && holds.find((x) => String(x.stockCode).toUpperCase() === base.symbol);
    if (h && Number(h.costPrice) > 0 && Math.abs(Number(h.currentAmount || h.enableAmount || 0) - qty) < 1) entry = Number(h.costPrice);
    entry = round(entry);
    const keep = (base.tpSrc === 'signal' || base.tpSrc === 'manual') && base.tp > entry && base.sl < entry;   // مستويات المؤشر بتفضل زي ما هي
    const tp = keep ? base.tp : round(entry * (1 + (C.tpPct || 5) / 100)), sl = keep ? base.sl : round(entry * (1 - (C.slPct || 3) / 100));
    const halfSold = g.reduce((a, o) => a + (Number(o.halfSold) || 0), 0);
    const halfPnl = g.reduce((a, o) => a + (Number(o.halfPnl) || 0), 0);
    const set = { qty, entry, tp, sl, mergedCount: g.length, mergedAt: new Date(), tries: 0, qty0: qty, strategy: base.strategy || (rest.find((o) => o.strategy) || {}).strategy || null };
    const all1 = g.every((o) => o.tp1Done), any1 = g.some((o) => o.tp1Done);
    set.tp1 = (any1) ? null : (base.tp1Manual && base.tp1 > entry && base.tp1 < tp ? base.tp1 : tp1Price(entry, tp, qty));
    if (all1) set.tp1Done = true;
    if (halfSold) { set.halfSold = halfSold; set.halfPnl = halfPnl; }
    // أهداف متعددة: تفضل لو مستويات المؤشر محفوظة — والتقسيم يتحسب على الكمية الجديدة
    const mt = keep ? okTps(base.tps, entry) : null;
    if (mt) { set.tps = mt; set.tp = mt[mt.length - 1]; set.tp1 = null; set.tpsDone = Math.min(...g.map((o) => Number(o.tpsDone) || 0)); set.qty0 = qty; }
    else set.tps = null;
    await col.updateOne({ _id: base._id }, { $set: set });
    await col.updateMany({ _id: { $in: rest.map((o) => o._id) } }, { $set: { status: 'merged', mergedInto: base._id, closedAt: new Date() } });
    tgButtons(`🔗 <b>دمج صفقات ${base.symbol}</b> (${g.length} صفقات)\nالكمية ${qty} | متوسط الدخول ${entry}\n🎯 ${tp} | 🛑 ${sl} — البيع هيكون للكمية كلها`, posButtons(base._id));
    log(`🔗 دمج ${g.length} صفقات ${base.symbol}: ${qty} سهم @ ${entry}`);
    if (hadRest && !C.trailOn && C.restOn !== false) {
      const nb = await col.findOne({ _id: base._id });
      if (nb && nb.status === 'open') placeRest(nb, col).catch((e) => log('📌 أمر الهدف بعد الدمج: ' + e.message, 'warn'));
    }
  }
}

let monitorPausedLogged = false;
const closingNow = new Set();
let monitorWarned = false;
const suspectPx = new Map();
// 📌 أوامر الهدف المستنية: أول ما الشراء يتنفذ، البوت بيحط أمر بيع محدد في سهم عند كل هدف
// أي لمسة للهدف (حتى ذيل لثانية) بتتنفذ عند سعر الهدف نفسه — والوقف/البيع اليدوي/تنبيه البيع بيلغوها الأول
function restLegs(p) {
  const q = Number(p.qty) || 0;
  const T = Array.isArray(p.tps) && p.tps.length >= 2 ? p.tps : null;
  let legs;
  if (T) {
    const n = T.length, share = Math.floor(q / n);
    legs = T.map((t, i) => ({ px: round(t), qty: i < n - 1 ? share : q - share * (n - 1) }));
  } else if (C.tp1On !== false && Number(p.tp1) > 0 && q >= 2) {
    const h = Math.floor(q / 2);
    legs = [{ px: round(p.tp1), qty: h }, { px: round(p.tp), qty: q - h }];
  } else legs = [{ px: round(p.tp), qty: q }];
  return legs.filter((l) => l.qty >= 1 && l.px > 0);
}
async function placeRest(p, col) {
  const legs = restLegs(p), ids = [];
  for (const L of legs) {
    try {
      ids.push(await apiCall((c) => c.place({ market: apiMkt(), portfolio: String(C.fundAccount || ''), symbol: p.symbol, qty: L.qty, price: L.px, side: '2', type: '3', ext: true })));
    } catch (e) { log(`📌 أمر الهدف ${p.symbol} ${L.qty} @ ${L.px}: ${e.message}`, 'warn'); }
  }
  if (!ids.length) return;
  await col.updateOne({ _id: p._id }, { $set: { restOn: true, restIds: ids, restLegs: legs } });
  log(`📌 ${p.symbol}: أمر بيع مستني في سهم عند ${legs.map((l) => l.qty + ' @ ' + l.px).join(' + ')}`);
  tg(`📌 <b>${p.symbol}</b>: حطيت أمر بيع مستني عند الهدف ${legs.map((l) => l.qty + ' سهم @ ' + l.px).join(' + ')}`);
  setTimeout(() => apiRefreshPortfolio().catch(() => {}), 3000);
}
async function cancelRest(p, col) {
  for (const id of p.restIds || []) {
    try { await apiCall((c) => c.cancel(apiMkt(), String(C.fundAccount || ''), id)); } catch (e) { log(`📌 إلغاء أمر الهدف ${p.symbol} (${id}): ${e.message}`, 'warn'); }
  }
  await col.updateOne({ _id: p._id }, { $set: { restOn: false }, $unset: { restIds: '' } });
  await sleep(1500);
  await apiRefreshPortfolio().catch(() => {});
}
// أمر الهدف المستني اتنفذ؟ (الأسهم خرجت من المحفظة كلها أو جزء منها)
async function checkRest(p, col) {
  const holds = await holdsOf(p.market);
  if (!holds) return false;
  const at0 = await pfAt(p.market);
  if (Date.now() - at0 > 30000 || at0 < new Date(p.filledAt || p.openedAt || 0).getTime() + 10000) return false;
  const h = holds.find((x) => String(x.stockCode).toUpperCase() === p.symbol);
  let cur = h ? Number(h.currentAmount || 0) : 0;
  const q = Number(p.qty) || 0;
  // ➕ فيه صفقة تانية على نفس السهم (متوسط): كمية المحفظة مجمعة، فبنعرف اللي اتباع من أوامر الهدف بتاعة الصفقة دي نفسها
  const othersL = await col.find({ _id: { $ne: p._id }, symbol: p.symbol, market: p.market, status: { $in: ['open', 'closing', 'selling', 'pending'] } }).toArray();
  if (othersL.length) {
    const pfo = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' }, { projection: { [`${p.market}.queryTodayOrder`]: 1 } });
    const orders = pfo && pfo[p.market] && pfo[p.market].queryTodayOrder;
    const ids = new Set((p.restIds || []).map(String));
    const mine = Array.isArray(orders) ? orders.filter((o) => ids.has(String(o.id))) : [];
    if (mine.length) {
      const ex = mine.reduce((a, o) => a + (Number(o.businessAmount) || 0), 0);
      cur = Math.max(0, (Number(p.qty0) || q) - ex);
    } else {
      // أوامر الهدف مش في أوامر النهارده (اتحطت يوم تاني) → من المحفظة ناقص كمية الصفقات التانية
      const oq = othersL.filter((o) => o.status !== 'pending').reduce((a, o) => a + (Number(o.qty) || 0), 0);
      cur = Math.max(0, cur - oq);
    }
  }
  if (cur >= q) return false;
  const legs = p.restLegs || [];
  const avgPx = legs.length ? legs.reduce((a, l) => a + l.px * l.qty, 0) / legs.reduce((a, l) => a + l.qty, 0) : Number(p.tp);
  if (cur <= 0) {
    await col.updateOne({ _id: p._id }, { $set: { status: 'closed', exitPrice: round(avgPx), closedAt: new Date(), reason: '🎯 الهدف (أمر مستني اتنفذ)', recheckedSell: true, restOn: false } });
    const r = ((avgPx / Number(p.entry) - 1) * 100).toFixed(1);
    log(`🎯 ${p.symbol}: أمر الهدف المستني اتنفذ @ ~${round(avgPx)} (${r}%)`);
    tg(`🎯 <b>اتباع ${p.symbol} عند الهدف</b> (أمر مستني) @ ~${round(avgPx)} — ${r}%`);
    return true;
  }
  const sold = q - cur, px1 = legs.length ? legs[0].px : avgPx;
  await col.updateOne({ _id: p._id }, { $set: { qty: cur, halfSold: (Number(p.halfSold) || 0) + sold, halfPnl: (Number(p.halfPnl) || 0) + (px1 - Number(p.entry)) * sold, tpsDone: (Number(p.tpsDone) || 0) + 1, tp1Done: true } });
  log(`🎯 ${p.symbol}: جزء من أوامر الهدف اتنفذ — اتباع ${sold}، فاضل ${cur}`);
  tg(`✂️ <b>${p.symbol}</b>: اتباع ${sold} سهم عند الهدف (أمر مستني) — فاضل ${cur}`);
  return false;
}

async function monitorPositions() {
  const col = mongoose.connection.collection('botpositions');
  await checkPending(col).catch((e) => log('checkPending: ' + e.message, 'warn'));
  const open = await col.find({ status: 'open' }).toArray();
  if (!open.length) return;
  // No exits while the US market is closed (Riyadh ~04:00-12:00): quotes are stale/overnight and Sahm can't execute
  if ((C.market || 'US') === 'US' && usSession() === 'closed') {
    if (!monitorPausedLogged) { monitorPausedLogged = true; log('US market closed - target/stop monitoring paused until pre-market'); }
    return;
  }
  monitorPausedLogged = false;
  const Signals = mongoose.connection.collection('signals');
  await Promise.all(open.map(async (p) => {
    if (closingNow.has(String(p._id))) return;
    if (p.restOn && !p.action && await checkRest(p, col).catch(() => false)) return;
    let px = await livePrice(p.symbol);
    if (px == null) {
      // احتياطي: آخر سعر من محفظة سهم (بيتحدّث كل دقيقة)
      const pf = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' }, { projection: { [`${p.market}.queryHoldsList`]: 1 } });
      const h = ((pf && pf[p.market] && pf[p.market].queryHoldsList && pf[p.market].queryHoldsList.holdsList) || []).find((x) => x.stockCode === p.symbol);
      px = h ? Number(h.lastPrice) : null;
      if (!monitorWarned) { monitorWarned = true; log('⚠️ مصدر السعر اللحظي مش راد — بستخدم سعر محفظة سهم (أبطأ)', 'warn'); }
    }
    let reason = null;
    // manual action from the platform or Telegram buttons
    if (p.action === 'sell') reason = '🔴 بيع يدوي من المنصة';
    else if (p.action === 'half') reason = '✂️ بيع النص من المنصة';
    // 🎯 الهدف الأول: بيع نصف الكمية (والنصف التاني يكمل للهدف النهائي)
    let tp1Hit = false;
    // 🎯 أهداف متعددة: كل هدف (ما عدا الأخير) يبيع جزء متساوي — لو السعر عدّى كذا هدف مرة واحدة يبيع نصيبهم مع بعض
    let partN = 0;
    const T = Array.isArray(p.tps) && p.tps.length >= 2 ? p.tps : null;
    if (!reason && T && px != null && !p.restOn) {
      const done = Number(p.tpsDone) || 0, tol = 1 - (Number(C.tpTolPct) || 0) / 100;
      for (let i = done; i < T.length - 1; i++) if (px >= T[i] * tol) partN++; else break;
      if (partN) reason = `🎯 الهدف ${done + partN} من ${T.length} — بيع ${Math.round(partN * 100 / T.length)}%`;
    }
    if (!reason && !T && !p.restOn && C.tp1On !== false && Number(p.tp1) > 0 && !p.tp1Done && px != null && px >= Number(p.tp1) && Number(p.qty) >= 2) { reason = '🎯 الهدف الأول — بيع نصف الكمية'; tp1Hit = true; }
    // أعلى سعر وصله السهم من وقت الدخول (للهدف المتحرك)
    const peak = Math.max(Number(p.peak) || 0, px || 0, Number(p.entry) || 0);
    if (px != null && peak > (Number(p.peak) || 0)) await col.updateOne({ _id: p._id }, { $set: { peak } });
    if (C.trailOn && p.entry) {
      const startPx = p.entry * (1 + (Number(C.trailStart) || 0) / 100);
      const trailing = peak >= startPx;
      const tStop = trailing ? peak * (1 - (Number(C.trailPct) || 2) / 100) : null;
      if (trailing && !p.trailing) { await col.updateOne({ _id: p._id }, { $set: { trailing: true } }); tg(`📈 ${p.symbol}: الهدف المتحرك اشتغل (القمة ${round(peak)}) — هيبيع لو رجع ${C.trailPct}%`); }
      if (trailing) await col.updateOne({ _id: p._id }, { $set: { trailStop: round(Math.max(tStop, p.sl || 0)) } });
      if (px != null && trailing && px <= tStop && px > p.entry * 0.98) reason = `📈 هدف متحرك (القمة ${round(peak)})`;
      else if (px != null && p.sl && px <= p.sl) reason = '🛑 الوقف';
    } else if (px != null && p.tp && !p.restOn && px >= p.tp * (1 - (Number(C.tpTolPct) || 0) / 100)) reason = px >= p.tp ? '🎯 الهدف' : `🎯 الهدف (سماحية ${C.tpTolPct}% — وصل ${px} والهدف ${p.tp})`;
    else if (px != null && p.sl && px <= p.sl) reason = '🛑 الوقف';
    if (partN && !String(reason).startsWith('🎯 الهدف ' + ((Number(p.tpsDone) || 0) + partN) + ' من')) partN = 0;   // الهدف الأخير أو الوقف غلبوا = بيع الكل
    // البيع على الهدف أو الوقف بس — تنبيه "الهدف الأول" بتاع المؤشر مش بيبيع (عشان نوصل لـ 5%)
    // حماية من سعر غلط لحظي: قفزة أكتر من 10% عن آخر سعر مش بتنفّذ بيع إلا لو اتكررت في قراءة تانية
    let badTick = false;
    if (reason && !p.action && px != null && Number(p.lastPrice) > 0 && Math.abs(px / Number(p.lastPrice) - 1) > 0.10) {
      const k = String(p._id), s0 = suspectPx.get(k);
      if (!s0 || Math.abs(px / s0.px - 1) > 0.03 || Date.now() - s0.t > 30000) {
        suspectPx.set(k, { px, t: Date.now() });
        log(`⚠️ ${p.symbol}: سعر مشبوه ${px} (آخر سعر ${p.lastPrice}) — تجاهلته ومستني قراءة تانية قبل أي بيع`, 'warn');
        reason = null; badTick = true;
      } else suspectPx.delete(k);
    }
    if (px != null && !badTick) await col.updateOne({ _id: p._id }, { $set: { lastPrice: px, lastAt: new Date() } });
    if (!reason) return;
    if (px == null) px = Number(p.lastPrice) || Number(p.entry);
    const half = p.action === 'half' || (tp1Hit && String(reason).startsWith('🎯 الهدف الأول'));
    const isTp1 = tp1Hit && String(reason).startsWith('🎯 الهدف الأول');
    closingNow.add(String(p._id));
    await col.updateOne({ _id: p._id }, { $set: { status: 'closing', reason, triggerPrice: px }, $unset: { action: '' } });
    working = true;
    tradeChain = tradeChain.then(async () => {
      working = true;
      try {
        if (C.dry && partN) { tg(`🧪 تجربة: كان هيبيع جزء من ${p.symbol} (${reason}) عند ${px}`); await col.updateOne({ _id: p._id }, { $set: { status: 'open', tpsDone: (Number(p.tpsDone) || 0) + partN } }); return; }
        if (C.dry && half) { tg(`🧪 تجربة: كان هيبيع نص ${p.symbol} (${reason}) عند ${px}`); await col.updateOne({ _id: p._id }, { $set: { status: 'open', tp1Done: true } }); return; }
        if (C.dry) { tg(`🧪 تجربة: كان هيبيع ${p.qty} ${p.symbol} (${reason}) عند ${px}`); await col.updateOne({ _id: p._id }, { $set: { status: 'closed', exitPrice: px, closedAt: new Date(), dry: true } }); return; }
        // 📌 فيه أوامر هدف مستنية → نلغيها الأول (وإلا الأسهم محجوزة وسهم ترفض البيع)
        const wasRest = !!p.restOn;
        if (wasRest) await cancelRest(p, col);
        // أمان: قبل البيع نتأكد إن السهم موجود فعلاً في المحفظة الحقيقية (بيانات محفظة تانية بتتجاهل)
        const holds = await holdsOf(p.market);
        if (!holds) {
          await col.updateOne({ _id: p._id }, { $set: { status: 'open' } });
          if (!p.waitWarned) { await col.updateOne({ _id: p._id }, { $set: { waitWarned: true } }); log(`⏳ ${p.symbol}: بيانات المحفظة الحقيقية مش جاهزة — مش هبيع غير لما أتأكد إن السهم معاك`, 'warn'); }
          return;
        }
        const h = holds.find((x) => String(x.stockCode).toUpperCase() === p.symbol);
        const have = h ? Number(wasRest ? (h.currentAmount || 0) : (h.enableAmount != null ? h.enableAmount : (h.currentAmount || 0))) : 0;
        if (have <= 0) {
          // بيانات المحفظة لازم تكون حديثة (آخر 20 ثانية وبعد التنفيذ) — غير كده نحدّث ونستنى بدل ما نشيل صفقة السهم لسه فيها
          const at0 = await pfAt(p.market);
          if (Date.now() - at0 > 20000 || at0 < new Date(p.filledAt || p.openedAt || 0).getTime() + 10000) {
            await col.updateOne({ _id: p._id }, { $set: { status: 'open' } });
            setTimeout(() => { if (!working) refreshPortfolio().catch(() => {}); }, 1000);
            return;
          }
          await col.updateOne({ _id: p._id }, { $set: { status: 'closed', closedAt: new Date(), reason: 'مش في المحفظة الحقيقية' } });
          tg(`ℹ️ ${p.symbol} مش موجود في المحفظة الحقيقية ${C.fundAccount || ''} — اتشال من متابعة البوت من غير بيع`);
          return;
        }
        if (have < p.qty) p.qty = have;
        if (partN) {
          const done = Number(p.tpsDone) || 0, n = p.tps.length;
          let sq = Math.max(1, Math.floor((Number(p.qty0) || p.qty) * partN / n));
          if (sq >= p.qty) sq = p.qty - 1;                       // الأخير بيتباع على الهدف النهائي
          const upd = { status: 'open', tpsDone: done + partN, tries: 0 };
          if (sq >= 1) {
            await sellNow(p.symbol, sq, px);
            const hp = (px - p.entry) * sq;
            Object.assign(upd, { qty: p.qty - sq, halfSold: (Number(p.halfSold) || 0) + sq, halfPnl: (Number(p.halfPnl) || 0) + hp });
          }
          // بعد أول هدف: الوقف على سعر الدخول — الباقي ما يتحولش لخسارة
          const beMove = done === 0 && C.tp1BE !== false && Number(p.entry) > 0 && !(Number(p.sl) >= Number(p.entry));
          if (beMove) upd.sl = round(Number(p.entry));
          await col.updateOne({ _id: p._id }, { $set: upd });
          tgButtons(`✂️ <b>${reason} — ${p.symbol}</b>\n${sq >= 1 ? 'اتباع ' + sq + ' سهم @ ~' + px : 'الكمية صغيرة — ما اتباعش حاجة'} | فاضل ${upd.qty != null ? upd.qty : p.qty} سهم ماشيين للهدف ${done + partN + 1} (${p.tps[done + partN]})${beMove ? '\n🛡️ الوقف بقى على الدخول ' + upd.sl : ''}`, posButtons(p._id));
          return;
        }
        if (half && p.qty >= 2) {
          const sq = Math.floor(p.qty / 2), rest = p.qty - sq;
          await sellNow(p.symbol, sq, px);
          const hp = (px - p.entry) * sq;
          const upd = { status: 'open', qty: rest, halfSold: sq, halfPnl: hp, tries: 0, tp1Done: true };
          // بعد الهدف الأول: الوقف ينتقل لسعر الدخول عشان النصف الباقي ما يتحولش لخسارة
          const beMove = isTp1 && C.tp1BE !== false && Number(p.entry) > 0 && !(Number(p.sl) >= Number(p.entry));
          if (beMove) upd.sl = round(Number(p.entry));
          await col.updateOne({ _id: p._id }, { $set: upd });
          tgButtons(`✂️ <b>اتباع نص ${p.symbol}</b> — ${sq} سهم @ ~${px} (${hp >= 0 ? '+' : ''}${hp.toFixed(2)}$)\nفاضل ${rest} سهم${isTp1 ? ' ماشيين للهدف التاني ' + p.tp : ''}${beMove ? ' — الوقف بقى على الدخول ' + upd.sl : ''}`, posButtons(p._id));
          return;
        }
        const before = Number(h.currentAmount != null ? h.currentAmount : have) || have;
        const so = await sellNow(p.symbol, p.qty, px), mkt = so.mkt; px = so.price || px;
        // الأمر اتبعت بس — مش معناه إنه اتباع. الصفقة بتتقفل لما السهم يخرج فعلاً من المحفظة (checkPending)
        await col.updateOne({ _id: p._id }, { $set: { status: 'selling', sellSentAt: new Date(), sellQty: p.qty, holdBefore: before, sellOrderId: so.orderId != null ? String(so.orderId) : null, exitPrice: px, sellLimit: round(px * 0.98), orderType: mkt ? 'market' : 'limit', sellWarned: false } });
        tg(`📨 <b>أمر بيع ${p.symbol} اتبعت لسهم</b> — ${reason}\nكمية ${p.qty} | بسعر السوق (محدد ${round(px * 0.98)} تحت آخر سعر ${px})\n⏳ مستني التنفيذ — هبعتلك ✅ أول ما يتباع فعلاً`);
        setTimeout(() => { if (!working) refreshPortfolio().catch(() => {}); }, 8000);
      } catch (e) {
        const tries = (p.tries || 0) + 1;
        await col.updateOne({ _id: p._id }, { $set: { status: tries >= 3 ? 'error' : 'open', tries } });
        tg(`❌ فشل البيع التلقائي ${p.symbol} (محاولة ${tries}/3): ${String(e.message).split('\n')[0].slice(0, 300)}` + (tries >= 3 ? '\n⚠️ بيعه بإيدك من المنصة أو من سهم' : ' — هيحاول تاني'), 'error');
        await pushShot('خطأ في البيع التلقائي ' + p.symbol);
        // نبدأ المحاولة الجاية من صفحة نضيفة
        if (page && !apiOn()) await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await sleep(3000);
      } finally { working = false; closingNow.delete(String(p._id)); }
    }).catch(() => { working = false; closingNow.delete(String(p._id)); });
  }));
}

// ---------- تذكرة التداول الدائمة ----------
// بنفتحها مرة واحدة ونجهّزها (المحفظة + محدد + شراء)، ولما الإشارة توصل بنكتب الرمز والسعر والكمية بس
async function ticketPanel() {
  // التذكرة = أصغر div فيه "إرسال الأمر" + خانات إدخال + اختيار المحفظة
  // لازم الخانات نفسها تكون ظاهرة (سهم فيها نسخة مخفية من التذكرة)
  const SUBMIT_LABEL = /^\s*\u0625\u0631\u0633\u0627\u0644( \u0627\u0644\u0623\u0645\u0631)?\s*$/; // locked: "send order", unlocked: "send"
  const p = page.locator('div:visible', { has: page.getByText(SUBMIT_LABEL).locator('visible=true') }).filter({ has: page.locator('input:visible') }).filter({ has: page.locator('.n-select:visible') }).last();
  return (await p.count()) ? p : null;
}
async function setSide(panel, side) {
  const b = panel.getByText(side, { exact: true }).locator('visible=true').first();
  if (await b.count()) await b.click().catch(() => {});
}
async function pickIn(panel, idx, re) {
  const sel = panel.locator('.n-select:visible').nth(idx);
  if (!(await sel.count())) return false;
  const cur = (await sel.innerText().catch(() => '')).trim();
  if (re.test(cur)) return true;
  await sel.click().catch(() => {});
  await sleep(250);
  // نختار من القايمة المفتوحة بالـ JavaScript مباشرة (القايمة بتتحرك/بتتعمل animation فالضغط العادي بيفشل)
  const res = await page.evaluate(({ src, flags }) => {
    const r = new RegExp(src, flags);
    const opts = [...document.querySelectorAll('.n-base-select-option')].filter((e) => e.offsetParent !== null || e.getClientRects().length);
    const texts = opts.map((e) => e.innerText.trim());
    const hit = opts.find((e) => r.test(e.innerText.trim()));
    if (hit) { hit.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); hit.click(); }
    return { ok: !!hit, texts };
  }, { src: re.source, flags: re.flags }).catch((e) => ({ ok: false, texts: [String(e.message)] }));
  await sleep(150);
  const now = (await sel.innerText().catch(() => '')).trim();
  if (!re.test(now)) {
    log(`⚠️ اختيار "${re.source}" في القايمة ${idx + 1} ما نفعش — الاختيارات المتاحة: ${res.texts.join(' ¦ ') || '(القايمة ما فتحتش)'} — المختار دلوقتي: ${now || '—'}`, 'warn');
    await page.keyboard.press('Escape').catch(() => {});
    return false;
  }
  return true;
}
// أمان: قبل الإرسال نقرأ المحفظة المختارة في التذكرة نفسها — لازم تكون الحقيقية (مش التجريبي)
async function assertRealFund(panel) {
  const txt = (await panel.locator('.n-select:visible').nth(0).innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  const want = String(C.fundAccount || lastFund || '').trim();
  if (/تجريبي|demo/i.test(txt)) throw new Error('التذكرة على محفظة التداول التجريبي (' + txt + ') — الأمر اتلغى');
  if (want && !txt.includes(want)) throw new Error(`المحفظة في التذكرة "${txt || '؟'}" مش ${want} — الأمر اتلغى`);
  return txt;
}
// تذكرة جاهزة على المحفظة الحقيقية — لو لقاها على التجريبي بيصلّحها لوحده ويعيد الفحص (مش بيفشل على طول)
async function realTicket() {
  for (let i = 0; i < 3; i++) {
    if (await isDemo()) { log('🔁 الصفحة على التداول التجريبي — برجّعها للمحفظة الحقيقية', 'warn'); await ensureFund().catch(() => {}); }
    const panel = await prepareTicket();
    try { await assertRealFund(panel); return panel; }
    catch (e) {
      log(`🔁 ${e.message} — محاولة تصليح ${i + 1}/3`, 'warn');
      await closeDialogs(); await ensureFund().catch(() => {}); await sleep(800);
    }
  }
  await pushShot('المحفظة الحقيقية مش متاحة في التذكرة');
  throw new Error('ما قدرتش أثبّت المحفظة الحقيقية ' + (C.fundAccount || '') + ' في التذكرة — الأمر اتلغى (مفيش أي أمر اتبعت)');
}
// تحديث بيانات المحفظة (الرصيد/الأسهم/الأوامر) + تجهيز التذكرة تاني
async function refreshPortfolio() {
  if (apiOn()) return apiRefreshPortfolio();
  if (working) return false;
  await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
  if (!working) await realTicket().catch(() => {});
  return true;
}
// زرار الإرسال الحقيقي: "إرسال الأمر" ممكن يكون عنوان التذكرة مش الزرار نفسه — بندوّر على الزرار الفعلي
async function submitOrder(panel, side) {
  const info = await panel.evaluate((root, side) => {
    const vis = (e) => e && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
    const btns = [...root.querySelectorAll('button')].filter(vis);
    const list = btns.map((b) => ({ t: b.innerText.replace(/\s+/g, ' ').trim(), cls: b.className, dis: b.disabled || /disabled/.test(b.className) }));
    const sideRe = side === 'بيع' ? /بيع|Sell/i : /شراء|Buy/i;
    // الأولوية: زرار فيه "إرسال الأمر" ← زرار رئيسي (primary) فيه شراء/بيع أو تأكيد ← آخر زرار رئيسي
    let pick = btns.find((b) => /إرسال الأمر|Place Order|Submit/i.test(b.innerText));
    if (!pick) pick = btns.find((b) => /^\s*\u0625\u0631\u0633\u0627\u0644\s*$/.test(b.innerText));
    if (!pick) pick = btns.filter((b) => /primary|success|error|warning/.test(b.className) && (sideRe.test(b.innerText) || /تأكيد|إرسال|Confirm/i.test(b.innerText))).pop();
    if (!pick) pick = btns.filter((b) => /primary|success|error/.test(b.className)).pop();
    if (pick && !pick.disabled) pick.click();
    return { list, picked: pick ? pick.innerText.replace(/\s+/g, ' ').trim() : null, disabled: pick ? pick.disabled : null };
  }, side).catch((e) => ({ err: e.message }));
  log(`🔘 زراير التذكرة: ${(info.list || []).map((b) => b.t + (b.dis ? '(معطّل)' : '')).filter(Boolean).join(' | ')} ← ضغطت: ${info.picked || 'ولا حاجة'}`);
  if (!info.picked || info.disabled) { const SUBMIT_RE = /\u0625\u0631\u0633\u0627\u0644 \u0627\u0644\u0623\u0645\u0631|Place Order|Submit/; const el = panel.getByText(SUBMIT_RE).locator('visible=true').last(); if (await el.count().catch(() => 0)) { await el.click({ timeout: 3000 }); log('Submit clicked (text element)'); return; } const pb = page.locator('button:visible').filter({ hasText: /^\s*\u0625\u0631\u0633\u0627\u0644\s*$/ }).last(); if (await pb.count().catch(() => 0)) { await pb.click({ timeout: 3000 }); log('Submit clicked (page button)'); return; } await pushShot('no submit button'); throw new Error('Submit button not found in the ticket'); }
}
// بعد الإرسال: لو سهم ما استلمتش أي طلب خلال 4 ثواني نقول بوضوح
async function verifySent(symbol) {
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) { if (lastEntrustReply || lastOrderReply) return true; await sleep(250); }
  // نقرا رسالة سهم اللي ظاهرة (خطأ في الكمية / السعر / قفل التداول ...) عشان نعرف السبب الحقيقي
  lastTicketWhy = await page.evaluate(() => {
    const vis = (e) => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
    const sel = '.n-form-item-feedback, .n-message, .n-notification, .n-dialog, .n-modal, [class*=feedback], [class*=error], [class*=toast], [class*=tip], [role=alert], [role=dialog]';
    const t = [...document.querySelectorAll(sel)].filter(vis).map((e) => e.innerText.replace(/\s+/g, ' ').trim()).filter((x) => x && x.length < 200);
    return [...new Set(t)].slice(0, 4).join(' | ');
  }).catch(() => '');
  log(`⚠️ ${symbol}: مفيش أي طلب وصل لسهم بعد الضغط على الإرسال — الأمر ما اتبعتش` + (lastTicketWhy ? ` — سهم بتقول: ${lastTicketWhy}` : ''), 'warn');
  await pushShot('الأمر ما اتبعتش ' + symbol);
  return false;
}
let lastTicketWhy = '';
// Unlock Sahm's trading lock once per session so orders don't stop for the password
let unlockTriedAt = 0;
async function unlockTrading(force) {
  if (!force && (working || !loggedIn || !C.tradePin || usSession() === 'closed')) return;
  if (!force && Date.now() - unlockTriedAt < 4 * 60 * 1000) return;
  const panel = await ticketPanel().catch(() => null);
  if (!panel) return;
  const LOCKED = /^\s*\u0625\u0631\u0633\u0627\u0644 \u0627\u0644\u0623\u0645\u0631\s*$/; // submit label while locked
  if (!force && !(await panel.getByText(LOCKED).locator('visible=true').count().catch(() => 0))) return; // already unlocked
  unlockTriedAt = Date.now();
  const lock = panel.locator('[class*=lock]:visible, svg[class*=lock]:visible, [aria-label*=lock i]:visible').first();
  let target = (await lock.count().catch(() => 0)) ? lock : null;
  if (!target) {
    // the lock icon sits next to the ticket title: pick the small icon closest to the top of the ticket
    const h = await panel.evaluateHandle((root) => {
      const vis = (e) => e.getClientRects().length;
      const r0 = root.getBoundingClientRect();
      return [...root.querySelectorAll('svg, i, span[class*=icon]')].filter(vis)
        .map((e) => ({ e, r: e.getBoundingClientRect() })).filter((x) => x.r.top - r0.top < 60 && x.r.width < 40)
        .sort((a, b2) => a.r.left - b2.r.left).map((x) => x.e.closest('button,span,div') || x.e)[1] || null;
    }).catch(() => null);
    target = h && h.asElement ? h.asElement() : null;
  }
  if (!target) { log('Trading lock icon not found - the password will be entered with the first order'); return; }
  await target.click({ timeout: 2000 }).catch(() => {});
  const ok = await enterPinIfAsked().catch((e) => { log('unlock: ' + e.message, 'warn'); return false; });
  pinJustAccepted = false;
  log(ok ? '🔓 Trading unlocked for this session' : 'Unlock: no password dialog appeared');
  return ok;
}

// سهم بترد "انتهت مهلة تسجيل الدخول إلى التداول" (10000112) لما جلسة رمز التداول تخلص —
// الأمر بيترفض من غير ما تطلب الرمز. هنا بندخل الرمز من جديد ونبعت نفس الأمر مرة تانية
const TRADE_TIMEOUT = (r) => /10000112|مهلة تسجيل الدخول إلى التداول|trading login/i.test(r || '');
async function waitEntrust(ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (lastEntrustReply) return lastEntrustReply; await sleep(200); } return lastEntrustReply; }
async function retryIfTradeTimeout(panel, side) {
  const r = await waitEntrust(4000);
  if (!TRADE_TIMEOUT(r)) return false;
  log('🔐 سهم: جلسة التداول انتهت — بدخل رمز التداول من جديد وبعيد إرسال الأمر', 'warn');
  if (!C.tradePin) throw new Error('جلسة التداول في سهم انتهت ومفيش رمز تداول محفوظ — احفظه من الإعدادات ← الاتصال بسهم');
  await sleep(800);
  let ok = await enterPinIfAsked().catch(() => false);   // ساعات سهم بتفتح نافذة الرمز لوحدها بعد الرفض
  if (!ok) { unlockTriedAt = 0; ok = await unlockTrading(true).catch(() => false); }
  if (!ok) { await pushShot('جلسة التداول انتهت'); throw new Error('جلسة التداول في سهم انتهت وما لقيتش مكان أدخل فيه رمز التداول — افتح سهم ودخّل الرمز مرة'); }
  await sleep(700);
  orderWatchUntil = Date.now() + 20000; lastOrderReply = ''; lastEntrustReply = ''; pinJustAccepted = false;
  // بعد إعادة الرمز ساعات سهم بتكون نفذت الأمر الأول وقفلت التذكرة — ما نعتبرهاش فشل، التأكيد من المحفظة
  const resent = await submitOrder((await ticketPanel()) || panel, side).then(() => true).catch((e) => { if (!/Submit button not found/.test(e.message)) throw e; log('ℹ️ بعد إعادة رمز التداول التذكرة اتقفلت — الأمر الأول غالباً اتنفذ، بكمّل والتأكيد من المحفظة', 'warn'); return false; });
  if (!resent) return true;
  await confirmOrder();
  const r2 = await waitEntrust(5000);
  if (TRADE_TIMEOUT(r2)) throw new Error('سهم لسه بتقول جلسة التداول انتهت بعد إدخال الرمز');
  return true;
}
setInterval(() => { unlockTrading().catch(() => {}); }, 60 * 1000);
let ticketAt = 0;
let orderWatchUntil = 0, lastOrderReply = '', lastEntrustReply = '', pinJustAccepted = false;
async function prepareTicket() {
  let panel = await ticketPanel();
  if (!panel) { await openTicketSearch(); panel = await ticketPanel(); }
  if (!panel) throw new Error('تذكرة التداول ما فتحتش');
  // المحفظة (الأمريكي = رقم المحفظة الحالية، مثلاً 800906239 الهامش)
  const fund = String(C.fundAccount || lastFund || '').trim();
  if (!(await pickIn(panel, 0, fund ? new RegExp(fund) : /الهامش|الرئيسية/))) {
    await sleep(300);
    if (!(await pickIn(panel, 0, fund ? new RegExp(fund) : /الهامش|الرئيسية/))) throw new Error('ما قدرتش أختار المحفظة الحقيقية ' + (fund || '') + ' في التذكرة');
  }
  await pickIn(panel, 1, useMarketOrder() ? /السوق/ : /المحدد/);
  await setSide(panel, 'شراء');
  if (Date.now() - ticketAt > 10 * 60 * 1000) { ticketAt = Date.now(); log('🎫 تذكرة التداول مفتوحة وجاهزة — مستنية الإشارة'); }
  return panel;
}

// اختيار السهم في التذكرة — متاخد من تسجيل حقيقي (codegen) لخطواتك في سهم:
//   1) ضغطة على نص "رمز أو اسم الشركة" → بتفتح خانة البحث الحقيقية
//   2) نكتب الرمز في الخانة (textbox) اللي اسمها "رمز أو اسم الشركة"
//   3) النتيجة نصها = اسم الشركة + الرمز في الآخر (مثلاً "DataMeds AI, Inc.MEDS")
const SEARCH_PH = /رمز أو اسم الشركة|Symbol or company name/;
async function selectSymbol(panel, symbol) {
  const sym = symbol.toUpperCase();
  const esc = sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // نقفل أي قايمة مفتوحة من الإشارة اللي قبلها
  await page.keyboard.press('Escape').catch(() => {});
  let box = page.getByRole('textbox', { name: SEARCH_PH }).locator('visible=true').first();
  if (!(await box.count())) {
    // التذكرة ممكن تكون فاضية (فيها نص "رمز أو اسم الشركة") أو فيها سهم من قبل → نجرب كذا هدف وكل ضغطة ليها وقت قصير
    const p = panel || (await ticketPanel()) || page;
    const targets = [
      page.getByText(SEARCH_PH).locator('visible=true').first(),
      p.locator('.n-base-selection:visible').first(),
      p.locator('.n-input:visible').first(),
      p.locator('input:visible').first(),
    ];
    for (const t of targets) {
      if (!(await t.count().catch(() => 0))) continue;
      await tryClick(t);
      await sleep(150);
      box = page.getByRole('textbox', { name: SEARCH_PH }).locator('visible=true').first();
      if (await box.count()) break;
    }
    if (!(await box.count())) box = p.locator('input:visible').first();
  }
  await box.waitFor({ state: 'visible', timeout: 5000 });
  await tryClick(box);
  await box.fill('').catch(() => {});
  await box.fill(sym);
  log(`🔎 كتبت ${sym} في خانة البحث`);
  const result = page.getByText(new RegExp('\\S.*' + esc + '$')).locator('visible=true').first();
  try {
    await result.waitFor({ state: 'visible', timeout: 6000 });
  } catch (_) {
    const texts = await page.locator(':is(div,li,span):visible', { hasText: new RegExp(esc) }).allInnerTexts().catch(() => []);
    await pushShot('ما لقيتش ' + sym + ' في البحث');
    throw new Error(`السهم ${sym} ما ظهرش في نتايج البحث (${texts.map((t) => t.replace(/\s+/g, ' ').slice(0, 40)).slice(0, 5).join(' ¦ ') || 'مفيش'})`);
  }
  if (!(await tryClick(result))) throw new Error('ما قدرتش أضغط على ' + sym + ' في نتايج البحث');
  await sleep(200);
}
// ضغطة سريعة: عادي ← بالقوة ← بالـ JS (من غير ما نستنى 20 ثانية)
async function tryClick(loc) {
  try { await loc.click({ timeout: 1500 }); return true; } catch (_) {}
  try { await loc.click({ timeout: 1000, force: true }); return true; } catch (_) {}
  try { await loc.evaluate((el) => el.click(), null, { timeout: 1000 }); return true; } catch (_) {}
  return false;
}
// خانات الكمية والسعر بالاسم (زي التسجيل) — ولو ما لقاهاش بالعنوان اللي جنبها
async function qtyField(panel) {
  const a = page.getByRole('textbox', { name: /أدخل الكمية|Enter a quantity/ }).locator('visible=true').first();
  return (await a.count()) ? a : fieldByLabel(panel, 'الكمية');
}
async function priceField(panel) {
  const a = page.getByRole('textbox', { name: /أدخل السعر|Enter a price|Enter price/ }).locator('visible=true').first();
  return (await a.count()) ? a : fieldByLabel(panel, 'السعر');
}

// ---------- حجم الأمر (سعر الليمت + المبلغ + الكمية) ----------
function sizeOrder(sig, quiet) {
  const limit = round(sig.price * (1 + C.offsetPct / 100));
  let amount = C.amount;
  if (C.sizeMode === 'percent') {
    const net = C.account && C.account.currency === 'USD' ? C.account.netAssets : null;
    if (net) amount = net * C.sizePct / 100;
    else if (!quiet) log(`نسبة من المحفظة: قيمة الحساب بالدولار مش معروفة — استخدام المبلغ الثابت ${C.amount}$`, 'warn');
  }
  // ما نطلبش أكتر من القوة الشرائية (صافي الأصول فيه قيمة الأسهم اللي معاك، مش كاش)
  // قراءة صفر للقوة الشرائية بتحصل وصفحة سهم لسه بتحمّل أو بعد بيع على طول (فلوس البيع لسه بتتحسب) — ما نعتمدهاش
  const bp = C.account && C.account.currency === 'USD' && isFinite(C.account.buyingPower) && Number(C.account.buyingPower) > 0 ? Number(C.account.buyingPower) : null;
  let capped = false;
  // نسيب 2% + 2$ للعمولة (عمولة سهم حوالي 1.2–1.3$ للأمر) — وإلا سهم بترفض "Insufficient buying power"
  const cap = bp != null ? Math.max(bp * 0.98 - 2, 0) : null;
  if (cap != null && amount > cap) { amount = cap; capped = true; }
  const qty = Math.floor(amount / (C.orderType === 'limit' ? limit : sig.price * 1.01));
  return { limit, amount, qty, capped };
}

// فحص الرصيد قبل الشراء — من آخر قراءة للقوة الشرائية (بتتحدث كل دقيقة، من غير ما نكلم سهم)
// بيرجّع رسالة لو الرصيد واضح إنه مش كفاية، و null لو كفاية أو لو الرصيد مش معروف (ساعتها الأمر بيتبعت عادي)
function fundsProblem(sig) {
  const a = C.account;
  if (!a || a.currency !== 'USD' || a.buyingPower == null || !isFinite(a.buyingPower) || Number(a.buyingPower) <= 0) return null;
  // الحجم بقى متقص على القوة الشرائية — نوقف بس لو مش كفاية لسهم واحد
  const { limit, qty } = sizeOrder(sig, true);
  if (qty >= 1) return null;
  const age = a.at ? Math.round((Date.now() - new Date(a.at).getTime()) / 60000) : null;
  return `القوة الشرائية ${Number(a.buyingPower).toFixed(2)}$ مش كفاية لسهم واحد بسعر ${limit}$` + (age != null ? ` (آخر قراءة من ${age} د)` : '');
}

// رد سهم على الأمر: هل فيه رفض؟ (رصيد غير كافي / مرفوض ...) — بيرجّع نص السبب أو null
function orderRejection(reply) {
  if (!reply) return null;
  try {
    const j = JSON.parse(reply);
    const m = j && (j.msg || j.message || j.errorMsg || j.error_msg || j.errMsg || '');
    if (j && j.code != null && String(j.code) !== '10000000' && String(j.code) !== '0' && String(j.code) !== '200') return String(m || ('كود ' + j.code)).slice(0, 160);
    if (j && (j.success === false || j.ok === false || /^(error|fail|failed|rejected)$/i.test(String(j.status || '')))) return String(m || 'سهم رفضت الأمر').slice(0, 160);
  } catch (_) { /* مش JSON كامل — نكمّل بالكلمات */ }
  const hit = reply.match(/(غير كاف\S*|القوة الشرائية\S*|رصيد\S*|مرفوض\S*|رفض\S*|insufficient[^"]{0,60}|buying power[^"]{0,60}|not enough[^"]{0,60}|rejected[^"]{0,60})/i);
  return hit ? hit[0].slice(0, 160) : null;
}

// الهدف الأول: نقطة على نسبة من المسافة بين الدخول والهدف النهائي (الافتراضي 50% = نص الطريق)
// عنده بيتباع نصف الكمية والنصف التاني يكمل للهدف النهائي (هدف 2). مفيش هدف أول لو الكمية أقل من 2 أو الميزة مقفولة.
function okTps(v, entry) {
  if (!Array.isArray(v) || v.length < 2) return null;
  const a = v.map((x) => round(Number(x)));
  return a.every((x, i) => x > 0 && (i ? x > a[i - 1] : x > entry)) ? a : null;
}
const tpsTxt = (a, entry) => a.map((x, i) => `🎯${i + 1} ${x}` + (entry ? ` (+${((x / entry - 1) * 100).toFixed(1)}%)` : '')).join(' → ');

function tp1Price(entry, tp, qty) {
  if (C.tp1On === false || !(Number(qty) >= 2) || !(Number(tp) > Number(entry))) return null;
  const f = Math.min(90, Math.max(10, Number(C.tp1Pct) || 50)) / 100;
  const v = round(Number(entry) + (Number(tp) - Number(entry)) * f);
  return v > entry && v < tp ? v : null;
}

// ---------- تنفيذ أمر شراء ----------
async function placeBuy(sig) {
  if (apiOn()) return apiPlaceBuy(sig);
  const symbol = sig.symbol.toUpperCase();
  let { limit, amount, qty, capped } = sizeOrder(sig);
  if (qty < 1 && capped) {
    // القوة الشرائية المتسجلة قليلة — نقراها من سهم تاني قبل ما نرفض (ممكن تكون قراءة قديمة)
    const a = await readAccount().catch(() => null);
    if (a && a.buyingPower > 0) { C.account = { ...C.account, ...a }; ({ limit, amount, qty, capped } = sizeOrder(sig)); log(`💰 قريت القوة الشرائية تاني: ${a.buyingPower}$`); }
  }
  if (capped) log(`💰 المبلغ اتقص على القوة الشرائية: ${amount.toFixed(2)}$ (${qty} سهم)`, 'warn');
  // الهدف والوقف من المنصة بس (شريط الهدف/الوقف) — محسوبين من سعر الدخول (سعر الأمر)، ومتجاهلين أرقام المؤشر
  // الهدف والوقف: من المؤشر (مستويات الموجة) لو الإعداد كده والأرقام منطقية — وإلا من نسب المنصة
  const sTp = Number(sig.tp), sSl = Number(sig.sl);
  const useSig = C.tpSource !== 'settings' && sig.levelsFromAlert === true && sTp > limit && sSl > 0 && sSl < limit;
  let tp = round(limit * (1 + (C.tpPct || 5) / 100));
  let sl = round(limit * (1 - (C.slPct || 3) / 100));
  if (useSig) { tp = round(sTp); sl = round(sSl); }
  // أهداف متعددة من المؤشر (مثلاً 5/10/15/20%) — بيبيع جزء متساوي عند كل هدف، والهدف الأخير = الباقي كله
  const tps = useSig ? okTps(sig.tps, limit) : null;
  if (tps) tp = tps[tps.length - 1];
  const tp1 = tps ? null : tp1Price(limit, tp, qty);
  if (qty < 1) throw new Error(`المبلغ ${amount.toFixed(2)}$ أقل من سعر سهم واحد (${limit}$)` + (capped ? ` — القوة الشرائية المتسجلة ${C.account && C.account.buyingPower}$` : ''));

  // ⚡ المسار السريع: لو التذكرة مفتوحة والسوق صح → على طول للتنفيذ
  const want = C.market === 'SA' ? 'SA' : 'US';
  const ready = loggedIn && onMarket(want) && (!C.fundAccount || lastFund === String(C.fundAccount)) && !(await isDemo()) && (await ticketPanel());
  if (!ready) {
    if (!(await ensureLoggedIn())) throw new Error('مش مسجل دخول في سهم — ادخل يدوي في نافذة البوت');
    await dismissPopups();
    if (!(await ensureUSMarket())) throw new Error('صفحة سهم مش على السوق المختار (' + (C.market || 'US') + ')');
  }

  // التذكرة جاهزة من قبل (المحفظة + محدد + شراء) → الرمز والسعر والكمية بس
  const t0 = Date.now();
  await closeDialogs();
  const panel = await freshTicketWithSymbol(symbol);
  await setSide(panel, 'شراء');
  const sess = await setTradingSession(panel);
  await (await priceField(panel)).fill(String(limit));
  await (await qtyField(panel)).fill(String(qty));
  const fillSec = ((Date.now() - t0) / 1000).toFixed(1);
  const info = { symbol, limit, qty, tp, tp1, tps, sl, tpSrc: useSig ? 'signal' : 'settings', mkt: false, session: sess, sessionOpts: [sess], newFields: [], fillSec };

  // فحص المحفظة حتى في التجربة — عشان التجربة تثبت إن الحقيقي هيروح على المحفظة الصح
  info.fund = await assertRealFund(panel);
  if (C.dry) {
    log(`🧪 تجربة: التذكرة اتملت في ${fillSec} ث (${sess}) — المحفظة: ${info.fund}`);
    pushShot(`تجربة: شراء ${qty} ${symbol} @ ${limit} | ${tp1 ? 'هدف1 ' + tp1 + ' | هدف2 ' + tp : 'هدف ' + tp} | وقف ${sl} | ${sess}`).catch(() => {});
    return { status: 'dry-run', ...info };
  }

  // إرسال + تأكيد
  if (await isDemo()) throw new Error('الصفحة على التداول التجريبي — الأمر اتلغى');
  await assertRealFund(panel);
  orderWatchUntil = Date.now() + 40000; lastOrderReply = ''; lastEntrustReply = '';
  pinJustAccepted = false;
  confirmClicked = false; lastBuyInfo = info;
  await submitOrder(panel, 'شراء');
  await confirmOrder();
  if (pinJustAccepted) {
    // the password only unlocks trading - Sahm needs the order submitted again after unlocking
    pinJustAccepted = false;
    log('Trading unlocked - submitting the order again');
    await sleep(600);
    orderWatchUntil = Date.now() + 20000; lastOrderReply = ''; lastEntrustReply = '';
    await submitOrder((await ticketPanel()) || panel, 'شراء').catch((e) => { if (!/Submit button not found/.test(e.message)) throw e; log('ℹ️ بعد رمز التداول التذكرة اتقفلت — الأمر غالباً اتبعت بالفعل، بكمّل والتأكيد من المحفظة', 'warn'); });
    await confirmOrder();
  }
  await retryIfTradeTimeout(panel, 'شراء');
  if (!(await verifySent(symbol))) log('No order request seen after submit - tracking as pending anyway (the fill check will confirm)', 'warn');
  const rejected = orderRejection(lastEntrustReply || lastOrderReply);
  setTimeout(() => closeDialogs(), 1500);
  if (rejected) {
    log(`⛔ سهم ردّت برفض على أمر ${symbol}: ${rejected}`, 'warn');
    pushShot(`رفض شراء ${qty} ${symbol}: ${rejected.slice(0, 60)}`).catch(() => {});
    return { status: 'rejected', reason: rejected, ...info };
  }
  log(`🎯 أمر محدد ${qty} ${symbol} @ ${limit} (${sess}) — اتبعت بعد ${((Date.now() - t0) / 1000).toFixed(1)} ث`);
  pushShot(`بعد إرسال شراء ${qty} ${symbol}`).catch(() => {});
  return { status: 'sent', ...info };
}

// تأكيد الأمر: بنستنى زرار التأكيد لحد 1.5 ث بس (لو مفيش تأكيد نكمل على طول)
// رمز التداول: سهم بتطلبه بعد "إرسال الأمر" — البوت بيدخله من الإعدادات (عمره ما بيتكتب في السجل)
// Open the ticket and select the symbol; if the search box is stuck (leftover dialog / closed ticket) reload the page once and retry
async function freshTicketWithSymbol(symbol) {
  try {
    const p = await realTicket();
    await selectSymbol(p, symbol);
    return p;
  } catch (e) {
    log('Ticket stuck (' + String(e.message).split('\n')[0].slice(0, 120) + ') - reloading page and retrying', 'warn');
    await closeDialogs().catch(() => {});
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
    await dismissPopups().catch(() => {});
    await ensureUSMarket().catch(() => {});
    const p = await realTicket();
    await selectSymbol(p, symbol);
    return p;
  }
}

async function enterPinIfAsked() {
  // Sahm trading-password dialog: 6 dashes, no buttons, auto-submits after the 6th digit
  const PIN_RE = /كلمة مرور|كلمة المرور|رمز التداول|PIN|password/i;
  const TICKET_RE = /أدخل الكمية|رمز أو اسم الشركة/;
  const dlg = page.locator('.n-modal:visible, .n-dialog:visible, [role=dialog]:visible, .n-drawer:visible, .n-popover:visible, .n-popconfirm:visible')
    .filter({ hasText: PIN_RE }).filter({ hasNotText: TICKET_RE }).last();
  try { await dlg.waitFor({ state: 'visible', timeout: 2000 }); } catch (_) { return false; }
  if (!C.tradePin) { await pushShot('PIN needed'); throw new Error('Sahm asks for the trading password - save it in Settings > Sahm connection > trading PIN'); }
  const NOT_CANCEL = /إلغاء|Cancel|Close/i;
  const HAS_TEXT = /[A-Za-z؀-ۿ]/;
  const inputs = dlg.locator('input:not([type=hidden])');
  const n = await inputs.count();
  if (n >= 1) {
    const inp = inputs.first();
    const gone = async () => !(await dlg.isVisible().catch(() => false));
    // 1) focus the input itself (no click: a forced click can move focus away) and type
    await inp.evaluate((el) => { el.focus(); if (el.select) el.select(); }).catch(() => {});
    await page.keyboard.type(String(C.tradePin), { delay: 90 });
    log('PIN typed (' + n + ' inputs) via focus');
    await sleep(900);
    // 2) set the value the way a framework (Vue/Naive) listens: native setter + input/change events
    if (!(await gone())) {
      await inp.evaluate((el, pin) => {
        const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        set.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true }));
        for (const ch of String(pin)) { set.call(el, el.value + ch); el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ch, inputType: 'insertText' })); }
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }, String(C.tradePin)).catch(() => {});
      log('PIN set via input events');
      await sleep(900);
    }
    // 3) click the visible dashes row and type
    if (!(await gone())) {
      const box = await dlg.boundingBox().catch(() => null);
      if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.6);
      await page.keyboard.type(String(C.tradePin), { delay: 90 });
      log('PIN typed after clicking the dashes');
    }
    const info = (await gone()) ? null : await inp.evaluate((el) => ({ type: el.type, ml: el.maxLength, len: (el.value || '').length, ro: el.readOnly, op: getComputedStyle(el).opacity }), null, { timeout: 800 }).catch(() => null);
    if (info) log('PIN input: type=' + info.type + ' maxlength=' + info.ml + ' valueLen=' + info.len + ' readonly=' + info.ro + ' opacity=' + info.op);
  } else {
    let done = false;
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      const inDlg = await f.frameElement().then((fe) => fe.evaluate((el) => !!el.closest('.n-modal,.n-dialog,[role=dialog],.n-drawer,.n-popover,.n-popconfirm') && el.getClientRects().length > 0)).catch(() => false);
      if (!inDlg) continue;
      const fin = f.locator('input:not([type=hidden])');
      const fn = await fin.count().catch(() => 0);
      log('PIN frame ' + f.url().split('?')[0] + ' inputs=' + fn);
      if (!fn) continue;
      await fin.first().evaluate((el) => el.focus()).catch(() => {});
      await fin.first().click({ force: true, timeout: 1500 }).catch(() => {});
      await page.keyboard.type(String(C.tradePin), { delay: 80 });
      const fok = f.locator('button:visible').filter({ hasText: HAS_TEXT }).filter({ hasNotText: NOT_CANCEL }).last();
      if (await fok.count().catch(() => 0)) await tryClick(fok);
      log('PIN typed inside frame (' + fn + ' inputs)');
      done = true; break;
    }
    if (!done) {
      const box = await dlg.boundingBox().catch(() => null);
      if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.55);
      await page.keyboard.type(String(C.tradePin), { delay: 80 });
      log('PIN typed by keyboard (no input found)');
    }
  }
  if (await dlg.isVisible().catch(() => false)) {
    const ok = dlg.locator('button:visible').filter({ hasText: HAS_TEXT }).filter({ hasNotText: NOT_CANCEL }).last();
    if (await ok.count().catch(() => 0)) await tryClick(ok);
    await sleep(800);
  }
  orderWatchUntil = Date.now() + 15000; // the real order request is sent after the password is accepted
  const still = await dlg.isVisible().catch(() => false);
  log(still ? 'PIN dialog still open after typing' : 'PIN accepted (dialog closed)', still ? 'warn' : 'info');
  if (!still) pinJustAccepted = true;
  await pushShot('after PIN').catch(() => {});
  return true;
}

let confirmClicked = false; // البوت ضغط "تأكيد" على أمر الشراء الحالي
let lastBuyInfo = null;
async function confirmOrder() {
  await sleep(450);
  await enterPinIfAsked();
  // نسجل أي نافذة ظهرت بعد "إرسال الأمر" (نصها وزراريرها) ونضغط زرار التأكيد جواها
  const info = await page.evaluate(() => {
    const vis = (e) => e && e.getClientRects().length;
    const out = [];
    const dl = [...document.querySelectorAll('.n-modal, .n-dialog, [role=dialog], .n-popconfirm, .n-popover')].filter(vis);
    for (const d of dl) {
      if (d.querySelector('input') && /إرسال الأمر/.test(d.innerText) && /الكمية/.test(d.innerText)) continue; // التذكرة نفسها
      const btns = [...d.querySelectorAll('button')].filter(vis);
      const re = /^\s*(تأكيد|موافق|إرسال|تأكيد الأمر|تأكيد الطلب|تأكيد الشراء|تأكيد البيع|متابعة|نعم|Confirm|Submit|OK|Yes)\s*$/i;
      const hit = btns.find((b) => re.test(b.innerText));
      out.push({ text: d.innerText.replace(/\s+/g, ' ').slice(0, 160), btns: btns.map((b) => b.innerText.trim()), clicked: hit ? hit.innerText.trim() : null });
      if (hit) hit.click();
    }
    return out;
  }).catch(() => []);
  if (info.some((x) => x.clicked)) confirmClicked = true;
  if (info.length) log('🪟 بعد الإرسال: ' + info.map((x) => `"${x.text}" [${x.btns.join(' | ')}]${x.clicked ? ' ← ضغطت ' + x.clicked : ''}`).join(' ¦ ').slice(0, 500));
  await sleep(600);
  if (await page.locator('input[type=password]:visible').count()) { await pushShot('رمز التداول مرفوض'); throw new Error('سهم لسه طالبة رمز التداول — اتأكد إن الرمز المحفوظ في الإعدادات صح'); }
}

// ---------- الجلسة: عادية / ما قبل الافتتاح / بعد الإغلاق ----------
// البوت بيعرف الجلسة من ساعة نيويورك. أول مرة بيدوّر في التذكرة على اختيار "تداول ممتد" (مربع اختيار أو قايمة)
// ويحفظ مكانه — بعد كده بيختاره على طول من غير تدوير
const EXT_RE = /ممتد|خارج (أوقات|ساعات)|قبل (الافتتاح|السوق|التداول)|بعد (الإغلاق|السوق|التداول)|Extended|Pre[- ]?market|After[- ]?hours|Outside/i;
const PRE_RE = /قبل (الافتتاح|السوق|التداول)|Pre[- ]?market/i;
const POST_RE = /بعد (الإغلاق|السوق|التداول)|After[- ]?hours/i;
const REG_RE = /عادي|العادية|الرسمية|نظامي|Regular|Normal|Core/i;
let extCtl = null; // null = لسه ما دوّرناش | {kind:'none'} | {kind:'check'} | {kind:'select', idx}
function usSession() {
  const ny = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const m = ny.getHours() * 60 + ny.getMinutes();
  if (m >= 4 * 60 && m < 9 * 60 + 30) return 'pre';
  if (m >= 9 * 60 + 30 && m < 16 * 60) return 'regular';
  if (m >= 16 * 60 && m < 20 * 60) return 'post';
  return 'closed';
}
async function findExtControl(panel) {
  const cb = panel.locator('.n-checkbox:visible, .n-switch:visible, label:visible').filter({ hasText: EXT_RE }).first();
  if (await cb.count()) return { kind: 'check' };
  const n = await panel.locator('.n-select:visible').count();
  for (let i = 2; i < n; i++) {
    const sel = panel.locator('.n-select:visible').nth(i);
    if (EXT_RE.test(await sel.innerText().catch(() => '')) || REG_RE.test(await sel.innerText().catch(() => ''))) return { kind: 'select', idx: i };
    await sel.click().catch(() => {}); await sleep(300);
    const texts = await page.evaluate(() => [...document.querySelectorAll('.n-base-select-option')].filter((e) => e.getClientRects().length).map((e) => e.innerText.trim())).catch(() => []);
    await page.keyboard.press('Escape').catch(() => {});
    if (texts.some((t) => EXT_RE.test(t))) { log(`🕓 لقيت اختيار الجلسة في القايمة ${i + 1}: ${texts.join(' ¦ ')}`); return { kind: 'select', idx: i, opts: texts }; }
  }
  return { kind: 'none' };
}
async function setTradingSession(panel) {
  if (C.market === 'SA') return 'السوق السعودي';
  const s = usSession();
  const label = { pre: 'ما قبل الافتتاح', regular: 'الجلسة الرسمية', post: 'بعد الإغلاق', closed: 'السوق مقفول' }[s];
  if (!extCtl) {
    extCtl = await findExtControl(panel);
    if (extCtl.kind === 'none') log('🕓 التذكرة مفيهاش اختيار تداول ممتد — سهم بيحدد الجلسة لوحده');
    else if (extCtl.kind === 'check') log('🕓 لقيت مربع "تداول ممتد" في التذكرة');
  }
  const extended = s === 'pre' || s === 'post';
  if (extCtl.kind === 'check') {
    const cb = panel.locator('.n-checkbox:visible, .n-switch:visible, label:visible').filter({ hasText: EXT_RE }).first();
    const on = await cb.evaluate((el) => /checked|active/.test(el.className) || !!el.querySelector('input:checked, [class*=checked], [class*=active]')).catch(() => false);
    if (on !== extended) await tryClick(cb);
  } else if (extCtl.kind === 'select') {
    const re = s === 'pre' ? (extCtl.opts && extCtl.opts.some((t) => PRE_RE.test(t)) ? PRE_RE : EXT_RE)
      : s === 'post' ? (extCtl.opts && extCtl.opts.some((t) => POST_RE.test(t)) ? POST_RE : EXT_RE) : REG_RE;
    await pickIn(panel, extCtl.idx, re);
  }
  return label + (extCtl.kind === 'none' ? '' : extended ? ' ✓ممتد' : '');
}

// ---------- بيع من المنصة (زرار "بيع" في محفظتي) ----------
// confirm=false: يملا التذكرة ويصوّرها من غير إرسال (معاينة) — confirm=true: يبعت الأمر فعلاً
const setOrder = (orderState, orderMsg) => Settings.updateOne({ key: 'sahm' }, { $set: { orderState, orderMsg, orderAt: new Date() }, $unset: { command: '' } }).catch(() => {});
async function sellOrder({ symbol, qty, price, confirm, market }) {
  symbol = String(symbol || '').toUpperCase(); qty = Math.floor(Number(qty)); price = Number(price);
  if (market) { const lv = await livePrice(symbol).catch(() => null); if (lv > 0) price = lv; }
  if (!symbol || !(qty > 0) || !(price > 0)) return setOrder('error', 'بيانات البيع ناقصة');
  if (apiOn()) {
    const lim = market ? round(price * 0.98) : price;
    if (!confirm) return setOrder('preview', `جاهز: بيع ${qty} ${symbol} ${market ? 'بسعر السوق (محدد ' + lim + ')' : 'بسعر ' + lim} — اضغط "تأكيد البيع"`);
    try {
      // 📌 لو فيه أوامر هدف مستنية على السهم ده → نلغيها الأول عشان الأسهم تبقى متاحة للبيع
      const pcol = mongoose.connection.collection('botpositions');
      for (const rp of await pcol.find({ symbol: String(symbol).toUpperCase(), restOn: true }).toArray()) await cancelRest(rp, pcol);
      const id = await apiCall((c) => c.place({ market: apiMkt(), portfolio: String(C.fundAccount || ''), symbol, qty, price: lim, side: '2', type: '3', ext: true }));
      log(`🔴 API: بيع يدوي ${qty} ${symbol} @ ${lim} — رقم الأمر ${id}`);
      for (const ms of [3000, 8000, 20000]) setTimeout(() => apiRefreshPortfolio().catch(() => {}), ms);
      return setOrder('sent', `✅ أمر البيع اتبعت لسهم: ${qty} ${symbol} @ ${lim} (رقم ${id})`);
    } catch (e) { return setOrder('error', 'سهم رفضت البيع: ' + e.message); }
  }
  await setOrder('working', `${confirm ? 'جاري إرسال' : 'جاري تجهيز معاينة'} بيع ${qty} ${symbol} @ ${price}...`);
  working = true;
  try {
    if (!(await ensureLoggedIn())) throw new Error('مش مسجل دخول في سهم');
    await dismissPopups();
    if (!(await ensureUSMarket())) throw new Error('صفحة سهم مش على السوق المختار');
    if (!page.url().startsWith(URL_PORTFOLIO)) { await page.goto(URL_PORTFOLIO, { waitUntil: 'domcontentloaded' }); await sleep(4000); }
    // 1) نفس تذكرة التداول اللي الشراء والبيع التلقائي بيستخدموها (زرار "بيع" في جدول الأسهم كان بيعلّق: Timeout)
    await closeDialogs().catch(() => {});
    const sp = await freshTicketWithSymbol(symbol);
    if (!sp) throw new Error('تذكرة البيع ما فتحتش');
    await sleep(500);
    await pickIn(sp, 0, lastFund ? new RegExp(lastFund) : /الهامش|الرئيسية/).catch(() => {});
    await setSide(sp, 'بيع');
    // بسعر السوق: أمر "السوق" في الجلسة الرسمية — وبرّاها محدد تحت آخر سعر بـ 2% (بيتنفذ فوراً)
    const mkt = false;
    if (market) { await setTradingSession(sp).catch(() => {}); price = round(price * 0.98); }
    await pickIn(sp, 1, /المحدد/).catch(() => {});
    await (await priceField(sp)).fill(String(price));
    const how = market ? `بسعر السوق (محدد ${price} تحت آخر سعر)` : 'بسعر ' + price;
    await (await qtyField(sp)).fill(String(qty));
    await sleep(800);
    const ticket = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
    const sideOk = /بيع/.test(ticket);
    await pushShot(`معاينة بيع ${qty} ${symbol} ${how}`);
    if (!confirm) {
      await page.keyboard.press('Escape').catch(() => {});
      return setOrder('preview', `📸 المعاينة جاهزة: بيع ${qty} ${symbol} ${how} — شوف الصورة، ولو كله صح اضغط "تأكيد البيع"`);
    }
    if (!sideOk) throw new Error('مش متأكد إن التذكرة على "بيع" — اتلغى');
    // 4) إرسال + تأكيد (نفس مسار البيع التلقائي: زرار الإرسال الحقيقي + كلمة مرور التداول + فحص رد سهم)
    orderWatchUntil = Date.now() + 40000; lastOrderReply = ''; lastEntrustReply = ''; pinJustAccepted = false;
    await submitOrder(sp, 'بيع');
    await confirmOrder();
    if (pinJustAccepted) {
      pinJustAccepted = false;
      await sleep(600);
      orderWatchUntil = Date.now() + 20000; lastOrderReply = ''; lastEntrustReply = '';
      await submitOrder((await ticketPanel()) || sp, 'بيع').catch((e) => { if (!/Submit button not found/.test(e.message)) throw e; log('ℹ️ بعد رمز التداول التذكرة اتقفلت — الأمر غالباً اتبعت بالفعل، بكمّل والتأكيد من المحفظة', 'warn'); });
      await confirmOrder();
    }
    await retryIfTradeTimeout(sp, 'بيع');
    if (!(await verifySent(symbol))) throw new Error('ضغطت إرسال البيع بس مفيش طلب وصل لسهم' + (lastTicketWhy ? ' — سهم بتقول: ' + lastTicketWhy : ''));
    const rej = orderRejection(lastEntrustReply || lastOrderReply);
    if (rej) throw new Error('سهم رفضت الأمر: ' + rej);
    await pushShot(`بعد إرسال بيع ${qty} ${symbol}`);
    tg(`🔴 <b>أمر بيع من المنصة اتبعت لسهم</b>\n${symbol} | كمية ${qty} | ${how}\n` + (market ? '⏳ المفروض يتنفذ فوراً — اتأكد من محفظتك في سهم' : '(بيفضل معلق في سهم لحد ما السعر يوصله)'));
    setTimeout(() => { refreshPortfolio().catch(() => {}); }, 4000); // يحدّث أوامر اليوم عشان تظهر على الشارت
    if (mkt || market) setTimeout(() => { refreshPortfolio().catch(() => {}); }, 12000);
    pickIn(sp, 1, /المحدد/).catch(() => {});
    return setOrder('sent', `📨 اتبعت أمر بيع ${qty} ${symbol} ${how}` + (market ? ' — المفروض يتنفذ فوراً، اتأكد من المحفظة' : ' — معلق في سهم ويظهر على الشارت'));
  } catch (e) {
    await pushShot('خطأ في البيع');
    await page.keyboard.press('Escape').catch(() => {});
    log('بيع: ' + e.message, 'error');
    return setOrder('error', 'فشل: ' + e.message.split('\n')[0].slice(0, 140));
  } finally { working = false; }
}

// ---------- سجل الأوامر للتحليلات (collection: sahmorders) ----------
async function storeOrders(list, mk) {
  const col = mongoose.connection.collection('sahmorders');
  const pf = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' }, { projection: { [`${mk}.costs`]: 1 } });
  const costs = (pf && pf[mk] && pf[mk].costs) || {};
  for (const x of list) {
    const o = x.orderInfo || x;
    const id = String(o.entrustId || o.id || x.id || ''); if (!id) continue;
    const side = String(o.entrustBs || '') === '1' ? 'BUY' : String(o.entrustBs || '') === '2' ? 'SELL' : String(o.entrustBs || '');
    const qty = Number(o.entrustQty || o.entrustAmount || 0), filled = Number(o.businessAmount || o.filledQty || 0);
    const avg = Number(o.businessPrice || 0), fee = Number(o.totalFee || 0);
    const t = Number(o.originalEntrustTime || o.originalBusinessTime || o.updateTime || 0);
    const symbol = String(o.stockCode || '');
    const doc = { id, market: mk, fund: String(o.fundAccount || x.fundAccount || ''), symbol, side, qty, price: Number(o.entrustPrice || 0),
      filled, avg, fee, status: String(x.status || o.status || ''), statusDesc: x.statusDesc || o.statusDesc || '',
      time: t ? new Date(t) : null, tradeDate: String(o.tradeDate || ''), updatedAt: new Date() };
    const prev = await col.findOne({ id }, { projection: { cost: 1 } });
    // تكلفة البيع: بنثبّتها أول مرة نشوف الأمر (قبل ما متوسط التكلفة يتغير)
    if (side === 'SELL' && filled > 0 && avg > 0) {
      const cost = prev && prev.cost ? prev.cost : Number(costs[symbol.replace(/\./g, '_')]) || null;
      doc.cost = cost;
      doc.pl = cost ? (avg - cost) * filled - fee : null;
      doc.plPct = cost ? ((avg - cost) / cost) * 100 : null;
      doc.basis = cost ? cost * filled : null;
    }
    await col.updateOne({ id }, { $set: doc }, { upsert: true });
  }
}

// ===== تسجيل الدخول من المنصة (رقم الجوال + رمز التحقق) =====
const setLogin = (loginState, loginMsg) =>
  Settings.updateOne({ key: 'sahm' }, { $set: { loginState, loginMsg }, $unset: { command: '' } }).catch(() => {});

// نافذة الدخول في سهم بتفتح جوه iframe — فبندوّر في كل الإطارات
async function safeClick(l, what) {
  try { await l.click({ timeout: 6000 }); return; } catch (_) {}
  try { await l.click({ timeout: 4000, force: true }); log('ضغطة إجبارية: ' + what, 'warn'); return; } catch (_) {}
  try { await l.dispatchEvent('click'); log('ضغطة مباشرة: ' + what, 'warn'); return; } catch (e) {
    throw new Error('مش قادر أضغط ' + what + ' في صفحة سهم');
  }
}
async function inFrames(make, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    for (const f of page.frames()) {
      const l = make(f).first();
      if (await l.isVisible().catch(() => false)) return l;
    }
    await sleep(500);
  }
  return null;
}

async function openLoginModal() {
  await ensureBrowser();
  if (!page.url().startsWith(URL_PORTFOLIO)) {
    await page.goto(URL_PORTFOLIO, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    await sleep(1500);
  }
  if (await isLoggedIn()) return 'already';
  await dismissPopups();
  const findPhone = (t) => inFrames((f) => f.getByPlaceholder('رقم الهاتف'), t);
  let phoneIn = await findPhone(1500);
  if (!phoneIn) {
    // زرار التداول بيفتح نافذة الدخول لما تكون مش مسجل
    const btn = page.getByText(/التسجيل\s*\/\s*تسجيل الدخول/).locator('visible=true').first();
    const tb = page.locator('button.trade-button').locator('visible=true').first();
    if (await btn.count()) await safeClick(btn, 'زرار تسجيل الدخول');
    else if (await tb.count()) await safeClick(tb, 'زرار تسجيل الدخول');
    else throw new Error('صفحة سهم ما فتحتش زي المتوقع');
    phoneIn = await findPhone(20000);
    if (!phoneIn) throw new Error('خانة رقم الجوال ما ظهرتش');
  }
  return phoneIn;
}

async function loginFrame() {
  for (const f of page.frames()) if (await f.getByPlaceholder('رقم الهاتف').count().catch(() => 0)) return f;
  return null;
}
async function pickSaudiCode() {
  const f = await loginFrame(); if (!f) return;
  const phoneIn = f.getByPlaceholder('رقم الهاتف').first();
  // الحاوية اللي فيها خانة الرقم + زرار مفتاح الدولة
  const box = phoneIn.locator('xpath=ancestor::*[contains(normalize-space(.),"+") or .//img][1]');
  const boxText = (await box.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  const m = boxText.match(/\+\s?(\d{1,4})/);
  const cur = m ? '+' + m[1] : '?';
  if (cur === '+966') return log('مفتاح الدولة +966 ✔');
  // نضغط على المفتاح الظاهر (أي عنصر جوه الحاوية فيه +رقم)
  const trigger = box.getByText(/\+\s?\d{1,4}/).locator('visible=true').first();
  if (await trigger.count()) await trigger.click().catch(() => {});
  else await box.locator('xpath=./*[1]').click().catch(() => {});
  await sleep(1000);
  // خانة بحث في قائمة الدول (لو موجودة)
  const searchIn = f.locator('input:visible').filter({ hasNot: f.locator('[placeholder="رقم الهاتف"]') });
  for (let i = 0; i < await searchIn.count(); i++) {
    const ph = await searchIn.nth(i).getAttribute('placeholder').catch(() => '');
    if (ph !== 'رقم الهاتف') { await searchIn.nth(i).fill('966').catch(() => {}); await sleep(700); break; }
  }
  const opt = f.locator(':is(li,div,span,a,p):visible', { hasText: /(\+?\s?966)/ }).filter({ hasNotText: /\+358/ }).last();
  if (await opt.count()) await opt.click().catch(() => {});
  await sleep(700);
  const after = (await box.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  const now = (after.match(/\+\s?(\d{1,4})/) || [])[1];
  log(`مفتاح الدولة: كان ${cur} → بقى +${now || '?'}`, now === '966' ? 'info' : 'warn');
  if (now !== '966') {
    const html = (await box.evaluate((e) => e.outerHTML).catch(() => '')).replace(/\s+/g, ' ').slice(0, 900);
    log('🔍 حاوية الرقم: ' + boxText.slice(0, 100) + ' | HTML: ' + html, 'warn');
    const list = (await f.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    log('🔍 النافذة: ' + list, 'warn');
    await page.keyboard.press('Escape').catch(() => {});
    throw new Error('ما قدرتش أختار مفتاح السعودية +966');
  }
}

let smsBlockedUntil = 0;   // سهم قالت "الطلبات متكررة" → ما نطلبش رمز تاني لحد الوقت ده
async function startLogin(phone, method) {
  // ⚡ لو متصل أصلاً → "متصل" فوراً
  if (loggedIn && (await isLoggedIn())) { await Settings.updateOne({ key: 'sahm' }, { $set: { brokerLoggedIn: true } }); return setLogin('success', '✅ متصل بسهم'); }
  // ⚡ نجرّب الجلسة المحفوظة الأول (ثواني) قبل ما نطلب كود
  lastSession = null;
  const t = Date.now();
  const applied = await applySession().catch(() => false);
  if (applied) for (let i = 0; i < 16 && lastAssetAt < t; i++) await sleep(500);
  if (applied && (lastAssetAt >= t || (await page.getByText('تسجيل الخروج').count().catch(() => 0)))) {
    loggedIn = true; await Settings.updateOne({ key: 'sahm' }, { $set: { brokerLoggedIn: true } });
    return setLogin('success', '✅ متصل بسهم (من غير كود)');
  }
  if (!phone) return setLogin('error', 'رقم الجوال مش محفوظ — اكتبه في المنصة');
  if (Date.now() < smsBlockedUntil) {
    const mins = Math.ceil((smsBlockedUntil - Date.now()) / 60000);
    return setLogin('error', `⛔ سهم قافلة إرسال الرمز مؤقتاً (طلبات كتير) — استنى ${mins} دقيقة ودوس اتصال مرة واحدة بس`);
  }
  const phoneIn = await openLoginModal();
  if (phoneIn === 'already') { loggedIn = true; return setLogin('success', 'مسجل دخول بالفعل'); }
  // مفتاح الدولة: سهم بتختاره حسب مكان السيرفر (فنلندا +358) — لازم نخليه السعودية +966
  const prepared = (await phoneIn.inputValue().catch(() => '')) === String(phone);
  if (!prepared) { await pickSaudiCode(); await phoneIn.fill(phone); }
  const m = await inFrames((f) => f.getByText(method === 'whatsapp' ? 'واتساب' : 'الرسائل النصية', { exact: true }), 3000);
  if (m) await safeClick(m, 'اختيار ' + (method === 'whatsapp' ? 'واتساب' : 'الرسائل'));
  let send = await inFrames((f) => f.getByText('إرسال الرمز', { exact: true }), 5000);
  if (!send) send = await inFrames((f) => f.getByRole('button', { name: /إرسال|ارسال|رمز التحقق|متابعة|التالي|Send|Continue|Next/i }).filter({ hasNotText: /تسجيل الخروج/ }), 6000);
  if (!send) {
    // سهم ممكن تكون لسه واقفة على خانة الرمز من محاولة قبل كده
    const otpWait = await inFrames((f) => f.locator('input[autocomplete="one-time-code"], input[maxlength="6"], input[maxlength="1"]'), 2000);
    if (otpWait) { await setLogin('awaiting_otp', '📩 سهم مستنية الرمز اللي وصلك — اكتبه في المنصة'); return; }
    await pushShot('فشل الدخول: زرار إرسال الرمز مش ظاهر');
    throw new Error('زرار "إرسال الرمز" مش ظاهر — دوس 📸 صفحة سهم تشوف الشاشة');
  }
  // نسجّل ردود سيرفر سهم بعد الضغط عشان نعرف لو رفض الطلب
  const resp = [];
  const onResp = async (r) => {
    const t = r.request().resourceType();
    if (t !== 'xhr' && t !== 'fetch') return;
    if (/google|analytics|sentry|clarity|facebook/i.test(r.url())) return;
    let body = ''; try { body = (await r.text()).slice(0, 200); } catch (_) {}
    resp.push(`${r.status()} ${r.url().replace(/^https?:\/\//, '').slice(0, 70)} → ${body}`);
  };
  page.on('response', onResp);
  await setLogin('sending', '📨 بنطلب الرمز من سهم...');
  await safeClick(send, 'زرار إرسال الرمز');
  for (let i = 0; i < 30 && !resp.some((x) => x.includes('auth-code/send')); i++) await sleep(200);
  page.off('response', onResp);
  // ردّ سهم على طلب الكود: لو رفضت نعرض السبب في المنصة بدل "اتبعت"
  const sendR = resp.find((x) => x.includes('auth-code/send'));
  if (sendR && !/"code"\s*:\s*"10000000"/.test(sendR)) {
    const msg = (sendR.match(/"msg"\s*:\s*"([^"]*)"/) || [])[1] || 'سهم رفضت إرسال الرمز';
    log('🔍 ' + sendR, 'warn');
    if (/20320023|متكررة/.test(sendR)) {
      smsBlockedUntil = Date.now() + 60 * 60 * 1000;
      tg('⛔ سهم رفضت ترسل رمز الدخول: "الطلبات متكررة للغاية" — كل محاولة جديدة بتطوّل الحظر. استنى ساعة على الأقل ودوس اتصال مرة واحدة', 'warn');
      return setLogin('error', '⛔ سهم قافلة إرسال الرمز مؤقتاً (طلبات كتير) — ما تدوسش اتصال ولا تطلب من موقع سهم، استنى ساعة وجرّب مرة واحدة');
    }
    // سهم بترفض إرسال الكود للسيرفر، بس نافذة الدخول بتفضل مستنية كود —
    // فالكود اللي بتطلبه من موقع سهم في المتصفح بيشتغل هنا عادي
    return setLogin('awaiting_otp', 'افتح موقع سهم في المتصفح واطلب الرمز هناك، وبعدين اكتبه هنا واضغط تأكيد');
  }
  try {
    let raw = '';
    for (const f of page.frames()) {
      if (await f.getByPlaceholder('رقم الهاتف').count().catch(() => 0)) {
        raw = await f.locator('body').innerText().catch(() => ''); log(`🔍 إطار الدخول: ${f.url().slice(0, 80)}`, 'warn'); break;
      }
    }
    log(`🔍 نص النافذة: ${raw.replace(/\s+/g, ' ').slice(0, 400) || '(فاضي)'}`, 'warn');
    log(`🔍 ردود سهم (${resp.length}): ${resp.join(' || ').slice(0, 1200) || 'مفيش طلبات اتبعتت'}`, 'warn');
    await page.screenshot({ path: path.join(SHOTS, `${Date.now()}-after-send.png`) });
  } catch (_) {}
  await setLogin('awaiting_otp', `اتبعت رمز التحقق على ${method === 'whatsapp' ? 'واتساب' : 'رسالة SMS'} — اكتبه في المنصة`);
  tg('📩 سهم بعتت رمز التحقق — اكتبه في صفحة التداول الآلي في المنصة');
}

// تجهيز مسبق: نافذة الدخول مفتوحة والرقم ومفتاح +966 مكتوبين — "اتصال" بيدوس إرسال بس
let loginBusy = false, prepAt = 0;
async function prepLogin() {
  if (loggedIn || loginBusy || working || Date.now() - prepAt < 5 * 60 * 1000) return;
  prepAt = Date.now();
  const s = await Settings.findOne({ key: 'sahm' }, { projection: { sahmPhone: 1, sahmMethod: 1 } });
  if (!s || !s.sahmPhone) return;
  const phoneIn = await openLoginModal().catch(() => null);
  if (!phoneIn || phoneIn === 'already') return;
  await pickSaudiCode().catch(() => {});
  await phoneIn.fill(String(s.sahmPhone)).catch(() => {});
  const m = await inFrames((f) => f.getByText(s.sahmMethod === 'whatsapp' ? 'واتساب' : 'الرسائل النصية', { exact: true }), 2000);
  if (m) await m.click().catch(() => {});
  log('⚡ نافذة دخول سهم جاهزة — "اتصال" هيبعت الرمز على طول');
}

async function submitOtp(code) {
  const otpIn = await inFrames((f) => f.getByPlaceholder('رمز التحقق'), 5000);
  if (!otpIn) return setLogin('error', 'نافذة الدخول اتقفلت — اضغط "دخول سهم" تاني');
  await otpIn.fill(code);
  const sub = await inFrames((f) => f.getByRole('button', { name: /التسجيل\s*\/\s*تسجيل الدخول|تسجيل الدخول|تأكيد/ }), 5000)
    || await inFrames((f) => f.getByText(/التسجيل\s*\/\s*تسجيل الدخول/).last(), 3000);
  if (!sub) throw new Error('زرار تأكيد الدخول مش ظاهر');
  await safeClick(sub, 'زرار تأكيد الرمز');
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    if (await isLoggedIn()) {
      loggedIn = true;
      await Settings.updateOne({ key: 'sahm' }, { $set: { brokerLoggedIn: true } }).catch(() => {});
      await setLogin('success', '✅ متصل بسهم');
      tg('✅ تم تسجيل الدخول في سهم من المنصة');
      enqueue(async () => {
        await page.goto(URL_PORTFOLIO, { waitUntil: 'domcontentloaded' }).catch(() => {});
        await ensureUSMarket().catch(() => {});
        await saveSession().catch((e) => log('حفظ الجلسة: ' + e.message, 'warn'));
      }, 2 * 60 * 1000, 'بعد الدخول');
      return;
    }
    if (await page.locator('input[type=password]').locator('visible=true').count())
      return setLogin('error', 'سهم طالبة كلمة مرور — كمّلها في نافذة البوت على الجهاز');
  }
  const shot = path.join(SHOTS, `${Date.now()}-login-error.png`);
  await page.screenshot({ path: shot }).catch(() => {});
  setLogin('error', 'الرمز غلط أو انتهى — جرب "دخول سهم" تاني');
}

// ---------- نقل جلسة سهم من الكمبيوتر ----------
// سهم بترفض طلب الكود من السيرفر (reCAPTCHA) — فبندخل من الكمبيوتر
// وسكربت export-session.js بيرفع الجلسة، والبوت هنا بيستخدمها
let lastSession = null;
// حفظ الجلسة في قاعدة البيانات: لو البوت اتعمله ريستارت يرجع مسجل من غير كود
async function saveSession() {
  if (!ctx) return;
  let state; try { state = await ctx.storageState({ indexedDB: true }); } catch (_) { state = await ctx.storageState(); }
  const at = new Date();
  await mongoose.connection.collection('sahmsessions').updateOne({ key: 'sahm' }, { $set: { key: 'sahm', state, at, from: 'server' } }, { upsert: true });
  lastSession = String(at.getTime());
}
async function applySession() {
  const doc = await mongoose.connection.collection('sahmsessions').findOne({ key: 'sahm' });
  if (!doc || !doc.state) return false;
  const stamp = String(new Date(doc.at).getTime());
  if (stamp === lastSession) return false;
  if (doc.from === 'server' && loggedIn && lastSession) { lastSession = stamp; return false; } // دي نسختنا إحنا
  lastSession = stamp;
  await ensureBrowser();
  const st = doc.state;
  if (st.cookies && st.cookies.length) await ctx.addCookies(st.cookies);
  // localStorage لمواقع سهم بس — بنحطه قبل ما الصفحة تحمّل (من غير ما نفتح كل موقع لوحده)
  const ls = (st.origins || []).filter((o) => /sahmcapital\.com/.test(o.origin) && o.localStorage && o.localStorage.length)
    .map((o) => ({ origin: o.origin, items: o.localStorage }));
  if (ls.length) await ctx.addInitScript((data) => {
    const d = data.find((x) => x.origin === location.origin);
    if (d && !sessionStorage.getItem('__mm_ls')) { for (const { name, value } of d.items) localStorage.setItem(name, value); sessionStorage.setItem('__mm_ls', '1'); }
  }, ls);
  await page.goto(URL_PORTFOLIO, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  await sleep(2000);
  if (await isLoggedIn()) {
    loggedIn = true;
    await ensureUSMarket().catch(() => {});
    tg(doc.from === 'server' ? '✅ رجعت جلسة سهم المحفوظة — البوت مسجل دخول' : '✅ جلسة سهم اتنقلت من الكمبيوتر — البوت مسجل دخول على السيرفر');
    await setLogin('success', 'تم تسجيل الدخول (جلسة منقولة من الكمبيوتر)');
    return true;
  } else {
    log('⚠️ جلسة سهم المحفوظة انتهت — هنمسحها ونطلب رمز جديد', 'warn');
    await mongoose.connection.collection('sahmsessions').deleteOne({ key: 'sahm', at: doc.at }).catch(() => {});
    await setLogin('sending', '⏳ الجلسة القديمة انتهت — البوت بيطلب رمز جديد...');
  }
  return true;
}

// قطع الاتصال: تسجيل خروج من سهم + مسح الجلسة المحفوظة
async function logoutSahm() {
  await mongoose.connection.collection('sahmsessions').deleteMany({});
  try {
    await ensureBrowser();
    const out = page.getByText('تسجيل الخروج').first();
    if (await out.count()) { await out.click({ force: true }).catch(() => {}); await sleep(1500);
      const yes = page.getByRole('button', { name: /^\s*(تأكيد|نعم|تسجيل الخروج|حسناً)\s*$/ }).locator('visible=true').last();
      if (await yes.count()) await yes.click().catch(() => {}); }
    await page.evaluate(() => { try { localStorage.clear(); sessionStorage.clear(); } catch (_) {} }).catch(() => {});
    await ctx.clearCookies();
    await page.goto(URL_PORTFOLIO, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  } catch (e) { log('قطع الاتصال: ' + e.message, 'warn'); }
  loggedIn = false; lastSession = null;
  await Settings.updateOne({ key: 'sahm' }, { $set: { brokerLoggedIn: false, account: null } });
  tg('🔌 تم قطع الاتصال بسهم — البوت متوقف ومش هينفذ لحد ما تدخل تاني');
  await setLogin('idle', 'تم قطع الاتصال بسهم');
}

// تحديث البوت من GitHub (زرار في المنصة) — بيتأكد إن الملف سليم قبل ما يستبدله
async function selfUpdate() {
  const url = 'https://api.github.com/repos/accmahmoud636-wq/sigma-signals/contents/sahm-bot/bot.js?ref=main';
  await setLogin('sending', 'جاري تحميل آخر نسخة من البوت...');
  const code = await new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'sahm-bot', Accept: 'application/vnd.github.raw' } }, (r) => {
      if (r.statusCode !== 200) return reject(new Error('GitHub ' + r.statusCode));
      let d = ''; r.setEncoding('utf8'); r.on('data', (c) => (d += c)); r.on('end', () => resolve(d));
    }).on('error', reject);
  });
  const tmp = path.join(__dirname, 'bot.new.js');
  fs.writeFileSync(tmp, code);
  const chk = require('child_process').spawnSync(process.execPath, ['--check', tmp]);
  if (chk.status !== 0) { fs.unlinkSync(tmp); return setLogin('error', 'ملف البوت على GitHub فيه خطأ — التحديث اتلغى'); }
  if (code === fs.readFileSync(__filename, 'utf8')) { fs.unlinkSync(tmp); return setLogin(loggedIn ? 'success' : 'idle', 'البوت أصلاً على آخر نسخة'); }
  fs.renameSync(tmp, __filename);
  await setLogin('sending', 'اتحدّث — البوت بيعيد التشغيل (دقيقة)...');
  tg('⬆️ البوت اتحدّث من GitHub وبيعيد التشغيل');
  await sleep(1500);
  try { await ctx.close(); } catch (_) {}
  process.exit(0); // systemd بيشغّله تاني بالنسخة الجديدة
}

let lastCmd = null;
// ═══════════ Sahm Open API: المفاتيح وربط الجهاز (من غير ما تدخل على السيرفر) ═══════════
// المفتاح الخاص بيتعمل هنا على السيرفر وبيفضل في ملف عليه بس — عمره ما بيتبعت للمنصة ولا لـ GitHub
const API_KEY_FILE = path.join(__dirname, 'sahm_api_keys.json');
const API_HOST = 'quantapi.sahmcapital.com';
function apiKeys() { try { return JSON.parse(fs.readFileSync(API_KEY_FILE, 'utf8')); } catch (_) { return null; } }
const apiSet = (apiState, apiMsg, extra = {}) =>
  Settings.updateOne({ key: 'sahm' }, { $set: { apiState, apiMsg, ...extra } });
function deviceMac() {
  const nets = require('os').networkInterfaces();
  const names = Object.keys(nets).sort((a, b) => (b === 'eth0') - (a === 'eth0'));
  for (const n of names) {
    if (n === 'lo') continue;
    for (const a of nets[n] || []) {
      if (a.mac && a.mac !== '00:00:00:00:00:00' && !a.internal) return a.mac.replace(/:/g, '-').toLowerCase();
    }
  }
  return '';
}
function apiPost(pathName, data) {
  const body = new URLSearchParams(data).toString();
  return new Promise((resolve, reject) => {
    const req = https.request({ host: API_HOST, path: pathName, method: 'POST', timeout: 20000,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), 'Accept-Charset': 'utf-8' } },
      (res) => { let t = ''; res.on('data', (c) => t += c); res.on('end', () => { try { resolve(JSON.parse(t)); } catch (_) { reject(new Error('رد غير مفهوم من سهم: ' + t.slice(0, 150))); } }); });
    req.on('timeout', () => req.destroy(new Error('سهم ما ردتش (timeout)')));
    req.on('error', reject);
    req.write(body); req.end();
  });
}
// ═══════════ Sahm Open API — عميل TCP (من غير أي مكتبات خارجية) ═══════════
// البروتوكول حسب توثيق سهم: هيدر 151 بايت + PBRequest/PBResponse (Protobuf)
// أول رسالة (InitConnect) متشفرة RSA بمفتاح المنصة، والباقي AES-128-ECB بالمفتاح اللي بيرجع
const SahmApi = (() => {
  const crypto = require('crypto');
  const net = require('net');

  // ─── Protobuf مصغّر (بنستخدم strings/varint/bytes بس) ───
  const varint = (n) => { n = BigInt(n); const out = []; do { let b = Number(n & 0x7fn); n >>= 7n; if (n) b |= 0x80; out.push(b); } while (n); return Buffer.from(out); };
  const key = (no, wt) => varint((no << 3) | wt);
  function pbEncode(fields) {              // fields: [[no, 'str'|'int'|'bytes'|'bool', value], ...]
    const parts = [];
    for (const [no, t, v] of fields) {
      if (v === undefined || v === null || v === '') continue;
      if (t === 'int' || t === 'bool') { parts.push(key(no, 0), varint(t === 'bool' ? (v ? 1 : 0) : v)); }
      else { const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8'); parts.push(key(no, 2), varint(b.length), b); }
    }
    return Buffer.concat(parts);
  }
  function pbDecode(buf) {                 // → { fieldNo: [values...] } (varint → BigInt، length → Buffer)
    const out = {}; let i = 0;
    const rv = () => { let r = 0n, s = 0n, b; do { b = buf[i++]; r |= BigInt(b & 0x7f) << s; s += 7n; } while (b & 0x80); return r; };
    while (i < buf.length) {
      const k = Number(rv()), no = k >> 3, wt = k & 7; let v;
      if (wt === 0) v = rv();
      else if (wt === 2) { const len = Number(rv()); v = buf.subarray(i, i + len); i += len; }
      else if (wt === 1) { v = buf.subarray(i, i + 8); i += 8; }
      else if (wt === 5) { v = buf.subarray(i, i + 4); i += 4; }
      else throw new Error('protobuf wire type ' + wt);
      (out[no] = out[no] || []).push(v);
    }
    return out;
  }
  const str = (d, no) => (d[no] && d[no][0] !== undefined ? Buffer.from(d[no][0]).toString('utf8') : '');
  const num = (d, no) => (d[no] && typeof d[no][0] === 'bigint' ? Number(BigInt.asIntN(64, d[no][0])) : 0);
  const any = (typeName, body) => pbEncode([[1, 'str', 'type.googleapis.com/' + typeName], [2, 'bytes', body]]);
  const strMsg = (d, names) => { const o = {}; names.forEach((n, i) => { if (n) o[n] = str(d, i + 1); }); return o; };

  // ─── Snappy (فك الضغط بس — لو السيرفر ضغط الرد) ───
  function snappyUncompress(src) {
    let i = 0, len = 0, shift = 0, b;
    do { b = src[i++]; len |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
    const out = Buffer.alloc(len); let o = 0;
    while (i < src.length) {
      const tag = src[i++], t = tag & 3;
      if (t === 0) {
        let l = tag >> 2;
        if (l >= 60) { const n = l - 59; l = 0; for (let k = 0; k < n; k++) l |= src[i++] << (8 * k); }
        l += 1; src.copy(out, o, i, i + l); i += l; o += l;
      } else {
        let l, off;
        if (t === 1) { l = ((tag >> 2) & 7) + 4; off = ((tag >> 5) << 8) | src[i++]; }
        else if (t === 2) { l = (tag >> 2) + 1; off = src.readUInt16LE(i); i += 2; }
        else { l = (tag >> 2) + 1; off = src.readUInt32LE(i); i += 4; }
        for (let k = 0; k < l; k++, o++) out[o] = out[o - off];
      }
    }
    return out;
  }

  // ─── RSA / AES ───
  const pubPem = (b64) => '-----BEGIN PUBLIC KEY-----\n' + b64.match(/.{1,64}/g).join('\n') + '\n-----END PUBLIC KEY-----\n';
  function rsaEnc(buf, pem) { const out = []; for (let i = 0; i < buf.length; i += 100) out.push(crypto.publicEncrypt({ key: pem, padding: crypto.constants.RSA_PKCS1_PADDING }, buf.subarray(i, i + 100))); return Buffer.concat(out); }
  function rsaDec(buf, priv) {
    const out = [];
    for (let i = 0; i < buf.length; i += 128) {
      const raw = crypto.privateDecrypt({ key: priv, padding: crypto.constants.RSA_NO_PADDING }, buf.subarray(i, i + 128));
      if (raw[0] !== 0 || raw[1] !== 2) throw new Error('RSA decrypt failed');
      out.push(raw.subarray(raw.indexOf(0, 2) + 1));
    }
    return Buffer.concat(out);
  }
  const aesEnc = (k, b) => { const c = crypto.createCipheriv('aes-128-ecb', k, null); return Buffer.concat([c.update(b), c.final()]); };
  const aesDec = (k, b) => { const c = crypto.createDecipheriv('aes-128-ecb', k, null); return Buffer.concat([c.update(b), c.final()]); };
  const sign = (b, priv) => crypto.sign('sha1', b, priv);

  const HDR = 151;
  const MSG = { HEART: 0, REQ: 1, RESP: 2, NOTIFY: 3 };
  const T = { Init: 300000, KeepLogin: 300001, Portfolio: 300002, Unlock: 300003, Fund: 300004, Position: 300005,
              MaxBuy: 300006, Place: 300007, Modify: 300008, Cancel: 300009, Today: 300011, Detail: 300014 };

  function header(msgType, serial, body, sig) {
    const h = Buffer.alloc(HDR);
    h.write('HS', 0, 'ascii'); h.writeInt16LE(msgType, 2); h.writeUInt8(0, 4); h.writeUInt8(0, 5);
    h.writeUInt32LE(serial >>> 0, 6); h.writeUInt32LE(body.length, 10);
    (sig || Buffer.alloc(128)).copy(h, 14, 0, 128); h.writeUInt8(0, 142); h.writeBigUInt64LE(1n, 143);
    return Buffer.concat([h, body]);
  }

  class Client {
    constructor(o) { Object.assign(this, o); this.serial = 0; this.pending = new Map(); this.buf = Buffer.alloc(0); this.aes = null; this.alive = false; }
    log(m, l) { if (this.onLog) this.onLog(m, l); }
    connect(host, port) {
      return new Promise((res, rej) => {
        const s = net.createConnection({ host, port, timeout: 20000 }, () => { s.setTimeout(0); this.alive = true; res(); });
        s.on('timeout', () => s.destroy(new Error('اتصال سهم TCP: timeout')));
        s.on('error', (e) => { this.alive = false; rej(e); this._failAll(e); });
        s.on('close', () => { this.alive = false; this._failAll(new Error('اتصال سهم اتقفل')); if (this.onClose) this.onClose(); });
        s.on('data', (d) => this._onData(d));
        this.sock = s;
      });
    }
    close() { clearInterval(this.hbT); clearInterval(this.klT); try { this.sock && this.sock.destroy(); } catch (_) {} this.alive = false; }
    _failAll(e) { for (const [, p] of this.pending) p.rej(e); this.pending.clear(); }
    _onData(d) {
      this.buf = Buffer.concat([this.buf, d]);
      while (this.buf.length >= HDR) {
        const len = this.buf.readUInt32LE(10);
        if (this.buf.length < HDR + len) return;
        const h = this.buf.subarray(0, HDR), body = this.buf.subarray(HDR, HDR + len);
        this.buf = this.buf.subarray(HDR + len);
        try { this._onPacket(h, body); } catch (e) { this.log('Sahm API رد مش مفهوم: ' + e.message, 'warn'); }
      }
    }
    _onPacket(h, body) {
      const msgType = h.readInt16LE(2), serial = h.readUInt32LE(6), comp = h.readUInt8(142);
      if (msgType === MSG.HEART) return;
      let plain = serial === 0 ? rsaDec(body, this.privateKey) : aesDec(this.aes, body);
      if (comp > 0) plain = snappyUncompress(plain);
      const d = pbDecode(plain);
      if (msgType === MSG.NOTIFY) {
        const p = d[4] ? pbDecode(d[4][0]) : {};
        if (this.onNotify) this.onNotify({ type: num(d, 1), payload: p[2] ? pbDecode(p[2][0]) : {} });
        return;
      }
      const reqId = str(d, 2), code = num(d, 3), msg = str(d, 4);
      const anyD = d[5] ? pbDecode(d[5][0]) : {};
      const payload = anyD[2] ? pbDecode(anyD[2][0]) : {};
      const p = this.pending.get(reqId);
      if (p) { this.pending.delete(reqId); clearTimeout(p.t); p.res({ code, msg, payload }); }
    }
    _send(reqType, payloadType, payloadBody, msgType = MSG.REQ, timeoutMs = 15000) {
      const requestId = crypto.randomUUID();
      const reqBody = pbEncode([[1, 'int', reqType], [2, 'str', requestId], [3, 'int', Date.now()],
        [4, 'bytes', payloadType ? any(payloadType, payloadBody) : null], [5, 'str', this.token]]);
      const serial = reqType === T.Init ? 0 : ++this.serial;
      const sig = sign(reqBody, this.privateKey);
      let body = reqBody;
      if (msgType !== MSG.HEART) body = reqType === T.Init ? rsaEnc(reqBody, pubPem(this.platformPub)) : aesEnc(this.aes, reqBody);
      const pkt = header(msgType, msgType === MSG.HEART ? 0 : serial, body, sig);
      if (msgType === MSG.HEART) { this.sock.write(pkt); return Promise.resolve(null); }
      return new Promise((res, rej) => {
        const t = setTimeout(() => { this.pending.delete(requestId); rej(new Error('سهم ما ردتش في الوقت')); }, timeoutMs);
        this.pending.set(requestId, { res, rej, t });
        this.sock.write(pkt);
      });
    }
    async start(host, port) {
      await this.connect(host, port);
      const r = await this._send(T.Init, 'InitConnectReq', pbEncode([[1, 'str', this.deviceNo]]));
      if (r.code !== 0) throw new Error('InitConnect: ' + (r.msg || r.code));
      this.aes = Buffer.from(str(r.payload, 1), 'base64');
      const hbSec = num(r.payload, 2) || 30;
      const pwd = rsaEnc(Buffer.from(String(this.tradePin), 'utf8'), pubPem(this.platformPub)).toString('base64');
      const u = await this._send(T.Unlock, 'UnLockTradeRequest', pbEncode([[1, 'str', pwd], [2, 'str', '1']]));
      if (u.code !== 0 || !num(u.payload, 1)) throw new Error('فتح التداول (رمز التداول): ' + (u.msg || u.code));
      this.hbT = setInterval(() => { try { this._send(0, 'HeartBeat', Buffer.alloc(0), MSG.HEART); } catch (_) {} }, Math.min(hbSec, 30) * 1000);
      this.klT = setInterval(() => { this._send(T.KeepLogin, null, null).catch(() => {}); }, 60 * 1000);
      return true;
    }
    async fund(market, portfolio) {
      const r = await this._send(T.Fund, 'QueryFundInfoRequest', pbEncode([[1, 'str', market], [2, 'str', portfolio]]));
      if (r.code !== 0) throw new Error('الرصيد: ' + (r.msg || r.code));
      return strMsg(r.payload, ['portfolio', 'cashWithdrawable', 'cashAvailable', 'cash', 'amtFrozenTrading']);
    }
    // أقصى كمية تتشري — سهم نفسها بتحسبها (فيها العمولة والمحجوز)
    async maxBuy(market, portfolio, symbol, price) {
      const r = await this._send(T.MaxBuy, 'QueryMaxBuyingPowerRequest', pbEncode([[1, 'str', market], [2, 'str', portfolio], [3, 'str', '3'], [4, 'str', String(price)], [5, 'str', symbol]]));
      if (r.code !== 0) throw new Error('أقصى كمية: ' + (r.msg || r.code));
      return strMsg(r.payload, ['positionQty', 'positionStatus', 'longSellQty', 'longBuyQty', 'longBuyBycashQty', 'longBuyMaxQty', 'cashAvailable', 'longBuyingpower']);
    }
    async positions(market, portfolio) {
      const r = await this._send(T.Position, 'QueryPositionListRequest', pbEncode([[1, 'str', market], [2, 'str', portfolio]]));
      if (r.code !== 0) throw new Error('المراكز: ' + (r.msg || r.code));
      return (r.payload[1] || []).map((b) => strMsg(pbDecode(b), ['stockCode', 'stockName', 'securityType', 'positionStatus', 'positionQty', 'enableQty', 'averageCost', 'dilutedCost']));
    }
    async place(o) {   // o: {market, portfolio, symbol, qty, price, side:'1'|'2', type:'3'|'5', ext:true}
      const r = await this._send(T.Place, 'PlaceOrderRequest', pbEncode([[1, 'str', o.market], [2, 'str', o.portfolio], [3, 'str', o.symbol],
        [4, 'str', o.price != null ? String(o.price) : ''], [5, 'str', String(o.qty)], [6, 'str', o.side], [7, 'str', o.type || '3'],
        [10, 'str', o.ext === false ? '0' : '1']]));
      if (r.code !== 0) throw new Error(r.msg || ('كود ' + r.code));
      return str(r.payload, 1);
    }
    async cancel(market, portfolio, orderId) {
      const r = await this._send(T.Cancel, 'CancelOrderRequest', pbEncode([[1, 'str', market], [2, 'str', portfolio], [3, 'str', orderId]]));
      if (r.code !== 0) throw new Error(r.msg || ('كود ' + r.code));
      return !!num(r.payload, 1);
    }
    async todayOrders(market, portfolio) {
      const r = await this._send(T.Today, 'QueryTodayOrderListRequest', pbEncode([[1, 'str', market], [2, 'str', portfolio], [4, 'str', '100']]));
      if (r.code !== 0) throw new Error('أوامر اليوم: ' + (r.msg || r.code));
      const n = ['orderId', 'marketType', 'stockCode', 'orderQty', 'orderSide', 'orderPrice', 'orderType', 'entrustTime', 'validity', 'expiryDate',
        'displaySize', 'executedAmount', 'executedPrice', 'cancelable', 'updateable', 'executedQty', 'outstandingQty', 'securityType', 'sessionType',
        'orderStatus', 'statusDesc', 'stockNameEn', 'stockNameAr', '', '', '', 'portfolio'];
      return (r.payload[1] || []).map((b) => {
        const d = pbDecode(b), o = strMsg(d, n);
        o.fee = (d[26] || []).reduce((a, fb) => a + (Number(str(pbDecode(fb), 3)) || 0), 0);
        return o;
      });
    }
    async detail(market, orderId) {
      const r = await this._send(T.Detail, 'QueryOrderDetailRequest', pbEncode([[1, 'str', market], [2, 'str', orderId]]));
      if (r.code !== 0) throw new Error(r.msg || ('كود ' + r.code));
      const n = ['orderId', 'marketType', 'stockCode', 'orderQty', 'orderSide', 'orderPrice', 'orderType', 'entrustTime', 'validity', 'expiryDate',
        'displaySize', 'executedAmount', 'executedPrice', 'cancelable', 'updateable', 'executedQty', 'outstandingQty', 'securityType', 'sessionType',
        'orderStatus', 'statusDesc', '', '', '', '', 'portfolio', 'rejectDesc'];
      return strMsg(r.payload, n);
    }
  }
  return { Client, pbEncode, pbDecode, snappyUncompress, rsaEnc, rsaDec, aesEnc, aesDec, header, T, MSG };
})();

// جلسة التداول بالـ API: دخول → عنوان سيرفر التداول → اتصال TCP → فتح التداول برمز التداول
let apiClient = null;
let apiOpening = null;          // طلب فتح جلسة شغال → أي حد تاني يستناه بدل ما يفتح جلسة تانية
let apiCoolUntil = 0;           // سهم قالت "عدد الجلسات وصل للحد" → نستنى شوية قبل ما نحاول تاني
async function apiTradeSession() {
  if (apiOpening) return apiOpening;
  apiOpening = apiOpenSession().finally(() => { apiOpening = null; });
  return apiOpening;
}
async function apiOpenSession() {
  // الجلسة بتنتهي عند سهم بعد فترة حتى لو الاتصال شغال → نجدد الدخول كل 6 ساعات احتياطي
  if (apiClient && apiClient.alive && apiClient.aes && Date.now() - (apiTokenAt || 0) > 6 * 3600000) { log('🔄 Sahm API: تجديد الدخول (عدّت 6 ساعات)'); apiClient.close(); apiClient = null; }
  if (apiClient && apiClient.alive && apiClient.aes) return apiClient;
  if (Date.now() < apiCoolUntil) throw new Error('سهم: عدد الجلسات وصل للحد — مستني ' + Math.ceil((apiCoolUntil - Date.now()) / 1000) + ' ثانية قبل ما يفتح جلسة جديدة');
  const k = apiKeys(); if (!k) throw new Error('مفتاح الـ API مش موجود');
  if (!C.tradePin) throw new Error('رمز التداول مش محفوظ في المنصة');
  const token = await apiLogin();
  const srv = await apiPost('/hs/config/queryServer', { token });
  const hp = srv && srv.data && srv.data.tradeServer;
  if (!hp) throw new Error('سهم ما رجّعتش عنوان سيرفر التداول: ' + JSON.stringify(srv).slice(0, 150));
  const [host, port] = String(hp).split(':');
  const c = new SahmApi.Client({ token, privateKey: k.privateKey, platformPub: SAHM_PLATFORM_PUB, deviceNo: k.deviceNo || deviceMac(),
    tradePin: C.tradePin, onLog: (m, l) => log(m, l), onClose: () => { if (apiClient === c) apiClient = null; } });
  try { await c.start(host, Number(port)); }
  catch (e) {
    c.close();                                   // ⚠️ الاتصال اللي فشل لازم يتقفل — وإلا الجلسة بتفضل مفتوحة عند سهم
    if (/超过最大限制|最大限制|会话数/.test(e.message)) {
      apiCoolUntil = Date.now() + 90000;         // نستنى دقيقة ونص لحد ما سهم تقفل الجلسات القديمة
      log('⏳ Sahm API: عدد الجلسات وصل للحد — هستنى 90 ثانية', 'warn');
    }
    throw e;
  }
  apiClient = c;
  log('🔓 Sahm API: اتصال التداول مفتوح (' + host + ')');
  return c;
}

// ═══════════ التنفيذ بالـ API (بدل المتصفح) ═══════════
// شغال تلقائي أول ما باسورد دخول الـ API يتحفظ على السيرفر
function apiOn() { const k = apiKeys(); return !!(k && k.loginPwd); }
const apiMkt = () => (C.market === 'SA' ? 'S' : 'P');
let apiAcc = null, apiPfBusy = false;
async function apiCall(fn) {          // لو الاتصال وقع: نفتحه تاني ونعيد مرة واحدة
  try { return await fn(await apiTradeSession()); }
  catch (e) {
    // 登录超时 = "انتهت جلسة الدخول" (سهم بترجعها بالصيني) — لازم دخول جديد
    // عدد الجلسات وصل للحد → ما نعيدش على طول (كل إعادة بتفتح جلسة كمان)
    if (/超过最大限制|最大限制|会话数|عدد الجلسات/.test(e.message)) throw e;
    if (!/اتقفل|timeout|الوقت|ECONN|EPIPE|1012|1013|1014|112|login|token|session|登录|超时|过期|会话|重新/i.test(e.message)) throw e;
    log('🔄 Sahm API: إعادة فتح الاتصال (' + e.message + ')', 'warn');
    if (apiClient) { apiClient.close(); apiClient = null; }
    return fn(await apiTradeSession());
  }
}
let apiPfWarned = false;
// ⏱️ أمر شراء ما اتنفذش في خلال 5 دقايق → يتلغى، عشان الكاش ما يفضلش محجوز وسهم تقدر تشتري إشارات جديدة
const staleCancelled = new Set();
// حالة أمر في سهم "خلصت"؟ (اتنفذ كله / اتلغى / اترفض / انتهى) — "غير منفذ" و"Not filled" و"Partially filled" = لسه شغال
function orderDone(desc) {
  const d = String(desc || '');
  if (/غير|جزئ|un-?fill|not\s*fill|partial|pending|queue|new|open|working|قيد|معلق/i.test(d)) return false;
  return /cancel|reject|fill|expire|fail|مبطل|ملغ|مرفوض|منفذ|منته/i.test(d);
}
async function cancelStaleBuys(raw, m, pf) {
  const lim = (Number(C.cancelMin) || 5) * 60000;
  for (const o of raw) {
    if (String(o.orderSide) !== '1' || !(Number(o.outstandingQty) > 0) || /^(0|false|n|no)$/i.test(String(o.cancelable)) || staleCancelled.has(o.orderId)) continue;
    // الأوامر اللي خلصت (مبطل / مرفوض / منفذ / منتهي) سهم بتسيب فيها "الكمية المتبقية" — ما تتلغيش
    if (orderDone(o.statusDesc)) { staleCancelled.add(o.orderId); continue; }
    const t = /^\d{12,}$/.test(o.entrustTime) ? Number(o.entrustTime) : Date.parse(String(o.entrustTime).replace(' ', 'T') + (/[zZ+]/.test(o.entrustTime) ? '' : '+03:00'));
    if (!isFinite(t) || Date.now() - t < lim) continue;
    staleCancelled.add(o.orderId);
    try {
      await apiCall((c) => c.cancel(m, pf, o.orderId));
      log(`⏱️ لغيت أمر شراء ${o.stockCode} (${o.outstandingQty} سهم @ ${o.orderPrice}) — ما اتنفذش في ${Math.round(lim / 60000)} دقايق`, 'warn');
      tg(`⏱️ <b>اتلغى أمر شراء ${o.stockCode}</b> — ما اتنفذش في ${Math.round(lim / 60000)} دقايق، والكاش رجع متاح`);
    } catch (e) {
      // "Current status cannot be cancelled" = الأمر اتنفذ/اترفض/اتلغى خلاص — ما نحاولش تاني
      if (/cannot be cancel|不能撤|无法撤|status/i.test(e.message)) { log(`⏱️ أمر ${o.stockCode} (${o.orderId}) مش قابل للإلغاء (${o.statusDesc || o.orderStatus || 'حالته اتغيرت'}) — سيبته`); continue; }
      staleCancelled.delete(o.orderId); throw e;
    }
  }
}
async function apiRefreshPortfolio() {
  if (!apiOn() || apiPfBusy) return;
  const pf = String(C.fundAccount || ''); if (!pf) return;
  apiPfBusy = true;
  try {
    const mk = C.market === 'SA' ? 'SA' : 'US', m = apiMkt();
    const f = await apiCall((c) => c.fund(m, pf));
    const pos = await apiCall((c) => c.positions(m, pf));
    const holdsList = await Promise.all(pos.filter((p) => Number(p.positionQty) > 0).map(async (p) => ({
      stockCode: p.stockCode, stockName: p.stockName, currentAmount: Number(p.positionQty), enableAmount: Number(p.enableQty),
      costPrice: Number(p.averageCost), lastPrice: (await livePrice(p.stockCode).catch(() => null)) || Number(p.averageCost) })));
    for (const h of holdsList) { h.marketValue = Math.round(h.currentAmount * (h.lastPrice || 0) * 100) / 100; h.income = Math.round((h.lastPrice - h.costPrice) * h.currentAmount * 100) / 100; }
    const mv = holdsList.reduce((a, h) => a + h.marketValue, 0);
    const cashBook = Number(f.cash || 0), cashAv = Number(f.cashAvailable || 0);
    // أوامر اليوم من الـ API (بنفس أسماء الحقول القديمة عشان صفحة المحفظة والتحليلات تفضل شغالة)
    let orders = null;
    try {
      const raw = await apiCall((c) => c.todayOrders(m, pf));
      const tms = (t) => { if (!t) return 0; if (/^\d{12,}$/.test(t)) return Number(t); const d = Date.parse(String(t).replace(' ', 'T') + (/[zZ+]/.test(t) ? '' : '+03:00')); return isFinite(d) ? d : 0; };
      orders = raw.map((o) => ({ entrustId: o.orderId, id: o.orderId, stockCode: o.stockCode, stockName: o.stockNameEn, entrustBs: o.orderSide, entrustQty: Number(o.orderQty) || 0,
        entrustPrice: Number(o.orderPrice) || 0, businessAmount: Number(o.executedQty) || 0, businessPrice: Number(o.executedPrice) || 0, totalFee: Math.round(o.fee * 100) / 100,
        originalEntrustTime: tms(o.entrustTime), status: o.orderStatus, statusDesc: o.statusDesc, fundAccount: pf, sessionType: o.sessionType }));
      storeOrders(orders, mk).catch(() => {});
      cancelStaleBuys(raw, m, pf).catch((e) => log('cancelStaleBuys: ' + e.message, 'warn'));
    } catch (e) { if (!apiPfWarned) { apiPfWarned = true; log('أوامر اليوم من الـ API: ' + e.message, 'warn'); setTimeout(() => { apiPfWarned = false; }, 10 * 60000); } }
    const set = { [`${mk}.queryHoldsList`]: { holdsList }, [`${mk}.at`]: new Date(), [`${mk}.fund`]: pf,
      // ملخص الحساب من الـ API — بيمسح الأرقام القديمة اللي كانت جاية من المتصفح
      [`${mk}.queryAllAsset`]: { totalCash: cashBook, security: { buyingPower: cashAv, cashCanWithDraw: Number(f.cashWithdrawable || 0), frozen: Number(f.amtFrozenTrading || 0), securityTotalCash: cashBook } },
      [`${mk}.queryTodayProfitLoss`]: { netAsset: Math.round((cashBook + mv) * 100) / 100 },
      [`${mk}.apiFund`]: f };
    if (orders) set[`${mk}.queryTodayOrder`] = orders;
    for (const h of holdsList) if (h.stockCode && h.costPrice > 0) set[`${mk}.costs.${String(h.stockCode).replace(/\./g, '_')}`] = h.costPrice;
    await mongoose.connection.collection('sahmportfolio').updateOne({ key: 'sahm' }, { $set: set }, { upsert: true });
    apiAcc = { netAssets: Math.round((cashBook + mv) * 100) / 100, buyingPower: cashAv, currency: 'USD', at: new Date() };
    C.account = { ...(C.account || {}), ...apiAcc };
    lastAssetAt = Date.now();
  } finally { apiPfBusy = false; }
}
async function apiPlaceBuy(sig) {
  const symbol = sig.symbol.toUpperCase();
  await apiRefreshPortfolio().catch(() => {});   // قوة شرائية طازة
  const { limit, amount, qty, capped } = sizeOrder(sig);
  if (capped) log(`💰 المبلغ اتقص على القوة الشرائية: ${amount.toFixed(2)}$ (${qty} سهم)`, 'warn');
  const sTp = Number(sig.tp), sSl = Number(sig.sl);
  const useSig = C.tpSource !== 'settings' && sig.levelsFromAlert === true && sTp > limit && sSl > 0 && sSl < limit;
  let tp = round(limit * (1 + (C.tpPct || 5) / 100));
  let sl = round(limit * (1 - (C.slPct || 3) / 100));
  if (useSig) { tp = round(sTp); sl = round(sSl); }
  const tps = useSig ? okTps(sig.tps, limit) : null;
  if (tps) tp = tps[tps.length - 1];
  const tp1 = tps ? null : tp1Price(limit, tp, qty);
  if (qty < 1) throw new Error(`المبلغ ${amount.toFixed(2)}$ أقل من سعر سهم واحد (${limit}$)` + (capped ? ` — القوة الشرائية ${C.account && C.account.buyingPower}$` : ''));
  const sess = usSession();
  const info = { symbol, limit, qty, tp, tp1, tps, sl, tpSrc: useSig ? 'signal' : 'settings', mkt: false, session: 'API · ' + sess, sessionOpts: [sess], newFields: [], fillSec: '0', fund: String(C.fundAccount || '') };
  // 🕰️ الإشارة قديمة؟ لو السعر الحالي أوطى من سعر الإشارة بكتير → المستويات (الوقف/الهدف) مبنية على سعر مش موجود
  const liveNow = await livePrice(symbol).catch(() => null);
  if (liveNow > 0 && Number(sig.price) > 0 && liveNow < Number(sig.price) * (1 - (C.staleP || 5) / 100)) {
    const gap = ((1 - liveNow / Number(sig.price)) * 100).toFixed(1);
    log(`🕰️ ${symbol}: السعر الحالي ${liveNow} أوطى من سعر الإشارة ${sig.price} بـ ${gap}% — الإشارة قديمة، ما اشتريتش`, 'warn');
    return { status: 'rejected', reason: `إشارة قديمة: السعر الحالي ${liveNow} أوطى من سعر الإشارة ${sig.price} بـ ${gap}%`, ...info };
  }
  // 💰 نسأل سهم نفسها: أقصى كمية أقدر أشتريها بالكاش (من غير هامش) بالسعر ده — فيها العمولة والفلوس المحجوزة
  if (info.fund && !C.dry) {
    try {
      const mb = await apiCall((c) => c.maxBuy(apiMkt(), info.fund, symbol, limit));
      const cashQty = Math.floor(Number(mb.longBuyBycashQty));
      log(`💰 سهم: أقصى كمية بالكاش ${symbol} @ ${limit} = ${mb.longBuyBycashQty} (كاش متاح ${mb.cashAvailable}$)`);
      if (isFinite(cashQty)) {
        if (cashQty < 1) {
          log(`💰 رصيد غير كافي لشراء ${symbol} — الكاش المتاح ${mb.cashAvailable}$ (فيه فلوس في صفقة تانية أو أوامر معلّقة؟)`, 'warn');
          return { status: 'rejected', reason: `رصيد غير كافي — الكاش المتاح ${mb.cashAvailable}$`, ...info };
        }
        if (info.qty > cashQty) { log(`💰 الكمية اتقصت من ${info.qty} لـ ${cashQty} (حسب سهم)`, 'warn'); info.qty = cashQty; }
      }
    } catch (e) { log('أقصى كمية من سهم: ' + e.message + ' — هكمّل بالحساب العادي', 'warn'); }
  }
  // 💸 حد أدنى لقيمة الصفقة: عمولة سهم حوالي 1.2–1.3$ للأمر (شراء + بيع ≈ 2.5$) — صفقة صغيرة العمولة بتاكلها
  // وسعر التكلفة بيعلى، فأي نزول بسيط بيضرب الوقف. لو القيمة أقل من الحد → ما فيش شراء
  // والأهم: ما يشتريش "نص صفقة" — لازم يقدر يشتري 70% على الأقل من حجم الصفقة اللي في الإعدادات
  const netA = apiAcc && Number(apiAcc.netAssets) > 0 ? Number(apiAcc.netAssets) : 0;
  const planned = C.sizeMode === 'percent' && netA ? netA * (Number(C.sizePct) || 0) / 100 : Number(C.amount) || 0;
  const minVal = Math.max(Number(C.minOrder) > 0 ? Number(C.minOrder) : 25, planned * 0.7);
  if (!C.dry && info.qty * limit < minVal) {
    const val = (info.qty * limit).toFixed(2);
    log(`💸 ${symbol}: قيمة الصفقة ${val}$ أقل من الحد الأدنى ${minVal}$ (العمولة هتاكلها) — ما اشتريتش`, 'warn');
    tg(`💸 <b>${symbol}</b>: ما اشتريتش — قيمة الصفقة ${val}$ بس (${info.qty} سهم) والعمولة حوالي 2.5$ شراء وبيع. الكاش المتاح قليل غالباً عشان فيه صفقة تانية مفتوحة`);
    return { status: 'rejected', reason: `قيمة الصفقة ${val}$ أقل من الحد الأدنى ${minVal}$`, ...info };
  }
  if (C.dry) { log(`🧪 تجربة (API): شراء ${qty} ${symbol} @ ${limit} — ما اتبعتش`); return { status: 'dry-run', ...info }; }
  if (!info.fund) throw new Error('رقم المحفظة مش محفوظ في المنصة');
  const t0 = Date.now();
  try {
    let id;
    // لو سهم رفضت لعدم كفاية القوة الشرائية (العمولة / رصيد اتغير) → نقلل الكمية 7% ونجرب تاني (مرتين بالكتير)
    for (let tryN = 0; ; tryN++) {
      try {
        id = await apiCall((c) => c.place({ market: apiMkt(), portfolio: info.fund, symbol, qty: info.qty, price: limit, side: '1', type: '3', ext: true }));
        break;
      } catch (e) {
        const nq = Math.floor(info.qty * 0.93);
        if (tryN >= 2 || !/insufficient|buying power|القوة الشرائية/i.test(e.message) || nq < 1) throw e;
        log(`💰 سهم رفضت ${info.qty} ${symbol} (قوة شرائية مش كفاية) — بجرب ${nq}`, 'warn');
        info.qty = nq;
      }
    }
    const qty2 = info.qty;
    if (qty2 !== qty && !tps) info.tp1 = tp1Price(limit, tp, qty2);
    info.orderId = id; info.fillSec = ((Date.now() - t0) / 1000).toFixed(2);
    log(`🎯 API: أمر شراء ${qty2} ${symbol} @ ${limit} — رقم الأمر ${id} (${info.fillSec} ث)`);
    for (const ms of [3000, 8000, 20000]) setTimeout(() => apiRefreshPortfolio().catch(() => {}), ms);
    return { status: 'sent', ...info };
  } catch (e) {
    log(`⛔ API: سهم رفضت شراء ${symbol}: ${e.message}`, 'warn');
    return { status: 'rejected', reason: e.message, ...info };
  }
}
async function apiSellNow(symbol, qty, price) {
  const live = await livePrice(symbol).catch(() => null);
  if (live > 0) price = live;
  const lim = round(price * 0.98);   // محدد تحت آخر سعر بـ 2% = بيتنفذ فوراً بأحسن سعر
  const t0 = Date.now();
  const id = await apiCall((c) => c.place({ market: apiMkt(), portfolio: String(C.fundAccount || ''), symbol, qty, price: lim, side: '2', type: '3', ext: true }));
  log(`⚡ API: بيع ${qty} ${symbol} (محدد @ ${lim}، آخر سعر ${price}) — رقم الأمر ${id} (${((Date.now() - t0) / 1000).toFixed(2)} ث)`);
  for (const ms of [3000, 8000, 20000]) setTimeout(() => apiRefreshPortfolio().catch(() => {}), ms);
  return { mkt: false, price, orderId: id };
}

// المفتاح العام بتاع منصة سهم (بيئة الإنتاج) — من توثيق Sahm Open API
const SAHM_PLATFORM_PUB = 'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCor5NBBnSdtnu42OC2kyBInW8WwDWyPbiyJVO6qIXDnul1YBUDHfB/jJC3GUeLA6VSaT4pm3psX7QgSVnBn1Pc3pn0MFUQeVHFiH3aEN4XlMwvldXtvvrQnk2CiyPqarjzoiNrcV3xg/MQjK+Vp7ZUJK03TktkLma262IH7iV0TwIDAQAB';
const pubPem = (b64) => '-----BEGIN PUBLIC KEY-----\n' + b64.match(/.{1,64}/g).join('\n') + '\n-----END PUBLIC KEY-----\n';
// تشفير RSA على أجزاء (100 بايت) بالـ PKCS1 v1.5 — زي مكتبة سهم
function rsaEncSeg(buf, pem) {
  const c = require('crypto'); const out = [];
  for (let i = 0; i < buf.length; i += 100)
    out.push(c.publicEncrypt({ key: pem, padding: c.constants.RSA_PKCS1_PADDING }, buf.subarray(i, i + 100)));
  return Buffer.concat(out);
}
// فك تشفير RSA على أجزاء (128 بايت). Node الجديد قافل PKCS1 في فك التشفير، فبنفك من غير padding ونشيله بإيدنا
function rsaDecSeg(buf, privPem) {
  const c = require('crypto'); const out = [];
  for (let i = 0; i < buf.length; i += 128) {
    const raw = c.privateDecrypt({ key: privPem, padding: c.constants.RSA_NO_PADDING }, buf.subarray(i, i + 128));
    if (raw[0] !== 0 || raw[1] !== 2) throw new Error('فك تشفير غير صالح');
    const sep = raw.indexOf(0, 2);
    out.push(raw.subarray(sep + 1));
  }
  return Buffer.concat(out);
}
function saveKeys(k) { fs.writeFileSync(API_KEY_FILE, JSON.stringify(k), { mode: 0o600 }); }
let apiToken = null, apiTokenAt = 0;
// تسجيل دخول الـ API → توكن (صالح 3 ساعات وبيتمد مع أي طلب)
async function apiLogin() {
  const k = apiKeys();
  if (!k || !k.loginPwd) throw new Error('باسورد دخول سهم مش محفوظ — اكتبه في المنصة');
  const s = await Settings.findOne({ key: 'sahm' }, { projection: { sahmPhone: 1 } });
  const mobile = String((s && s.sahmPhone) || '').replace(/\D/g, '').replace(/^966/, '').replace(/^0/, '');
  const password = rsaEncSeg(Buffer.from(k.loginPwd, 'utf8'), pubPem(SAHM_PLATFORM_PUB)).toString('base64');
  const r = await apiPost('/hs/login', { countryCode: 'SAU', mobile, deviceNo: k.deviceNo || deviceMac(), password });
  if (!apiOk(r)) throw new Error('دخول الـ API اترفض: ' + (r.respMsg || r.respCode));
  apiToken = rsaDecSeg(Buffer.from(r.data.token, 'base64'), k.privateKey).toString('utf8');
  apiTokenAt = Date.now();
  return apiToken;
}
const apiOk = (r) => r && ['0', '0000'].includes(String(r.respCode));   // سهم بترجع 0 أو 0000 للنجاح
async function apiCommand(cmd) {
  const crypto = require('crypto');
  if (cmd.type === 'api_keygen') {
    let k = apiKeys();
    if (!k || cmd.force) {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 1024,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
      k = { publicKey, privateKey, deviceNo: deviceMac(), at: new Date().toISOString() };
      fs.writeFileSync(API_KEY_FILE, JSON.stringify(k), { mode: 0o600 });
      log('🔑 اتعمل مفتاح API جديد على السيرفر');
    }
    const pub = k.publicKey.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
    await apiSet('keyready', '🔑 المفتاح العام جاهز — انسخه والصقه في صفحة سهم ودوس تحديث', { apiPubKey: pub, apiDevice: k.deviceNo });
    return;
  }
  if (cmd.type === 'api_test') {
    await apiSet('working', '⏳ بنفتح اتصال التداول ونقرا الرصيد والمراكز...');
    try {
      if (apiClient) { apiClient.close(); apiClient = null; }
      const c = await apiTradeSession();
      const mkt = (C.market || 'US') === 'SA' ? 'S' : 'P';
      const pf = String(C.fundAccount || '');
      if (!pf) throw new Error('رقم المحفظة مش محفوظ في المنصة');
      const f = await c.fund(mkt, pf);
      const pos = await c.positions(mkt, pf);
      const posTxt = pos.filter((p) => Number(p.positionQty) > 0).map((p) => p.stockCode + '×' + p.positionQty).join('، ') || 'مفيش';
      log('✅ Sahm API: الرصيد المتاح ' + f.cashAvailable + ' — المراكز: ' + posTxt);
      return apiSet('trading', '✅ التداول بالـ API شغال — الرصيد المتاح: ' + f.cashAvailable + ' | المراكز: ' + posTxt, { apiTestAt: new Date() });
    } catch (e) {
      log('❌ Sahm API اختبار التداول: ' + e.message, 'warn');
      return apiSet('error', '❌ ' + e.message);
    }
  }
  if (cmd.type === 'api_setpwd' || cmd.type === 'api_login') {
    const k0 = apiKeys();
    if (!k0) return apiSet('error', '❌ لسه ما اتعملش مفتاح — دوس "توليد المفتاح" الأول');
    if (cmd.type === 'api_setpwd') {
      // الباسورد جاي متشفر من المتصفح بالمفتاح العام بتاعنا — بنفكه هنا ونحفظه على السيرفر بس
      const pwd = crypto.privateDecrypt({ key: k0.privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
        Buffer.from(String(cmd.enc || ''), 'base64')).toString('utf8');
      if (!pwd) return apiSet('error', '❌ الباسورد فاضي');
      k0.loginPwd = pwd; saveKeys(k0);
      await Settings.updateOne({ key: 'sahm' }, { $set: { command: null } });   // نمسح الأمر (فيه الباسورد المتشفر)
      log('🔐 باسورد دخول الـ API اتحفظ على السيرفر');
    }
    await apiSet('working', '⏳ بنجرب الدخول للـ API...');
    try {
      await apiLogin();
      log('✅ دخول Sahm API نجح');
      return apiSet('loggedin', '✅ دخول الـ API نجح — الخطوة الجاية: التداول بالـ API', { apiLoginAt: new Date() });
    } catch (e) {
      log('❌ دخول Sahm API: ' + e.message, 'warn');
      return apiSet('error', '❌ ' + e.message);
    }
  }
  const k = apiKeys();
  if (!k) return apiSet('error', '❌ لسه ما اتعملش مفتاح — دوس "توليد المفتاح" الأول');
  const s = await Settings.findOne({ key: 'sahm' }, { projection: { sahmPhone: 1 } });
  const mobile = String((s && s.sahmPhone) || '').replace(/\D/g, '').replace(/^966/, '').replace(/^0/, '');
  if (!mobile) return apiSet('error', '❌ رقم الجوال مش محفوظ في المنصة');
  const sign = crypto.sign('sha1', Buffer.from(mobile, 'utf8'), k.privateKey).toString('hex');
  if (cmd.type === 'api_sendcode') {
    await apiSet('working', '⏳ بنطلب رمز ربط الجهاز من سهم...');
    const r = await apiPost('/hs/devicebind/sendAuthCode', { countryCode: 'SAU', mobile, sign });
    log('🔌 ربط الجهاز — طلب الرمز: ' + JSON.stringify(r).slice(0, 200), apiOk(r) ? 'info' : 'warn');
    if (apiOk(r)) return apiSet('awaiting_code', '📩 رمز الربط اتبعت على جوالك — اكتبه ودوس "ربط الجهاز"');
    return apiSet('error', '❌ سهم رفضت: ' + (r.respMsg || r.respCode) + ' — اتأكد إنك لصقت المفتاح العام في صفحة سهم ودوست تحديث');
  }
  if (cmd.type === 'api_bind') {
    const code = String(cmd.code || '').trim();
    if (!/^\d{4,8}$/.test(code)) return apiSet('error', '❌ الرمز لازم يكون أرقام');
    await apiSet('working', '⏳ بنربط السيرفر بحسابك في سهم...');
    const r = await apiPost('/hs/devicebind/bind', { code, countryCode: 'SAU', mobile, deviceNo: k.deviceNo || deviceMac(),
      deviceType: 'Linux-' + require('os').release(), deviceName: 'open-api', sign });
    log('🔌 ربط الجهاز: ' + JSON.stringify(r).slice(0, 200), apiOk(r) ? 'info' : 'warn');
    if (apiOk(r)) { tg('✅ السيرفر اترابط بـ Sahm API بنجاح'); return apiSet('bound', '✅ السيرفر اترابط بسهم بنجاح — الخطوة الجاية: تشغيل التداول بالـ API', { apiBoundAt: new Date() }); }
    return apiSet('error', '❌ الربط فشل: ' + (r.respMsg || r.respCode));
  }
}

async function checkCommands() {
  if (!apiOn()) { try { await applySession(); } catch (e) { log('نقل الجلسة: ' + e.message, 'error'); } }
  const s = await Settings.findOne({ key: 'sahm' }, { projection: { command: 1, sahmPhone: 1, sahmMethod: 1 } });
  const cmd = s && s.command;
  if (!cmd || cmd.id === lastCmd) return;
  if (String(cmd.type || '').startsWith('api_')) return;   // أوامر الـ API بتتنفذ في الـ fast lane
  lastCmd = cmd.id;
  // أمر قديم (من قبل إعادة التشغيل أو اتأخر ورا شغل تاني) ما ننفذوش — بس نقول للمنصة
  // الدخول والرمز بيستنوا لحد 6 دقايق (صفحة سهم ممكن تبقى بطيئة) — باقي الأوامر دقيقتين
  const maxAge = (cmd.type === 'login' || cmd.type === 'otp') ? 6 * 60 * 1000 : 2 * 60 * 1000;
  if (cmd.at && Date.now() - new Date(cmd.at).getTime() > maxAge) {
    if (cmd.type === 'login' || cmd.type === 'otp') await setLogin('error', '⏱️ الطلب اتأخر على البوت — دوس اتصال تاني').catch(() => {});
    return;
  }
  const isLogin = cmd.type === 'login' || cmd.type === 'otp';
  if (isLogin && loginBusy) return;
  if (isLogin) loginBusy = true;
  try {
    if (cmd.type === 'login') await startLogin(s.sahmPhone, s.sahmMethod);
    else if (cmd.type === 'otp') await submitOtp(cmd.code);
    else if (cmd.type === 'logout') await logoutSahm();
    else if (cmd.type === 'update') await selfUpdate();
    else if (cmd.type === 'sell') await sellOrder(cmd);
    else if (cmd.type === 'history') {
      const h = page.getByText('سجل الأوامر').locator('visible=true').first();
      if (await h.count()) { await h.click().catch(() => {}); await sleep(6000); await pushShot('سجل الأوامر'); }
      await page.goto(URL_PORTFOLIO, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await setLogin(loggedIn ? 'success' : 'idle', 'اتسحب سجل الأوامر من سهم');
    }
    else if (cmd.type === 'refreshpf') { await refreshPortfolio(); log('🔄 المحفظة اتحدثت من سهم'); }
    else if (cmd.type === 'shot') { await pushShot('طلب من المنصة'); await setLogin(loggedIn ? 'success' : 'idle', 'اتصوّرت صفحة سهم'); }
  } catch (e) {
    log('تسجيل الدخول: ' + e.message, 'error');
    // تشخيص: إيه اللي ظاهر في الصفحة
    try {
      const txt = (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 300);
      log(`🔍 الصفحة: ${page.url()} | العنوان: ${await page.title()} | النص: ${txt || '(فاضية)'}`, 'warn');
      await page.screenshot({ path: path.join(SHOTS, `${Date.now()}-login-fail.png`) });
    } catch (_) {}
    await pushShot('فشل: ' + e.message.split('\n')[0].slice(0, 80));
    setLogin('error', 'فشل: ' + e.message.split('\n')[0].slice(0, 120));
  } finally { if (isLogin) loginBusy = false; }
}

// ربح/خسارة اليوم التقديري من صفقات البوت المنفذة (بأسعار المنصة)
async function todayPnl() {
  // المحقق فعلاً من صفقات البوت اللي اتقفلت النهارده (بتوقيت نيويورك) — مش من أسعار الإشارات
  const ny = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const today = ny(Date.now()), since = new Date(Date.now() - 36 * 3600 * 1000);
  const list = await mongoose.connection.collection('botpositions').find({ status: 'closed', dry: { $ne: true }, closedAt: { $gte: since } }).project({ pnl: 1, closedAt: 1 }).toArray();
  return list.reduce((sum, p) => sum + (ny(p.closedAt) === today && isFinite(Number(p.pnl)) ? Number(p.pnl) : 0), 0);
}

// قراءة قيمة الحساب والقوة الشرائية من صفحة المحافظ (لو مفيش أمر شغال)
async function readAccount() {
  if (apiOn()) return apiAcc;
  if (!page || !page.url().startsWith(URL_PORTFOLIO)) return null;
  const txt = await page.locator('body').innerText().catch(() => '');
  const grab = (label) => {
    const m = txt.match(new RegExp(label + '\\s*\\(([^)]+)\\)\\s*\\n?\\s*([\\d,\\.]+)'));
    return m ? { cur: m[1].trim(), val: parseFloat(m[2].replace(/,/g, '')) } : null;
  };
  const net = grab('صافي الأصول'), bp = grab('القوة الشرائية');
  if (!net && !bp) return null;
  const cur = (net || bp).cur;
  return { netAssets: net ? net.val : null, buyingPower: bp ? bp.val : null,
           currency: /\$|دولار|USD/i.test(cur) ? 'USD' : cur, at: new Date() };
}

// ---------- معالجة إشارة ----------
let busy = Promise.resolve(), tradeChain = Promise.resolve();
// طابور المهام: كل مهمة ليها حد أقصى للوقت — لو علّقت، الطابور يكمّل وما يقفش البوت كله
function enqueue(fn, ms = 3 * 60 * 1000, name = '') {
  busy = busy.then(() => Promise.race([
    Promise.resolve().then(async () => { while (working && !/أوامر/.test(name)) await sleep(300); return fn(); }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout ' + name)), ms)),
  ])).catch((e) => { if (/timeout/.test(e.message)) log(`⏱️ مهمة علّقت واتلغت: ${name}`, 'warn'); working = false; });
  return busy;
}
let loggedIn = false, working = false;
async function handle(sig, Signals) {
  const tag = `${sig.symbol} @ $${sig.price}`;
  // أي تخطي بيتسجّل على الإشارة نفسها عشان يبان في المنصة (سجل التداول)
  const skip = async (msg, level) => {
    await Signals.updateOne({ _id: sig._id }, { $set: { tradeResult: { broker: 'sahm', status: 'skipped', error: msg.replace(/<[^>]+>/g, ''), at: new Date() } } }).catch(() => {});
    return log(msg, level);
  };
  await refreshSettings();
  if (sig.action !== 'BUY') return;
  if (C.paused || fs.existsSync(path.join(__dirname, 'PAUSE'))) return skip(`⏸ البوت متوقف — تخطي ${tag}`);
  // 'sahm-vps' = بوت السيرفر بس (البوت القديم على الكمبيوتر بيتجاهل الإشارات)
  if (!['sahm', 'sahm-vps'].includes(C.broker)) return skip(`الوسيط المختار (${C.broker}) مش مدعوم في البوت ده — تخطي ${tag}`, 'warn');
  if (sig.price < C.minPrice || sig.price > C.maxPrice)
    return skip(`↷ تخطي ${tag}: السعر خارج ${C.minPrice}-${C.maxPrice}$`);
  const pnl = await todayPnl(Signals);
  if (C.dailyProfitTarget > 0 && pnl >= C.dailyProfitTarget) return tg(`🎯 هدف الربح اليومي اتحقق (${pnl.toFixed(2)}$) — تخطي ${tag}`);
  if (C.dailyLossLimit > 0 && pnl <= -C.dailyLossLimit) return tg(`⛔ حد الخسارة اليومي (${pnl.toFixed(2)}$) — تخطي ${tag}`, 'warn');

  const st = loadState();
  if (C.newsFilter !== false) {
    const bad = await badNews(String(sig.symbol).toUpperCase());
    if (bad) { tg(`📰 تخطي ${tag}: خبر سيئ النهارده — ${bad.slice(0, 120)}`); return skip(`📰 تخطي ${tag}: خبر طرح/تخفيف — ${bad.slice(0, 120)}`); }
  }
  if (st.trades >= C.maxPerDay) { tg(`⛔ حد الصفقات اليومي (${C.maxPerDay}) — تخطي ${tag}`); return skip(`⛔ حد الصفقات اليومي (${C.maxPerDay})`); }
  // نفس السهم مسموح أكتر من مرة — حتى لو فيه صفقة مفتوحة عليه

  // 💰 فحص الرصيد (من الذاكرة — مش بيأخر التنفيذ)
  const noFunds = fundsProblem(sig);
  if (noFunds) { tg(`💰 <b>رصيد غير كافي — تخطي ${tag}</b>\n${noFunds}`, 'warn'); return skip(`💰 رصيد غير كافي — تخطي ${tag}: ${noFunds}`, 'warn'); }

  try {
    const r = await placeBuy(sig);
    if (r.status === 'sent') { st.trades++; st.symbols.push(sig.symbol); saveState(st); }
    // ⚡ تأكيد التنفيذ بسرعة: نحدّث المحفظة بعد 5 و15 و30 ثانية بدل ما نستنى التحديث الدوري (كل دقيقة+)
    if (r.status === 'sent') for (const ms of [5000, 15000, 30000]) setTimeout(() => { if (!working) refreshPortfolio().catch(() => {}); }, ms);
    // حتى لو سهم ردّت برفض بنسجّل المركز "rejected" — لو اتضح إنه اتنفذ، فحص التنفيذ هيفتحه ويراقبه عادي
    // 🧷 الكمية اللي كانت في المحفظة قبل الأمر (أسهم انت شاريها بإيدك مثلاً) — عشان ما تتحسبش إن أمر البوت اتنفذ
    let buyHold = 0;
    try { const hb = await holdsOf(C.market === 'SA' ? 'SA' : 'US'); const hh = hb && hb.find((x) => String(x.stockCode).toUpperCase() === String(r.symbol).toUpperCase()); buyHold = hh ? Number(hh.currentAmount || hh.enableAmount || 0) : 0; } catch (_) {}
    if (r.status === 'sent' || r.status === 'rejected') await mongoose.connection.collection('botpositions').insertOne({ buyHold,
      symbol: r.symbol, qty: r.qty, entry: r.limit, tp: r.tp, tp1: r.tp1 || null, tps: r.tps || null, sl: r.sl, tpSrc: r.tpSrc, signalId: sig._id, strategy: sig.strategy || null, buyOrderId: r.orderId != null ? String(r.orderId) : null,
      market: C.market === 'SA' ? 'SA' : 'US', status: r.status === 'sent' ? 'pending' : 'rejected', openedAt: new Date(), orderPrice: r.limit });
    await Signals.updateOne({ _id: sig._id }, { $set: { tradeResult: { broker: 'sahm', ...r, at: new Date() } } });
    if (r.status === 'rejected') return tg(`⛔ <b>سهم رفضت أمر الشراء: ${r.symbol}</b>\n${r.reason}\nكمية ${r.qty} | محدد $${r.limit}`, 'warn');
    tg(
      (r.status === 'sent' ? '📨 <b>أمر شراء اتبعت لسهم</b> (مستني التنفيذ)' : '🧪 <b>تجربة (من غير إرسال)</b>') +
      `\n${r.symbol} | كمية ${r.qty} | ${r.mkt ? 'أمر سوق' : 'محدد $' + r.limit}\n${r.tps ? tpsTxt(r.tps) + ' (بيع جزء عند كل هدف)' : r.tp1 ? '🎯1 $' + r.tp1 + ' (بيع النص) → 🎯2 $' + r.tp : '🎯 $' + r.tp} | 🛑 $${r.sl}` +
      `\n💼 ${r.fund || '—'}\n🕓 ${r.session} | ⚡ ${r.fillSec} ث`
    );

  } catch (e) {

    if (page && !apiOn()) await page.screenshot({ path: path.join(SHOTS, `${Date.now()}-${sig.symbol}-error.png`) }).catch(() => {});
    await pushShot(`خطأ في شراء ${sig.symbol}: ${String(e.message).split('\n')[0].slice(0, 80)}`);
    // تشخيص: إيه اللي ظاهر في صفحة سهم ساعة الخطأ
    if (page && !apiOn()) try {
      const frames = page.frames().map((f) => f.url().replace(/^https?:\/\//, '').slice(0, 50)).filter((u) => u && !/google|linkedin|recaptcha|about:blank|facebook|clarity/.test(u));
      const modal = await page.locator('.n-modal, .n-dialog, .n-drawer').locator('visible=true').allInnerTexts().catch(() => []);
      const body = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ');
      log(`🔍 خطأ ${sig.symbol} | الرابط: ${page.url().slice(0, 80)} | الإطارات: ${frames.join(' , ')} | نافذة مفتوحة: ${modal.join(' ').replace(/\s+/g, ' ').slice(0, 250) || 'لا'} | الصفحة: ${body.slice(0, 350)}`, 'warn');
      log(`🔍 زراير التداول: ${await page.locator('button.trade-button').count()} | مسجل: ${await isLoggedIn()}`, 'warn');
    } catch (_) {}
    if (page && !apiOn()) await page.keyboard.press('Escape').catch(() => {});
    // البوت كان ضغط "تأكيد" قبل الخطأ ← الأمر غالباً وصل سهم. نسجله "مستني التأكيد" وفحص المحفظة يفتحه لو اتنفذ (أو يلغيه بعد 6 ساعات)
    const bi = lastBuyInfo;
    if (confirmClicked && bi && String(bi.symbol).toUpperCase() === String(sig.symbol).toUpperCase()) {
      confirmClicked = false; lastBuyInfo = null;
      await mongoose.connection.collection('botpositions').insertOne({
        symbol: bi.symbol, qty: bi.qty, entry: bi.limit, tp: bi.tp, tp1: bi.tp1 || null, tps: bi.tps || null, sl: bi.sl, tpSrc: bi.tpSrc, signalId: sig._id, strategy: sig.strategy || null,
        market: C.market === 'SA' ? 'SA' : 'US', status: 'rejected', openedAt: new Date(), orderPrice: bi.limit, afterError: e.message.slice(0, 120) });
      const st2 = loadState(); st2.trades++; st2.symbols.push(sig.symbol); saveState(st2);
      for (const ms of [5000, 15000, 30000]) setTimeout(() => { if (!working) refreshPortfolio().catch(() => {}); }, ms);
      await Signals.updateOne({ _id: sig._id }, { $set: { tradeResult: { broker: 'sahm', status: 'sent', warn: e.message, at: new Date() } } });
      log(`⚠️ ${sig.symbol}: حصل خطأ بعد ما ضغطت تأكيد (${e.message.split('\n')[0]}) — الأمر غالباً وصل سهم، بتابعه من المحفظة`, 'warn');
      tg(`⚠️ <b>${sig.symbol}: خطأ بعد تأكيد الأمر</b> — غالباً اتنفذ\nالبوت هيتأكد من المحفظة ويتابعه بالهدف والوقف لو لقاه`, 'warn');
      return;
    }
    await Signals.updateOne({ _id: sig._id }, { $set: { tradeResult: { broker: 'sahm', status: 'error', error: e.message, at: new Date() } } });
    tg(`❌ <b>فشل التنفيذ</b> ${tag}\n${e.message}`, 'error');
  }
}

// ---------- التشغيل ----------
(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  Settings = mongoose.connection.collection('botsettings');
  Logs = mongoose.connection.collection('botlogs');
  await Settings.updateOne({ key: 'sahm' }, { $setOnInsert: { key: 'sahm', ...DEFAULTS } }, { upsert: true });
  log('إصدار النظام: 2026-12-03-B — هدفان (بيع النصف عند نص المسافة ثم هدف نهائي) + وقف على الدخول بعد الهدف الأول');
  // تنضيف: بيانات محفظة قديمة من محفظة غير الحقيقية (زي التجريبي) بتتمسح — عشان ما تتحسبش صفقات
  try {
    const st0 = await Settings.findOne({ key: 'sahm' });
    const pf0 = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' });
    const want0 = st0 && st0.fundAccount ? String(st0.fundAccount) : '';
    const uns = {};
    for (const mk of ['US', 'SA']) if (want0 && pf0 && pf0[mk] && (!pf0[mk].fund || String(pf0[mk].fund) !== want0)) uns[mk] = '';
    if (Object.keys(uns).length) { await mongoose.connection.collection('sahmportfolio').updateOne({ key: 'sahm' }, { $unset: uns }); log('🧹 اتمسحت بيانات محفظة مش الحقيقية: ' + Object.keys(uns).join(', ')); }
  } catch (_) {}
  await refreshSettings();
  console.log(`🚀 Sahm Bot | ${C.dry ? 'وضع التجربة' : 'تنفيذ حقيقي'} | ${C.amount}$ | سعر ${C.minPrice}-${C.maxPrice}`);
  // نبضة كل دقيقة: المنصة بتعرض "البوت متصل"
  working = false;
  const beat = async () => {
    const set = { heartbeat: new Date(), botMode: C.dry ? 'dry' : 'live', brokerLoggedIn: loggedIn || !!(apiOn() && apiClient && apiClient.alive) };
    if (!working) { const acc = await readAccount().catch(() => null); if (acc) set.account = acc; }
    await Settings.updateOne({ key: 'sahm' }, { $set: set }).catch(() => {});
  };
  // لما السوق يتغير من المنصة: نحوّل صفحة سهم فوراً (من غير ما نستنى الريفرش الدوري)
  let appliedMarket = null, lastTry = 0;
  setInterval(async () => {
    await refreshSettings().catch(() => {});
    const want = (C.market === 'SA' ? 'SA' : 'US') + '|' + (C.fundAccount || '');
    const drift = C.fundAccount && lastFund && lastFund !== String(C.fundAccount);
    if (loggedIn && !working && (want !== appliedMarket || drift) && Date.now() - lastTry > 90 * 1000) {
      lastTry = Date.now();
      enqueue(async () => { if (await ensureUSMarket().catch(() => false)) { appliedMarket = want; await prepareTicket().catch((e) => log('تجهيز التذكرة: ' + e.message, 'warn')); } }, 2 * 60 * 1000, 'تحويل السوق');
    }
  }, 20 * 1000);
  // تحديث المحفظة تلقائياً كل دقيقة: ضغطة على "المحافظ" (أخف من ريفرش الصفحة كلها)
  setInterval(() => {
    if (!loggedIn || working) return;
    enqueue(async () => {
      if (!page || page.isClosed() || working) return;
      const t0 = Date.now();
      const nav = page.getByText('المحافظ', { exact: true }).locator('visible=true').first();
      if (await nav.count()) await nav.click().catch(() => {});
      for (let i = 0; i < 6 && lastAssetAt < t0; i++) await sleep(1000);
      // ريفرش كامل بس لو البيانات واقفة أكتر من 5 دقايق (الريفرش بيقفل التذكرة)
      if (Date.now() - lastAssetAt > 5 * 60 * 1000) { await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {}); await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); }
      if (!(await ticketPanel())) await prepareTicket().catch((e) => log('تجهيز التذكرة: ' + e.message, 'warn'));
    }, 90 * 1000, 'تحديث المحفظة');
  }, 60 * 1000);
  beat(); setInterval(async () => { await refreshSettings().catch(() => {}); beat(); }, 60 * 1000);
  if (!apiOn()) await openBrowser();
  else log('⚡ وضع Sahm API: التنفيذ بالـ API — المتصفح مقفول');
  // أوامر المنصة (تسجيل الدخول/الرمز) — كل ثانيتين
  let cmdQueued = false;
  // Fast lane: update / logout run within ~1s, without waiting behind queued page tasks
  let fastCmdId = null;
  setInterval(async () => {
    try {
      const s = await Settings.findOne({ key: 'sahm' }, { projection: { command: 1 } });
      const cmd = s && s.command;
      if (!cmd || cmd.id === lastCmd || cmd.id === fastCmdId) return;
      if (cmd.at && Date.now() - new Date(cmd.at).getTime() > 2 * 60 * 1000) return;
      if (String(cmd.type || '').startsWith('api_')) {
        fastCmdId = lastCmd = cmd.id;
        await apiCommand(cmd).catch(async (e) => { log('Sahm API: ' + e.message, 'error'); await apiSet('error', '❌ ' + e.message).catch(() => {}); });
      }
      else if ((cmd.type === 'login' || cmd.type === 'otp') && !loginBusy && !working) {
        fastCmdId = lastCmd = cmd.id; loginBusy = true;
        try {
          const s2 = await Settings.findOne({ key: 'sahm' }, { projection: { sahmPhone: 1, sahmMethod: 1 } });
          if (cmd.type === 'login') await startLogin(s2.sahmPhone, s2.sahmMethod); else await submitOtp(cmd.code);
        } catch (e) { log('تسجيل الدخول: ' + e.message, 'error'); await setLogin('error', e.message).catch(() => {}); }
        finally { loginBusy = false; }
      }
      else if (cmd.type === 'update') { fastCmdId = lastCmd = cmd.id; await selfUpdate(); }
      else if (cmd.type === 'logout') { fastCmdId = lastCmd = cmd.id; await logoutSahm(); }
    } catch (e) { log('fast command: ' + e.message, 'warn'); }
  }, 1000);
  setInterval(() => { if (cmdQueued) return; cmdQueued = true; enqueue(() => checkCommands().finally(() => { cmdQueued = false; }), 4 * 60 * 1000, 'أوامر المنصة').then(() => { cmdQueued = false; }); }, 2000);

  if (apiOn()) {
    // وضع الـ API: نفتح اتصال التداول ونقرا المحفظة — من غير متصفح ولا SMS
    for (let i = 0; i < 5; i++) {
      try { await apiRefreshPortfolio(); log('✅ Sahm API متصل — الرصيد المتاح ' + (apiAcc && apiAcc.buyingPower)); break; }
      catch (e) { log('Sahm API: ' + e.message + ' — هجرب تاني', 'warn'); await sleep(15000); }
    }
    await Settings.updateOne({ key: 'sahm' }, { $set: { loginState: 'success', loginMsg: '⚡ متصل بسهم عن طريق الـ API', brokerLoggedIn: !!(apiClient && apiClient.alive) } });
    setInterval(() => { if (!working) apiRefreshPortfolio().catch((e) => log('تحديث المحفظة (API): ' + e.message, 'warn')); }, 20 * 1000);
  }
  // ثواني بس: لو الجلسة المحفوظة اشتغلت، سهم بترد ببيانات الحساب على طول
  for (let i = 0; i < 20 && !lastAssetAt && !apiOn(); i++) await sleep(500);
  if (lastAssetAt) { loggedIn = true; await Settings.updateOne({ key: 'sahm' }, { $set: { loginState: 'success', loginMsg: 'متصل (الجلسة المحفوظة)', brokerLoggedIn: true } }); }
  if (!apiOn() && !loggedIn && !(await ensureLoggedIn())) {
    console.log('🔐 سجّل الدخول: من المنصة (صفحة التداول الآلي → دخول سهم) أو من نافذة المتصفح');
    tg('🔐 بوت سهم محتاج تسجيل دخول — ادخل من صفحة التداول الآلي في المنصة');
    await Settings.updateOne({ key: 'sahm' }, { $set: { loginState: 'idle', loginMsg: 'البوت محتاج تسجيل دخول' } });
    while (!(await isLoggedIn())) await sleep(3000);
    await sleep(2000);
    await page.goto(URL_PORTFOLIO, { waitUntil: 'domcontentloaded' }).catch(() => {});
  }
  if (!apiOn()) { loggedIn = true; log('✅ مسجل دخول في سهم'); }
  beat();

  const Signals = mongoose.connection.collection('signals');
  log('✅ البوت متصل بالمنصة — مستني الإشارات');
  tg(`🤖 بوت سهم شغال (${C.dry ? 'تجربة' : 'تنفيذ حقيقي'})`);

  // سماع لحظي لأي إشارة جديدة (من الـ Webhook بس، مش من الإيميل)
  const stream = Signals.watch(
    [{ $match: { operationType: 'insert', 'fullDocument.action': 'BUY', 'fullDocument.source': { $ne: 'email' } } }],
    { fullDocument: 'updateLookup' }
  );
  const seen = new Set();
  const onSignal = (doc) => {
    const id = String(doc._id); if (seen.has(id)) return; seen.add(id);
    log(`📥 إشارة وصلت: ${doc.symbol} @ $${doc.price}`);
    // أولوية: الإشارة ما تستناش في طابور المهام — بتتنفذ فوراً، والمهام التانية بتستنى
    working = true;
    tradeChain = tradeChain.then(async () => { working = true; const t = Date.now(); try { await handle(doc, Signals); } finally { working = false; log(`⏱️ ${doc.symbol}: ${((Date.now() - t) / 1000).toFixed(1)} ث من استلام الإشارة لحد النهاية`); } }).catch(() => { working = false; });
  };
  stream.on('change', (ch) => onSignal(ch.fullDocument));
  // احتياطي: كل 15 ثانية نشوف لو فيه إشارة جديدة (آخر 3 دقايق) ما اتعالجتش — لو الاتصال اللحظي وقع
  const startedAt = new Date();
  setInterval(async () => {
    try {
      // آخر 3 دقايق — حتى اللي وصلت والبوت لسه بيشتغل (بعد ريستارت) بتتنفذ
      const since = new Date(Date.now() - 3 * 60 * 1000);
      const list = await Signals.find({ action: 'BUY', source: { $ne: 'email' }, tradeResult: { $exists: false }, _id: { $gt: mongoose.Types.ObjectId.createFromTime(Math.floor(since.getTime() / 1000)) } }).toArray();
      list.forEach(onSignal);
    } catch (_) {}
  }, 15 * 1000);
  stream.on('error', (e) => { console.error('stream:', e.message); tg('⚠️ انقطع اتصال البوت بقاعدة البيانات — أعد تشغيله'); });

  // مراقبة الصفقات المفتوحة كل ثانيتين: بيع سوق فوراً عند الهدف الأول أو الوقف
  let monBusy = false;
  setInterval(async () => { if (monBusy || !(loggedIn || apiOn())) return; monBusy = true; try { await monitorPositions(); } catch (e) { log('مراقبة الصفقات: ' + e.message, 'warn'); } finally { monBusy = false; } }, 2000);

  // ===== إبقاء الجلسة حية =====
  // كل 4 دقايق (لو مفيش أمر شغال): ريفرش لصفحة المحافظ = نشاط على الحساب، فالجلسة ما تقفلش من الخمول
  let sessionStart = Date.now(), sessionEndNotified = false;
  setInterval(async () => {
    if (working || loginBusy || apiOn()) return;
    if (!loggedIn) { await prepLogin().catch(() => {}); return; }
    try {
      await ensureBrowser();
      // لو التذكرة مفتوحة ما نعملش ريفرش (التحديث الدوري كل دقيقة كفاية كنشاط للجلسة)
      // ريفرش كل دورة عشان الرصيد والأسهم يتحدثوا في المنصة، وبعده نرجّع التذكرة جاهزة للإشارة الجاية
      await refreshPortfolio();
      const ok = await ensureLoggedIn();
      if (ok && !loggedIn) { sessionStart = Date.now(); sessionEndNotified = false; tg('✅ رجع تسجيل الدخول في سهم'); }
      if (ok) sessionEndNotified = false;
      if (ok) await ensureUSMarket().catch(() => {});
      await pushShot('تحديث دوري');
      if (ok) await saveSession().catch(() => {});
      let really = !ok && loggedIn;
      if (really) {
        // تأكيد قبل ما نقول الجلسة انتهت: ريفرش كامل ونستنى بيانات الحساب
        const t = Date.now();
        await page.goto(URL_PORTFOLIO, { waitUntil: 'domcontentloaded' }).catch(() => {});
        for (let i = 0; i < 15 && lastAssetAt < t; i++) await sleep(1000);
        if (lastAssetAt >= t || (await page.getByText('تسجيل الخروج').count().catch(() => 0))) { really = false; log('🔄 الجلسة لسه شغالة (كان إنذار غلط)'); }
      }
      if (really) {
        const hrs = ((Date.now() - sessionStart) / 3600000).toFixed(1);
        // ما نطلبش رمز تلقائي: الرمز بيوصل وانت مش فاضي فبيضيع، وكل طلب زيادة بيخلي سهم تحظر الإرسال
        if (!sessionEndNotified) {
          sessionEndNotified = true;
          tg(`🔐 جلسة سهم انتهت بعد ${hrs} ساعة — لما تكون فاضي ادخل صفحة التداول ودوس "اتصال" مرة واحدة، والرمز هيوصلك`, 'warn');
          await Settings.updateOne({ key: 'sahm' }, { $set: { brokerLoggedIn: false, loginState: 'idle', loginMsg: '🔐 جلسة سهم انتهت — دوس "اتصال" لما تكون جاهز تكتب الرمز' } });
        }
      }
      loggedIn = ok || (loggedIn && !really);
    } catch (e) { log('keep-alive: ' + e.message, 'warn'); }
  }, 90 * 1000);
})();
