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
    if (!WE.getToken()) { $('dispute-order').textContent = I18N.t('common.loginFirst'); return; }
    const r = await WE.api(`/api/p2p/orders/get?id=${encodeURIComponent(orderId)}`);
    if (!r.ok) { $('dispute-order').textContent = r.data.error || I18N.t('dispute.orderLoadFailed'); return; }
    const o = r.data.order;
    $('dispute-order').textContent = I18N.t('dispute.orderLine', { id: o.id, amount: WE.money(o.amount), status: o.status });
    if (!r.data.can_dispute) {
      $('dispute-open').disabled = true;
      $('dispute-open-msg').textContent = I18N.t('dispute.cannotOpen', { status: o.status });
    }
  }

  async function submitDispute() {
    const reason = ($('dispute-reason') || {}).value || '';
    const description = ($('dispute-desc') || {}).value || '';
    if (!reason.trim()) { $('dispute-open-msg').textContent = I18N.t('dispute.noReason'); return; }
    const r = await WE.api('/api/disputes/create', { method: 'POST', body: { orderId: Number(orderId), reason, description } });
    if (!r.ok) { $('dispute-open-msg').textContent = r.data.error || I18N.t('common.failed'); return; }
    location.href = `/dispute?dispute=${r.data.disputeId}`;
  }

  async function loadDispute() {
    show('dispute-view', true);
    show('dispute-open-card', false);
    show('dispute-list-card', false);
    const r = await WE.api(`/api/disputes/detail?id=${encodeURIComponent(disputeId)}`);
    if (!r.ok) { $('dispute-info').textContent = r.data.error || I18N.t('common.failed'); return; }
    const d = r.data;
    const statusText = { open: I18N.t('dispute.status.open'), resolved: I18N.t('dispute.status.resolved'), rejected: I18N.t('dispute.status.rejected') }[d.dispute.status] || d.dispute.status;
    $('dispute-info').innerHTML = `
      <div style="display:flex;justify-content:space-between"><b>${I18N.t('dispute.titleId', { id: Number(d.dispute.id) })}</b><span class="badge">${WE.esc(statusText)}</span></div>
      <div style="margin-top:6px">${WE.esc(d.dispute.reason)}</div>
      <div style="font-size:14px;color:var(--muted);margin-top:4px">${WE.esc(d.dispute.description || '')}</div>
      <div style="font-size:14px;color:var(--muted);margin-top:6px">
        ${d.order ? I18N.t('dispute.orderLine', { id: Number(d.order.id), amount: WE.money(d.order.amount), status: WE.esc(d.order.status) }) : ''}
      </div>
      <div style="font-size:14px;margin-top:6px">${I18N.t('dispute.votesLine', { votes: (d.votes || []).map((v) => `${v.vote === 'buyer' ? I18N.t('common.forBuyer') : I18N.t('common.forSeller')} ${Number(v.c)}`).join(' · ') || I18N.t('dispute.noVotes') })}
        ${d.my_vote ? ' · ' + I18N.t('dispute.yourVote', { vote: d.my_vote === 'buyer' ? I18N.t('common.forBuyer') : I18N.t('common.forSeller') }) : ''}</div>
      ${d.dispute.resolution ? `<div style="margin-top:6px;color:var(--gold)">${I18N.t('dispute.decision', { decision: WE.esc(d.dispute.resolution) })}</div>` : ''}`;

    show('dispute-vote-row', !!d.can_vote);
    show('dispute-reply', !!d.can_reply);
    show('dispute-send', !!d.can_reply);

    const msgs = d.messages || [];
    $('dispute-messages').innerHTML = msgs.length
      ? msgs.map((m) => `<div style="padding:8px;border-bottom:1px solid var(--border)">
          <div style="font-size:14px;color:var(--gold)">${WE.esc(m.username || I18N.t('common.user'))} · ${WE.esc((m.created_at || '').slice(11, 16))}</div>
          <div style="font-size:14px">${WE.esc(m.body)}</div></div>`).join('')
      : `<div style="color:var(--muted);font-size:14px">${I18N.t('dispute.noReplies')}</div>`;
  }

  async function vote(side) {
    const r = await WE.api('/api/disputes/vote', { method: 'POST', body: { disputeId: Number(disputeId), vote: side } });
    WE.say('dispute-msg', r.ok ? I18N.t('dispute.voteSaved') : r.data.error || I18N.t('common.failed'), r.ok);
    if (r.ok) loadDispute();
  }

  async function sendMessage() {
    const body = ($('dispute-reply') || {}).value || '';
    if (!body.trim()) return;
    const r = await WE.api('/api/disputes/message', { method: 'POST', body: { disputeId: Number(disputeId), body } });
    if (!r.ok) return WE.say('dispute-msg', r.data.error || I18N.t('common.failed'));
    $('dispute-reply').value = '';
    loadDispute();
  }

  async function loadMine() {
    if (!WE.getToken()) { $('dispute-list').textContent = I18N.t('common.loginFirst'); return; }
    const r = await WE.api('/api/disputes/mine');
    if (!r.ok) { $('dispute-list').textContent = r.data.error || I18N.t('common.failed'); return; }
    const rows = r.data.disputes || [];
    $('dispute-list').innerHTML = rows.length
      ? rows.map((d) => `<div style="padding:8px 0;border-bottom:1px solid var(--border)">
          <a href="/dispute?dispute=${Number(d.id)}" style="color:var(--gold)">${I18N.t('dispute.titleId', { id: Number(d.id) })}</a>
          · ${I18N.t('dispute.listItem', { status: WE.esc(d.status), amount: WE.money(d.amount), votes: Number(d.votes || 0) })}
        </div>`).join('')
      : I18N.t('dispute.noDisputes');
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
