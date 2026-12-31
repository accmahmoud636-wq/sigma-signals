const express  = require('express');
const http     = require('http');
const path     = require('path');
const crypto   = require('crypto');
const zlib     = require('zlib');
const mongoose = require('mongoose');
const https    = require('https');
const { startEmailImporter } = require('./emailImporter');

const app    = express();
const server = http.createServer(app);

app.use(express.json());

// ── صياغة رسمية لرسائل الخادم الموجهة للمستخدم (error / msg / message / label) ──
const FORMAL_SRV = [
  [/مش موجود في محفظة سهم/g, 'غير موجود في محفظة سهم'], [/مش موجود/g, 'غير موجود'],
  [/الصفقة لسه مستنية التنفيذ/g, 'الصفقة لا تزال بانتظار التنفيذ'], [/الصفقة مش مفتوحة/g, 'الصفقة غير مفتوحة'],
  [/رقم الجوال لازم يكون/g, 'يجب أن يكون رقم الجوال'], [/ويبدأ بـ 5/g, 'ويبدأ بالرقم 5'],
  [/مصدر الأسهم ما ردّش/g, 'مصدر بيانات الأسهم لم يستجب'], [/البوت/g, 'النظام'],
  [/هيراقب/g, 'سيراقب'], [/هيبيع/g, 'سيبيع'], [/لما السعر يلمس/g, 'عند ملامسة السعر'], [/تمام:/g, 'تم:'],
  [/جاري/g, 'جارٍ'], [/ضيفه من/g, 'أضفه من'], [/شكله غلط/g, 'يبدو غير صحيح'], [/لازم يبدأ/g, 'يجب أن يبدأ'],
  [/رسالة مش مفهومة — اتسجلت بس/g, 'رسالة غير مفهومة — تم تسجيلها فقط'], [/مش قادر يجيب/g, 'تعذّر جلب'],
  [/للعلم بس/g, 'للعلم فقط'], [/دلوقتي/g, 'الآن'], [/بيبيع النص/g, 'ينفّذ بيع النصف'], [/بيبيع الكل/g, 'ينفّذ بيع الكل'],
  [/الوقف بقى على الدخول/g, 'تم نقل الوقف إلى سعر الدخول'], [/بقى (\S+)\$/g, 'أصبح $1$'],
  [/خطأ في السيرفر/g, 'خطأ في الخادم'],
];
const formalSrv = (v) => { if (typeof v !== 'string' || !/[؀-ۿ]/.test(v)) return v; for (const [re, to] of FORMAL_SRV) v = v.replace(re, to); return v; };
app.use((req, res, next) => {
  const j = res.json.bind(res);
  res.json = (b) => {
    try { if (b && typeof b === 'object' && !Array.isArray(b)) for (const k of ['error', 'msg', 'message', 'label']) if (typeof b[k] === 'string') b[k] = formalSrv(b[k]); } catch (e) {}
    // ضغط gzip للردود الكبيرة — بيقلل حجم البيانات اللي بتتنقل 70-90%
    try {
      if (/\bgzip\b/.test(req.headers['accept-encoding'] || '') && !res.headersSent) {
        const raw = JSON.stringify(b);
        if (raw && raw.length > 1400) {
          res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding' });
          return res.end(zlib.gzipSync(raw, { level: 5 }));
        }
      }
    } catch (e) {}
    return j(b);
  };
  next();
});
// الملفات الثابتة: HTML دايماً يتأكد من آخر نسخة (304 لو ما اتغيرش) — والباقي بيتخزن في المتصفح 10 دقايق
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  setHeaders: (res, fp) => { res.setHeader('Cache-Control', /\.html?$/.test(fp) ? 'no-cache' : 'public, max-age=600'); }
}));

// ─── MongoDB ───────────────────────────────────
const MONGO_URI = (process.env.MONGO_URI || '').trim();
if (!MONGO_URI) {
  console.error('⚠️ MONGO_URI مش موجود في متغيرات Render — ضيفه من Environment');
} else {
  // بيطبع اسم المستخدم والسيرفر بس (من غير الباسورد) عشان نتأكد إن الرابط الصح هو اللي اتقرا
  const m = MONGO_URI.match(/^mongodb(\+srv)?:\/\/([^:]+):([^@]*)@([^/?]+)/);
  console.log(m
    ? `🔑 MONGO_URI من Render — مستخدم: ${m[2]} | سيرفر: ${m[4]} | طول الباسورد: ${m[3].length}`
    : '⚠️ MONGO_URI موجود بس شكله غلط — لازم يبدأ بـ mongodb+srv://');
}

// ─── Telegram Config ───────────────────────────
// بيانات تليجرام: من صفحة البوت في المنصة (لو اتحطت) وإلا من متغيرات Render
let TG = { token: process.env.TG_TOKEN || '', chat: process.env.TG_CHAT_ID || '' };
function setTelegramFromSettings(s) {
  if (s && s.tgToken)  TG.token = s.tgToken;
  if (s && s.tgChatId) TG.chat  = s.tgChatId;
}

