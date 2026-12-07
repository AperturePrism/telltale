// Admin console: login, device list, rename/hide/delete, pair codes.
// All requests send cookies; the server checks the session row.

const $ = (id) => document.getElementById(id);
let session = { authenticated: false, setupRequired: false, username: null };

async function api(path, opts = {}) {
  const r = await fetch(path, {
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
    ...opts,
  });
  let body = null;
  try { body = await r.json(); } catch { /* empty body */ }
  if (!r.ok) {
    const err = new Error(body?.error?.message || `请求失败 (${r.status})`);
    err.status = r.status;
    err.code = body?.error?.code;
    throw err;
  }
  return body;
}

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 2400);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

function relTime(ts) {
  if (!ts) return '从未';
  const d = Date.now() - ts;
  if (d < 60_000) return '刚刚';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`;
  return `${Math.floor(d / 86_400_000)} 天前`;
}

function platformGlyph(icon) {
  return ({ laptop_mac: '💻', desktop_windows: '🖥️', smartphone: '📱', tablet_mac: '📲' })[icon] ?? '🖥️';
}

// ------------------------------------------------------------ views

function show(view) {
  $('loginCard').hidden = view !== 'login';
  $('setupCard').hidden = view !== 'setup';
  $('dash').hidden = view !== 'dash';
}

async function boot() {
  try {
    session = await api('/api/auth/session');
  } catch {
    session = { authenticated: false, setupRequired: false };
  }
  $('setupTokenRow').hidden = false; // revealed only if the server asks for it
  $('setupTokenRow').hidden = true;

  if (session.authenticated) {
    $('whoami').textContent = `已登录 · ${session.username}`;
    show('dash');
    await loadDevices();
    await loadNotify();
    await loadArchive();
    connect();
  } else if (session.setupRequired) {
    show('setup');
  } else {
    show('login');
  }
}

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/api/events`);
  const setDot = (cls, text) => {
    $('connDot').className = `dot ${cls}`;
    $('connText').textContent = text;
  };
  ws.onopen = () => setDot('live', '实时');
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.type === 'status') loadDevices();
  };
  ws.onclose = () => { setDot('dead', '重连中'); setTimeout(connect, 5000); };
  ws.onerror = () => ws.close();
  setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 25_000);
}

// ------------------------------------------------------------ devices

async function loadDevices() {
  try {
    const { devices } = await api('/api/admin/devices');
    const list = $('adminDevices');
    if (!devices.length) {
      list.innerHTML = '<div class="empty">还没有设备 · 点击右上角生成配对码</div>';
      return;
    }
    list.innerHTML = devices.map((d) => {
      const offline = d.state === 'offline';
      const batt = d.battery != null ? `${d.battery}%${d.charging ? ' ⚡' : ''}` : '无电池信息';
      return `
        <div class="device ${offline ? 'is-offline' : ''}" data-id="${esc(d.id)}">
          <div class="dev-icon">${platformGlyph(d.icon)}</div>
          <div class="dev-body">
            <div class="dev-top">
              <span class="dev-name">${esc(d.name)}${d.hidden ? '<span class="hidden-tag">已隐藏</span>' : ''}</span>
              <span class="dev-right">
                <span class="state-pill ${d.state}">${d.state === 'online' ? '在线' : d.state === 'away' ? '暂离' : '离线'}</span>
              </span>
            </div>
            <div class="dev-sub">${batt} · ${esc(d.appName || '未知应用')} · 心跳 ${relTime(d.lastSeenAt)} · 指纹 ${esc(d.fingerprint)}…</div>
          </div>
          <div class="dev-actions">
            <button class="icon-btn" data-act="edit" title="编辑">✎</button>
            <button class="icon-btn danger" data-act="delete" title="删除">✕</button>
          </div>
        </div>`;
    }).join('');
  } catch (e) {
    if (e.status === 401) { show('login'); return; }
    toast(e.message);
  }
}

$('adminDevices').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const row = btn.closest('.device');
  const id = row.dataset.id;

  if (btn.dataset.act === 'delete') {
    if (!confirm('删除这台设备？历史记录也会一起删掉。')) return;
    try {
      await api(`/api/admin/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
      toast('已删除');
      loadDevices();
    } catch (err) { toast(err.message); }
    return;
  }

  // edit
  const name = row.querySelector('.dev-name').textContent.replace('已隐藏', '').trim();
  const dlg = $('editDialog');
  const form = $('editForm');
  // NOTE: do NOT use `form.id` / `form.name` — those are built-in
  // HTMLFormElement properties (the form's DOM id and name attribute), not
  // the inputs. Named access silently returns the form element itself, which
  // is how this dialog managed to PATCH /api/admin/devices/undefined.
  form.elements.id.value = id;
  form.elements.name.value = name;
  form.elements.icon.value = row.querySelector('.dev-icon').textContent === '💻' ? 'laptop_mac'
    : row.querySelector('.dev-icon').textContent === '🖥️' ? 'desktop_windows'
    : row.querySelector('.dev-icon').textContent === '📱' ? 'smartphone' : 'tablet_mac';
  form.elements.hidden.checked = Boolean(row.querySelector('.hidden-tag'));
  $('editErr').textContent = '';
  dlg.showModal();
});

$('editCancel').addEventListener('click', () => $('editDialog').close());

$('editForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const el = e.target.elements;
  const id = el.id.value;
  if (!id) {
    $('editErr').textContent = '设备 ID 丢失，请关闭后重试';
    return;
  }
  try {
    await api(`/api/admin/devices/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        name: el.name.value.trim(),
        icon: el.icon.value,
        hidden: el.hidden.checked,
      }),
    });
    $('editDialog').close();
    toast('已保存');
    loadDevices();
  } catch (err) {
    $('editErr').textContent = err.message;
  }
});

