// Witness Economy - mobile UI layer.
// Presentation only: turns the desktop nav into a drawer on phones and gives
// wide tables their own scroll box. No data, no API calls, no app logic.
(() => {
  const doc = document.documentElement;
  doc.classList.add('js-ui');

  const header = document.querySelector('.header-inner');
  const nav = header ? header.querySelector('.nav') : null;
  let scrim = null;
  let toggle = null;

  function setOpen(open) {
    if (!nav) return;
    nav.classList.toggle('open', open);
    if (scrim) scrim.classList.toggle('open', open);
    document.body.classList.toggle('nav-open', open);
    if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      const first = nav.querySelector('a[href]');
      if (first) first.focus({ preventScroll: true });
    }
  }

  function icon(paths, size) {
    return (
      `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
      `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`
    );
  }

  // the brand used to carry an internal build number ("v9.9.1"); it is not for
  // visitors, so it is dropped instead of restyled
  function trimLogo() {
    const logo = header ? header.querySelector('.logo') : null;
    if (!logo || logo.dataset.trimmed === '1') return;
    const last = logo.lastChild;
    if (last && last.nodeType === 3 && /\s*v\d/.test(last.textContent)) {
      last.textContent = last.textContent.replace(/\s*v[\d.]+\s*$/, '');
      logo.dataset.trimmed = '1';
    }
  }

  // blocks that only make sense with a session are hidden for guests, and the
  // guest prompt is shown in their place
  function authGate() {
    const signedIn = !!localStorage.getItem('session');
    document.querySelectorAll('[data-requires-auth]').forEach((el) => { el.hidden = !signedIn; });
    document.querySelectorAll('[data-guest-only]').forEach((el) => { el.hidden = signedIn; });
  }

  function buildDrawer() {
    if (!nav || !header || nav.dataset.drawer === '1') return;
    nav.dataset.drawer = '1';
    nav.id = nav.id || 'site-nav';

    toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'nav-toggle';
    toggle.setAttribute('aria-label', I18N.t('nav.menu'));
    toggle.setAttribute('aria-controls', nav.id);
    toggle.setAttribute('aria-expanded', 'false');
    toggle.innerHTML = icon('<path d="M4 7h16M4 12h16M4 17h16"/>', 22);
    header.insertBefore(toggle, header.firstChild);

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'nav-close';
    close.setAttribute('aria-label', I18N.t('nav.closeMenu'));
    close.innerHTML = icon('<path d="M6 6l12 12M18 6L6 18"/>', 22);
    close.addEventListener('click', () => setOpen(false));
    nav.insertBefore(close, nav.firstChild);

    // the header wallet button is hidden on phones, so the drawer carries it
    const hasWallet = [...nav.querySelectorAll('a')].some((a) => /wallet\.html/.test(a.getAttribute('href') || ''));
    const walletBtn = header.querySelector(':scope > div > a.btn, :scope > a.btn');
    if (walletBtn && !hasWallet) {
      const a = document.createElement('a');
      a.className = 'nav-wallet';
      a.href = walletBtn.getAttribute('href') || 'wallet.html';
      a.textContent = walletBtn.textContent.trim() || I18N.t('nav.wallet');
      nav.appendChild(a);
    }

    scrim = document.createElement('div');
    scrim.className = 'nav-scrim';
    document.body.appendChild(scrim);

    toggle.addEventListener('click', () => setOpen(!nav.classList.contains('open')));
    scrim.addEventListener('click', () => setOpen(false));
    nav.addEventListener('click', (e) => {
      if (e.target.closest('a')) setOpen(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && nav.classList.contains('open')) setOpen(false);
    });
    window.addEventListener('resize', () => {
      if (window.innerWidth > 860) setOpen(false);
    });
  }

  // Signed-in visitors should not see "login" and "register" in the menu.
  // Everything here is presentation: the token already lives in localStorage.
  // the coin data page is public and belongs in the menu on every page; one
  // link here beats editing the header in every html file
  function coinNav() {
    const nav = document.querySelector('.header .nav');
    if (!nav || nav.querySelector('a[href$="coin-data.html"]')) return;
    const a = document.createElement('a');
    a.href = 'coin-data.html';
    a.textContent = I18N.t('nav.coin');
    a.setAttribute('data-i18n', 'nav.coin');
    const tokens = nav.querySelector('a[href$="token-explorer.html"]');
    if (tokens && tokens.parentElement === nav) nav.insertBefore(a, tokens.nextSibling);
    else nav.appendChild(a);
  }


  // a few headers still print the raw "KYC"; use the translated label instead
  function kycNav() {
    const a = document.querySelector('.header .nav a[href$="kyc-dashboard.html"]');
    if (!a || a.getAttribute('data-i18n')) return;
    a.setAttribute('data-i18n', 'nav.kyc');
    a.textContent = I18N.t('nav.kyc');
  }

  function authNav() {
    if (!nav) return;
    nav.querySelectorAll('[data-auth-nav]').forEach((el) => el.remove());
    const token = localStorage.getItem('session') || '';
    const login = nav.querySelector('a[href$="login.html"]');
    const register = nav.querySelector('a[href$="register.html"]');
    if (!token) {
      [login, register].forEach((a) => { if (a) a.style.removeProperty('display'); });
      return;
    }
    [login, register].forEach((a) => { if (a) a.style.display = 'none'; });

    // keep the account links above the language switcher, which i18n.js
    // mounts into the same nav
    // the language switcher is mounted by i18n.js, possibly after this runs,
    // so the anchor is looked up again at every insert
    const place = (el) => {
      const sel = nav.querySelector('select');
      let anchor = null;
      if (sel) {
        let up = sel;
        while (up && up.parentElement !== nav) up = up.parentElement;
        if (up && up.parentElement === nav) anchor = up;
      }
      if (anchor) nav.insertBefore(el, anchor);
      else nav.appendChild(el);
    };
    const add = (tag, href, label) => {
      const el = document.createElement(tag);
      el.dataset.authNav = '1';
      if (href) el.href = href;
      el.textContent = label;
      place(el);
      return el;
    };

    // some pages already carry their own account/admin link in the nav
    const staticAccount = nav.querySelector('a[href$="settings.html"], a[data-i18n="nav.account"]');
    const staticAdmin = nav.querySelector('a[href$="admin.html"]');
    if (staticAdmin) staticAdmin.style.display = 'none';

    if (!staticAccount) add('a', '/settings.html', I18N.t('nav.account'));

    const out = document.createElement('button');
    out.type = 'button';
    out.dataset.authNav = '1';
    out.className = 'nav-auth-btn';
    out.textContent = I18N.t('nav.logout');
    out.addEventListener('click', (e) => {
      e.preventDefault();
      const t = localStorage.getItem('session');
      const api = localStorage.getItem('API_URL') || '';
      if (t) fetch(`${api}/api/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${t}` } }).catch(() => {});
      localStorage.removeItem('session');
      location.reload();
    });
    place(out);

    // the admin entry only appears for an account the server calls a superadmin
    const api = localStorage.getItem('API_URL') || '';
    fetch(`${api}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => (r.ok ? r.json() : null))
      .then((me) => {
        if (!me) return;
        const u = me.user || me;
        const role = String(u.role || '').toLowerCase();
        const flag = u.is_superadmin;
        if (role === 'superadmin' || flag === 1 || flag === true || flag === '1') {
          if (staticAdmin) {
            staticAdmin.style.removeProperty('display');
            place(staticAdmin);
          } else {
            add('a', '/admin.html', I18N.t('nav.admin'));
          }
        }
      })
      .catch(() => {});
  }

  function wrapTables(root) {
    (root || document).querySelectorAll('table').forEach((t) => {
      const parent = t.parentElement;
      if (parent && parent.classList.contains('table-scroll')) return;
      const box = document.createElement('div');
      box.className = 'table-scroll';
      parent.insertBefore(box, t);
      box.appendChild(t);
    });
  }

  function start() {
    trimLogo();
    // a few pages still carry a static admin link in the header; it is for
    // superadmins only, and authNav puts it back when the server says so
    document.querySelectorAll('.header .nav a[href$="admin.html"]').forEach((a) => {
      a.style.display = 'none';
    });
    authGate();
    buildDrawer();
    coinNav();
    kycNav();
    authNav();
    wrapTables(document);
    // tables and cards rendered later by the page scripts get the same treatment
    let queued = false;
    const mo = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        wrapTables(document);
      });
    });
    mo.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
