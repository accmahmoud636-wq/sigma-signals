/* MILLIONAIRE — ميزات المنصة الاحترافية: إقرار المخاطر، قائمة الجاهزية، الإيقاف الطارئ، مقاييس الأداء، تصدير CSV */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var T = function (s) { return window.tr ? window.tr(s) : s; };
  function ready(f) { if (document.readyState !== 'loading') f(); else document.addEventListener('DOMContentLoaded', f); }

  /* ---------- القاموس ---------- */
  if (window.I18N) I18N.add({
    'إشعار المخاطر وإخلاء المسؤولية': ['إشعار المخاطر وإخلاء المسؤولية', 'Risk Disclosure & Disclaimer'],
    'التداول في الأسهم، ولا سيما الأسهم منخفضة السعر والمضاربية، ينطوي على مخاطر مرتفعة وقد يؤدي إلى خسارة جزء من رأس المال أو كله.': ['التداول في الأسهم، ولا سيما الأسهم منخفضة السعر والمضاربية، ينطوي على مخاطر مرتفعة وقد يؤدي إلى خسارة جزء من رأس المال أو كله.', 'Trading equities, particularly low-priced and speculative stocks, involves a high level of risk and may result in the loss of part or all of your capital.'],
    'الإشارات والبيانات المعروضة لأغراض معلوماتية فقط، ولا تُعد توصية استثمارية أو نصيحة مالية أو عرضاً للشراء أو البيع.': ['الإشارات والبيانات المعروضة لأغراض معلوماتية فقط، ولا تُعد توصية استثمارية أو نصيحة مالية أو عرضاً للشراء أو البيع.', 'Signals and data shown are for information only and do not constitute investment recommendations, financial advice, or an offer to buy or sell.'],
    'الأداء السابق لا يضمن النتائج المستقبلية، وقد يختلف التنفيذ الفعلي عن النتائج المعروضة بسبب الانزلاق السعري والسيولة وتأخر البيانات.': ['الأداء السابق لا يضمن النتائج المستقبلية، وقد يختلف التنفيذ الفعلي عن النتائج المعروضة بسبب الانزلاق السعري والسيولة وتأخر البيانات.', 'Past performance does not guarantee future results; actual execution may differ from displayed results due to slippage, liquidity and data latency.'],
    'التنفيذ الآلي يعمل وفق الإعدادات التي تحددها أنت، وأنت المسؤول الوحيد عن قرارات التداول وعن ضبط حدود المخاطر.': ['التنفيذ الآلي يعمل وفق الإعدادات التي تحددها أنت، وأنت المسؤول الوحيد عن قرارات التداول وعن ضبط حدود المخاطر.', 'Automated execution follows the settings you define; you alone are responsible for trading decisions and for setting risk limits.'],
    'لا تتداول بأموال لا تستطيع تحمّل خسارتها.': ['لا تتداول بأموال لا تستطيع تحمّل خسارتها.', 'Never trade with money you cannot afford to lose.'],
    'أقر بأنني قرأت الإشعار وأتحمل مسؤولية قراراتي': ['أقر بأنني قرأت الإشعار وأتحمل مسؤولية قراراتي', 'I have read this notice and accept responsibility for my decisions'],
    'موافق': ['موافق', 'I Agree'],
    'إشعار المخاطر': ['إشعار المخاطر', 'Risk Disclosure'],
    'المحتوى معلوماتي ولا يُعد نصيحة استثمارية. التداول ينطوي على مخاطر مرتفعة.': ['المحتوى معلوماتي ولا يُعد نصيحة استثمارية. التداول ينطوي على مخاطر مرتفعة.', 'Content is for information only and is not investment advice. Trading involves substantial risk.'],
    '⛔ إيقاف طارئ': ['إيقاف طارئ', 'Emergency Stop'],
    'إيقاف طارئ: سيتم إيقاف تنفيذ أي أوامر جديدة فوراً (الصفقات المفتوحة تبقى كما هي). هل تريد المتابعة؟': ['إيقاف طارئ: سيتم إيقاف تنفيذ أي أوامر جديدة فوراً (الصفقات المفتوحة تبقى كما هي). هل تريد المتابعة؟', 'Emergency stop: all new order execution will halt immediately (open positions remain unchanged). Continue?'],
    'جاهزية الحساب': ['جاهزية الحساب', 'Account Readiness'],
    'اتصال الوسيط (سهم)': ['اتصال الوسيط (سهم)', 'Broker connection (Sahm)'],
    'رمز التداول محفوظ': ['رمز التداول محفوظ', 'Trading PIN saved'],
    'إشعارات تيليجرام': ['إشعارات تيليجرام', 'Telegram notifications'],
    'حد الخسارة اليومي مضبوط': ['حد الخسارة اليومي مضبوط', 'Daily loss limit set'],
    'وضع التنفيذ': ['وضع التنفيذ', 'Execution mode'],
    'التنفيذ الفعلي': ['التنفيذ الفعلي', 'Live execution'],
    'محاكاة': ['محاكاة', 'Simulation'],
    'متوقف': ['متوقف', 'Paused'],
    'اكتمل الإعداد — الحساب جاهز': ['اكتمل الإعداد — الحساب جاهز', 'Setup complete — account is ready'],
    'عناصر تحتاج إلى استكمال': ['عناصر تحتاج إلى استكمال', 'items need attention'],
    'معامل الربح': ['معامل الربح', 'Profit Factor'],
    'التوقع الرياضي للصفقة': ['التوقع الرياضي للصفقة', 'Expectancy / trade'],
    'نسبة المخاطرة إلى العائد': ['نسبة المخاطرة إلى العائد', 'Payoff Ratio'],
    'أقصى تراجع': ['أقصى تراجع', 'Max Drawdown'],
    '⬇️ تصدير CSV': ['تصدير CSV', 'Export CSV'],
    'لا توجد بيانات للتصدير': ['لا توجد بيانات للتصدير', 'No data to export']
  });

  /* ---------- إقرار المخاطر + التذييل ---------- */
  function riskModal(force) {
    try { if (!force && localStorage.getItem('mm_risk_ok') === '1') return; } catch (e) {}
    if ($('riskM')) return;
    var d = document.createElement('div'); d.id = 'riskM';
    d.style.cssText = 'position:fixed;inset:0;background:rgba(2,6,15,.82);z-index:99998;display:flex;align-items:center;justify-content:center;padding:16px';
    var P = ['التداول في الأسهم، ولا سيما الأسهم منخفضة السعر والمضاربية، ينطوي على مخاطر مرتفعة وقد يؤدي إلى خسارة جزء من رأس المال أو كله.',
      'الإشارات والبيانات المعروضة لأغراض معلوماتية فقط، ولا تُعد توصية استثمارية أو نصيحة مالية أو عرضاً للشراء أو البيع.',
      'الأداء السابق لا يضمن النتائج المستقبلية، وقد يختلف التنفيذ الفعلي عن النتائج المعروضة بسبب الانزلاق السعري والسيولة وتأخر البيانات.',
      'التنفيذ الآلي يعمل وفق الإعدادات التي تحددها أنت، وأنت المسؤول الوحيد عن قرارات التداول وعن ضبط حدود المخاطر.',
      'لا تتداول بأموال لا تستطيع تحمّل خسارتها.'];
    d.innerHTML = '<div style="background:#111b2e;border:1px solid #334155;border-radius:14px;max-width:560px;width:100%;padding:22px;color:#e2e8f0;font-size:14px;line-height:1.9">' +
      '<h3 style="margin:0 0 10px;font-size:18px;color:#fbbf24">⚠️ إشعار المخاطر وإخلاء المسؤولية</h3><ul style="margin:0 0 14px;padding-inline-start:20px">' +
      P.map(function (x) { return '<li>' + x + '</li>'; }).join('') + '</ul>' +
      '<label style="display:flex;gap:8px;align-items:center;margin-bottom:14px;cursor:pointer"><input type="checkbox" id="riskCk"> <span>أقر بأنني قرأت الإشعار وأتحمل مسؤولية قراراتي</span></label>' +
      '<button id="riskOk" disabled style="background:#16a34a;color:#fff;border:0;border-radius:8px;padding:10px 26px;font-weight:700;cursor:pointer;opacity:.5">موافق</button></div>';
    document.body.appendChild(d);
    $('riskCk').onchange = function () { var b = $('riskOk'); b.disabled = !this.checked; b.style.opacity = this.checked ? 1 : .5; };
    $('riskOk').onclick = function () { try { localStorage.setItem('mm_risk_ok', '1'); } catch (e) {} d.remove(); };
  }
  function footer() {
    if ($('proFoot')) return;
    var f = document.createElement('div'); f.id = 'proFoot';
    f.style.cssText = 'text-align:center;color:#64748b;font-size:12px;padding:18px 12px 70px;line-height:1.8';
    f.innerHTML = '© MILLIONAIRE · <a href="#" id="riskLnk" style="color:#94a3b8">إشعار المخاطر</a><br>المحتوى معلوماتي ولا يُعد نصيحة استثمارية. التداول ينطوي على مخاطر مرتفعة.';
    document.body.appendChild(f);
    $('riskLnk').onclick = function (e) { e.preventDefault(); riskModal(true); };
  }

  /* ---------- الإيقاف الطارئ ---------- */
  function panic() {
    if ($('panicBtn') || typeof setPaused !== 'function') return;
    var b = document.createElement('button'); b.id = 'panicBtn'; b.textContent = '⛔ إيقاف طارئ';
    b.style.cssText = 'position:fixed;bottom:16px;inset-inline-start:16px;z-index:9000;background:#dc2626;color:#fff;border:0;border-radius:999px;padding:11px 18px;font-weight:700;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.5)';
    b.onclick = function () { if (confirm('إيقاف طارئ: سيتم إيقاف تنفيذ أي أوامر جديدة فوراً (الصفقات المفتوحة تبقى كما هي). هل تريد المتابعة؟')) setPaused(true); };
    document.body.appendChild(b);
  }

  /* ---------- قائمة الجاهزية ---------- */
  function readiness() {
    var host = $('p-trade'); if (!host || typeof S === 'undefined') return;
    var c = $('rdyCard');
    if (!c) { c = document.createElement('div'); c.id = 'rdyCard'; c.className = 'card'; c.style.cssText = 'margin-bottom:12px'; host.insertBefore(c, host.firstChild); }
    var age = S.heartbeat ? (Date.now() - new Date(S.heartbeat)) / 1000 : Infinity;
    var logged = age < 150 && S.brokerLoggedIn;
    var items = [
      [logged, 'اتصال الوسيط (سهم)'],
      [!!S.tradePinSet, 'رمز التداول محفوظ'],
      [!!(S.tgTokenSet && S.tgChatId), 'إشعارات تيليجرام'],
      [Number(S.dailyLossLimit) > 0, 'حد الخسارة اليومي مضبوط']
    ];
    var miss = items.filter(function (x) { return !x[0]; }).length;
    var mode = S.paused ? 'متوقف' : (S.dryRun ? 'محاكاة' : 'التنفيذ الفعلي');
    c.style.display = (miss === 0 && !c.dataset.open) ? 'none' : 'block';
    c.innerHTML = '<div class="row-h"><h2 style="font-size:14px">✅ <span>جاهزية الحساب</span></h2><span class="hint">' +
      (miss ? miss + ' <span>عناصر تحتاج إلى استكمال</span>' : '<span>اكتمل الإعداد — الحساب جاهز</span>') + '</span></div><div style="display:flex;flex-wrap:wrap;gap:8px 18px;font-size:13px">' +
      items.map(function (x) { return '<span style="color:' + (x[0] ? '#22c55e' : '#f59e0b') + '">' + (x[0] ? '✔ ' : '✖ ') + '<span>' + x[1] + '</span></span>'; }).join('') +
      '<span style="color:#94a3b8"><span>وضع التنفيذ</span>: <b style="color:#e2e8f0"><span>' + mode + '</span></b></span></div>';
    if (window.I18N && I18N.lang === 'en') { try { document.body.dispatchEvent(new Event('i18n-refresh')); } catch (e) {} }
  }

  /* ---------- مقاييس الأداء + تصدير CSV ---------- */
  function metrics() {
    var j = window.AN_LAST, host = $('anSum'); if (!j || !host || !j.summary) return;
    var s = j.summary, nW = Number(s.wins) || 0, nL = Number(s.losses) || 0;
    var aw = Number(s.avgWin) || 0, al = Math.abs(Number(s.avgLoss) || 0), n = nW + nL;
    if (!n) return;
    var gp = nW * aw, gl = nL * al, wr = nW / n;
    var pf = gl > 0 ? gp / gl : null, ex = wr * aw - (1 - wr) * al, rr = al > 0 ? aw / al : null;
    // أقصى تراجع من تسلسل الصفقات المغلقة (إن توفرت قيمة ربح/خسارة لكل أمر)
    var eq = 0, pk = 0, dd = 0;
    (j.orders || []).slice().sort(function (a, b) { return new Date(a.time) - new Date(b.time); }).forEach(function (o) {
      var v = Number(o.pl); if (!isFinite(v) || o.pl == null) return; eq += v; if (eq > pk) pk = eq; if (pk - eq > dd) dd = pk - eq;
    });
    var f = function (v, d) { return v == null || !isFinite(v) ? '—' : Number(v).toLocaleString('en-US', { maximumFractionDigits: d == null ? 2 : d }); };
    var box = function (k, v) { return '<div class="pf-box" data-pro="1"><div class="v">' + v + '</div><div class="k">' + k + '</div></div>'; };
    Array.prototype.forEach.call(host.querySelectorAll('[data-pro]'), function (e) { e.remove(); });
    host.insertAdjacentHTML('beforeend', box('معامل الربح', f(pf)) + box('التوقع الرياضي للصفقة', f(ex)) + box('نسبة المخاطرة إلى العائد', f(rr)) + (dd > 0 ? box('أقصى تراجع', f(dd)) : ''));
  }
  function csvBtn() {
    var bar = document.querySelector('.an-f'); if (!bar || $('csvBtn')) return;
    var b = document.createElement('button'); b.id = 'csvBtn'; b.className = 'pf-tab'; b.textContent = '⬇️ تصدير CSV';
    b.onclick = function () {
      var j = window.AN_LAST; if (!j || !j.orders || !j.orders.length) { if (typeof toast === 'function') toast(T('لا توجد بيانات للتصدير')); return; }
      var keys = Object.keys(j.orders[0]).filter(function (k) { return typeof j.orders[0][k] !== 'object'; });
      var esc = function (v) { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
      var csv = '﻿' + keys.join(',') + '\n' + j.orders.map(function (o) { return keys.map(function (k) { return esc(o[k]); }).join(','); }).join('\n');
      var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      a.download = 'orders-' + new Date().toISOString().slice(0, 10) + '.csv'; document.body.appendChild(a); a.click(); a.remove();
    };
    bar.appendChild(b);
  }

  ready(function () {
    riskModal(false); footer();
    var isBot = !!$('p-trade');
    if (isBot) { panic(); csvBtn(); setInterval(function () { try { readiness(); metrics(); } catch (e) {} }, 3000); setTimeout(readiness, 1500); }
  });
})();
