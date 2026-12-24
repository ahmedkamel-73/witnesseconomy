// Witness dashboard: open disputes a witness can vote on.
(() => {
  const listEl = document.getElementById('witness-disputes');
  const emptyEl = document.getElementById('witness-empty');
  const statsEl = document.getElementById('witness-stats');

  async function load() {
    if (!listEl) return;
    if (!WE.getToken()) { listEl.textContent = 'سجل دخول الأول'; return; }
    const r = await WE.api('/api/disputes/open');
    if (!r.ok) { listEl.textContent = r.data.error || 'فشل'; return; }
    const rows = r.data.disputes || [];
    if (statsEl) statsEl.textContent = r.data.is_witness ? 'إنت شاهد مفعّل' : 'مش شاهد لسه، الأدمن بيفعّلك';
    if (emptyEl) emptyEl.style.display = rows.length ? 'none' : 'block';
    listEl.innerHTML = rows.map((d) => `
      <div class="card" style="margin:8px 0;padding:12px">
        <div><b>نزاع #${Number(d.id)}</b> · ${WE.money(d.amount)} MSC</div>
        <div style="font-size:13px;color:var(--muted)">${WE.esc(d.reason)} · ${WE.esc(d.votes)} صوت</div>
        <div style="display:flex;gap:8px;margin-top:8px">
          <button class="btn" data-vote="${Number(d.id)}" data-side="buyer">للمشتري</button>
          <button class="btn btn-outline" data-vote="${Number(d.id)}" data-side="seller">للبائع</button>
        </div>
      </div>`).join('');
    listEl.querySelectorAll('[data-vote]').forEach((b) => {
      b.onclick = async () => {
        const rr = await WE.api('/api/disputes/vote', { method: 'POST', body: { disputeId: Number(b.dataset.vote), vote: b.dataset.side } });
        alert(rr.ok ? 'تم تسجيل صوتك' : rr.data.error || 'فشل');
        load();
      };
    });
  }

  document.getElementById('witness-join')?.addEventListener('click', () => alert('تفعيل الشهود بيتم من لوحة الأدمن'));
  document.addEventListener('DOMContentLoaded', load);
})();