// ------------------------------------------------------------ auth

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('loginErr').textContent = '';
  const btn = f.querySelector('button');
  btn.disabled = true;
  try {
    await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: f.username.value.trim(), password: f.password.value }),
    });
    location.reload();
  } catch (err) {
    $('loginErr').textContent = err.message;
    btn.disabled = false;
  }
});

$('setupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('setupErr').textContent = '';
  const btn = f.querySelector('button');
  btn.disabled = true;
  try {
    await api('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({
        username: f.username.value.trim(),
        password: f.password.value,
        setupToken: f.setupToken?.value ?? '',
      }),
    });
    location.reload();
  } catch (err) {
    $('setupErr').textContent = err.message;
    if (err.code === 'forbidden') $('setupTokenRow').hidden = false;
    btn.disabled = false;
  }
});

$('logoutBtn').addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  location.reload();
});

// ------------------------------------------------------------ pairing

$('pairBtn').addEventListener('click', async () => {
  const btn = $('pairBtn');
  btn.disabled = true;
  try {
    const { code, ttlSeconds } = await api('/api/admin/pair-code', { method: 'POST' });
    $('pairCode').textContent = code;
    $('pairMeta').textContent = `${Math.round(ttlSeconds / 60)} 分钟内有效 · 只显示这一次`;
    $('pairDialog').showModal();
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$('pairClose').addEventListener('click', () => $('pairDialog').close());
$('refreshBtn').addEventListener('click', () => { loadDevices(); toast('已刷新'); });

// ------------------------------------------------------------ go

boot();

// ------------------------------------------------------------ notifications

const RULE_META = {
  device_online:  { label: '设备上线', desc: '设备开始活动时推送' },
  device_offline: { label: '设备离线', desc: '设备停止上报或锁屏休眠时推送' },
  low_battery:    { label: '低电量',   desc: '电量低于阈值时推送（3 小时内只推一次）' },
  page_visit:     { label: '有人访问', desc: '有人打开状态页时推送' },
};

const TARGET_META = {
  bark: {
    title: 'Bark (iOS)',
    hint: '在 Bark App 里找到你的 device key，通常是 22 位字母数字。',
    fields: [
      { name: 'deviceKey', label: 'Device Key', placeholder: 'xxxxxxxxxxxxxxxxxxxxxx', required: true },
      { name: 'url', label: '服务器地址（可选）', placeholder: 'https://api.day.app' },
    ],
  },
  telegram: {
    title: 'Telegram',
    hint: '找 @BotFather 创建 bot 拿 token，再找 @userinfobot 拿你的 chat id。',
    fields: [
      { name: 'token', label: 'Bot Token', placeholder: '123456:ABC-DEF...', required: true },
      { name: 'chatId', label: 'Chat ID', placeholder: '123456789', required: true },
    ],
  },
  webhook: {
    title: 'Webhook',
    hint: '会 POST { title, body, url, ts } 到这个地址。',
    fields: [
      { name: 'url', label: 'HTTPS 地址', placeholder: 'https://example.com/hook', required: true },
      { name: 'secret', label: '签名密钥（可选）', placeholder: '会放进 X-Devmon-Secret 头' },
    ],
  },
};

async function loadNotify() {
  try {
    const data = await api('/api/admin/notify');

    // rules
    $('notifyRules').innerHTML = (data.rules ?? [])
      .map((r) => {
        const meta = RULE_META[r.key] ?? { label: r.key, desc: '' };
        const threshold = r.key === 'low_battery'
          ? `<input class="mini-input" type="number" min="1" max="100" value="${r.threshold ?? 20}"
               data-rule-threshold="${r.key}" title="电量阈值"> %`
          : '';
        return `<label class="notify-rule">
          <input type="checkbox" ${r.enabled ? 'checked' : ''} data-rule="${r.key}">
          <span class="notify-rule-text">
            <strong>${meta.label}</strong>
            <em>${meta.desc}</em>
          </span>
          ${threshold}
        </label>`;
      })
      .join('');

    // targets
    $('notifyTargets').innerHTML = (data.targets ?? []).length
      ? data.targets
          .map((t) => `<div class="notify-target">
            <span class="notify-kind">${t.kind}</span>
            <span class="mono muted">${esc(t.hint)}</span>
            <button class="icon-btn danger" data-del-target="${esc(t.id)}" title="删除">✕</button>
          </div>`)
          .join('')
      : '<div class="empty">还没有推送渠道 · 点右上角添加</div>';
  } catch (e) {
    if (e.status === 401) { show('login'); return; }
    toast(e.message);
  }
}

$('notifyRules').addEventListener('change', async (e) => {
  const cb = e.target.closest('input[data-rule]');
  const th = e.target.closest('input[data-rule-threshold]');
  if (!cb && !th) return;
  const rule = cb?.dataset.rule ?? th?.dataset.ruleThreshold;
  try {
    // Only send the fields this event actually carries; sending `enabled:
    // undefined` would serialise to nothing and leave the rule unchanged.
    const body = { action: 'set-rule', rule };
    if (cb) body.enabled = cb.checked;
    if (th) body.threshold = Number(th.value);
    await api('/api/admin/notify', { method: 'POST', body: JSON.stringify(body) });
    toast('已保存');
  } catch (err) {
    toast(err.message);
  }
});

$('notifyTargets').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-del-target]');
  if (!btn) return;
  if (!confirm('删除这个推送渠道？')) return;
  try {
    await api('/api/admin/notify', {
      method: 'POST',
      body: JSON.stringify({ action: 'delete-target', targetId: btn.dataset.delTarget }),
    });
    toast('已删除');
    loadNotify();
  } catch (err) { toast(err.message); }
});

