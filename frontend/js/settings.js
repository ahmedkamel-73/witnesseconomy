// Settings: language choice lives in i18n.js, this page only keeps the save button honest.
(() => {
  const msg = document.getElementById('settings-msg');
  document.getElementById('settings-save')?.addEventListener('click', () => {
    if (msg) msg.textContent = I18N.t('settings.saved', { lang: I18N.lang });
  });
})();
