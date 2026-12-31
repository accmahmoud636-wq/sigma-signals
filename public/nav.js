/* MILLIONAIRE — شريط تنقل موحد لكل صفحات المنصة (بدل الروابط المتكررة في كل صفحة) */
(function () {
  'use strict';
  var role = localStorage.getItem('mm_role');
  var isAdmin = role === 'admin';
  var LINKS = [
    { href: '/', icon: '📡', label: 'الإشارات', match: ['/', '/index.html'], user: true },
    { href: '/reports.html', icon: '📈', label: 'الأداء والتقارير', match: ['/reports', '/reports.html'], user: true },
    { href: '/bot', icon: '🤖', label: 'التداول', match: ['/bot', '/bot.html'], admin: true },
    { href: '/admin', icon: '👥', label: 'المشتركين', match: ['/admin', '/admin.html'], admin: true },
    { href: '/settings.html', icon: '⚙️', label: 'حسابي', match: ['/settings', '/settings.html'] }
  ];
  var css = '' +
    '.mm-nav{box-sizing:border-box;width:100%;max-width:100vw;display:flex;gap:4px;align-items:center;padding:6px 14px;background:var(--bg2,#0d1017);border-bottom:1px solid var(--border,#1e2430);overflow-x:auto;position:sticky;top:0;z-index:50}' +
    '.mm-nav a{display:inline-flex;align-items:center;gap:6px;padding:7px 14px;border-radius:8px;border:1px solid transparent;color:var(--muted2,#8a93a6);text-decoration:none;font-family:var(--ar,inherit);font-size:13px;font-weight:600;white-space:nowrap;transition:all .15s}' +
    '.mm-nav a:hover{color:var(--gold,#d4af37);border-color:var(--border2,#2a3242)}' +
    '.mm-nav a.on{color:var(--gold,#d4af37);border-color:var(--gold,#d4af37);background:rgba(212,175,55,.08)}' +
    '.mm-nav .mm-sp{flex:1}' +
    '.mm-nav .mm-out{color:var(--red,#ff4d4d);flex-shrink:0}' +
    /* الروابط القديمة المكررة في هيدر كل صفحة */
    'header .nav,header .nav-links,#btn-bot,#btn-admin,.nav-tabs a[href],.mm-dup{display:none!important}' +
    '@media(max-width:600px){.mm-nav a{padding:6px 10px;font-size:12px}}';

  function build() {
    if (window.top !== window) return;   // جوه تبويب في صفحة التداول: الشريط موجود فوق أصلاً
    if (document.querySelector('.mm-nav')) return;
    var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    var path = location.pathname.replace(/\/+$/, '') || '/';
    var nav = document.createElement('nav'); nav.className = 'mm-nav';
    LINKS.forEach(function (l) {
      if (l.admin && !isAdmin) return;
      if (l.user && isAdmin) return;   // صفحة الإشارات للمشتركين بس
      var a = document.createElement('a'); a.href = l.href;
      a.textContent = l.icon + ' ' + (window.tr ? window.tr(l.label) : l.label);
      if (l.match.indexOf(path) !== -1) a.className = 'on';
      nav.appendChild(a);
    });
    var sp = document.createElement('span'); sp.className = 'mm-sp'; nav.appendChild(sp);
    var out = document.createElement('a'); out.href = '#'; out.className = 'mm-out'; out.textContent = '⎋ خروج';
    out.onclick = function (e) {
      e.preventDefault();
      var t = localStorage.getItem('mm_token');
      fetch('/api/logout', { method: 'POST', headers: { 'x-auth-token': t || '' } }).catch(function () {}).finally(function () { localStorage.clear(); location.href = '/login.html'; });
    };
    nav.appendChild(out);
    var h = document.querySelector('body > header') || document.querySelector('header');
    // 🧭 شريط واحد: روابط التنقل جوه الهيدر جنب اللوجو (بدل صف تاني تحته) — ولو الصفحة مالهاش هيدر بيفضل شريط لوحده
    if (h) { nav.className += ' mm-in'; var lg = h.querySelector('.logo'); if (lg && lg.parentNode === h) h.insertBefore(nav, lg.nextSibling); else h.appendChild(nav); }
    else document.body.insertBefore(nav, document.body.firstChild);
    // زراير الخروج القديمة في الهيدر بقت مكررة
    document.querySelectorAll('header .btn-logout, header .btn-sm').forEach(function (b) { if (/خروج/.test(b.textContent)) b.style.display = 'none'; });
  }
  if (document.readyState !== 'loading') build(); else document.addEventListener('DOMContentLoaded', build);
})();
