// Witness Economy — i18n runtime.
// Loads one locale file per language, applies it to the DOM, keeps the
// direction in sync, and remembers the choice. Adding a language = one JSON
// file in /locales plus one line in LANGS below.
(() => {
  const LANGS = [
    { code: 'ar', label: 'العربية', dir: 'rtl' },
    { code: 'en', label: 'English', dir: 'ltr' },
    { code: 'fr', label: 'Français', dir: 'ltr' },
    { code: 'tr', label: 'Türkçe', dir: 'ltr' },
    { code: 'ur', label: 'اردو', dir: 'rtl' },
    { code: 'id', label: 'Bahasa Indonesia', dir: 'ltr' }
  ];
  const FALLBACK = 'en';
  const STORE_KEY = 'we_lang';
  // bump when locale files gain keys: a cached dictionary would otherwise
  // keep serving the old set and new keys would show up as raw key names
  const LOCALE_VERSION = 'v9.9.7-2';
  const CACHE_PREFIX = 'we_locale_' + LOCALE_VERSION + '_';

  const byCode = Object.fromEntries(LANGS.map((l) => [l.code, l]));

  function detect() {
    const saved = localStorage.getItem(STORE_KEY);
    if (saved && byCode[saved]) return saved;
    const nav = (navigator.languages || [navigator.language || '']).map((s) => String(s).toLowerCase());
    for (const tag of nav) {
      const base = tag.split('-')[0];
      if (byCode[base]) return base;
    }
    return 'ar';
  }

  function readLocale(code) {
    const cached = localStorage.getItem(CACHE_PREFIX + code);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {}
    }
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', `/locales/${code}.json`, false); // first paint needs the strings
      xhr.send(null);
      if (xhr.status === 200) {
        const data = JSON.parse(xhr.responseText);
        try {
          localStorage.setItem(CACHE_PREFIX + code, xhr.responseText);
        } catch {}
        return data;
      }
    } catch {}
    return null;
  }

  const lang = detect();
  const dict = readLocale(lang) || {};
  const fallback = lang === FALLBACK ? {} : readLocale(FALLBACK) || {};

  function t(key, vars) {
    let value = dict[key];
    if (value === undefined) value = fallback[key];
    if (value === undefined) return key;
    if (vars) {
      value = value.replace(/\{(\w+)\}/g, (m, name) => (vars[name] !== undefined ? String(vars[name]) : m));
    }
    return value;
  }

  function setDir(code) {
    const entry = byCode[code] || byCode.ar;
    document.documentElement.lang = entry.code;
    document.documentElement.dir = entry.dir;
  }

  function apply(root) {
    const scope = root || document;
    scope.querySelectorAll('[data-i18n]').forEach((el) => {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    scope.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      el.setAttribute('placeholder', t(el.getAttribute('data-i18n-placeholder')));
    });
    scope.querySelectorAll('[data-i18n-title]').forEach((el) => {
      el.setAttribute('title', t(el.getAttribute('data-i18n-title')));
    });
    scope.querySelectorAll('[data-i18n-aria]').forEach((el) => {
      el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria')));
    });
    scope.querySelectorAll('[data-i18n-content]').forEach((el) => {
      el.setAttribute('content', t(el.getAttribute('data-i18n-content')));
    });
    scope.querySelectorAll('[data-i18n-html]').forEach((el) => {
      el.innerHTML = t(el.getAttribute('data-i18n-html'));
    });
  }

  function setLang(code) {
    if (!byCode[code]) return;
    localStorage.setItem(STORE_KEY, code);
    location.reload();
  }

  function options(selected) {
    return LANGS.map(
      (l) => `<option value="${l.code}"${l.code === selected ? ' selected' : ''}>${l.label}</option>`
    ).join('');
  }

  // A language control in the header (and the settings page reuses #settings-lang).
  function mount() {
    const nav = document.querySelector('.header .nav');
    if (nav && !nav.querySelector('.lang-select')) {
      const wrap = document.createElement('label');
      wrap.className = 'lang-switch';
      const select = document.createElement('select');
      select.className = 'lang-select';
      select.setAttribute('aria-label', t('settings.language'));
      select.innerHTML = options(lang);
      select.addEventListener('change', (e) => setLang(e.target.value));
      wrap.appendChild(select);
      nav.appendChild(wrap);
    }
    const settings = document.getElementById('settings-lang');
    if (settings) {
      settings.innerHTML = options(lang);
      settings.value = lang;
      settings.addEventListener('change', (e) => setLang(e.target.value));
    }
  }

  setDir(lang);

  window.I18N = { t, apply, lang, dir: (byCode[lang] || byCode.ar).dir, langs: LANGS, setLang, ready: true };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      apply();
      mount();
    });
  } else {
    apply();
    mount();
  }
})();
