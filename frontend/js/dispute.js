// Disputes: open one on an order, follow its status, reply, and vote as a witness.
(() => {
  const params = new URLSearchParams(location.search);
  const orderId = params.get('id');
  const disputeId = params.get('dispute');
  const $ = (id) => document.getElementById(id);

  function show(id, on) { const el = $(id); if (el) el.style.display = on ? 'block' : 'none'; }

  async function openForm() {
    show('dispute-open-card', true);
    show('dispute-list-card', false);
    if (!WE.getToken()) { $('dispute-order').textContent = 'سجل دخول الأول'; return; }
    const r = await WE.api(`/api/p2p/orders/get?id=${encodeURIComponent(orderId)}`);
    if (!r.ok) { $('dispute-order').textContent = r.data.error || 'فشل تحميل الطلب'; return; }
    const o = r.data.order;
    $('dispute-order').textContent = `طلب #${o.id} · ${WE.money(o.amount)} MSC · ${o.status}`;
    if (!r.data.can_dispute) {
      $('dispute-open').disabled = true;
      $('dispute-open-msg').textContent = `مينفعش تفتح نزاع على طلب حالته ${o.status}`;
    }
  }

  async function submitDispute() {
    const reason = ($('dispute-reason') || {}).value || '';
    const description = ($('dispute-desc') || {}).value || '';
    if (!reason.trim()) { $('dispute-open-msg').textContent = 'اكتب سبب النزاع'; return; }
    const r = await WE.api('/api/disputes/create', { method: 'POST', body: { orderId: Number(orderId), reason, description } });
    if (!r.ok) { $('dispute-open-msg').textContent = r.data.error || 'فشل'; return; }
    location.href = `/dispute?dispute=${r.data.disputeId}`;
  }

  async function loadDispute() {
    show('dispute-view', true);
    show('dispute-open-card', false);
    show('dispute-list-card', false);
    const r = await WE.api(`/api/disputes/detail?id=${encodeURIComponent(disputeId)}`);
    if (!r.ok) { $('dispute-info').textContent = r.data.error || 'فشل'; return; }
    const d = r.data;
    const statusText = { open: 'مفتوح', resolved: 'محلول', rejected: 'مرفوض' }[d.dispute.status] || d.dispute.status;
    $('dispute-info').innerHTML = `
      <div style="display:flex;justify-content:space-between"><b>نزاع #${Number(d.dispute.id)}</b><span class="badge">${WE.esc(statusText)}</span></div>
      <div style="margin-top:6px">${WE.esc(d.dispute.reason)}</div>
      <div style="font-size:13px;color:var(--muted);margin-top:4px">${WE.esc(d.dispute.description || '')}</div>
      <div style="font-size:13px;color:var(--muted);margin-top:6px">
        ${d.order ? `طلب #${Number(d.order.id)} · ${WE.money(d.order.amount)} MSC · ${WE.esc(d.order.status)}` : ''}
      </div>
      <div style="font-size:13px;margin-top:6px">الأصوات: ${(d.votes || []).map((v) => `${v.vote === 'buyer' ? 'للمشتري' : 'للبائع'} ${Number(v.c)}`).join(' · ') || 'مفيش'}
        ${d.my_vote ? ` · صوتك: ${d.my_vote === 'buyer' ? 'للمشتري' : 'للبائع'}` : ''}</div>
      ${d.dispute.resolution ? `<div style="margin-top:6px;color:var(--gold)">القرار: ${WE.esc(d.dispute.resolution)}</div>` : ''}`;

    show('dispute-vote-row', !!d.can_vote);
    show('dispute-reply', !!d.can_reply);
    show('dispute-send', !!d.can_reply);

    const msgs = d.messages || [];
    $('dispute-messages').innerHTML = msgs.length
      ? msgs.map((m) => `<div style="padding:8px;border-bottom:1px solid var(--border)">
          <div style="font-size:12px;color:var(--gold)">${WE.esc(m.username || 'مستخدم')} · ${WE.esc((m.created_at || '').slice(11, 16))}</div>
          <div style="font-size:14px">${WE.esc(m.body)}</div></div>`).join('')
      : '<div style="color:var(--muted);font-size:13px">مفيش ردود لسه</div>';
  }

  async function vote(side) {
    const r = await WE.api('/api/disputes/vote', { method: 'POST', body: { disputeId: Number(disputeId), vote: side } });
    WE.say('dispute-msg', r.ok ? 'تم تسجيل صوتك' : r.data.error || 'فشل', r.ok);
    if (r.ok) loadDispute();
  }

  async function sendMessage() {
    const body = ($('dispute-reply') || {}).value || '';
    if (!body.trim()) return;
    const r = await WE.api('/api/disputes/message', { method: 'POST', body: { disputeId: Number(disputeId), body } });
    if (!r.ok) return WE.say('dispute-msg', r.data.error || 'فشل');
    $('dispute-reply').value = '';
    loadDispute();
  }

  async function loadMine() {
    if (!WE.getToken()) { $('dispute-list').textContent = 'سجل دخول الأول'; return; }
    const r = await WE.api('/api/disputes/mine');
    if (!r.ok) { $('dispute-list').textContent = r.data.error || 'فشل'; return; }
    const rows = r.data.disputes || [];
    $('dispute-list').innerHTML = rows.length
      ? rows.map((d) => `<div style="padding:8px 0;border-bottom:1px solid var(--border)">
          <a href="/dispute?dispute=${Number(d.id)}" style="color:var(--gold)">نزاع #${Number(d.id)}</a>
          · ${WE.esc(d.status)} · ${WE.money(d.amount)} MSC · ${Number(d.votes || 0)} صوت
        </div>`).join('')
      : 'مفيش نزاعات';
  }

  $('dispute-open')?.addEventListener('click', submitDispute);
  $('dispute-vote-buyer')?.addEventListener('click', () => vote('buyer'));
  $('dispute-vote-seller')?.addEventListener('click', () => vote('seller'));
  $('dispute-send')?.addEventListener('click', sendMessage);

  document.addEventListener('DOMContentLoaded', () => {
    if (disputeId) loadDispute();
    else if (orderId) openForm();
    else loadMine();
  });
})();