async function sendTelegram(msg) {
  if (!TG.token || !TG.chat) return null;
  return new Promise((resolve) => {
    const text    = encodeURIComponent(msg);
    const options = {
      hostname: 'api.telegram.org',
      path: `/bot${TG.token}/sendMessage?chat_id=${TG.chat}&text=${text}&parse_mode=HTML`,
      method: 'GET'
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch(e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

mongoose.connect(MONGO_URI)
  .then(() => console.log('✅ MongoDB متصل'))
  .catch(e => console.error('❌ MongoDB:', e.message));

// أهداف متعددة: أرقام صحيحة، متصاعدة، وفوق سعر الدخول — وإلا نتجاهلها
function cleanTps(v, entry) {
  if (!Array.isArray(v)) return null;
  const a = v.map(Number).filter((x) => x > 0);
  if (a.length < 2 || a.length > 6 || a.some((x, i) => i && x <= a[i - 1]) || !(a[0] > entry)) return null;
  return a.map((x) => parseFloat(x.toFixed(4)));
}

// ─── Schemas ───────────────────────────────────
const SignalSchema = new mongoose.Schema({
  symbol:         { type: String, required: true },
  action:         { type: String, required: true },
  price:          { type: Number, required: true },
  sl:             Number,
  tp:             Number,
  levelsFromAlert: Boolean,   // الهدف والوقف جايين من المؤشر نفسه (مش الافتراضي 5% / 2%)
  tps:            [Number],   // أهداف متعددة من المؤشر — البوت بيبيع جزء عند كل هدف
  currentPrice:   Number,
  priceSession:   { type: String, default: null },
  strategy:       { type: String, default: 'TradingView' },
  status:         { type: String, default: 'open', enum: ['open','target','stopped'] },
  closePrice:     Number,
  peak:           Number,     // أعلى سعر وصله السهم بعد الإشارة (لقياس أداء المؤشر)
  closedAt:       Date,
  receivedAt:     { type: Date, default: Date.now },
  sentiment:      { type: Number,  default: null },
  sentimentLabel: { type: String,  default: null },
  sentimentNews:  { type: Array,   default: [] },
  sentimentAt:    { type: Date,    default: null },
  analysis:       { type: Object,  default: null },
  analysisAt:     { type: Date,    default: null },
  exchange:       { type: String,  default: null },
  tradeResult:    { type: Object,  default: null },
  // ─── إشارات مستوردة من إيميل TradingView ───
  source:         { type: String,  default: 'webhook' },   // webhook | email
  sourceId:       { type: String,  index: { unique: true, sparse: true } },
  tp2:            Number,
  rsi:            Number
}, { timestamps: true });

const UserSchema = new mongoose.Schema({
  username:  { type: String, required: true, unique: true },
  password:  { type: String, required: true },
  name:      { type: String, required: true },
  email:     String,
  role:      { type: String, default: 'user', enum: ['user','admin'] },
  active:    { type: Boolean, default: true },
  expiresAt: Date,
  token:     String,
  lastLogin: Date,
  createdAt: { type: Date, default: Date.now }
});

const Signal = mongoose.model('Signal', SignalSchema);

// ─── إعدادات بوت سهم (بيقرأها البوت اللي على الكمبيوتر لحظياً) ───
const BotSettingsSchema = new mongoose.Schema({
  key:        { type: String, unique: true, default: 'sahm' },
  paused:     { type: Boolean, default: false },   // إيقاف طارئ
  dryRun:     { type: Boolean, default: true },    // تجربة من غير إرسال
  amount:     { type: Number,  default: 100 },     // مبلغ الصفقة $
  offsetPct:  { type: Number,  default: 0.5 },
  orderType:  { type: String,  default: 'market' },
  fundAccount:{ type: String,  default: '' },       // رقم المحفظة في سهم (مثلاً 800906239) // market أمر سوق / limit محدد     // سعر المحدد فوق الإشارة %
  tpPct:      { type: Number,  default: 5 },
  slPct:      { type: Number,  default: 3 },
  tpSource:   { type: String,  default: 'signal' },  // signal = الهدف والوقف من المؤشر / settings = النسب اللي هنا
  tpTolPct:   { type: Number,  default: 1.5 },
  tp1On:      { type: Boolean, default: true },   // هدف أول: بيع نصف الكمية عند نسبة من المسافة للهدف
  tp1Pct:     { type: Number,  default: 50 },     // نقطة الهدف الأول كنسبة من المسافة (50 = نص الطريق)
  tp1BE:      { type: Boolean, default: true },   // بعد الهدف الأول: الوقف على سعر الدخول       // سماحية الهدف: يبيع لو السعر وصل قبل الهدف بالنسبة دي
  trailOn:    { type: Boolean, default: false },   // هدف متحرك (Trailing)
  newsFilter: { type: Boolean, default: true },    // skip signals with dilution/distress news
  trailStart: { type: Number,  default: 5 },       // يبدأ لما الربح يوصل %
  trailPct:   { type: Number,  default: 2 },       // يبيع لو السعر رجع % من أعلى سعر
  minPrice:   { type: Number,  default: 3 },
  maxPrice:   { type: Number,  default: 5 },
  maxPerDay:  { type: Number,  default: 5 },
  session:    { type: String,  default: '' },      // نص اختيار الجلسة في سهم (فاضي = الافتراضي)
  heartbeat:  { type: Date,    default: null },    // آخر مرة البوت أكد إنه شغال
  botMode:    { type: String,  default: null },
  broker:     { type: String,  default: 'sahm' },  // الوسيط
  market:     { type: String,  default: 'US' },    // السوق: US أمريكي / SA سعودي
  sizeMode:   { type: String,  default: 'fixed', enum: ['fixed','percent'] },
  sizePct:    { type: Number,  default: 10 },      // % من المحفظة لو sizeMode=percent
  dailyProfitTarget: { type: Number, default: 0 }, // $ — 0 = بدون حد
  dailyLossLimit:    { type: Number, default: 0 }, // $ — 0 = بدون حد
  autoBracket:{ type: Boolean, default: true },    // إغلاق تلقائي: جني الربح/وقف الخسارة مع الشراء
  tgToken:    { type: String,  default: '' },
  tradePin:   { type: String,  default: '' },       // رمز التداول في سهم (بيطلبه بعد إرسال الأمر)
  tgChatId:   { type: String,  default: '' },
  brokerLoggedIn: { type: Boolean, default: false },
  account:    { type: Object,  default: null },    // {netAssets, buyingPower, currency, at} من البوت
  // ─── تسجيل دخول سهم من المنصة ───
  sahmPhone:  { type: String,  default: '' },      // رقم الجوال (بدون +966)
  sahmMethod: { type: String,  default: 'sms' },   // sms | whatsapp
  command:    { type: Object,  default: null },    // أمر للبوت: {id, type:'login'|'otp', code?}
  loginState: { type: String,  default: 'idle' },  // idle|sending|awaiting_otp|verifying|success|error
  loginMsg:   { type: String,  default: '' },
  orderState: { type: String,  default: '' },  // بيع من المنصة: working / preview / sent / error
  orderMsg:   { type: String,  default: '' },
  orderAt:    { type: Date },
  // ─── Sahm Open API (المفتاح العام بس — الخاص على السيرفر) ───
  apiPubKey:  { type: String,  default: '' },
  apiDevice:  { type: String,  default: '' },
  apiState:   { type: String,  default: '' },   // keyready | working | awaiting_code | bound | error
  apiMsg:     { type: String,  default: '' },
  apiBoundAt: { type: Date },
  apiLoginAt: { type: Date }
}, { timestamps: true, collection: 'botsettings' });
const BotSettings = mongoose.model('BotSettings', BotSettingsSchema);
const BotLog = mongoose.model('BotLog', new mongoose.Schema({
  level: { type: String, default: 'info' }, msg: String, at: { type: Date, default: Date.now }
}, { collection: 'botlogs' }));
async function getBotSettings() {
  return BotSettings.findOneAndUpdate({ key: 'sahm' }, { $setOnInsert: { key: 'sahm' } }, { upsert: true, new: true });
}
const User   = mongoose.model('User',   UserSchema);

// ─── كلمات المرور: بتتخزن مشفرة (scrypt) — والقديمة اللي متخزنة نص عادي بتتشفر أول ما صاحبها يدخل ───
function hashPw(pw) { const salt = crypto.randomBytes(16).toString('hex'); return 'scrypt$' + salt + '$' + crypto.scryptSync(String(pw), salt, 64).toString('hex'); }
function checkPw(stored, pw) {
  if (!stored || pw == null) return false;
  if (!stored.startsWith('scrypt$')) return stored === String(pw);
  const [, salt, h] = stored.split('$'), a = Buffer.from(h, 'hex'), b = crypto.scryptSync(String(pw), salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ─── Admin Init ────────────────────────────────
async function initAdmin() {
  try {
    const exists = await User.findOne({ username: 'admin' });
    if (!exists) {
      await User.create({ username:'admin', password:hashPw('admin123'), name:'Admin', email:'admin@millionaire.com', role:'admin', active:true });
      console.log('✅ Admin created');
    }
  } catch(e) {}
}

// ─── تحديد جلسة السوق ──────────────────────────
function getMarketSession() {
  const ny       = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const day      = ny.getDay();
  const totalMin = ny.getHours() * 60 + ny.getMinutes();
  if (day === 0 || day === 6) return 'closed';
  if (totalMin >= 240  && totalMin < 570)  return 'pre';
  if (totalMin >= 570  && totalMin < 960)  return 'market';
  if (totalMin >= 960  && totalMin < 1200) return 'post';
  return 'closed';
}

// ─── Polygon.io ────────────────────────────────
const POLYGON_KEY = process.env.POLYGON_KEY || 'RBT7Arouh5Y7kfqYWJazzDSKrJqyXZ7w';

async function getPolygonPrice(symbol) {
  return new Promise((resolve) => {
    const options = {
      hostname: 'api.polygon.io',
      path: `/v2/snapshot/locale/us/markets/stocks/tickers/${symbol.toUpperCase()}?apiKey=${POLYGON_KEY}`,
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0' }
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          const json   = JSON.parse(data);
          const ticker = json?.ticker;
          if (!ticker) return resolve(null);
          const price = ticker?.lastTrade?.p || ticker?.day?.c || ticker?.prevDay?.c || null;
          if (price) console.log(`🔷 Polygon: ${symbol} = $${price}`);
          resolve(price ? parseFloat(price) : null);
        } catch(e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

async function getStockAnalysis(symbol) {
  return new Promise((resolve) => {
    const options = {
      hostname: 'api.polygon.io',
      path: `/v2/aggs/ticker/${symbol}/prev?adjusted=true&apiKey=${POLYGON_KEY}`,
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0' }
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const r    = json?.results?.[0];
          if (!r) return resolve(null);
          const volume     = r.v || 0;
          const high       = r.h || 0;
          const low        = r.l || 0;
          const close      = r.c || 0;
          const open       = r.o || 0;
          const volatility = close > 0 ? ((high - low) / close * 100).toFixed(2) : 0;
          const change     = open  > 0 ? ((close - open) / open * 100).toFixed(2) : 0;
          const volOk   = volume >= 1000000;
          const atrOk   = parseFloat(volatility) >= 2;
          const priceOk = close >= 1;
          let liquidity = 'ضعيفة';
          if (volume >= 10000000)     liquidity = 'ممتازة';
          else if (volume >= 5000000) liquidity = 'جيدة جداً';
          else if (volume >= 1000000) liquidity = 'جيدة';
          resolve({
            suitable: volOk && atrOk && priceOk, volume,
            volatility: parseFloat(volatility), change: parseFloat(change),
            high, low, close, open, liquidity,
            reasons: { volume: volOk, atr: atrOk, price: priceOk }
          });
        } catch(e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

// ─── Binance ───────────────────────────────────
async function getBinanceSpotPrice(symbol) {
  return new Promise((resolve) => {
    https.get(`https://api.binance.com/api/v3/ticker/price?symbol=${symbol.toUpperCase()}`, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          resolve(json.price ? parseFloat(json.price) : null);
        } catch(e) { resolve(null); }
      });
    }).on('error', () => resolve(null));
  });
}

// ─── Bybit Config ──────────────────────────────
const BYBIT_API_KEY    = process.env.BYBIT_API_KEY    || '';
const BYBIT_API_SECRET = process.env.BYBIT_API_SECRET || '';
const BYBIT_BASE_URL   = process.env.BYBIT_TESTNET === 'true'
  ? 'api-testnet.bybit.com'
  : 'api.bybit.com';

function generateBybitSignature(timestamp, params) {
  const recvWindow  = '5000';
  const queryString = timestamp + BYBIT_API_KEY + recvWindow + JSON.stringify(params);
  return crypto.createHmac('sha256', BYBIT_API_SECRET).update(queryString).digest('hex');
}

function generateBybitGetSignature(timestamp, queryString) {
  const recvWindow = '5000';
  const str        = timestamp + BYBIT_API_KEY + recvWindow + queryString;
  return crypto.createHmac('sha256', BYBIT_API_SECRET).update(str).digest('hex');
}

// ─── جيب سعر Bybit ─────────────────────────────
async function getBybitPrice(symbol) {
  const bybitSymbol = symbol.toUpperCase().endsWith('USDT')
    ? symbol.toUpperCase()
    : symbol.toUpperCase() + 'USDT';

  return new Promise((resolve) => {
    https.get(`https://${BYBIT_BASE_URL}/v5/market/tickers?category=spot&symbol=${bybitSymbol}`, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          const json  = JSON.parse(data);
          const price = json?.result?.list?.[0]?.lastPrice;
          resolve(price ? parseFloat(price) : null);
        } catch(e) { resolve(null); }
      });
    }).on('error', () => resolve(null));
  });
}

// ─── ✅ جيب رصيد USDT المتاح ───────────────────
async function getBybitBalance() {
  if (!BYBIT_API_KEY || !BYBIT_API_SECRET) return null;

  const timestamp  = Date.now().toString();
  const qs         = 'accountType=UNIFIED';
  const signature  = generateBybitGetSignature(timestamp, qs);

  return new Promise((resolve) => {
    const options = {
      hostname: BYBIT_BASE_URL,
      path:     '/v5/account/wallet-balance?' + qs,
      method:   'GET',
      headers: {
        'X-BAPI-API-KEY':     BYBIT_API_KEY,
        'X-BAPI-TIMESTAMP':   timestamp,
        'X-BAPI-SIGN':        signature,
        'X-BAPI-RECV-WINDOW': '5000'
      }
    };

    const req = https.request(options, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          const json  = JSON.parse(data);
          const coins = json?.result?.list?.[0]?.coin || [];
          const usdt  = coins.find(c => c.coin === 'USDT');
          const avail = parseFloat(usdt?.availableToWithdraw || usdt?.walletBalance || 0);
          console.log(`💰 رصيد USDT المتاح: $${avail}`);
          resolve(avail);
        } catch(e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

// ─── ✅ تنفيذ أوردر Bybit ──────────────────────
async function placeBybitOrder(action, symbol) {
  if (!BYBIT_API_KEY || !BYBIT_API_SECRET) {
    console.log('⚠️ Bybit API غير مضبوط');
    return null;
  }

  const bybitSymbol = symbol.toUpperCase().endsWith('USDT')
    ? symbol.toUpperCase()
    : symbol.toUpperCase() + 'USDT';

  // جيب السعر الحالي
  const currentPrice = await getBybitPrice(symbol);
  if (!currentPrice) {
    console.error('❌ مش قادر يجيب السعر من Bybit');
    return null;
  }

  // ─── حساب الكمية ───────────────────────────
  let qty;
  const useAllBalance = process.env.USE_ALL_BALANCE === 'true';

  if (useAllBalance) {
    // اشتري بكل الرصيد المتاح
    const balance = await getBybitBalance();
    if (!balance || balance < 1) {
      console.error('❌ الرصيد غير كافٍ أو لا يمكن جلبه');
      return null;
    }
    const useAmount = balance - 1; // نترك 1 دولار للفيس
    qty = (useAmount / currentPrice).toFixed(6);
    console.log(`💰 شراء بكل الرصيد: $${useAmount} → ${qty} ${bybitSymbol} @ $${currentPrice}`);
  } else {
    // استخدم TRADE_AMOUNT بالدولار
    const tradeAmount = parseFloat(process.env.TRADE_AMOUNT) || 10;
    qty = (tradeAmount / currentPrice).toFixed(6);
    console.log(`💵 شراء بـ $${tradeAmount} → ${qty} ${bybitSymbol} @ $${currentPrice}`);
  }

  const params = {
    category:  'spot',
    symbol:    bybitSymbol,
    side:      action === 'BUY' ? 'Buy' : 'Sell',
    orderType: 'Market',
    qty:       qty
  };

  const timestamp = Date.now().toString();
  const signature = generateBybitSignature(timestamp, params);

  return new Promise((resolve) => {
    const body    = JSON.stringify(params);
    const options = {
      hostname: BYBIT_BASE_URL,
      path:     '/v5/order/create',
      method:   'POST',
      headers: {
        'Content-Type':       'application/json',
        'X-BAPI-API-KEY':     BYBIT_API_KEY,
        'X-BAPI-TIMESTAMP':   timestamp,
        'X-BAPI-SIGN':        signature,
        'X-BAPI-RECV-WINDOW': '5000'
      }
    };

    const req = https.request(options, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.retCode === 0) {
            console.log(`✅ Bybit Order نجح: ${action} ${bybitSymbol} qty:${qty}`);
          } else {
            console.error(`❌ Bybit Error: ${json.retMsg}`);
          }
          resolve(json);
        } catch(e) { resolve(null); }
      });
    });
    req.on('error', (e) => { console.error('❌ Bybit Request Error:', e.message); resolve(null); });
    req.write(body);
    req.end();
  });
}

// ─── NewsAPI ────────────────────────────────────
const NEWS_API_KEY = process.env.NEWS_API_KEY || '854ddf963cba41048bf747785ac26ebd';

async function getNewsForSymbol(symbol) {
  const query = symbol.replace(/USDT$/i,'').replace(/USD$/i,'');
  return new Promise((resolve) => {
    const p = `/v2/everything?q=${encodeURIComponent(query)}&language=en&sortBy=publishedAt&pageSize=10&apiKey=${NEWS_API_KEY}`;
    const options = {
      hostname: 'newsapi.org',
      path: p,
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0' }
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          const json     = JSON.parse(data);
          const articles = (json.articles || []).map(a => ({
            title:       a.title,
            description: a.description,
            url:         a.url,
            publishedAt: a.publishedAt,
            source:      a.source?.name
          }));
          resolve(articles);
        } catch(e) { resolve([]); }
      });
    });
    req.on('error', () => resolve([]));
    req.end();
  });
}

// ─── Claude AI — Sentiment ─────────────────────
async function analyzeSentiment(symbol, articles) {
  if (!articles.length) return { score: 50, label: 'محايد' };
  try {
    const headlines = articles.map((a,i) => `${i+1}. ${a.title}`).join('\n');
    const prompt = `أنت محلل مالي. حلل مشاعر هذه الأخبار المتعلقة بـ ${symbol} وأعطني:
1. نسبة مئوية من 0 إلى 100
2. تصنيف: إيجابي أو سلبي أو محايد

الأخبار:
${headlines}

أجب بـ JSON فقط:
{"score": 75, "label": "إيجابي"}`;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type':      'application/json',
        'x-api-key':         process.env.ANTHROPIC_API_KEY || '',
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model:      'claude-haiku-4-5-20251001',
        max_tokens: 100,
        messages:   [{ role: 'user', content: prompt }]
      })
    });
    const data  = await response.json();
    const text  = data?.content?.[0]?.text || '{"score":50,"label":"محايد"}';
    const clean = text.replace(/```json|```/g, '').trim();
    return JSON.parse(clean);
  } catch(e) {
    return { score: 50, label: 'محايد' };
  }
}

async function updateSentiment(signal) {
  try {
    const articles = await getNewsForSymbol(signal.symbol);
    const result   = await analyzeSentiment(signal.symbol, articles);
    await Signal.findByIdAndUpdate(signal._id, {
      sentiment:      result.score,
      sentimentLabel: result.label,
      sentimentNews:  articles.slice(0, 5),
      sentimentAt:    new Date()
    });
    console.log(`📰 Sentiment ${signal.symbol}: ${result.score}% ${result.label}`);
  } catch(e) {
    console.error('❌ Sentiment error:', e.message);
  }
}

