/* MILLIONAIRE — طبقة اللغة (عربي رسمي / English)
   تعمل على النصوص الظاهرة والخصائص (title, placeholder) والرسائل الديناميكية (toast / confirm / prompt / alert)
   القواميس في i18n-dict.js: "النص الأصلي": ["الصياغة الرسمية", "English"]  (null = إبقاء النص كما هو) */
(function () {
  'use strict';
  var KEY = 'mm_lang';
  var lang = 'ar';
  try { lang = localStorage.getItem(KEY) || 'ar'; } catch (_) {}
  if (lang !== 'ar' && lang !== 'en') lang = 'ar';

  var D = Object.create(null), P = [];
  // رموز الحالة تبقى، والرموز الزخرفية في بداية العنوان تُحذف لمظهر رسمي
  var KEEP = /^[\s]*(✓|✔|✅|⚠️?|❌|⛔|🟢|🔴|🟡|🔵|⚪|▲|▼|▶|⏸|⬇️?|⬆️?|←|→|★|☆|•|—|\+|-|\$|%|\d)/;
  var LEAD = /^((?:[←-⇿⌀-⏿■-➿⬀-⯿\u{1F000}-\u{1FAFF}️‍]\s*)+)(?=[؀-ۿA-Za-z])/u;

  function norm(s) { return String(s).replace(/\s+/g, ' ').trim(); }
  function stripLead(s) { return KEEP.test(s) ? s : s.replace(LEAD, ''); }
  function pick(v) { return lang === 'en' ? v[1] : v[0]; }

  function add(map) {
    for (var k in map) {
      var v = map[k], nk = norm(k);
      D[nk] = v; D[stripLead(nk)] = v;
    }
  }
  function addP(list) { for (var i = 0; i < list.length; i++) P.push(list[i]); }

  function exact(k) {
    var v = D[k] || D[stripLead(k)];
    if (!v) return null;
    var out = pick(v);
    return out == null ? (lang === 'ar' ? stripLead(k) : null) : out;
  }
  function pattern(k) {
    for (var i = 0; i < P.length; i++) {
      var m = k.match(P[i][0]);
      if (m) { var r = P[i][1](m); if (r) { var o = pick(r); if (o != null) return o; } }
    }
    return null;
  }
  function seg(k) {
    var parts = k.split(/( · | — | \| | – |\n)/), changed = false;
    if (parts.length < 3) return null;
    for (var i = 0; i < parts.length; i += 2) {
      var t = one(parts[i]); if (t !== parts[i]) { parts[i] = t; changed = true; }
    }
    return changed ? parts.join('') : null;
  }
  function one(s) {
    var k = norm(s); if (!k) return s;
    return exact(k) || pattern(k) || seg(k) || (lang === 'ar' ? stripLead(k) : s);
  }
  function t(s) {
    if (s == null) return s;
    s = String(s);
    var m = s.match(/^(\s*)([\s\S]*?)(\s*)$/);
    if (/\n/.test(m[2])) { // رسائل متعددة الأسطر: نترجم الكل أولاً ثم كل سطر
      var whole = exact(norm(m[2])) || pattern(norm(m[2]));
      if (whole) return m[1] + whole + m[3];
      return m[1] + m[2].split('\n').map(function (l) { return l.trim() ? one(l) : l; }).join('\n') + m[3];
    }
    return m[1] + one(m[2]) + m[3];
  }

  /* ---------- تطبيق على الصفحة ---------- */
  var NODE = new WeakMap();   // textNode -> {src,out}
  var ATTR = ['title', 'placeholder', 'aria-label'];
  var busy = false;

  function doText(n) {
    var v = n.nodeValue, rec = NODE.get(n);
    if (rec && v === rec.out) return;
    if (!/\S/.test(v)) return;
    var out = t(v);
    NODE.set(n, { src: v, out: out });
    if (out !== v) n.nodeValue = out;
  }
  function doAttrs(el) {
    for (var i = 0; i < ATTR.length; i++) {
      var a = ATTR[i]; if (!el.hasAttribute || !el.hasAttribute(a)) continue;
      var v = el.getAttribute(a), key = '__i18n_' + a, rec = el[key];
      if (rec && v === rec.out) continue;
      var out = t(v); el[key] = { src: v, out: out };
      if (out !== v) el.setAttribute(a, out);
    }
  }
  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) { doText(root); return; }
    if (root.nodeType !== 1) return;
    var tag = root.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA' && false) return;
    doAttrs(root);
    for (var c = root.firstChild; c; c = c.nextSibling) walk(c);
  }
  function retranslateAll() {
    // إعادة من النص الأصلي المحفوظ (لتبديل اللغة)
    var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null), n;
    while ((n = w.nextNode())) {
      var rec = NODE.get(n);
      if (rec && n.nodeValue === rec.out) { var o = t(rec.src); rec.out = o; n.nodeValue = o; }
      else doText(n);
    }
    var els = document.body.querySelectorAll('*');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      for (var j = 0; j < ATTR.length; j++) {
        var a = ATTR[j], key = '__i18n_' + a, rec2 = el[key];
        if (rec2 && el.getAttribute(a) === rec2.out) { var o2 = t(rec2.src); rec2.out = o2; el.setAttribute(a, o2); }
        else if (el.hasAttribute && el.hasAttribute(a)) doAttrs(el);
      }
    }
    document.title = t(document.__titleSrc || (document.__titleSrc = document.title));
  }

  function applyDir() {
    var h = document.documentElement;
    h.setAttribute('lang', lang); h.setAttribute('dir', lang === 'en' ? 'ltr' : 'rtl');
    document.body && document.body.classList.toggle('lang-en', lang === 'en');
  }

  function setLang(l) {
    if (l !== 'ar' && l !== 'en') return;
    lang = l; try { localStorage.setItem(KEY, l); } catch (_) {}
    applyDir(); retranslateAll(); updateBtn();
    try { window.dispatchEvent(new CustomEvent('i18n:change', { detail: l })); } catch (_) {}
  }

  /* ---------- زر التبديل ---------- */
  var btn;
  function updateBtn() { if (btn) btn.textContent = lang === 'ar' ? 'EN' : 'عربي'; }
  function mkBtn() {
    btn = document.createElement('button');
    btn.id = 'langBtn'; btn.type = 'button';
    btn.setAttribute('aria-label', 'Language / اللغة');
    btn.style.cssText = 'cursor:pointer;border:1px solid var(--border2,#334155);background:var(--bg3,#0f172a);color:var(--gold,#d4af37);border-radius:6px;padding:4px 10px;font:600 12px inherit;margin-inline-start:8px';
    btn.onclick = function () { setLang(lang === 'ar' ? 'en' : 'ar'); };
    var host = document.querySelector('header .nav') || document.querySelector('header .nav-actions') || document.querySelector('header');
    if (host) host.appendChild(btn);
    else { btn.style.cssText += ';position:fixed;top:10px;inset-inline-end:10px;z-index:99999'; document.body.appendChild(btn); }
    updateBtn();
  }

  /* ---------- رسائل المتصفح ---------- */
  var _alert = window.alert, _confirm = window.confirm, _prompt = window.prompt;
  window.alert = function (m) { return _alert.call(window, t(m)); };
  window.confirm = function (m) { return _confirm.call(window, t(m)); };
  window.prompt = function (m, d) { return _prompt.call(window, t(m), d); };

  /* ---------- بدء التشغيل ---------- */
  function start() {
    document.__titleSrc = document.title;
    applyDir(); mkBtn();
    document.title = t(document.title);
    walk(document.body);
    var mo = new MutationObserver(function (ms) {
      if (busy) return; busy = true;
      try {
        for (var i = 0; i < ms.length; i++) {
          var m = ms[i];
          if (m.type === 'characterData') doText(m.target);
          else if (m.type === 'attributes') doAttrs(m.target);
          else for (var j = 0; j < m.addedNodes.length; j++) walk(m.addedNodes[j]);
        }
      } finally { busy = false; }
    });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTR });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { setTimeout(start, 0); });
  else setTimeout(start, 0);

  window.I18N = { add: add, addP: addP, t: t, setLang: setLang, get lang() { return lang; } };
  window.tr = t;
})();
