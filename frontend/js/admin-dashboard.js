// لوحة إدارة Witness Economy. كل نداء هنا محتاج جلسة superadmin مع 2FA متحقق.
(() => {
  const $ = (id) => document.getElementById(id);
  const guard = $('admin-guard');
  const content = $('admin-content');
  const esc = (s) => WE.esc(s);
  const fmt = (n) => (Number(n) || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const int = (n) => (Number(n) || 0).toLocaleString('en-US');

  function showGuard(html) {
    if (guard) { guard.innerHTML = html; guard.style.display = 'block'; }
    if (content) content.style.display = 'none';
  }
  function showContent() {
    if (guard) guard.style.display = 'none';
    if (content) content.style.display = 'block';
  }
  function msg(id, text, ok) {
    const el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.style.color = ok ? 'var(--gold)' : '#f87171';
  }
  function card(label, value, hint) {
    return `<div class="card"><h3>${esc(label)}</h3><div class="stat">${value}</div>${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
  }
  function table(el, head, rows) {
    if (!el) return;
    el.innerHTML = `<thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('') || `<tr><td colspan="${head.length}" class="empty">لا توجد بيانات</td></tr>`}</tbody>`;
  }

  // ---------- 2FA ----------
  async function setup2fa() {
    const r = await WE.api('/api/admin/2fa/setup', { method: 'POST', body: {} });
    if (!r.ok) return showGuard(`<p>${esc(r.data.error || 'تعذر بدء إعداد المصادقة الثنائية')}</p>`);
    showGuard(`
      <h3>إعداد المصادقة الثنائية</h3>
      <p>أضف هذا المفتاح في تطبيق المصادقة، ثم أدخل الكود الذي سيظهر.</p>
      <p class="mono" style="color:var(--gold);word-break:break-all;font-size:18px">${esc(r.data.secret)}</p>
      <p class="hint">أكواد احتياطية: ${esc((r.data.backup_codes || []).join(' · '))}</p>
      <input id="adm-2fa-code" inputmode="numeric" placeholder="كود من 6 أرقام" style="max-width:240px;margin-top:10px">
      <button class="btn" id="adm-2fa-verify" style="margin-top:10px">تأكيد</button>
      <div id="adm-2fa-msg" class="msg"></div>`);
    $('adm-2fa-verify').onclick = async () => {
      const code = ($('adm-2fa-code').value || '').trim();
      const v = await WE.api('/api/admin/2fa/verify', { method: 'POST', body: { code } });
      if (!v.ok) return msg('adm-2fa-msg', v.data.error || 'كود غير صحيح');
      boot();
    };
  }

  // ---------- overview ----------
  async function loadOverview() {
    const r = await WE.api('/api/admin/stats');
    if (!r.ok) return;
    const s = r.data;
    $('overview-stats').innerHTML = [
      card('المستخدمون', int(s.users), `نشط: ${int(s.active_users)} · موقوف: ${int(s.suspended_users)}`),
      card('الخزنة', fmt(s.treasury) + ' MSC', 'platform_treasury'),
      card('صندوق المكافآت', fmt(s.rewards_pool) + ' MSC', 'rewards_pool'),
      card('المتداول', fmt(s.circulating) + ' MSC', 'في محافظ المستخدمين'),
      card('العروض النشطة', int(s.offers), `الطلبات: ${int(s.orders)}`),
      card('النزاعات المفتوحة', int(s.open_disputes), `طلبات توثيق: ${int(s.pending_kyc)}`),
    ].join('');
    $('supply-box').innerHTML = [
      `الحد الأقصى: <b>${fmt(s.max_supply)}</b> MSC`,
      `المسكوك: <b>${fmt(s.minted)}</b> MSC`,
      `الباقي للسك: <b>${fmt(s.remaining_to_mint)}</b> MSC`,
      `المتداول: ${fmt(s.circulating)} · الضمان: ${fmt(s.escrow)} · الستاكينج: ${fmt(s.stake_pool)}`,
      `المحرق: ${fmt(s.burned)} · صندوق التطوير: ${fmt(s.dev_pool)}`,
      `صندوق الشهود: ${fmt(s.witnesses_pool)} · صندوق الاحتياطي: ${fmt(s.reserve_pool)}`,
      s.remaining_to_mint > 0 ? '<span style="color:var(--gold)">لم يُنفَّذ التأسيس بعد: سيُسكّ المعروض مرة واحدة بتوزيع متفق عليه.</span>' : '<span style="color:var(--gold)">المعروض مكتمل: 300 مليون مسكوكة مرة واحدة، ولا سكّ جديد.</span>',
    ].join('<br>');
    const l = await WE.api('/api/admin/ledger/check');
    if (l.ok) {
      const d = l.data;
      const okAll = d.balanced && d.supply && d.supply.matches;
      $('ledger-box').innerHTML = [
        `المعاملات: ${int(d.transactions)} · القيود: ${int(d.entries)}`,
        `كل معاملة مجموعها صفر: <b style="color:${d.balanced ? 'var(--gold)' : '#f87171'}">${d.balanced ? 'سليم' : 'يوجد خلل'}</b>`,
        `المحاسبة: ${fmt(d.supply.accounted_total)} مقابل مسكوك ${fmt(d.supply.minted)} — <b style="color:${d.supply.matches ? 'var(--gold)' : '#f87171'}">${d.supply.matches ? 'متطابق' : 'غير متطابق'}</b>`,
        `السبلاي الثابت مكتمل: ${d.supply.fixed ? 'نعم' : 'ليس بعد'}`,
      ].join('<br>');
      if (!okAll) $('ledger-box').insertAdjacentHTML('beforeend', '<br><span style="color:#f87171">يوجد خلل محاسبي — راجعه قبل أي حركة.</span>');
    }
  }

  // ---------- users ----------
  async function loadUsers() {
    const q = encodeURIComponent($('u-q').value.trim());
    const role = encodeURIComponent($('u-role').value);
    const status = encodeURIComponent($('u-status').value);
    const r = await WE.api(`/api/admin/users?q=${q}&role=${role}&status=${status}&limit=50`);
    if (!r.ok) return msg('users-msg', r.data.error || 'تعذر تحميل المستخدمين');
    msg('users-msg', `الإجمالي: ${int(r.data.total)}`);
    const rows = (r.data.users || []).map((u) => `<tr>
      <td>${int(u.id)}</td>
      <td>${esc(u.username)}<div class="hint">${esc(u.email)}</div></td>
      <td class="mono small">${esc(u.wallet_address || '—')}</td>
      <td>${esc(u.role)}${u.is_superadmin ? ' <span class="pill">admin</span>' : ''}</td>
      <td>${int(u.kyc_level)}</td>
      <td>${fmt(u.balance)}</td>
      <td>${Number(u.is_active) ? '<span class="pill ok">نشط</span>' : `<span class="pill bad">موقوف</span><div class="hint">${esc(u.suspended_reason || '')}</div>`}</td>
      <td class="actions">
        <select data-role-for="${int(u.id)}">
          ${['user', 'witness', 'superadmin'].map((x) => `<option value="${x}"${x === u.role ? ' selected' : ''}>${x}</option>`).join('')}
        </select>
        <button class="btn btn-sm" data-act="role" data-id="${int(u.id)}">الدور</button>
        <button class="btn btn-sm btn-outline" data-act="toggle" data-id="${int(u.id)}" data-active="${Number(u.is_active) ? 1 : 0}">${Number(u.is_active) ? 'إيقاف' : 'تفعيل'}</button>
        <button class="btn btn-sm btn-outline" data-act="kyc" data-id="${int(u.id)}">توثيق</button>
        <button class="btn btn-sm btn-outline" data-act="balance" data-id="${int(u.id)}">رصيد</button>
      </td>
    </tr>`);
    table($('users-tbl'), ['#', 'المستخدم', 'العنوان', 'الدور', 'KYC', 'الرصيد', 'الحالة', 'إجراءات'], rows);
    $('users-tbl').querySelectorAll('[data-act]').forEach((b) => { b.onclick = () => userAction(b.dataset.act, b); });
  }

  async function userAction(act, btn) {
    const id = Number(btn.dataset.id);
    if (act === 'role') {
      const sel = document.querySelector(`[data-role-for="${id}"]`);
      const role = sel ? sel.value : 'user';
      if (!confirm(`تحويل المستخدم ${id} إلى ${role}؟`)) return;
      const r = await WE.api('/api/admin/users/promote', { method: 'POST', body: { userId: id, role } });
      msg('users-msg', r.ok ? 'تم تحديث الدور' : (r.data.error || 'فشل'), r.ok);
      return loadUsers();
    }
    if (act === 'toggle') {
      const active = btn.dataset.active === '1';
      const reason = active ? prompt('سبب إيقاف الحساب؟') : 'إعادة تفعيل';
      if (active && !reason) return;
      const r = await WE.api('/api/admin/users/status', { method: 'POST', body: { userId: id, active: !active, reason } });
      msg('users-msg', r.ok ? (active ? 'تم إيقاف الحساب' : 'تم تفعيل الحساب') : (r.data.error || 'فشل'), r.ok);
      return loadUsers();
    }
    if (act === 'kyc') {
      const lvl = prompt('مستوى التوثيق (0 أو 1 أو 2):', '2');
      if (lvl === null) return;
      const note = prompt('ملاحظة (اختياري):') || null;
      const r = await WE.api('/api/admin/users/kyc', { method: 'POST', body: { userId: id, level: Number(lvl), note } });
      msg('users-msg', r.ok ? `تم ضبط التوثيق على ${r.data.kyc_level}` : (r.data.error || 'فشل'), r.ok);
      return loadUsers();
    }
    if (act === 'balance') {
      const amount = prompt('المبلغ (موجب يضيف من الخزنة، سالب يسحب للخزنة):');
      if (!amount) return;
      const reason = prompt('سبب التعديل (مطلوب ويُسجَّل):');
      if (!reason) return;
      const r = await WE.api('/api/admin/users/balance', { method: 'POST', body: { userId: id, amount: Number(amount), reason } });
      msg('users-msg', r.ok ? `الرصيد أصبح ${fmt(r.data.balance)}` : (r.data.error || 'فشل'), r.ok);
      return loadUsers();
    }
  }

  // ---------- treasury ----------
  async function loadTreasury() {
    const r = await WE.api('/api/admin/treasury');
    if (!r.ok) return msg('tr-msg', r.data.error || 'تعذر تحميل الخزنة');
    const s = r.data.supply || {};
    $('treasury-balance').textContent = fmt(r.data.treasury.balance) + ' MSC';
    $('treasury-rewards').textContent = fmt(s.rewards_pool) + ' MSC';
    $('treasury-dev').textContent = fmt(s.dev_pool) + ' MSC';
    const l = await WE.api('/api/admin/treasury/ledger?limit=60');
    const rows = (l.ok ? l.data.entries : []).map((e) => `<tr>
      <td class="mono">${esc((e.created_at || '').replace('T', ' ').slice(0, 19))}</td>
      <td>${esc(e.kind)}</td>
      <td class="num" style="color:${Number(e.delta) < 0 ? '#f87171' : 'var(--gold)'}">${fmt(e.delta)}</td>
      <td class="num">${fmt(e.balance_after)}</td>
      <td>${esc(e.note || '')}</td>
      <td>${esc(e.actor || '')}</td>
    </tr>`);
    table($('treasury-tbl'), ['التاريخ', 'النوع', 'الحركة', 'الرصيد بعدها', 'ملاحظة', 'بواسطة'], rows);
  }

  async function sendTransfer() {
    const type = $('tr-target-type').value;
    const amount = Number($('tr-amount').value);
    const reason = $('tr-reason').value.trim();
    if (!(amount > 0)) return msg('tr-msg', 'أدخل مبلغًا صحيحًا');
    if (reason.length < 3) return msg('tr-msg', 'السبب مطلوب');
    const body = { amount, reason };
    if (type === 'pool') body.toAccount = $('tr-pool').value;
    else body.toUserId = Number($('tr-user').value);
    if (!confirm(`تحويل ${fmt(amount)} MSC من الخزنة؟`)) return;
    const r = await WE.api('/api/admin/treasury/transfer', { method: 'POST', body });
    msg('tr-msg', r.ok ? `تم التحويل. رصيد الخزنة: ${fmt(r.data.treasury_balance)}` : (r.data.error || 'فشل'), r.ok);
    if (r.ok) { $('tr-amount').value = ''; $('tr-reason').value = ''; loadTreasury(); loadOverview(); }
  }

  // ---------- market ----------
  async function loadMarket() {
    const o = await WE.api('/api/admin/offers?status=' + encodeURIComponent($('off-status').value));
    if (o.ok) {
      const rows = (o.data.offers || []).map((x) => `<tr>
        <td>${int(x.id)}</td>
        <td>${esc(x.username || x.user_id)}</td>
        <td>${esc(x.side)}</td>
        <td class="num">${fmt(x.amount)}</td>
        <td class="num">${fmt(x.remaining)}</td>
        <td class="num">${fmt(x.price)}</td>
        <td>${esc(x.payment_method)}</td>
        <td>${esc(x.status)}</td>
        <td>${x.status === 'active' ? `<button class="btn btn-sm btn-outline" data-cancel="${int(x.id)}">إلغاء</button>` : ''}</td>
      </tr>`);
      table($('offers-tbl'), ['#', 'المستخدم', 'النوع', 'المبلغ', 'المتبقي', 'السعر', 'الدفع', 'الحالة', ''], rows);
      $('offers-tbl').querySelectorAll('[data-cancel]').forEach((b) => {
        b.onclick = async () => {
          const reason = prompt('سبب إلغاء العرض؟');
          if (!reason) return;
          const r = await WE.api('/api/admin/offers/cancel', { method: 'POST', body: { offerId: Number(b.dataset.cancel), reason } });
          msg('off-msg', r.ok ? `تم الإلغاء وأُعيد ${fmt(r.data.refunded)} MSC إلى صاحبه` : (r.data.error || 'فشل'), r.ok);
          loadMarket();
        };
      });
    }
    const or = await WE.api('/api/admin/orders?status=' + encodeURIComponent($('ord-status').value));
    if (or.ok) {
      const rows = (or.data.orders || []).map((x) => `<tr>
        <td>${int(x.id)}</td>
        <td>${esc(x.buyer || x.buyer_id)}</td>
        <td>${esc(x.seller || x.seller_id)}</td>
        <td class="num">${fmt(x.amount)}</td>
        <td class="num">${fmt(x.total)}</td>
        <td class="num">${fmt(x.escrow_amount)}</td>
        <td>${esc(x.status)}</td>
        <td>${['pending', 'paid', 'disputed'].includes(x.status) ? `
          <button class="btn btn-sm" data-ord="${int(x.id)}" data-do="complete">إتمام</button>
          <button class="btn btn-sm btn-outline" data-ord="${int(x.id)}" data-do="refund">رد</button>
          <button class="btn btn-sm btn-outline" data-ord="${int(x.id)}" data-do="cancel">إلغاء</button>` : ''}</td>
      </tr>`);
      table($('orders-tbl'), ['#', 'المشتري', 'البائع', 'المبلغ', 'الإجمالي', 'الضمان', 'الحالة', 'إجراء'], rows);
      $('orders-tbl').querySelectorAll('[data-ord]').forEach((b) => {
        b.onclick = async () => {
          const reason = prompt('سبب القرار (يُسجَّل)؟');
          if (!reason) return;
          const r = await WE.api('/api/admin/orders/resolve', { method: 'POST', body: { orderId: Number(b.dataset.ord), action: b.dataset.do, reason } });
          msg('ord-msg', r.ok ? `تم: ${r.data.status}` : (r.data.error || 'فشل'), r.ok);
          loadMarket(); loadOverview();
        };
      });
    }
  }

  // ---------- disputes ----------
  async function loadDisputes() {
    const r = await WE.api('/api/admin/disputes/list');
    const el = $('disputes-list');
    if (!r.ok) { el.innerHTML = `<p>${esc(r.data.error || 'تعذر التحميل')}</p>`; return; }
    const rows = r.data.disputes || [];
    if (!rows.length) { el.innerHTML = '<p class="empty">لا توجد نزاعات</p>'; return; }
    el.innerHTML = rows.map((d) => `<div class="card inner">
      <div class="row"><b>نزاع #${int(d.id)}</b><span class="pill">${esc(d.status)}</span></div>
      <div class="hint">الطلب #${int(d.order_id)} · المبلغ ${fmt(d.amount)} MSC · المشتري ${esc(d.buyer || '')} · البائع ${esc(d.seller || '')} · أصوات ${int(d.votes)}</div>
      <div class="hint">السبب: ${esc(d.reason || '')} ${d.description ? '— ' + esc(d.description) : ''}</div>
      <div class="hint">الضمان المحجوز: ${fmt(d.escrow_amount)} MSC</div>
      ${d.status === 'open' ? `<div class="filters" style="margin-top:8px">
        <button class="btn btn-sm" data-disp="${int(d.id)}" data-side="buyer">للمشتري</button>
        <button class="btn btn-sm" data-disp="${int(d.id)}" data-side="seller">للبائع</button>
        <button class="btn btn-sm btn-outline" data-disp="${int(d.id)}" data-side="split">تقسيم</button>
      </div>` : `<div class="hint">القرار: ${esc(d.resolution || '')}</div>`}
    </div>`).join('');
    el.querySelectorAll('[data-disp]').forEach((b) => {
      b.onclick = async () => {
        const body = { disputeId: Number(b.dataset.disp), outcome: b.dataset.side };
        if (b.dataset.side === 'split') {
          const amt = prompt('كم يُخصَّص للمشتري؟ (الباقي للبائع)');
          if (amt === null) return;
          body.buyerAmount = Number(amt);
        }
        body.reason = prompt('سبب القرار (يُسجَّل)؟') || 'قرار المشرف';
        if (!confirm('تنفيذ القرار و توزيع الضمان؟')) return;
        const r = await WE.api('/api/admin/disputes/resolve', { method: 'POST', body });
        msg('disp-msg', r.ok ? `تم: للمشتري ${fmt(r.data.buyer_amount)} · للبائع ${fmt(r.data.seller_amount)}` : (r.data.error || 'فشل'), r.ok);
        loadDisputes(); loadOverview();
      };
    });
  }

  // ---------- transactions ----------
  async function loadTx() {
    const p = new URLSearchParams();
    if ($('tx-kind').value) p.set('kind', $('tx-kind').value);
    if ($('tx-user').value) p.set('userId', $('tx-user').value);
    if ($('tx-from').value) p.set('from', $('tx-from').value);
    if ($('tx-to').value) p.set('to', $('tx-to').value);
    p.set('limit', '100');
    const r = await WE.api('/api/admin/transactions?' + p.toString());
    if (!r.ok) return;
    const sel = $('tx-kind');
    if (sel.options.length <= 1 && r.data.kinds) {
      r.data.kinds.forEach((k) => { const o = document.createElement('option'); o.value = k.kind; o.textContent = `${k.kind} (${k.c})`; sel.appendChild(o); });
    }
    const rows = (r.data.transactions || []).map((t) => {
      const ents = (t.entries || []).map((e) => `${e.username ? esc(e.username) : esc(e.account)} ${Number(e.delta) < 0 ? '−' : '+'}${fmt(Math.abs(e.delta))}`).join(' · ');
      return `<tr>
        <td class="mono">${esc((t.created_at || '').replace('T', ' ').slice(0, 19))}</td>
        <td>${esc(t.kind)}</td>
        <td>${esc(t.actor || '')}</td>
        <td class="mono small">${ents}</td>
        <td>${esc(t.note || '')}</td>
      </tr>`;
    });
    table($('tx-tbl'), ['التاريخ', 'النوع', 'بواسطة', 'القيود', 'ملاحظة'], rows);
  }

  // ---------- errors ----------
  async function loadErrors() {
    const r = await WE.api('/api/admin/errors?limit=50');
    if (!r.ok) return;
    $('err-24h').textContent = `آخر 24 ساعة: ${int(r.data.last_24h)}`;
    const rows = (r.data.errors || []).map((e) => `<tr>
      <td class="mono">${esc((e.created_at || '').replace('T', ' ').slice(0, 19))}</td>
      <td>${esc(e.level)}</td>
      <td>${esc(e.message)}</td>
      <td>${esc((e.method || '') + ' ' + (e.path || ''))}</td>
      <td>${esc(e.user_id || '')}</td>
    </tr>`);
    table($('errors-tbl'), ['التاريخ', 'النوع', 'الرسالة', 'المسار', 'المستخدم'], rows);
  }

  // ---------- audit ----------
  async function loadAudit() {
    const p = new URLSearchParams();
    if ($('au-action').value) p.set('action', $('au-action').value);
    if ($('au-user').value) p.set('userId', $('au-user').value);
    p.set('limit', '100');
    const r = await WE.api('/api/admin/audit-logs?' + p.toString());
    if (!r.ok) return;
    const rows = (r.data.logs || []).map((l) => `<tr>
      <td class="mono">${esc((l.created_at || '').replace('T', ' ').slice(0, 19))}</td>
      <td>${esc(l.username || l.user_id || '')}</td>
      <td>${esc(l.action)}</td>
      <td class="mono small">${esc(l.details || '')}</td>
      <td class="mono">${esc(l.ip || '')}</td>
      <td>${esc(l.severity)}</td>
    </tr>`);
    table($('audit-tbl'), ['التاريخ', 'المستخدم', 'العملية', 'التفاصيل', 'IP', 'الخطورة'], rows);
  }

  // ---------- witness model ----------
  async function loadWitness() {
    const st = $('w-status').value;
    const r = await WE.api('/api/admin/transfers?status=' + encodeURIComponent(st));
    if (r.ok) {
      const rows = (r.data.transfers || []).map((t) => `<tr>
        <td>${int(t.id)}</td>
        <td>${esc(t.from_name || t.from_id)} ← ${esc(t.to_name || t.to_id)}</td>
        <td class="num">${fmt(t.amount)}</td>
        <td class="num">${fmt(t.gas_fee)}</td>
        <td>${int(t.witnesses)}/3</td>
        <td><span class="pill${t.status === 'attested' ? ' ok' : (t.status === 'reversed' || t.status === 'expired') ? ' bad' : ''}">${esc(t.status)}</span></td>
        <td class="mono small">${esc((t.created_at || '').slice(0, 19))}</td>
        <td class="mono small">${esc((t.expires_at || '').slice(0, 19))}</td>
        <td class="num">${fmt(t.rewards_paid)}</td>
      </tr>`);
      table($('w-tbl'), ['#', 'من ← إلى', 'المبلغ', 'الغاز', 'الشهود', 'الحالة', 'أُنشئت', 'تنتهي', 'أجور مدفوعة'], rows);
    }
    const a = await WE.api('/api/admin/attestations?limit=50');
    if (a.ok) {
      const rows = (a.data.attestations || []).map((x) => `<tr>
        <td>${int(x.transfer_id)}</td>
        <td>${esc(x.witness || '')}</td>
        <td><span class="pill${x.verdict === 'valid' ? ' ok' : ' bad'}">${esc(x.verdict)}</span></td>
        <td>${x.agrees === 1 ? 'مع الأغلبية' : x.agrees === 0 ? 'خالف الأغلبية' : '—'}</td>
        <td class="num">${fmt(x.reward)}</td>
        <td class="mono small">${esc((x.created_at || '').slice(0, 19))}</td>
      </tr>`);
      table($('att-tbl'), ['العملية', 'الشاهد', 'الحكم', 'النتيجة', 'الأجر', 'الوقت'], rows);
    }
    const k = await WE.api('/api/admin/kyc-attestations');
    if (k.ok) {
      const rows = (k.data.attestations || []).map((x) => `<tr>
        <td>${esc(x.subject || x.user_id)}</td>
        <td>${esc(x.witness || '')}</td>
        <td><span class="pill${x.verdict === 'valid' ? ' ok' : ' bad'}">${esc(x.verdict)}</span></td>
        <td>${x.agrees === 1 ? 'مع الأغلبية' : x.agrees === 0 ? 'خالف الأغلبية' : '—'}</td>
        <td class="num">${fmt(x.reward)}</td>
        <td class="mono small">${esc((x.created_at || '').slice(0, 19))}</td>
      </tr>`);
      table($('katt-tbl'), ['المستخدم', 'الشاهد', 'الحكم', 'النتيجة', 'الأجر', 'الوقت'], rows);
    }
    const aa = await WE.api('/api/admin/auto-actions');
    if (aa.ok) {
      const rows = (aa.data.actions || []).map((a) => `<tr>
        <td>${esc(a.username || a.user_id || '')}</td>
        <td>${esc(a.kind)}</td>
        <td>${esc(a.reason || '')}</td>
        <td>${Number(a.active) ? '<span class="pill bad">فعّال</span>' : '<span class="pill ok">ملغي</span>'}</td>
        <td class="mono small">${esc((a.created_at || '').slice(0, 19))}</td>
        <td>${Number(a.active) ? `<button class="btn btn-sm btn-outline" data-aa="${Number(a.id)}">إلغاء</button>` : ''}</td>
      </tr>`);
      table($('auto-tbl'), ['المستخدم', 'النوع', 'السبب', 'الحالة', 'الوقت', ''], rows);
      $('auto-tbl').querySelectorAll('[data-aa]').forEach((b) => {
        b.onclick = async () => {
          const reason = prompt('سبب إلغاء الإجراء الأوتوماتيك؟') || 'إفراج المشرف';
          const r = await WE.api('/api/admin/auto-actions/release', { method: 'POST', body: { id: Number(b.dataset.aa), reason } });
          msg('auto-msg', r.ok ? 'تم الإلغاء' : (r.data.error || 'فشل'), r.ok);
          loadWitness();
        };
      });
    }
    const p = await WE.api('/api/admin/witness-penalties');
    if (p.ok) {
      const rows = (p.data.penalties || []).map((x) => `<tr>
        <td>${esc(x.witness || x.witness_id)}</td>
        <td>${int(x.transfer_id)}</td>
        <td>${int(x.strike)}</td>
        <td class="num">${fmt(x.amount)}</td>
        <td>${esc(x.reason || '')}</td>
        <td class="mono small">${esc((x.created_at || '').slice(0, 19))}</td>
      </tr>`);
      table($('pen-tbl'), ['الشاهد', 'العملية', 'الخصم رقم', 'المبلغ', 'السبب', 'الوقت'], rows);
      const holds = (p.data.holds || []).map((h) => `<tr>
        <td>${esc(h.username || h.user_id)}</td>
        <td class="num">${fmt(h.amount)}</td>
        <td>${int(h.strikes)}</td>
        <td>${h.is_active ? '<span class="pill ok">شاهد</span>' : '<span class="pill bad">موقوف</span>'}</td>
        <td class="mono small">${esc(h.frozen_until || '—')}</td>
      </tr>`);
      table($('hold-tbl'), ['الشاهد', 'الحجز', 'الخصومات', 'الحالة', 'مجمّد حتى'], holds);
    }
  }

  async function sendGrant() {
    const userId = Number($('wg-user').value);
    const amount = Number($('wg-amount').value);
    const reason = $('wg-reason').value.trim();
    if (!userId || !(amount > 0)) return msg('wg-msg', 'أدخل المستخدم والمبلغ');
    if (reason.length < 3) return msg('wg-msg', 'السبب مطلوب');
    if (!confirm(`منح ${amount} MSC من صندوق الشهود للمستخدم ${userId}؟`)) return;
    const r = await WE.api('/api/admin/witness/grant', { method: 'POST', body: { userId, amount, reason } });
    msg('wg-msg', r.ok ? `تم المنح. صندوق الشهود: ${fmt(r.data.witnesses_pool)}` : (r.data.error || 'فشل'), r.ok);
    if (r.ok) { $('wg-reason').value = ''; loadWitness(); }
  }

  // ---------- tabs ----------
  const loaders = {
    overview: loadOverview, users: loadUsers, treasury: loadTreasury, market: loadMarket,
    disputes: loadDisputes, tx: loadTx, errors: loadErrors, audit: loadAudit, witness: loadWitness,
  };
  function showTab(name) {
    document.querySelectorAll('#admin-tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('active', p.id === 'pane-' + name));
    if (loaders[name]) loaders[name]();
    if (history.replaceState) history.replaceState(null, '', '#' + name);
  }

  async function boot() {
    if (!WE.getToken()) { location.href = '/admin-login'; return; }
    const r = await WE.api('/api/admin/stats');
    if (!r.ok) {
      if (r.data && r.data.code === 'ADMIN_2FA_REQUIRED') return setup2fa();
      return showGuard(`<p>${esc((r.data && r.data.error) || 'غير مسموح')}</p><a class="btn" href="/admin-login">دخول الإدارة</a>`);
    }
    showContent();
    const me = await WE.api('/api/auth/me');
    if (me.ok && me.data.user) $('admin-who').textContent = me.data.user.username;
    loadOverview();
    const start = (location.hash || '').replace('#', '');
    if (start && loaders[start]) showTab(start);
  }

  document.getElementById('admin-tabs')?.addEventListener('click', (e) => {
    const t = e.target.closest('.tab');
    if (t) showTab(t.dataset.tab);
  });
  $('admin-logout')?.addEventListener('click', WE.logout);
  $('u-search')?.addEventListener('click', loadUsers);
  $('u-q')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadUsers(); });
  $('tr-target-type')?.addEventListener('change', (e) => {
    const pool = e.target.value === 'pool';
    $('tr-pool').style.display = pool ? '' : 'none';
    $('tr-user').style.display = pool ? 'none' : '';
  });
  $('tr-send')?.addEventListener('click', sendTransfer);
  $('off-refresh')?.addEventListener('click', loadMarket);
  $('off-status')?.addEventListener('change', loadMarket);
  $('ord-refresh')?.addEventListener('click', loadMarket);
  $('ord-status')?.addEventListener('change', loadMarket);
  $('disp-refresh')?.addEventListener('click', loadDisputes);
  $('tx-search')?.addEventListener('click', loadTx);
  $('err-refresh')?.addEventListener('click', loadErrors);
  $('au-search')?.addEventListener('click', loadAudit);
  $('w-refresh')?.addEventListener('click', loadWitness);
  $('wg-send')?.addEventListener('click', sendGrant);
  $('w-status')?.addEventListener('change', loadWitness);
  document.addEventListener('DOMContentLoaded', boot);
})();
