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

  function trimLogo() {
    const logo = header ? header.querySelector('.logo') : null;
    if (!logo || logo.dataset.trimmed === '1') return;
    const last = logo.lastChild;
    if (last && last.nodeType === 3 && /\s*v\d/.test(last.textContent)) {
      const span = document.createElement('span');
      span.className = 'logo-version';
      span.textContent = last.textContent;
      logo.replaceChild(span, last);
      logo.dataset.trimmed = '1';
    }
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
    buildDrawer();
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