// ─── Yahoo Finance ─────────────────────────────
async function getYahooPrice(symbol) {
  let yahooSym = symbol;
  if (/USDT$/i.test(symbol)) yahooSym = symbol.replace(/USDT$/i, '') + '-USD';

  const price1 = await new Promise((resolve) => {
    const options = {
      hostname: 'query1.finance.yahoo.com',
      path: `/v7/finance/quote?symbols=${encodeURIComponent(yahooSym)}&region=US`,
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          const json  = JSON.parse(data);
          const quote = json?.quoteResponse?.result?.[0];
          if (!quote) return resolve(null);
          const session = getMarketSession();
          if (session === 'pre'  && quote.preMarketPrice)  return resolve(parseFloat(quote.preMarketPrice));
          if (session === 'post' && quote.postMarketPrice) return resolve(parseFloat(quote.postMarketPrice));
          resolve(quote.regularMarketPrice ? parseFloat(quote.regularMarketPrice) : null);
        } catch(e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.end();
  });

  if (price1) { console.log(`📈 Yahoo v7: ${symbol} = $${price1}`); return price1; }

  const price2 = await new Promise((resolve) => {
    const options = {
      hostname: 'query2.finance.yahoo.com',
      path: `/v8/finance/chart/${encodeURIComponent(yahooSym)}?interval=1m&range=1d`,
      method: 'GET',
      headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' }
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          const meta = json?.chart?.result?.[0]?.meta;
          if (!meta) return resolve(null);
          const session = getMarketSession();
          if (session === 'pre'  && meta.preMarketPrice)  return resolve(parseFloat(meta.preMarketPrice));
          if (session === 'post' && meta.postMarketPrice) return resolve(parseFloat(meta.postMarketPrice));
          resolve(meta.regularMarketPrice ? parseFloat(meta.regularMarketPrice) : null);
        } catch(e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.end();
  });

  if (price2) { console.log(`📈 Yahoo v8: ${symbol} = $${price2}`); return price2; }
  return null;
}

// ─── Smart Price ───────────────────────────────
async function getStockPrice(symbol) {
  const exchange = process.env.EXCHANGE || 'binance';
  if (exchange === 'bybit' && BYBIT_API_KEY) {
    const bybitPrice = await getBybitPrice(symbol);
    if (bybitPrice) { console.log(`🟡 Bybit: ${symbol} = $${bybitPrice}`); return bybitPrice; }
  }

  const binancePrice = await getBinanceSpotPrice(symbol);
  if (binancePrice) { console.log(`💹 Binance: ${symbol} = $${binancePrice}`); return binancePrice; }

  const yahooPrice = await getYahooPrice(symbol);
  if (yahooPrice) return yahooPrice;

  const polygonPrice = await getPolygonPrice(symbol);
  if (polygonPrice) return polygonPrice;

  console.log(`⚠️ لا سعر متاح لـ ${symbol}`);
  return null;
}

// ─── Auto Update كل 60 ثانية ──────────────────
async function updateCurrentPrices() {
  try {
    const openSignals = await Signal.find({ status: 'open' });
    if (!openSignals.length) return;

    const session = getMarketSession();
    console.log(`🕐 جلسة السوق: ${session}`);

    for (const signal of openSignals) {
      const price = await getStockPrice(signal.symbol);
      if (!price) { console.log(`⚠️ لا سعر لـ ${signal.symbol}`); continue; }

      const update = { currentPrice: price, priceSession: session };

      if (signal.action === 'BUY') {
        if (!(signal.peak >= price)) update.peak = price;
        if (signal.tp && price >= signal.tp) {
          Object.assign(update, { status:'target', closePrice:price, closedAt:new Date() });
          console.log(`🎯 هدف! ${signal.symbol} @ $${price}`);
        } else if (signal.sl && price <= signal.sl) {
          Object.assign(update, { status:'stopped', closePrice:price, closedAt:new Date() });
          console.log(`🛑 وقف! ${signal.symbol} @ $${price}`);
        }
      } else if (signal.action === 'SELL') {
        if (signal.tp && price <= signal.tp) {
          Object.assign(update, { status:'target', closePrice:price, closedAt:new Date() });
          console.log(`🎯 هدف! ${signal.symbol} @ $${price}`);
        } else if (signal.sl && price >= signal.sl) {
          Object.assign(update, { status:'stopped', closePrice:price, closedAt:new Date() });
          console.log(`🛑 وقف! ${signal.symbol} @ $${price}`);
        }
      }

      await Signal.findByIdAndUpdate(signal._id, update);
    }
    console.log(`🔄 تحديث ${openSignals.length} إشارة — جلسة: ${session}`);
  } catch(e) { console.error('❌ updateCurrentPrices:', e.message); }
}

mongoose.connection.once('open', () => {
  initAdmin();
  // فهارس لكل الاستعلامات اللي المنصة بتعملها كل ثواني — من غيرها قاعدة البيانات بتقرا الجدول كله كل مرة
  const ix = (c, spec) => mongoose.connection.collection(c).createIndex(spec).catch((e) => console.log('index ' + c + ': ' + e.message));
  ix('signals', { receivedAt: -1 }); ix('signals', { 'tradeResult.broker': 1, 'tradeResult.at': -1 });
  ix('botpositions', { status: 1, openedAt: -1 }); ix('botpositions', { signalId: 1 }); ix('botpositions', { symbol: 1, status: 1 }); ix('botpositions', { closedAt: -1 });
  ix('botlogs', { at: -1 }); ix('sahmorders', { symbol: 1, side: 1, time: -1 }); ix('sahmorders', { market: 1, time: -1 }); ix('webhooklogs', { at: -1 }); ix('users', { token: 1 });
  getBotSettings().then(setTelegramFromSettings).catch(() => {});
  updateCurrentPrices();
  setInterval(updateCurrentPrices, 60000);

  // ─── قراءة إيميلات TradingView لحظياً (عرض فقط — بدون تنفيذ صفقات) ───
  startEmailImporter(Signal, {
    onNew: (s) => sendTelegram(
      '📧 إشارة من الإيميل <b>' + s.symbol + '</b>\n\n' +
      '💰 دخول: <b>$' + s.price + '</b>\n' +
      (s.tp  ? '🎯 هدف 1: <b>$' + s.tp  + '</b>\n' : '') +
      (s.tp2 ? '🎯 هدف 2: <b>$' + s.tp2 + '</b>\n' : '') +
      '⚡ ' + s.strategy
    )
  });
});

// ─── Auth ──────────────────────────────────────
// كاش للجلسات في الذاكرة (30 ث) — من غير كده كل طلب كان بيستنى رحلة لقاعدة البيانات قبل ما يبدأ
const authCache = new Map();
const authCacheClear = () => authCache.clear();
async function auth(req, res, next) {
  const token = req.headers['x-auth-token'];
  if (!token) return res.status(401).json({ error: 'غير مصرح' });
  const hit = authCache.get(token);
  let user = hit && Date.now() - hit.at < 30000 ? hit.user : null;
  if (!user) {
    user = await User.findOne({ token, active: true });
    if (user) authCache.set(token, { user, at: Date.now() }); else authCache.delete(token);
  }
  if (!user) return res.status(401).json({ error: 'جلسة منتهية' });
  if (user.expiresAt && new Date(user.expiresAt) < new Date())
    return res.status(403).json({ error: 'انتهى الاشتراك' });
  req.user = user;
  next();
}
async function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'ليس لديك صلاحية' });
  next();
}

// ─── Auth Routes ───────────────────────────────
app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const user = await User.findOne({ username });
    if (!user || !checkPw(user.password, password)) return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور خاطئة' });
    if (!user.active) return res.status(403).json({ error: 'الحساب موقوف' });
    if (user.expiresAt && new Date(user.expiresAt) < new Date())
      return res.status(403).json({ error: 'انتهى اشتراكك' });
    if (!user.password.startsWith('scrypt$')) user.password = hashPw(password);
    // نفس الجلسة على أكتر من جهاز — تسجيل دخول جديد ما يطردش الجهاز التاني
    if (!user.token) user.token = crypto.randomBytes(32).toString('hex');
    user.lastLogin = new Date();
    await user.save();
    res.json({ token: user.token, name: user.name, role: user.role, expiresAt: user.expiresAt });
  } catch(e) { res.status(500).json({ error: 'خطأ في السيرفر' }); }
});

