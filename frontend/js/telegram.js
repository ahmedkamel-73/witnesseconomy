// Telegram: sign in with Telegram inside the app, or link Telegram to the signed-in account.
(() => {
  const tg = window.Telegram && window.Telegram.WebApp;
  const btn = document.getElementById('tg-link');
  const msg = document.getElementById('tg-msg');
  const say = (t, ok) => { if (msg) { msg.textContent = t; msg.style.color = ok ? 'var(--gold)' : '#f87171'; } };

  if (tg) { try { tg.ready(); tg.expand(); } catch {} }

  async function run() {
    if (!tg || !tg.initData) return say(I18N.t('js.telegram.openInTelegram'), false);
    const logged = !!WE.getToken();
    const r = await WE.api('/api/telegram/verify', { method: 'POST', body: { initData: tg.initData }, auth: logged });
    if (!r.ok) return say(r.data.error || I18N.t('js.telegram.verifyFailed'), false);
    if (r.data.token) {
      WE.setToken(r.data.token);
      say(I18N.t('js.telegram.signedIn'), true);
      setTimeout(() => (location.href = '/'), 900);
      return;
    }
    if (r.data.linked) say(r.data.already ? I18N.t('js.telegram.alreadyLinked') : I18N.t('js.telegram.linked'), true);
  }

  btn?.addEventListener('click', run);
  // Inside Telegram, a visitor who is not signed in gets signed in automatically.
  if (tg && tg.initData && !WE.getToken()) run();
})();