$('addTargetBtn').addEventListener('click', () => {
  const kind = $('targetKind').value;
  const meta = TARGET_META[kind];
  const form = $('targetForm');
  form.reset();
  form.elements.kind.value = kind;
  $('targetTitle').textContent = `添加 ${meta.title}`;
  $('targetHint').textContent = meta.hint;
  $('targetFields').innerHTML = meta.fields
    .map((f) => `<label>${f.label}<input name="${f.name}" ${f.required ? 'required' : ''} placeholder="${esc(f.placeholder)}"></label>`)
    .join('');
  $('targetErr').textContent = '';
  $('targetDialog').showModal();
});

$('targetCancel').addEventListener('click', () => $('targetDialog').close());

$('targetForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const el = e.target.elements;
  const kind = el.kind.value;
  const config = {};
  for (const f of TARGET_META[kind].fields) {
    const v = el[f.name]?.value?.trim();
    if (v) config[f.name] = v;
  }
  try {
    await api('/api/admin/notify', {
      method: 'POST',
      body: JSON.stringify({ action: 'add-target', kind, config }),
    });
    $('targetDialog').close();
    toast('已添加');
    loadNotify();
  } catch (err) {
    $('targetErr').textContent = err.message;
  }
});

$('testNotifyBtn').addEventListener('click', async () => {
  const btn = $('testNotifyBtn');
  btn.disabled = true;
  try {
    const r = await api('/api/admin/notify', {
      method: 'POST',
      body: JSON.stringify({ action: 'test' }),
    });
    toast(r.delivered > 0 ? `已发送到 ${r.delivered} 个渠道` : `没有渠道接受（共 ${r.targets ?? 0} 个）`);
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
});

// ------------------------------------------------------------ password

$('pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('pwErr').textContent = '';
  try {
    await api('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({
        currentPassword: f.currentPassword.value,
        newPassword: f.newPassword.value,
      }),
    });
    f.reset();
    toast('密码已更新');
  } catch (err) {
    $('pwErr').textContent = err.message;
  }
});

// ------------------------------------------------------------ archive

async function loadArchive() {
  try {
    const data = await api('/api/admin/archive?list=1');
    const objs = (data.objects ?? []).slice().sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
    $('archiveList').innerHTML = objs.length
      ? objs
          .map(
            (o) => `<div class="archive-row">
              <span class="archive-date mono">${esc(o.date ?? o.key)}</span>
              <span class="archive-size mono muted">${fmtBytes(o.size)}</span>
              <a class="btn ghost sm" href="/api/admin/archive?date=${encodeURIComponent(o.date ?? '')}"
                 download>下载</a>
            </div>`,
          )
          .join('')
      : '<div class="empty">还没有归档 · 每天 UTC 0 点后自动生成</div>';
  } catch (e) {
    if (e.status === 401) { show('login'); return; }
    $('archiveList').innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`;
  }
}

function fmtBytes(n) {
  if (n == null) return '—';
  const u = ['B', 'KB', 'MB', 'GB'];
  let v = Number(n), i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

$('archiveNowBtn').addEventListener('click', async () => {
  const btn = $('archiveNowBtn');
  btn.disabled = true;
  try {
    const r = await api('/api/admin/archive?pending=1', { method: 'POST' });
    const done = (r.archived ?? []).filter((x) => !x.skipped);
    toast(done.length ? `已归档 ${done.length} 天` : '没有需要归档的天');
    loadArchive();
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
});