app.post('/api/logout', auth, async (req, res) => {
  req.user.token = null;
  await req.user.save();
  authCacheClear();
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => {
  res.json({ name: req.user.name, role: req.user.role, expiresAt: req.user.expiresAt });
});

app.put('/api/me/password', auth, async (req, res) => {
  const { oldPassword, newPassword } = req.body;
  if (!newPassword || String(newPassword).length < 6) return res.status(400).json({ error: 'كلمة المرور الجديدة لازم 6 حروف على الأقل' });
  if (!checkPw(req.user.password, oldPassword)) return res.status(400).json({ error: 'كلمة المرور القديمة خاطئة' });
  req.user.password = hashPw(newPassword);
  await req.user.save();
  res.json({ ok: true });
});

// ─── Signals ───────────────────────────────────
app.get('/api/signals', auth, async (req, res) => {
  const query = { receivedAt: { $gte: req.user.createdAt || new Date(0) } };
  if (req.user.role === 'admin') delete query.receivedAt;
  const lim = Math.min(500, Math.max(1, parseInt(req.query.limit) || 500));
  const signals = await Signal.find(query).sort({ receivedAt: -1 }).limit(lim).lean();
  res.json(signals);
});

app.put('/api/signals/:id', auth, adminOnly, async (req, res) => {
  try {
    const { status, closePrice } = req.body;
    const sig = await Signal.findByIdAndUpdate(req.params.id, { status, closePrice, closedAt: new Date() }, { new: true });
    res.json({ ok: true, signal: sig });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/signals/:id', auth, adminOnly, async (req, res) => {
  await Signal.findByIdAndDelete(req.params.id);
  res.json({ ok: true });
});

app.post('/api/signals/delete-many', auth, adminOnly, async (req, res) => {
  const { ids } = req.body;
  await Signal.deleteMany({ _id: { $in: ids } });
  res.json({ ok: true });
});

// ─── Prices API ────────────────────────────────
app.get('/api/prices', auth, async (req, res) => {
  const { symbols } = req.query;
  if (!symbols) return res.json({});
  const syms   = symbols.split(',').filter(Boolean);
  const result = {};
  for (const sym of syms) {
    const price = await getStockPrice(sym);
    if (price) result[sym.toUpperCase()] = price;
  }
  res.json(result);
});

// ─── ✅ TradingView Webhook ─────────────────────
// Webhook: بيقبل JSON حتى لو TradingView بعته كنص (text/plain) أو فيه كلام زيادة حوالين الـ JSON
// وكل طلب بيتسجّل في webhooklogs عشان نعرف TradingView وصل ولا لأ
// TradingView بيستنى الرد 3 ثواني بس — بنرد فوراً وبعدين نعالج الإشارة في الخلفية (الحفظ في Mongo والتليجرام بياخدوا وقت)
app.post('/webhook', express.text({ type: () => true, limit: '64kb' }), (req, res) => {
  res.json({ ok: true, received: true });
  const fake = { json: () => {}, status: () => fake };      // الردود جوه المعالجة مبقاش ليها لازمة
  handleWebhook(req, fake).catch((e) => console.error('webhook error:', e.message));
});

async function handleWebhook(req, res) {
  const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
  const wlog = (result) => mongoose.connection.collection('webhooklogs').insertOne({
    at: new Date(), ip: req.headers['x-forwarded-for'] || req.ip, ctype: req.headers['content-type'] || '', raw: raw.slice(0, 2000), result }).catch(() => {});
  try {
    let data = {};
    try { data = JSON.parse(raw); } catch (_) { const m = raw.match(/\{[\s\S]*\}/); if (m) { try { data = JSON.parse(m[0]); } catch (_) {} } }
    // رسالة مؤشر RSI7 Buy النصية (اللي بتروح الإيميل): "🟢 إشارة شراء: SOUN / سعر الدخول المقترح: 2.61 / الهدف الأول (+5%): 2.74"
    if (!data.action && /إشارة شراء/.test(raw)) {
      const num = (re) => { const m = raw.match(re); return m ? parseFloat(m[1]) : NaN; };
      const sym = (raw.match(/إشارة شراء:\s*([A-Z0-9.\-:]+)/i) || [])[1];
      const price = num(/سعر الدخول المقترح:\s*([\d.]+)/), tp = num(/الهدف الأول[^:]*:\s*([\d.]+)/);
      // وقف المؤشر من نص الرسالة (لو موجود): "وقف الخسارة: 1.90" / "الوقف: 1.90" / "Stop Loss: 1.90" / "SL: 1.90"
      const slMsg = num(/(?:وقف(?:\s*الخسارة)?|الوقف|stop(?:\s*loss)?|\bSL\b)[^:\n\d]{0,25}:\s*\$?\s*([\d.]+)/i);
      if (sym && price > 0) {
        const bs = await BotSettings.findOne({ key: 'sahm' }).lean().catch(() => null);
        const slPct = (bs && bs.slPct) || 3;
        const slInd = slMsg > 0 && slMsg < price;   // وقف صحيح أقل من سعر الدخول
        data = { action: 'BUY', symbol: sym, price, tp: tp > 0 ? tp : undefined,
          sl: slInd ? slMsg : +(price * (1 - slPct / 100)).toFixed(4), strategy: 'RSI7 Buy (مؤشر)', _slFromMsg: slInd };
      }
    }
    // تنبيه "حقق الهدف الأول" من المؤشر = خروج
    if (!data.action && /حقق الهدف الأول/.test(raw)) {
      const sym = (raw.match(/✓\s*([A-Z0-9.\-:]+)\s*حقق/i) || [])[1];
      const px = parseFloat((raw.match(/حقق الهدف الأول:\s*([\d.]+)/) || [])[1]);
      if (sym) data = { action: 'CLOSE', symbol: sym, price: px, result: 'TP' };
    }
    // تنبيه "حقق الهدف الثاني" = معلومة بس (البوت بيكون باع عند الأول)
    if (!data.action && /حقق الهدف الثاني/.test(raw)) { wlog('ℹ️ هدف تاني — للعلم بس'); return res.json({ ok: true, ignored: 'tp2' }); }
    // أي رسالة مش مفهومة: بنرد 200 (مش 400) عشان TradingView ما يعتبرش الـ webhook بايظ ويوقّفه
    if (!data.action || !data.symbol) { wlog('⚠️ رسالة مش مفهومة — اتسجلت بس'); return res.json({ ok: true, ignored: 'unrecognized' }); }
    data.action = String(data.action); data.symbol = String(data.symbol).replace(/^[A-Z]+:/i, '');
    wlog('✅ ' + data.action.toUpperCase() + ' ' + data.symbol.toUpperCase() + ' @ ' + data.price);

    // 🔴 EXIT من المؤشر: البوت يبيع كل الكمية المفتوحة على السهم (من صفقات نفس الاستراتيجية بس)
    //    ولو أمر الشراء لسه ما اتنفذش: بيتعلّم 'بيع' — أول ما يتنفذ البوت يبيعه على طول
    if (data.action.toUpperCase() === 'EXIT') {
      const sym = data.symbol.toUpperCase(), strat = data.strategy ? String(data.strategy) : null;
      const ids = (await Signal.find({ symbol: sym, action: 'BUY', ...(strat ? { strategy: strat } : {}) }).sort({ _id: -1 }).limit(50).select('_id').lean()).map((x) => x._id);
      const r = ids.length ? await mongoose.connection.collection('botpositions').updateMany(
        { symbol: sym, status: { $in: ['open', 'pending', 'unfilled', 'rejected'] }, signalId: { $in: ids } },
        { $set: { action: 'sell', actionAt: new Date(), exitBy: strat || 'EXIT' } }) : { modifiedCount: 0 };
      const os = await Signal.findOne({ symbol: sym, status: 'open', ...(strat ? { strategy: strat } : {}) }).sort({ _id: -1 });
      if (os) { const px = parseFloat(data.price) || os.currentPrice; await Signal.updateOne({ _id: os._id }, { status: px >= os.price ? 'target' : 'stopped', closedAt: new Date(), closePrice: px }); }
      wlog('🔴 EXIT ' + sym + ' — صفقات البوت اللي هتتباع: ' + (r.modifiedCount || 0));
      return res.json({ ok: true, exit: r.modifiedCount || 0 });
    }

    // 🚫 صفقة واحدة بس لكل سهم من نفس الاستراتيجية — إشارة شراء جديدة من نفس الاستراتيجية بتتجاهل
    // ➕ متوسط: إشارة من استراتيجية تانية مسموحة (بحد أقصى صفقتين على السهم) — كل صفقة بهدفها ووقفها، والكاش بيتفحص في البوت
    if (data.action.toUpperCase() === 'BUY') {
      const symU = data.symbol.toUpperCase();
      const strat = String(data.strategy || '');
      const busyL = await mongoose.connection.collection('botpositions').find({ symbol: symU, status: { $in: ['open', 'pending'] } }).toArray();
      if (busyL.length) {
        const sids = busyL.map((b) => b.signalId).filter(Boolean);
        const sigs = sids.length ? await Signal.find({ _id: { $in: sids } }).select('strategy').lean() : [];
        const stratOf = (b) => b.strategy || ((sigs.find((x) => String(x._id) === String(b.signalId)) || {}).strategy) || '';
        const same = !strat || busyL.some((b) => { const s = stratOf(b); return !s || s === strat; });
        const busy = busyL[0];
        if (same || busyL.length >= 2) {
          wlog('🚫 تجاهل BUY ' + symU + ' — فيه صفقة لسه ' + (busy.status === 'open' ? 'مفتوحة' : 'مستنية التنفيذ') + ' على نفس السهم' + (busyL.length >= 2 ? ' (صفقتين — الحد الأقصى)' : ' من نفس الاستراتيجية'));
          return res.json({ ok: true, ignored: 'position-open' });
        }
        wlog('➕ BUY ' + symU + ' تاني (متوسط) — من استراتيجية مختلفة: ' + strat + ' / المفتوحة: ' + busyL.map(stratOf).join(', '));
      }
    }

    if (['STOPPED','CLOSED','CLOSE'].includes(data.action.toUpperCase())) {
      const result    = (data.result || '').toUpperCase();
      const newStatus = result === 'TP' ? 'target' : 'stopped';
      await Signal.findOneAndUpdate(
        { symbol: data.symbol.toUpperCase(), status: 'open' },
        { status: newStatus, closedAt: new Date(), closePrice: data.price }
      );
      console.log(`🔒 ${data.action} ${data.symbol} | Result: ${result} → ${newStatus}`);
      return res.json({ ok: true, status: newStatus });
    }

    const entry    = parseFloat(data.price);
    const sl       = parseFloat(data.sl) || parseFloat((entry * 0.98).toFixed(4));
    const tps      = cleanTps(data.tps, entry);
    const tp       = tps ? tps[tps.length - 1] : (parseFloat(data.tp) || parseFloat((entry * 1.05).toFixed(4)));
    const session  = getMarketSession();
    const exchange = process.env.EXCHANGE || 'binance';

    const signal = await Signal.create({
      symbol:       data.symbol.toUpperCase(),
      action:       data.action.toUpperCase(),
      price:        entry,
      sl, tp,
      levelsFromAlert: (parseFloat(data.tp) > 0 || !!tps) && parseFloat(data.sl) > 0 && (data.strategy !== 'RSI7 Buy (مؤشر)' || !!data._slFromMsg),
      tps:          tps || undefined,
      currentPrice: entry,
      strategy:     data.strategy || 'TradingView',
      priceSession: session,
      status:       'open',
      receivedAt:   new Date(),
      exchange
    });

    console.log(`📡 ${signal.action} ${signal.symbol} @ $${entry} | جلسة: ${session} | منصة: ${exchange}`);

    // ─── تنفيذ أوردر Bybit ─────────────────────
    const bybitEnabled = process.env.BYBIT_TRADING === 'true';
    if (bybitEnabled && BYBIT_API_KEY && exchange === 'bybit') {
      placeBybitOrder(signal.action, signal.symbol).then(async (result) => {
        if (result) {
          await Signal.findByIdAndUpdate(signal._id, { tradeResult: result });
          console.log(`🤖 Bybit تداول آلي: ${signal.action} ${signal.symbol}`);
        }
      }).catch(console.error);
    }

    // ─── السعر الفوري ──────────────────────────
    getStockPrice(signal.symbol).then(async (livePrice) => {
      if (livePrice) {
        await Signal.findByIdAndUpdate(signal._id, { currentPrice: livePrice, priceSession: session });
        console.log(`⚡ السعر الفوري لـ ${signal.symbol}: $${livePrice}`);
      }
    }).catch(console.error);

    updateSentiment(signal).catch(console.error);

    // ─── Telegram ──────────────────────────────
    const isBuy        = signal.action === 'BUY';
    const slPct        = entry > 0 && sl > 0 ? ((Math.abs(entry - sl) / entry) * 100).toFixed(2) : '0';
    const tpPct        = entry > 0 && tp > 0 ? ((Math.abs(tp - entry) / entry) * 100).toFixed(2) : '0';
    const sessionLabel  = session === 'pre' ? '🌅 قبل السوق' : session === 'post' ? '🌙 بعد السوق' : '📈 خلال السوق';
    const exchangeLabel = exchange === 'bybit' ? '🟡 Bybit' : '🟠 Binance';
    const balanceMode   = process.env.USE_ALL_BALANCE === 'true' ? '💰 كل الرصيد' : `💵 $${process.env.TRADE_AMOUNT || 10}`;
    const tgMsg = (isBuy ? '🟢 شراء' : '🔴 بيع') + ' <b>' + signal.symbol + '</b>\n\n' +
                  '💰 دخول: <b>$' + entry + '</b>\n' +
                  '🎯 هدف: <b>$' + tp + '</b> (+' + tpPct + '%)\n' +
                  '🛑 وقف: <b>$' + sl + '</b> (-' + slPct + '%)\n' +
                  '⚡ استراتيجية: ' + signal.strategy + '\n' +
                  exchangeLabel + ' | ' + balanceMode + '\n' +
                  sessionLabel + '\n\n' +
                  '🕐 ' + new Date().toLocaleString('ar');
    sendTelegram(tgMsg).catch(console.error);

    res.json({ ok: true, signal });
  } catch(e) {
    console.error('webhook:', e.message);
    mongoose.connection.collection('webhooklogs').insertOne({ at: new Date(), raw: raw.slice(0, 2000), result: '❌ خطأ: ' + e.message }).catch(() => {});
  }
}

// ─── Admin ─────────────────────────────────────
app.get('/api/admin/users', auth, adminOnly, async (req, res) => {
  res.json(await User.find().select('-token -password'));
});

app.post('/api/admin/users', auth, adminOnly, async (req, res) => {
  try {
    const { username, password, name, email, days } = req.body;
    const expiresAt = days ? new Date(Date.now() + days * 86400000) : null;
    if (!username || !password || !name) return res.status(400).json({ error: 'اسم المستخدم وكلمة المرور والاسم مطلوبين' });
    const user = await User.create({ username, password: hashPw(password), name, email, role:'user', active:true, expiresAt });
    res.json({ ok: true, user: { _id: user._id, username: user.username, name: user.name } });
  } catch(e) {
    if (e.code === 11000) return res.status(400).json({ error: 'اسم المستخدم موجود' });
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/admin/users/:id', auth, adminOnly, async (req, res) => {
  try {
    const { active, days, password, name } = req.body;
    const update = {};
    if (active !== undefined) update.active = active;
    if (days)     update.expiresAt = new Date(Date.now() + days * 86400000);
    if (password) update.password = hashPw(password);
    if (name)     update.name = name;
    await User.findByIdAndUpdate(req.params.id, update);
    authCacheClear();
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/admin/users/:id', auth, adminOnly, async (req, res) => {
  await User.findByIdAndDelete(req.params.id);
  authCacheClear();
  res.json({ ok: true });
});

app.delete('/api/admin/signals', auth, adminOnly, async (req, res) => {
  await Signal.deleteMany({});
  res.json({ ok: true });
});

app.post('/api/admin/signals', auth, adminOnly, async (req, res) => {
  try {
    const { symbol, action, price, sl, tp, strategy } = req.body;
    const fromInd = req.body.levelsFromAlert === true && parseFloat(tp) > 0 && parseFloat(sl) > 0;   // إعادة طلب بنفس هدف ووقف المؤشر
    const entry = parseFloat(price);
    const slVal = parseFloat(sl) || parseFloat((entry * 0.98).toFixed(4));
    const tps = fromInd ? cleanTps(req.body.tps, entry) : null;
    const tpVal = tps ? tps[tps.length - 1] : (parseFloat(tp) || parseFloat((entry * 1.05).toFixed(4)));
    const signal = await Signal.create({
      symbol: symbol.toUpperCase(), action: action.toUpperCase(),
      price: entry, sl: slVal, tp: tpVal, levelsFromAlert: fromInd, tps: tps || undefined,
      strategy: strategy || 'Manual', status: 'open', receivedAt: new Date()
    });
    res.json({ ok: true, signal });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Stats ─────────────────────────────────────
app.get('/api/stats', auth, async (req, res) => {
  const total   = await Signal.countDocuments();
  const open    = await Signal.countDocuments({ status:'open' });
  const target  = await Signal.countDocuments({ status:'target' });
  const stopped = await Signal.countDocuments({ status:'stopped' });
  const winRate = total > 0 ? ((target / (target + stopped)) * 100).toFixed(1) : 0;
  res.json({ total, open, target, stopped, winRate });
});

// ─── Stock Analysis API ─────────────────────────
app.get('/api/analysis/:id', auth, async (req, res) => {
  try {
    const sig = await Signal.findById(req.params.id).select('analysis analysisAt symbol');
    if (!sig) return res.status(404).json({ error: 'مش موجود' });
    const needsUpdate = !sig.analysisAt || (Date.now() - new Date(sig.analysisAt)) > 6 * 3600000;
    if (needsUpdate) {
      const result = await getStockAnalysis(sig.symbol);
      if (result) {
        await Signal.findByIdAndUpdate(req.params.id, { analysis: result, analysisAt: new Date() });
        return res.json({ ok: true, analysis: result, symbol: sig.symbol });
      }
    }
    res.json({ ok: true, analysis: sig.analysis, symbol: sig.symbol });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Sentiment API ──────────────────────────────
app.get('/api/sentiment/:id', auth, async (req, res) => {
  try {
    const sig = await Signal.findById(req.params.id).select('sentiment sentimentLabel sentimentNews sentimentAt symbol');
    if (!sig) return res.status(404).json({ error: 'مش موجود' });
    res.json(sig);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/sentiment/:id/refresh', auth, async (req, res) => {
  try {
    const sig = await Signal.findById(req.params.id);
    if (!sig) return res.status(404).json({ error: 'مش موجود' });
    updateSentiment(sig).catch(console.error);
    res.json({ ok: true, message: 'جارٍ التحليل...' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Bybit Status API ──────────────────────────
app.get('/api/bybit/status', auth, adminOnly, async (req, res) => {
  const configured    = !!(BYBIT_API_KEY && BYBIT_API_SECRET);
  const exchange      = process.env.EXCHANGE || 'binance';
  const trading       = process.env.BYBIT_TRADING === 'true';
  const testnet       = process.env.BYBIT_TESTNET === 'true';
  const useAllBalance = process.env.USE_ALL_BALANCE === 'true';
  let balance = null;
  if (configured) balance = await getBybitBalance().catch(() => null);
  res.json({ configured, exchange, trading, testnet, useAllBalance, balance, baseUrl: BYBIT_BASE_URL });
});

// ─── Pages ─────────────────────────────────────
app.get('/',         (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/admin',    (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/settings', (req, res) => res.sendFile(path.join(__dirname, 'public', 'settings.html')));
app.get('/reports',  (req, res) => res.sendFile(path.join(__dirname, 'public', 'reports.html')));
app.get('/bot',      (req, res) => res.sendFile(path.join(__dirname, 'public', 'bot.html')));

// ─── بوت سهم: الإعدادات والصفقات ─────────────
const maskSettings = (s) => {
  const o = s.toObject ? s.toObject() : { ...s };
  o.tgTokenSet = !!o.tgToken;
  o.tgToken = o.tgToken ? '••••' + o.tgToken.slice(-4) : '';
  o.tradePinSet = !!o.tradePin; o.tradePin = '';   // الرمز ما بيرجعش للصفحة أبداً
  if (o.command) o.command = { type: o.command.type };   // (الأمر بيتبعت للصفحة من غير أي بيانات زي الباسورد المتشفر)
  return o;
};

app.get('/api/bot/settings', auth, adminOnly, async (req, res) => {
  try { res.json(maskSettings(await getBotSettings())); } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/bot/settings', auth, adminOnly, async (req, res) => {
  try {
    const b = req.body || {};
    const num = (v, min, max) => { const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : undefined; };
    const bool = (v) => typeof v === 'boolean' ? v : undefined;
    const str = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) : undefined;
    const upd = {
      paused: bool(b.paused), dryRun: bool(b.dryRun), autoBracket: bool(b.autoBracket),
      broker:    ['sahm','sahm-vps'].includes(b.broker) ? b.broker : undefined,
      market:    ['US','SA'].includes(b.market) ? b.market : undefined,
      sizeMode:  ['fixed','percent'].includes(b.sizeMode) ? b.sizeMode : undefined,
      sizePct:   num(b.sizePct, 0.1, 100),
      amount:    num(b.amount, 1, 1000000),
      offsetPct: num(b.offsetPct, 0, 5),
      orderType: ['market','limit'].includes(b.orderType) ? b.orderType : undefined,
      fundAccount: typeof b.fundAccount === 'string' ? b.fundAccount.replace(/\D/g, '').slice(0, 15) : undefined,
      sahmPhone: typeof b.sahmPhone === 'string' ? (b.sahmPhone.replace(/\D/g, '').replace(/^966/, '').replace(/^0/, '').slice(0, 10) || undefined) : undefined,
      tpPct:     num(b.tpPct, 0.1, 100),
      slPct:     num(b.slPct, 0.1, 100),
      tpSource:  ['signal','settings'].includes(b.tpSource) ? b.tpSource : undefined,
      tpTolPct:  num(b.tpTolPct, 0, 20),
      tp1On:     bool(b.tp1On),
      tp1Pct:    num(b.tp1Pct, 10, 90),
      tp1BE:     bool(b.tp1BE),
      trailOn:   bool(b.trailOn),
      newsFilter: bool(b.newsFilter),
      trailStart: num(b.trailStart, 0, 100),
      trailPct:  num(b.trailPct, 0.1, 50),
      minPrice:  num(b.minPrice, 0, 100000),
      maxPrice:  num(b.maxPrice, 0, 100000),
      maxPerDay: num(b.maxPerDay, 0, 100),
      dailyProfitTarget: num(b.dailyProfitTarget, 0, 10000000),
      dailyLossLimit:    num(b.dailyLossLimit, 0, 10000000),
      session:   str(b.session, 60),
      tgChatId:  str(b.tgChatId, 40)
    };
    // التوكن: بيتحفظ بس لو اتكتب توكن جديد (مش النسخة المخفية)
    if (typeof b.tgToken === 'string' && b.tgToken.trim() && !b.tgToken.startsWith('••••')) upd.tgToken = b.tgToken.trim();
    if (typeof b.tradePin === 'string' && /^\d{4,8}$/.test(b.tradePin.trim())) upd.tradePin = b.tradePin.trim();
    Object.keys(upd).forEach(k => upd[k] === undefined && delete upd[k]);
    const s = await BotSettings.findOneAndUpdate({ key: 'sahm' }, { $set: upd }, { upsert: true, new: true });
    setTelegramFromSettings(s);
    if (upd.tgToken) ensureTgWebhook().catch(() => {});
    if ('paused' in upd || 'dryRun' in upd) {
      const m = `🤖 بوت سهم: ${s.paused ? '⏸ متوقف' : '▶️ شغال'} | ${s.dryRun ? '🧪 تجربة' : '💵 تنفيذ حقيقي'}`;
      sendTelegram(m).catch(() => {});
      BotLog.create({ msg: 'من المنصة: ' + m }).catch(() => {});
    }
    res.json(maskSettings(s));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/bot/test-telegram', auth, adminOnly, async (req, res) => {
  const r = await sendTelegram('✅ تجربة: تليجرام متصل بمنصة MILLIONAIRE');
  res.json({ ok: !!(r && r.ok), error: r && !r.ok ? r.description : (r ? null : 'بيانات تليجرام ناقصة') });
});

// إحصائيات اليوم — من الصفقات الحقيقية (botpositions) ومحفظة سهم، مش من الإشارات
const nyDate = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const pickN = (o, ks) => { if (!o) return null; for (const k of ks) { const v = Number(o[k]); if (o[k] != null && o[k] !== '' && isFinite(v)) return v; } return null; };
app.get('/api/bot/stats', auth, adminOnly, async (req, res) => {
  try {
    const col = mongoose.connection.collection('botpositions');
    const today = nyDate(Date.now());
    const pos = await col.find({ status: { $in: ['open', 'closing', 'selling', 'closed'] }, dry: { $ne: true } })
      .project({ status: 1, qty: 1, entry: 1, pnl: 1, closedAt: 1, openedAt: 1 }).toArray();
    let reserved = 0, realized = 0, todayTrades = 0;
    for (const p of pos) {
      if (p.status !== 'closed') reserved += (Number(p.qty) || 0) * (Number(p.entry) || 0);
      if (p.openedAt && nyDate(p.openedAt) === today) todayTrades++;
      if (p.status === 'closed' && p.closedAt && nyDate(p.closedAt) === today && isFinite(Number(p.pnl))) realized += Number(p.pnl);
    }
    // ربح/خسارة اليوم: رقم سهم نفسه لو متقري النهارده ، وإلا المحقق من صفقات البوت المقفولة النهارده
    const pf = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' });
    const U = (pf && pf.US) || {};
    const fresh = U.at && nyDate(U.at) === today;
    const sahmToday = fresh ? pickN(U.queryTodayProfitLoss, ['todayProfitLoss', 'todayProfit', 'dayProfitLoss', 'todayIncome']) : null;
    const sec = (U.queryAllAsset && U.queryAllAsset.security) || {};
    res.json({
      totalTrades: pos.length, todayTrades,
      pnlToday: +(sahmToday != null ? sahmToday : realized).toFixed(2),
      pnlSource: sahmToday != null ? 'sahm' : 'bot',
      reserved: +reserved.toFixed(2),
      buyingPower: pickN(sec, ['buyingPower']),
      bpAt: U.at || null,
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/bot/logs', auth, adminOnly, async (req, res) => {
  try { res.json(await BotLog.find().sort({ at: -1 }).limit(100).lean()); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── تسجيل دخول سهم من المنصة (البوت بينفذ على الجهاز) ─────────────
app.post('/api/bot/sahm-login', auth, adminOnly, async (req, res) => {
  try {
    const phone = String(req.body.phone || '').replace(/\D/g, '').replace(/^966/, '').replace(/^0/, '');
    const method = req.body.method === 'whatsapp' ? 'whatsapp' : 'sms';
    if (!/^5\d{8}$/.test(phone)) return res.status(400).json({ error: 'رقم الجوال لازم يكون 9 أرقام ويبدأ بـ 5' });
    const s = await BotSettings.findOneAndUpdate({ key: 'sahm' }, { $set: {
      sahmPhone: phone, sahmMethod: method,
      command: { id: Date.now().toString(36), type: 'login', at: new Date() },
      loginState: 'sending', loginMsg: 'جاري إرسال الطلب للبوت...'
    } }, { upsert: true, new: true });
    res.json(maskSettings(s));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/bot/sahm-otp', auth, adminOnly, async (req, res) => {
  try {
    const code = String(req.body.code || '').replace(/\D/g, '');
    if (code.length < 4 || code.length > 8) return res.status(400).json({ error: 'رمز التحقق غير صحيح' });
    const s = await BotSettings.findOneAndUpdate({ key: 'sahm' }, { $set: {
      command: { id: Date.now().toString(36), type: 'otp', code, at: new Date() },
      loginState: 'verifying', loginMsg: 'جاري التحقق من الرمز...'
    } }, { upsert: true, new: true });
    res.json(maskSettings(s));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// بيع من المنصة: confirm=false معاينة (من غير إرسال) / confirm=true إرسال فعلي
app.post('/api/bot/sell', auth, adminOnly, async (req, res) => {
  try {
    const symbol = String(req.body.symbol || '').toUpperCase().replace(/[^A-Z0-9.\-]/g, '').slice(0, 12);
    const qty = Math.floor(Number(req.body.qty)), price = Number(req.body.price), confirm = req.body.confirm === true, market = req.body.market === true;
    if (!symbol || !(qty > 0) || !(price > 0)) return res.status(400).json({ error: 'الرمز والكمية والسعر مطلوبين' });
    const s = await BotSettings.findOneAndUpdate({ key: 'sahm' }, { $set: {
      command: { id: Date.now().toString(36), type: 'sell', symbol, qty, price, market, confirm, at: new Date() },
      orderState: 'sending', orderMsg: (confirm ? 'جاري إرسال أمر البيع للبوت...' : 'جاري تجهيز المعاينة...'), orderAt: new Date()
    } }, { upsert: true, new: true });
    res.json(maskSettings(s));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// سجل الأوامر + تحليلات الفترة (من/إلى) — من sahmorders اللي البوت بيحفظها
app.get('/api/bot/orders', auth, adminOnly, async (req, res) => {
  try {
    const q = { market: req.query.market === 'SA' ? 'SA' : 'US' };
    const from = req.query.from ? new Date(req.query.from + 'T00:00:00+03:00') : null;
    const to = req.query.to ? new Date(req.query.to + 'T23:59:59+03:00') : null;
    if (from || to) { q.time = {}; if (from) q.time.$gte = from; if (to) q.time.$lte = to; }
    const list = await mongoose.connection.collection('sahmorders').find(q).sort({ time: -1 }).limit(2000).toArray();
    const done = list.filter((o) => o.filled > 0);
    const sells = done.filter((o) => o.side === 'SELL' && typeof o.pl === 'number');
    const sum = (a, f) => a.reduce((t, o) => t + (Number(f(o)) || 0), 0);
    const pl = sum(sells, (o) => o.pl), basis = sum(sells, (o) => o.basis);
    const wins = sells.filter((o) => o.pl > 0), losses = sells.filter((o) => o.pl <= 0);
    const bySym = {};
    for (const o of done) {
      const b = bySym[o.symbol] || (bySym[o.symbol] = { symbol: o.symbol, buys: 0, sells: 0, boughtValue: 0, soldValue: 0, pl: 0, fees: 0 });
      if (o.side === 'BUY') { b.buys++; b.boughtValue += o.filled * o.avg; } else if (o.side === 'SELL') { b.sells++; b.soldValue += o.filled * o.avg; b.pl += o.pl || 0; }
      b.fees += o.fee || 0;
    }
    const best = sells.slice().sort((a, b) => b.pl - a.pl)[0] || null, worst = sells.slice().sort((a, b) => a.pl - b.pl)[0] || null;
    res.json({
      orders: list,
      summary: {
        orders: list.length, executed: done.length, buys: done.filter((o) => o.side === 'BUY').length, sells: done.filter((o) => o.side === 'SELL').length,
        boughtValue: sum(done.filter((o) => o.side === 'BUY'), (o) => o.filled * o.avg), soldValue: sum(done.filter((o) => o.side === 'SELL'), (o) => o.filled * o.avg),
        fees: sum(done, (o) => o.fee), realizedPL: pl, realizedPct: basis ? (pl / basis) * 100 : null,
        wins: wins.length, losses: losses.length, winRate: sells.length ? (wins.length / sells.length) * 100 : null,
        avgWin: wins.length ? sum(wins, (o) => o.pl) / wins.length : null, avgLoss: losses.length ? sum(losses, (o) => o.pl) / losses.length : null,
        best: best && { symbol: best.symbol, pl: best.pl, pct: best.plPct }, worst: worst && { symbol: worst.symbol, pl: worst.pl, pct: worst.plPct },
        unknownCost: done.filter((o) => o.side === 'SELL' && typeof o.pl !== 'number').length
      },
      bySymbol: Object.values(bySym).sort((a, b) => b.pl - a.pl)
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/bot/history', auth, adminOnly, async (req, res) => {
  try {
    const s = await BotSettings.findOneAndUpdate({ key: 'sahm' }, { $set: { command: { id: Date.now().toString(36), type: 'history', at: new Date() } } }, { upsert: true, new: true });
    res.json(maskSettings(s));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// آخر طلبات وصلت على الـ Webhook (للتشخيص)
app.get('/api/bot/webhooklog', auth, adminOnly, async (req, res) => {
  try { res.json(await mongoose.connection.collection('webhooklogs').find({}).sort({ at: -1 }).limit(20).toArray()); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// محفظتي: بيانات محافظ سهم (SA / US) اللي البوت بيقراها
app.get('/api/bot/portfolio', auth, adminOnly, async (req, res) => {
  try {
    const x = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' });
    res.json(x || {});
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// دمج الصفقات المفتوحة على نفس السهم في صفقة واحدة (كمية = المجموع ، دخول = متوسط مرجّح ، هدف/وقف من المتوسط)
// نفس منطق البوت — بيتعمل هنا كمان عشان الدمج يحصل فورًا من المنصة
const roundPx = (p) => (p >= 1 ? Math.round(p * 100) / 100 : Math.round(p * 10000) / 10000);
async function mergeOpenPositions() {
  const col = mongoose.connection.collection('botpositions');
  const open = await col.find({ status: 'open' }).sort({ openedAt: 1 }).toArray();
  const groups = {};
  // ➕ صفقات من استراتيجيات مختلفة على نفس السهم (متوسط) ما بتتدمجش — كل واحدة بهدفها ووقفها
  for (const o of open) { const k = (o.market || 'US') + ':' + o.symbol + ':' + (o.strategy || ''); (groups[k] = groups[k] || []).push(o); }
  let st = null;
  for (const k of Object.keys(groups)) {
    const g = groups[k];
    if (g.length < 2) continue;
    if (g.some((o) => o.restOn)) continue;   // 📌 عليها أوامر هدف مستنية في سهم — الدمج بيلخبطها (نفس قاعدة البوت)
    if (!st) st = (await BotSettings.findOne({ key: 'sahm' }).lean()) || {};
    const [base, ...rest] = g;
    const qty = g.reduce((a, o) => a + (Number(o.qty) || 0), 0);
    if (!(qty > 0)) continue;
    const entry = roundPx(g.reduce((a, o) => a + (Number(o.entry) || 0) * (Number(o.qty) || 0), 0) / qty);
    const tpPct = Number(st.tpPct) || 5, slPct = Number(st.slPct) || 3;
    // هدف ووقف المؤشر مستويات على الشارت — بيفضلوا زي ما هما بعد الدمج
    const keep = (base.tpSrc === 'signal' || base.tpSrc === 'manual') && base.tp > entry && base.sl < entry;
    const set = { qty, entry, tp: keep ? base.tp : roundPx(entry * (1 + tpPct / 100)), sl: keep ? base.sl : roundPx(entry * (1 - slPct / 100)), mergedCount: g.length, mergedAt: new Date(), tries: 0 };
    const halfSold = g.reduce((a, o) => a + (Number(o.halfSold) || 0), 0);
    if (halfSold) { set.halfSold = halfSold; set.halfPnl = g.reduce((a, o) => a + (Number(o.halfPnl) || 0), 0); }
    await col.updateOne({ _id: base._id, status: 'open' }, { $set: set });
    await col.updateMany({ _id: { $in: rest.map((o) => o._id) }, status: 'open' }, { $set: { status: 'merged', mergedInto: base._id, closedAt: new Date() } });
  }
}

// صفقات البوت المفتوحة (للشارت)
app.get('/api/bot/positions', auth, adminOnly, async (req, res) => {
  try {
    // الدمج مرة كل 20 ثانية بالكتير (مش مع كل تحديث للصفحة)
    if (Date.now() - (global._mergeAt || 0) > 20000) { global._mergeAt = Date.now(); mergeOpenPositions().catch((e) => console.log('mergeOpenPositions: ' + e.message)); }
    const open = await mongoose.connection.collection('botpositions')
      .find({ status: { $in: ['open', 'closing', 'selling'] } }).sort({ openedAt: -1 }).limit(20).toArray();   // اللي اتشرت فعلاً بس (من غير الأوامر اللي لسه ما اتنفذتش)
    res.json(open);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Manual position actions (platform buttons and Telegram buttons): sell now / sell half / stop to breakeven
async function positionAction(id, type, price) {
  const col = mongoose.connection.collection('botpositions');
  const p = await col.findOne({ _id: new mongoose.Types.ObjectId(id) });
  if (!p || !['open', 'pending'].includes(p.status)) return { ok: false, msg: 'الصفقة مش مفتوحة' };
  // اتباعت برا البوت (من تطبيق سهم): نقفلها في المنصة بسعر البيع اللي اتكتب — من غير أي أمر لسهم
  if (type === 'manual') {
    const px = Number(price) > 0 ? Number(price) : (Number(p.lastPrice) || Number(p.entry));
    const qty = Number(p.qty) || 0, entry = Number(p.entry) || px;
    const pct = +((px / entry - 1) * 100).toFixed(2), pnl = +((px - entry) * qty).toFixed(2);
    await col.updateOne({ _id: p._id, status: { $in: ['open', 'pending'] } }, { $set: { status: 'closed', closedAt: new Date(), exitPrice: px, pct, pnl, reason: '✋ اتباعت يدوي من سهم' }, $unset: { action: '' } });
    return { ok: true, msg: `✅ ${p.symbol} اتقفلت في المنصة على $${px} (${pct >= 0 ? '+' : ''}${pct}%) — من غير أمر لسهم` };
  }
  if (type === 'be') {
    await col.updateOne({ _id: p._id }, { $set: { sl: p.entry, levelsEditedAt: new Date() } });
    return { ok: true, msg: `🛡️ ${p.symbol}: الوقف بقى على الدخول ${p.entry}` };
  }
  if (type === 'sell' || type === 'half') {
    if (p.status !== 'open') return { ok: false, msg: 'الصفقة لسه مستنية التنفيذ' };
    await col.updateOne({ _id: p._id }, { $set: { action: type, actionAt: new Date() } });
    return { ok: true, msg: type === 'sell' ? `🔴 ${p.symbol}: البوت بيبيع الكل دلوقتي` : `✂️ ${p.symbol}: البوت بيبيع النص دلوقتي` };
  }
  return { ok: false, msg: 'أمر غير معروف' };
}
app.post('/api/bot/positions/:id/action', auth, adminOnly, async (req, res) => {
  try { res.json(await positionAction(req.params.id, String((req.body || {}).type || ''), (req.body || {}).price)); }
  catch (e) { res.status(500).json({ ok: false, msg: e.message }); }
});

// Telegram buttons: webhook receives button presses from the configured chat only
const TG_BASE = process.env.RENDER_EXTERNAL_URL || 'https://sigma-signals-by-mahmoud-ahmed.onrender.com';
const tgSecret = () => crypto.createHash('sha256').update(String(TG.token || '')).digest('hex').slice(0, 32);
function tgApi(method, params) {
  return new Promise((resolve) => {
    if (!TG.token) return resolve(null);
    const body = JSON.stringify(params);
    const rq = https.request({ hostname: 'api.telegram.org', path: `/bot${TG.token}/${method}`, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (r) => {
      let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => { try { resolve(JSON.parse(d)); } catch (_) { resolve(null); } });
    });
    rq.on('error', () => resolve(null)); rq.end(body);
  });
}
async function ensureTgWebhook() {
  if (!TG.token) return;
  const r = await tgApi('setWebhook', { url: `${TG_BASE}/tg/hook/${tgSecret()}`, allowed_updates: ['callback_query'] });
  console.log('Telegram webhook:', r && r.ok ? 'ok' : JSON.stringify(r));
}
app.post('/tg/hook/:secret', async (req, res) => {
  res.sendStatus(200);
  try {
    if (!TG.token || req.params.secret !== tgSecret()) return;
    const cq = req.body && req.body.callback_query;
    if (!cq) return;
    const chatId = String((cq.message && cq.message.chat && cq.message.chat.id) || '');
    if (!TG.chat || chatId !== String(TG.chat)) { tgApi('answerCallbackQuery', { callback_query_id: cq.id, text: 'غير مسموح' }); return; }
    const m = /^pos:([0-9a-f]{24}):(sell|half|be)$/.exec(String(cq.data || ''));
    if (!m) return;
    const r = await positionAction(m[1], m[2]);
    tgApi('answerCallbackQuery', { callback_query_id: cq.id, text: r.msg.slice(0, 190), show_alert: !r.ok });
    if (r.ok) sendTelegram(r.msg);
  } catch (e) { console.log('tg hook:', e.message); }
});
setTimeout(async () => {
  try { const s = await BotSettings.findOne({ key: 'sahm' }).lean(); setTelegramFromSettings(s); await ensureTgWebhook(); } catch (_) {}
}, 8000);

// Performance per strategy/indicator (closed bot positions joined with their signals)
app.get('/api/bot/strategies', auth, adminOnly, async (req, res) => {
  try {
    const q = { status: 'closed', exitPrice: { $ne: null } };
    if (req.query.from || req.query.to) { q.closedAt = {}; if (req.query.from) q.closedAt.$gte = new Date(req.query.from); if (req.query.to) q.closedAt.$lte = new Date(req.query.to + 'T23:59:59'); }
    const pos = await mongoose.connection.collection('botpositions').find(q).toArray();
    const ids = pos.map((p) => p.signalId).filter(Boolean);
    const sigs = await Signal.find({ _id: { $in: ids } }).select('strategy').lean();
    const strat = {}; sigs.forEach((x) => { strat[String(x._id)] = x.strategy || '—'; });
    const by = {};
    pos.forEach((p) => {
      const k = strat[String(p.signalId)] || '—';
      const o = by[k] || (by[k] = { strategy: k, trades: 0, wins: 0, losses: 0, pnl: 0, pctSum: 0, best: null, worst: null });
      const pnl = Number(p.pnl) || 0, pct = Number(p.pct) || 0;
      o.trades++; o.pnl += pnl; o.pctSum += pct; if (pnl > 0) o.wins++; else if (pnl < 0) o.losses++;
      if (!o.best || pct > o.best.pct) o.best = { symbol: p.symbol, pct };
      if (!o.worst || pct < o.worst.pct) o.worst = { symbol: p.symbol, pct };
    });
    const list = Object.values(by).map((o) => ({ ...o, winRate: o.trades ? (o.wins / o.trades) * 100 : 0, avgPct: o.trades ? o.pctSum / o.trades : 0 })).sort((a, b) => b.pnl - a.pnl);
    res.json(list);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Move a position's target / stop from the chart - the bot reads tp/sl every 2s, so the change is live immediately
// بيع عند الهدف: الشارت بيرسم خط الهدف والبوت بيراقب السعر، ولما يلمسه يبعت أمر البيع في سهم
app.post('/api/bot/watch-sell', auth, adminOnly, async (req, res) => {
  try {
    const symbol = String(req.body.symbol || '').toUpperCase().replace(/[^A-Z0-9.\-]/g, '').slice(0, 12);
    const qty = Math.floor(Number(req.body.qty)), price = Number(req.body.price);
    const sl = req.body.sl != null && req.body.sl !== '' ? Number(req.body.sl) : null;
    if (!symbol || !(qty > 0) || !(price > 0)) return res.status(400).json({ error: 'الرمز والكمية والسعر مطلوبين' });
    if (sl != null && !(sl > 0)) return res.status(400).json({ error: 'سعر الوقف غير صحيح' });
    const col = mongoose.connection.collection('botpositions');
    const pf = await mongoose.connection.collection('sahmportfolio').findOne({ key: 'sahm' });
    const holds = (((pf || {}).US || {}).queryHoldsList || {}).holdsList || [];
    const h = holds.find((x) => String(x.stockCode).toUpperCase() === symbol);
    const have = h ? Number(h.enableAmount != null ? h.enableAmount : h.currentAmount) || 0 : 0;
    if (have <= 0) return res.status(400).json({ error: symbol + ' مش موجود في محفظة سهم' });
    const open = await col.findOne({ symbol, market: 'US', status: 'open' });
    if (open) {
      await col.updateOne({ _id: open._id }, { $set: Object.assign({ tp: price, levelsEditedAt: new Date() }, sl != null ? { sl } : {}) });
      return res.json({ ok: true, msg: `🎯 الهدف على ${symbol} بقى ${price}$ — البوت هيبيع ${open.qty} سهم لما السعر يلمسه` });
    }
    const q = Math.min(qty, have), cost = Number(h.costPrice) || Number(h.lastPrice) || price;
    await col.insertOne({ symbol, qty: q, entry: cost, tp: price, sl, signalId: null, market: 'US', status: 'open',
      openedAt: new Date(), filledAt: new Date(), manual: true, origin: 'watch-sell' });
    res.json({ ok: true, msg: `🎯 تمام: البوت هيراقب ${symbol} ولما السعر يلمس ${price}$ هيبيع ${q} سهم` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/bot/positions/:id/levels', auth, adminOnly, async (req, res) => {
  try {
    const tp = req.body && req.body.tp != null ? Number(req.body.tp) : null;
    const sl = req.body && req.body.sl != null ? Number(req.body.sl) : null;
    const tp1 = req.body && req.body.tp1 != null ? Number(req.body.tp1) : null;
    const set = {};
    if (tp1 != null) { if (!(tp1 > 0)) return res.status(400).json({ error: 'tp1' }); set.tp1 = tp1; set.tp1Manual = true; }
    if (tp != null) { if (!(tp > 0)) return res.status(400).json({ error: 'tp' }); set.tp = tp; }
    if (sl != null) { if (!(sl > 0)) return res.status(400).json({ error: 'sl' }); set.sl = sl; }
    // إلغاء هدف/وقف من على الشارت (✕)
    const unset = {};
    for (const k of (Array.isArray(req.body && req.body.remove) ? req.body.remove : [])) if (['tp', 'sl', 'tp1'].includes(k)) { unset[k] = ''; delete set[k]; }
    if (!Object.keys(set).length && !Object.keys(unset).length) return res.status(400).json({ error: 'nothing' });
    set.levelsEditedAt = new Date();
    set.tpSrc = 'manual';   // مستويات حطيتها بإيدك — البوت ما يعيدش حسابها لما الأمر يتنفذ
    const r = await mongoose.connection.collection('botpositions').findOneAndUpdate(
      { _id: new mongoose.Types.ObjectId(req.params.id), status: { $in: ['open', 'pending'] } }, Object.keys(unset).length ? { $set: set, $unset: unset } : { $set: set }, { returnDocument: 'after' });
    const doc = r && (r.value !== undefined ? r.value : r);
    if (!doc) return res.status(404).json({ error: 'not open' });
    res.json({ ok: true, tp: doc.tp, tp1: doc.tp1, sl: doc.sl });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// شموع السهم (دقيقة، مع البري ماركت والافتر) — من Yahoo
app.get('/api/bot/candles', auth, adminOnly, (req, res) => {
  const sym = String(req.query.symbol || '').toUpperCase().replace(/[^A-Z0-9.\-]/g, '');
  const iv = ['1m', '2m', '5m', '15m'].includes(req.query.interval) ? req.query.interval : '1m';
  if (!sym) return res.status(400).json({ error: 'symbol' });
  const r2 = https.get({ hostname: 'query1.finance.yahoo.com',
    path: `/v8/finance/chart/${encodeURIComponent(sym)}?interval=${iv}&range=${iv === '1m' ? '1d' : '5d'}&includePrePost=true`,
    headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 8000 }, (r) => {
    let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => {
      try {
        const x = JSON.parse(d).chart.result[0];
        const q = x.indicators.quote[0];
        const out = [];
        x.timestamp.forEach((t, i) => {
          if (q.open[i] == null || q.close[i] == null) return;
          out.push({ time: t, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] || 0 });
        });
        res.json({ symbol: sym, candles: out, last: x.meta.regularMarketPrice });
      } catch (e) { res.status(502).json({ error: 'yahoo' }); }
    });
  });
  r2.on('error', () => res.status(502).json({ error: 'yahoo' }));
  r2.on('timeout', () => r2.destroy());
});

// لقطة شاشة صفحة سهم من البوت
app.get('/api/bot/shot', auth, adminOnly, async (req, res) => {
  try {
    const x = await mongoose.connection.collection('botshots').findOne({ key: 'sahm' });
    if (!x) return res.json({ none: true });
    res.json({ img: x.img, url: x.url, note: x.note, market: x.market, at: x.at });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/bot/shot', auth, adminOnly, async (req, res) => {
  try {
    const s = await BotSettings.findOneAndUpdate({ key: 'sahm' }, { $set: {
      command: { id: Date.now().toString(36), type: 'shot', at: new Date() } } }, { upsert: true, new: true });
    res.json(maskSettings(s));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// تحديث المحفظة فوراً (البوت يعمل ريفرش لصفحة سهم)
app.post('/api/bot/refreshpf', auth, adminOnly, async (req, res) => {
  try {
    const s = await BotSettings.findOneAndUpdate({ key: 'sahm' }, { $set: {
      command: { id: Date.now().toString(36), type: 'refreshpf', at: new Date() } } }, { upsert: true, new: true });
    res.json(maskSettings(s));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// تحديث البوت على السيرفر من GitHub
app.post('/api/bot/update', auth, adminOnly, async (req, res) => {
  try {
    const s = await BotSettings.findOneAndUpdate({ key: 'sahm' }, { $set: {
      command: { id: Date.now().toString(36), type: 'update', at: new Date() },
      loginState: 'sending', loginMsg: 'جاري إرسال أمر التحديث للبوت...'
    } }, { upsert: true, new: true });
    res.json(maskSettings(s));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Sahm Open API: توليد المفتاح / طلب رمز ربط الجهاز / ربط الجهاز — كله بيتنفذ على السيرفر
app.post('/api/bot/api-cmd', auth, adminOnly, async (req, res) => {
  try {
    const type = String(req.body.type || '');
    if (!['api_keygen', 'api_sendcode', 'api_bind', 'api_setpwd', 'api_login', 'api_test'].includes(type)) return res.status(400).json({ error: 'أمر غير معروف' });
    const cmd = { id: Date.now().toString(36), type, at: new Date() };
    if (type === 'api_bind') cmd.code = String(req.body.code || '').replace(/\D/g, '').slice(0, 8);
    if (type === 'api_keygen' && req.body.force) cmd.force = true;
    if (type === 'api_setpwd') {   // الباسورد جاي متشفر من المتصفح بمفتاح السيرفر العام — المنصة ما بتشوفهوش
      cmd.enc = String(req.body.enc || '').slice(0, 1000);
      if (!cmd.enc) return res.status(400).json({ error: 'الباسورد فاضي' });
    }
    const s = await BotSettings.findOneAndUpdate({ key: 'sahm' }, { $set: {
      command: cmd, apiState: 'working', apiMsg: '⏳ جاري إرسال الأمر للبوت...' } }, { upsert: true, new: true });
    res.json(maskSettings(s));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// قطع الاتصال بسهم: البوت بيسجل خروج ويمسح الجلسة المحفوظة ويوقف التنفيذ
app.post('/api/bot/sahm-logout', auth, adminOnly, async (req, res) => {
  try {
    const s = await BotSettings.findOneAndUpdate({ key: 'sahm' }, { $set: {
      paused: true,
      command: { id: Date.now().toString(36), type: 'logout', at: new Date() },
      loginState: 'sending', loginMsg: 'جاري قطع الاتصال بسهم...'
    } }, { upsert: true, new: true });
    res.json(maskSettings(s));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// أوامر سهم المعلّقة (بتتعرض كخطوط على الشارت)
app.get('/api/bot/open-orders', auth, adminOnly, async (req, res) => {
  try {
    const since = new Date(Date.now() - 36 * 3600 * 1000);
    const list = await mongoose.connection.collection('sahmorders').find({ market: 'US', time: { $gte: since } }).sort({ time: -1 }).limit(200).toArray();
    const dead = /ملغ|مرفوض|رفض|منتهي|فشل|cancel|reject|expire|fail/i;
    res.json(list.filter((o) => o.price > 0 && o.qty > 0 && o.filled < o.qty && !dead.test(String(o.statusDesc || '') + ' ' + String(o.status || '')))
      .map((o) => ({ id: o.id, symbol: o.symbol, side: o.side, qty: o.qty, filled: o.filled, price: o.price, status: o.statusDesc || o.status, time: o.time })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── أكتر الأسهم الأمريكية حركة (قبل السوق / في السوق / بعد السوق) — من TradingView Scanner ───
const _mvCache = {};
function tvScan(body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const r = https.request({ hostname: 'scanner.tradingview.com', path: '/america/scan', method: 'POST', timeout: 10000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'User-Agent': 'Mozilla/5.0', Origin: 'https://www.tradingview.com', Referer: 'https://www.tradingview.com/' } }, (rs) => {
      let d = ''; rs.on('data', (c) => (d += c)); rs.on('end', () => { try { if (rs.statusCode !== 200) return reject(new Error('HTTP ' + rs.statusCode + ' ' + d.slice(0, 80))); resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    r.on('timeout', () => r.destroy(new Error('timeout'))); r.on('error', reject); r.write(data); r.end();
  });
}
// ─── خبر السهم (TradingView Headlines) + تقييم بالكلمات المفتاحية ───
const _newsCache = {};
function getJson(host, path) {
  return new Promise((resolve, reject) => {
    const r = https.get({ hostname: host, path, timeout: 8000, headers: { 'User-Agent': 'Mozilla/5.0', Origin: 'https://www.tradingview.com' } }, (rs) => {
      let d = ''; rs.on('data', (c) => (d += c)); rs.on('end', () => { try { if (rs.statusCode !== 200) return reject(new Error('HTTP ' + rs.statusCode)); resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    r.on('timeout', () => r.destroy(new Error('timeout'))); r.on('error', reject);
  });
}
const NEG_RE = /offering|dilut|reverse (stock )?split|delist|downgrad|investigation|lawsuit|class action|going concern|bankrupt|default|halt(ed)?\b|recall|sec charges|warrants?\b|registered direct|private placement|shelf (registration|offering)|at-the-market|atm program/i;
const GOV_RE = /resign|steps? down|stepping down|departure of|terminat(es|ed) (ceo|cfo|chief)|ceo (exit|depart)|cfo (exit|depart)/i;
const POS3_RE = /fda (approv|clear)|\bapprov(ed|al)\b|acquir|acquisition|merger|buyout|take[- ]private|to be acquired|\bbeats?\b|raises? (full[- ]year |fy |its )?(guidance|outlook|forecast)|record (revenue|quarter|sales)|breakthrough|phase (3|iii)|topline|positive (data|results|topline|interim)|\bawarded\b|strategic alternatives|tender offer/i;
const POS2_RE = /contract|partnership|collaborat|agreement|purchase order|launch|patent|expands?|upgrade|initiates?|buy rating|price target (raise|boost|increase)|grant\b|selected|clearance|designation|deal\b|order\b/i;
async function newsFor(tv) {
  const c = _newsCache[tv]; if (c && Date.now() - c.at < 5 * 60e3) return c.v;
  const j = await getJson('news-headlines.tradingview.com', '/v2/headlines?client=web&lang=en&symbol=' + encodeURIComponent(tv));
  const arr = (Array.isArray(j) ? j : (j.items || j.data || [])).map((n) => ({ title: String(n.title || ''), at: Number(n.published || 0) * 1000, link: n.link || (n.storyPath ? 'https://www.tradingview.com' + n.storyPath : ''), src: n.source || (n.provider && n.provider.name) || '' })).filter((n) => n.title && n.at);
  const fresh = arr.filter((n) => Date.now() - n.at < 48 * 3600e3).sort((a, b) => b.at - a.at);
  let v;
  if (!fresh.length) v = { tag: 'none', strength: 0, label: '⚪ بدون خبر — حركة مضاربية/فنية' };
  else {
    const neg = fresh.find((n) => NEG_RE.test(n.title)), gov = !neg && fresh.find((n) => GOV_RE.test(n.title));
    const p3 = fresh.find((n) => POS3_RE.test(n.title) && !NEG_RE.test(n.title)), p2 = fresh.find((n) => POS2_RE.test(n.title) && !NEG_RE.test(n.title));
    const pick = neg ? { n: neg, tag: 'neg', strength: 2, label: '🔴 خبر سلبي / طرح أو تخفيف' } : gov ? { n: gov, tag: 'neg', strength: 2, label: '🔴 خبر سلبي — استقالة / تغيير إداري' } : p3 ? { n: p3, tag: 'pos', strength: 3, label: '🟢 إيجابي — قوي' } : p2 ? { n: p2, tag: 'pos', strength: 2, label: '🟢 إيجابي — متوسط' } : { n: fresh[0], tag: 'neutral', strength: 1, label: '🟡 خبر عادي / غير محسوم' };
    const kindOf = (t) => NEG_RE.test(t) ? 'neg' : GOV_RE.test(t) ? 'gov' : POS3_RE.test(t) || POS2_RE.test(t) ? 'pos' : 'plain';
    const items = [pick.n, ...fresh.filter((n) => n !== pick.n)].slice(0, 2).map((n) => ({ title: n.title, link: n.link, at: n.at, kind: kindOf(n.title) }));
    v = { tag: pick.tag, strength: pick.strength, label: pick.label, title: pick.n.title, link: pick.n.link, src: pick.n.src, at: pick.n.at, count: fresh.length, items };
  }
  _newsCache[tv] = { at: Date.now(), v }; return v;
}
app.get('/api/bot/movers', auth, adminOnly, async (req, res) => {
  try {
    const ses = ['pre', 'reg', 'post'].includes(req.query.s) ? req.query.s : 'reg';
    const c = _mvCache[ses];
    if (c && Date.now() - c.at < 30000) return res.json(c.data);
    const f = ses === 'pre' ? { chg: 'premarket_change', px: 'premarket_close', vol: 'premarket_volume', minVol: 20000 }
      : ses === 'post' ? { chg: 'postmarket_change', px: 'postmarket_close', vol: 'postmarket_volume', minVol: 20000 }
      : { chg: 'change', px: 'close', vol: 'volume', minVol: 200000 };
    const j = await tvScan({
      filter: [
        { left: 'type', operation: 'equal', right: 'stock' },
        { left: 'exchange', operation: 'in_range', right: ['NASDAQ', 'NYSE', 'AMEX'] },
        { left: f.px, operation: 'greater', right: 0.2 },
        { left: f.vol, operation: 'greater', right: f.minVol }
      ],
      options: { lang: 'en' }, markets: ['america'], symbols: { query: { types: [] }, tickers: [] },
      columns: ['name', 'description', f.px, f.chg, f.vol],
      sort: { sortBy: f.chg, sortOrder: 'desc' }, range: [0, 5]
    });
    const top = (j.data || []).map((x) => ({ symbol: x.d[0], tv: x.s, name: x.d[1], price: x.d[2], pct: x.d[3], volume: x.d[4] })).filter((x) => x.symbol);
    await Promise.all(top.map(async (t) => { t.news = await newsFor(t.tv || t.symbol).catch(() => null); }));
    const data = { at: new Date(), session: ses, top, scanned: j.totalCount || top.length };
    _mvCache[ses] = { at: Date.now(), data };
    res.json(data);
  } catch (e) { res.status(502).json({ error: 'مصدر الأسهم ما ردّش: ' + e.message }); }
});

// ⚡ انفجرت الآن: أسهم طلعت جامد في آخر 5–15 دقيقة بفوليوم عالي (مش أكتر الأسهم صعوداً في اليوم)
let _spCache = null;
app.get('/api/bot/spikes', auth, adminOnly, async (req, res) => {
  try {
    if (_spCache && Date.now() - _spCache.at < 4000) return res.json(_spCache.data);   // لايف: فحص جديد كل 4 ثواني بالكتير
    const j = await tvScan({
      filter: [
        { left: 'type', operation: 'equal', right: 'stock' },
        { left: 'exchange', operation: 'in_range', right: ['NASDAQ', 'NYSE', 'AMEX'] },
        { left: 'close', operation: 'in_range', right: [0.5, 30] },
        { left: 'volume', operation: 'greater', right: 300000 },
        { left: 'relative_volume_10d_calc', operation: 'greater', right: 2 },
        { left: 'change|15', operation: 'greater', right: 6 }
      ],
      options: { lang: 'en' }, markets: ['america'], symbols: { query: { types: [] }, tickers: [] },
      columns: ['name', 'description', 'close', 'change', 'change|5', 'change|15', 'relative_volume_10d_calc', 'volume'],
      sort: { sortBy: 'change|15', sortOrder: 'desc' }, range: [0, 10]
    });
    const top = (j.data || []).map((x) => ({ symbol: x.d[0], tv: x.s, name: x.d[1], price: x.d[2], day: x.d[3], m5: x.d[4], m15: x.d[5], rvol: x.d[6], volume: x.d[7] }))
      .filter((x) => x.symbol && x.m15 < 500);   // نستبعد أرقام غلط (سهم بدون تداول قبل كده)
    await Promise.all(top.slice(0, 6).map(async (t) => { t.news = await newsFor(t.tv || t.symbol).catch(() => null); }));
    const data = { at: new Date(), top };
    _spCache = { at: Date.now(), data };
    res.json(data);
  } catch (e) { res.status(502).json({ error: 'مصدر الأسهم ما ردّش: ' + e.message }); }
});

// تقارير الأداء: الصفقات اللي اتنفذت فعلاً في سهم بس (مش كل الإشارات)
app.get('/api/bot/executed', auth, adminOnly, async (req, res) => {
  try {
    const pos = await mongoose.connection.collection('botpositions')
      .find({ status: { $in: ['open', 'closing', 'selling', 'closed'] }, dry: { $ne: true } }).sort({ openedAt: -1 }).limit(2000).toArray();
    const ids = pos.map((p) => p.signalId).filter(Boolean);
    const sigs = await Signal.find({ _id: { $in: ids } }).select('strategy').lean();
    const strat = {}; sigs.forEach((x) => { strat[String(x._id)] = x.strategy; });
    const out = [];
    for (const p of pos) {
      const closed = p.status === 'closed';
      if (closed && !isFinite(Number(p.pnl))) continue;   // اتقفلت من غير بيع حقيقي (مكررة / مش في المحفظة)
      const pnl = closed ? Number(p.pnl) : null;
      out.push({
        _id: p._id, symbol: p.symbol, action: 'BUY', qty: p.qty, price: p.entry, tp: p.tp, sl: p.sl,
        exitPrice: p.exitPrice ?? null, pnl, pct: closed && isFinite(Number(p.pct)) ? Number(p.pct) : null,
        status: closed ? (pnl > 0 ? 'target' : 'stopped') : 'open',
        reason: p.reason || '', strategy: strat[String(p.signalId)] || '—',
        openedAt: p.filledAt || p.openedAt, closedAt: p.closedAt || null,
        receivedAt: closed ? (p.closedAt || p.openedAt) : (p.filledAt || p.openedAt),
      });
    }
    res.json(out);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/bot/trades', auth, adminOnly, async (req, res) => {
  try {
    const list = await Signal.find({ 'tradeResult.broker': 'sahm' })
      .sort({ 'tradeResult.at': -1 }).limit(50)
      .select('symbol price tp tps sl levelsFromAlert status strategy receivedAt tradeResult closePrice currentPrice').lean();
    // نربط كل شراء بصفقته في البوت (التنفيذ الفعلي + البيع + الربح)
    const ids = list.map((s) => s._id);
    const pos = await mongoose.connection.collection('botpositions').find({ signalId: { $in: ids } }).toArray();
    const byId = {}; pos.forEach((p) => { byId[String(p.signalId)] = p; });
    list.forEach((s) => { const p = byId[String(s._id)]; if (p) s.position = { status: p.status, qty: p.qty, entry: p.entry, filledAt: p.filledAt, exitPrice: p.exitPrice, closedAt: p.closedAt, pnl: p.pnl, pct: p.pct, reason: p.reason, tp: p.tp, sl: p.sl, lastPrice: p.lastPrice }; });
    // تأكيد من أوامر سهم الحقيقية: هل البيع اتنفذ فعلاً في الحساب؟
    try {
      const syms = [...new Set(list.map((s) => s.symbol))];
      const so = await mongoose.connection.collection('sahmorders').find({ symbol: { $in: syms }, side: 'SELL' }).sort({ time: -1 }).limit(400).toArray();
      list.forEach((s) => {
        const p = s.position; if (!p || p.status !== 'closed' || p.exitPrice == null) return;
        const from = new Date(p.filledAt || s.receivedAt || 0).getTime() - 60000;
        const mine = so.filter((o) => o.symbol === s.symbol && o.time && new Date(o.time).getTime() >= from);
        const done = mine.filter((o) => o.filled > 0);
        const filled = done.reduce((t, o) => t + o.filled, 0);
        p.real = {
          sold: filled ? { filled, avg: done.reduce((t, o) => t + o.filled * o.avg, 0) / filled, pl: done.some((o) => typeof o.pl === 'number') ? done.reduce((t, o) => t + (o.pl || 0), 0) : null, time: done[0].time } : null,
          last: mine[0] ? { status: mine[0].status, statusDesc: mine[0].statusDesc, qty: mine[0].qty, price: mine[0].price, time: mine[0].time } : null
        };
      });
    } catch (_) {}
    res.json(list);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// أداء المؤشرات: كل إشارة شراء ونتيجتها عند المؤشر (هدف / وقف / خروج) + نتيجتها في المحفظة لو اتنفذت
app.get('/api/bot/signal-perf', auth, adminOnly, async (req, res) => {
  try {
    const days = Math.min(3650, Math.max(1, parseInt(req.query.days) || 30));
    const since = new Date(Date.now() - days * 864e5);
    const sigs = await Signal.find({ action: 'BUY', receivedAt: { $gte: since } }).sort({ receivedAt: -1 }).limit(3000)
      .select('symbol price tp sl strategy status closePrice closedAt receivedAt currentPrice peak tradeResult source').lean();
    const pos = await mongoose.connection.collection('botpositions').find({ signalId: { $in: sigs.map((x) => x._id) } })
      .project({ signalId: 1, status: 1, entry: 1, exitPrice: 1, pct: 1, pnl: 1, reason: 1, qty: 1, openedAt: 1 }).sort({ openedAt: 1 }).toArray();
    const byId = {}; pos.forEach((p) => { byId[String(p.signalId)] = p; });
    res.json(sigs.map((x) => {
      const p = byId[String(x._id)], t = x.tradeResult || null;
      return { _id: x._id, symbol: x.symbol, strategy: x.strategy, price: x.price, tp: x.tp, sl: x.sl, status: x.status,
        closePrice: x.closePrice ?? null, closedAt: x.closedAt || null, receivedAt: x.receivedAt, currentPrice: x.currentPrice ?? null, peak: x.peak ?? null,
        bot: t ? { status: t.status, why: t.error || t.reason || t.warn || '' } : null,
        pos: p ? { status: p.status, entry: p.entry, exitPrice: p.exitPrice ?? null, pct: p.pct ?? null, pnl: p.pnl ?? null, reason: p.reason || '' } : null };
    }));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── Ping Endpoint ─────────────────────────────
app.get('/ping', (req, res) => res.json({ ok: true, time: new Date() }));

// ─── Self-Ping كل 4 دقائق ──────────────────────
function selfPing() {
  https.get('https://sigma-signals-by-mahmoud-ahmed.onrender.com/ping', (res) => {
    console.log(`🏓 Self-ping: ${res.statusCode}`);
  }).on('error', (e) => {
    console.log(`⚠️ Self-ping failed: ${e.message}`);
  });
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`✅ MILLIONAIRE شغال على بورت ${PORT}`);
  // ابدأ Self-ping بعد دقيقة من الشغل
  setTimeout(() => {
    selfPing();
    setInterval(selfPing, 4 * 60 * 1000); // كل 4 دقائق
  }, 60000);
});