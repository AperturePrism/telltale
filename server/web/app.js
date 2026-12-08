// Public status page.
//
// Data sources: /api/status (current), /api/stats (aggregates),
// /api/status/history (per-day lanes), /api/status/day (one day in detail).
// The /api/events WebSocket pushes a fresh status object on every change.

const state = {
  range: '7d',
  deviceFilter: 'all',   // 'all' or a device id
  status: null,
  stats: null,
  history: null,
  ws: null,
  retry: 0,
  viewers: 0,
  theme: 'dark',
  sparkCache: {},
  sparkLoading: {},
  events: [],
};

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ------------------------------------------------------------ formatting

function relTime(ts) {
  if (!ts) return '暂无记录';
  const d = Date.now() - ts;
  if (d < 60_000) return '刚刚';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`;
  const days = Math.floor(d / 86_400_000);
  if (days < 30) return `${days} 天前`;
  if (days < 365) return `${Math.floor(days / 30)} 个月前`;
  return `${Math.floor(days / 365)} 年前`;
}

/** 512 -> "8h 32m" */
function dur(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return '0';
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

function splitDur(minutes) {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return `${h}<small>h</small> ${String(m).padStart(2, '0')}<small>m</small>`;
}

/** Seconds -> "1h 23m" */
function secs(s) {
  return dur(s / 60);
}

function hhmm(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function bytesPerSec(bps) {
  if (bps == null) return '—';
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let v = bps;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function platformGlyph(icon) {
  return ({ laptop_mac: '💻', desktop_windows: '🖥️', smartphone: '📱', tablet_mac: '📲' })[icon] ?? '🖥️';
}

// ------------------------------------------------------------ hero

function renderHero() {
  const s = state.status;
  if (!s) return;
  const hero = $('hero');
  hero.dataset.state = s.overall;

  const online = s.devices.filter((d) => d.state === 'online');
  const away = s.devices.filter((d) => d.state === 'away');
  const lastOnline = s.devices.reduce((acc, d) => (d.lastOnlineAt > (acc ?? 0) ? d.lastOnlineAt : acc), null);

  if (s.overall === 'online') {
    $('heroLabel').textContent = '在线';
    const manual = online.find((d) => d.manual);
    $('heroSub').textContent = manual
      ? `${manual.name} · ${manual.manual}`
      : online.length === 1
        ? `${online[0].name} · ${online[0].appName || '正在使用'}`
        : `${online.length} 台设备正在使用`;
  } else if (s.overall === 'away') {
    $('heroLabel').textContent = '暂离';
    $('heroSub').textContent = `${away[0]?.name ?? '设备'}在线，但暂无操作`;
  } else {
    $('heroLabel').textContent = '离线';
    $('heroSub').textContent = lastOnline ? `最后上线 · ${relTime(lastOnline)}` : '暂无上线记录';
  }

  $('heroDevices').innerHTML = s.devices
    .map((d) => {
      const bat = d.battery
        ? `<span class="bat">${d.battery.charging ? '⚡' : ''}${d.battery.level}%</span>`
        : '';
      return `<span class="hero-chip ${d.state}">
        <span class="glyph">${platformGlyph(d.icon)}</span>
        ${esc(d.name)}${bat}
      </span>`;
    })
    .join('');
}

// ------------------------------------------------------------ tiles

function renderTiles() {
  const st = state.stats;
  if (!st) return;

  const pct = st.todayElapsedMinutes > 0 ? (st.todayOnlineMinutes / st.todayElapsedMinutes) * 100 : 0;
  $('statToday').innerHTML = splitDur(st.todayOnlineMinutes);
  $('statTodayBar').style.width = `${Math.min(100, Math.max(0, pct))}%`;
  $('statTodayFoot').textContent = `今日已过 ${dur(st.todayElapsedMinutes)} · 占比 ${pct.toFixed(0)}%`;

  $('statWeek').innerHTML = splitDur(st.weekOnlineMinutes);
  $('statWeekFoot').textContent = `近 7 天 · 平均 ${dur(st.weekOnlineMinutes / 7)}/天`;

  $('statLongest').innerHTML = splitDur(st.longestSessionMinutes);
  $('statLongestFoot').textContent = '近 14 天单次最长在线';

  $('statPeak').innerHTML = `${String(st.peakHour).padStart(2, '0')}<small>时</small>`;
  $('statPeakFoot').textContent = '近 14 天最活跃时段';
}

// ------------------------------------------------------------ trend

function renderTrend() {
  const st = state.stats;
  if (!st?.daily?.length) return;

  // Scale against a full day, not the maximum. Otherwise a week of similar
  // days (10h, 11h, 10.5h) renders as identical bars.
  const FULL_DAY = 24 * 60;
  const todayKey = st.daily[st.daily.length - 1]?.date;

  $('trend').innerHTML = st.daily
    .map((d) => {
      const pct = (d.onlineMinutes / FULL_DAY) * 100;
      const isToday = d.date === todayKey;
      const [, m, day] = d.date.split('-');
      return `<div class="trend-col${isToday ? ' is-today' : ''}" data-date="${d.date}" role="button" tabindex="0">
        <span class="tip">${Number(m)}/${Number(day)} · ${dur(d.onlineMinutes)}</span>
        <i style="height:${d.onlineMinutes > 0 ? Math.max(pct, 1.5) : 0}%"></i>
      </div>`;
    })
    .join('');

  const avg = st.daily.reduce((a, d) => a + d.onlineMinutes, 0) / st.daily.length;
  $('trendAvg').textContent = `平均 ${dur(avg)} / 天`;
}

// ------------------------------------------------------------ heatmap

function renderHeat() {
  const h = state.history;
  if (!h?.days?.length) return;

  const days = h.days;
  const grid = days.map(() => new Array(24).fill(0));

  days.forEach((d, di) => {
    for (const s of d.segments ?? []) {
      if (s.status !== 'online') continue;
      const startH = Math.floor(s.start / 60);
      const endH = Math.ceil(s.end / 60);
      for (let hr = startH; hr < Math.min(24, endH); hr++) {
        const a = Math.max(s.start, hr * 60);
        const b = Math.min(s.end, (hr + 1) * 60);
        if (b > a) grid[di][hr] += b - a;
      }
    }
  });

  const peak = Math.max(1, ...grid.flat());

  $('heat').innerHTML = grid
    .map((row, di) => {
      const d = days[di];
      const cells = row
        .map((mins) => {
          const t = mins / peak;
          const alpha = mins <= 0 ? 0 : 0.1 + Math.pow(t, 0.55) * 0.9;
          const bg = mins <= 0
            ? 'var(--heat-empty)'
            : `color-mix(in srgb, var(--online) ${(alpha * 100).toFixed(1)}%, var(--heat-empty))`;
          return `<div class="heat-cell" style="background:${bg}" title="${d.weekday} ${d.date} · ${Math.round(mins)} 分钟"></div>`;
        })
        .join('');
      return `<div class="heat-row"><span class="heat-day${d.isToday ? ' today' : ''}">${d.weekday.replace('周', '')}</span>${cells}</div>`;
    })
    .join('');

  $('heatAxis').innerHTML =
    '<span class="heat-day"></span>' +
    Array.from({ length: 24 }, (_, i) =>
      `<span class="${i % 3 === 0 ? '' : 'hidden'}">${i % 3 === 0 ? i : ''}</span>`
    ).join('');
}

// ------------------------------------------------------------ devices

function renderDevices() {
  const s = state.status;
  if (!s) return;
  $('deviceCount').textContent = `${s.onlineCount} / ${s.totalCount} 在线`;

  if (!s.devices.length) {
    $('deviceList').innerHTML = '<div class="empty">还没有设备 · 在后台生成配对码添加</div>';
    return;
  }

  $('deviceList').innerHTML = s.devices.map(deviceCard).join('');
}

function deviceCard(d) {
  const offline = d.state === 'offline';
  let sub;
  if (d.manual) sub = d.manual;
  else if (offline) sub = d.lastOnlineAt ? `最后上线 · ${relTime(d.lastOnlineAt)}` : '暂无上线记录';
  else if (d.using) sub = d.appName ? `正在使用 · ${d.appName}` : '正在使用';
  else sub = d.lastSeenAt ? `未在使用 · ${relTime(d.lastSeenAt)}` : '未在使用';

  const doing = !offline ? doingBlock(d) : '';

  let batt = '';
  if (d.battery) {
    const cls = d.battery.charging ? 'charging' : d.battery.level <= 20 ? 'low' : '';
    batt = `<span class="battery ${cls}">
      <span class="battery-shell"><span class="battery-fill" style="--pct:${d.battery.level}%"></span></span>
      ${d.battery.charging ? '⚡' : ''}${d.battery.level}%
    </span>`;
  }

  const label = d.state === 'online' ? '在线' : d.state === 'away' ? '暂离' : '离线';
  const m = d.metrics;

  return `<div class="device ${offline ? 'is-offline' : ''}">
    <div class="dev-head">
      <div class="dev-icon">${platformGlyph(d.icon)}</div>
      <div class="dev-body">
        <div class="dev-top">
          <span class="dev-name">${esc(d.name)}</span>
          <span class="dev-right">
            <span class="state-pill ${d.state}">${label}</span>
            ${batt}
          </span>
        </div>
        <div class="dev-sub">${esc(sub)}</div>
      </div>
    </div>
    ${doing}
    ${m && m.cpu != null ? gaugeGrid(m) : ''}
    ${m ? hardwarePanel(m, d) : ''}
    ${healthPanel(d)}
    ${m ? metricSpark(m, d.id) : ''}
  </div>`;
}

/** The "what are they actually doing" block: track, site, command. */
function doingBlock(d) {
  if (d.state === 'offline') return '';
  const x = d.doing;

  // "正在听" is always shown: an absent row reads as "the feature is broken",
  // while "暂无" reads as "not listening to anything right now". The other two
  // only make sense when the front app actually is a browser or a terminal.
  const rows = [
    ['music', '正在听', x?.media ? esc(x.media) : '<span class="none">暂无</span>', !x?.media],
  ];
  if (x?.site) rows.push(['globe', '正在看', esc(x.site), false]);
  if (x?.terminal) rows.push(['terminal', '终端', esc(x.terminal), false]);

  const stale = x?.at && Date.now() - x.at > 5 * 60_000;
  return `<div class="doing${stale ? ' stale' : ''}">${rows.map(([icon, label, value, isNone]) => `
    <div class="doing-row">
      <span class="doing-icon">${doingIcon(icon)}</span>
      <span class="doing-label">${label}</span>
      <span class="doing-value${isNone ? ' none' : ''}">${value}</span>
    </div>`).join('')}</div>`;
}

function doingIcon(name) {
  const paths = {
    music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 010 18M12 3a15 15 0 000 18"/>',
    terminal: '<path d="M4 17l6-5-6-5M12 19h8"/>',
  };
  return `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths[name] ?? ''}</svg>`;
}

/** Three colour-graded bars: CPU, memory, disk. */
function gaugeGrid(m) {
  const items = [
    { key: 'cpu', label: 'CPU', pct: m.cpu },
    { key: 'mem', label: '内存', pct: m.mem },
    { key: 'disk', label: '磁盘', pct: m.disk },
  ].filter((x) => x.pct != null);

  return `<div class="gauges">${items.map((x) => {
    const v = Math.max(0, Math.min(100, x.pct));
    const level = v >= 85 ? 'hot' : v >= 65 ? 'warm' : 'cool';
    return `<div class="gauge" data-level="${level}">
      <div class="gauge-top">
        <span>${x.label}</span>
        <span class="gauge-val">${v.toFixed(0)}%</span>
      </div>
      <div class="gauge-track"><i style="width:${v}%"></i></div>
    </div>`;
  }).join('')}</div>`;
}

/** Real numbers behind the percentages. */
function hardwarePanel(m, d) {
  const rows = [];
  if (m.cpuCores) rows.push(['核心', `${m.cpuCores} 核`]);
  if (m.memUsed != null && m.memTotal != null) {
    rows.push(['内存', `${bytes(m.memUsed)} / ${bytes(m.memTotal)}`]);
  }
  if (m.diskUsed != null && m.diskTotal != null) {
    rows.push(['磁盘', `${bytes(m.diskUsed)} / ${bytes(m.diskTotal)}`]);
  }
  if (m.netRx != null) rows.push(['下行', bytesPerSec(m.netRx)]);
  if (m.netTx != null) rows.push(['上行', bytesPerSec(m.netTx)]);
  if (m.netRxTotal != null) rows.push(['本次累计', `${bytes(m.netRxTotal + (m.netTxTotal ?? 0))}`]);
  if (m.uptimeSec != null) rows.push(['开机', uptime(m.uptimeSec)]);
  if (!rows.length) return '';

  return `<dl class="hw">${rows
    .map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`)
    .join('')}</dl>`;
}

/**
 * Health signals: load, memory pressure, swap, thermal, disk throughput,
 * Wi-Fi. Rendered only when the client sent them, since older builds do not.
 */
function healthPanel(d) {
  const h = d.health;
  if (!h) return '';

  const chips = [];

  if (h.load1 != null) {
    // Load is only meaningful relative to core count; colour it accordingly.
    const cores = (d.metrics?.cpuCores) || 1;
    const perCore = h.load1 / cores;
    const level = perCore > 1.2 ? 'hot' : perCore > 0.7 ? 'warm' : 'cool';
    chips.push({
      label: '负载',
      value: `${h.load1.toFixed(2)} / ${h.load5?.toFixed(2) ?? '—'} / ${h.load15?.toFixed(2) ?? '—'}`,
      level,
      title: `每核心 ${perCore.toFixed(2)}（${cores} 核）`,
    });
  }

  if (h.memPressure) {
    const zh = { normal: '正常', warning: '偏高', critical: '紧张' }[h.memPressure] ?? h.memPressure;
    const level = h.memPressure === 'critical' ? 'hot' : h.memPressure === 'warning' ? 'warm' : 'cool';
    chips.push({ label: '内存压力', value: zh, level });
  }

  if (h.swapTotal != null) {
    const used = h.swapUsed ?? 0;
    chips.push({
      label: '交换',
      value: h.swapTotal === 0 ? '未使用' : `${bytes(used)} / ${bytes(h.swapTotal)}`,
      level: used > 2 * 1024 ** 3 ? 'warm' : 'cool',
    });
  }

  if (h.thermal) {
    const zh = { nominal: '正常', fair: '偏热', serious: '很热', critical: '过热' }[h.thermal] ?? h.thermal;
    const level = h.thermal === 'nominal' ? 'cool' : h.thermal === 'fair' ? 'warm' : 'hot';
    chips.push({ label: '温度', value: zh, level });
  }

  if (h.lowPower) chips.push({ label: '电源', value: '低电量模式', level: 'warm' });

  if (h.diskRead != null || h.diskWrite != null) {
    const parts = [];
    if (h.diskRead != null) parts.push(`读 ${bytesPerSec(h.diskRead)}`);
    if (h.diskWrite != null) parts.push(`写 ${bytesPerSec(h.diskWrite)}`);
    chips.push({ label: '磁盘 I/O', value: parts.join(' · '), level: 'cool' });
  }

  if (h.wifiRssi != null) {
    // -50 dBm strong, -80 weak. Anything below -75 is worth flagging.
    const lvl = h.wifiRssi > -60 ? 'cool' : h.wifiRssi > -75 ? 'warm' : 'hot';
    chips.push({ label: 'Wi-Fi', value: `${h.wifiRssi} dBm`, level: lvl });
  }

  if (!chips.length) return '';

  return `<div class="health">${chips
    .map((c) => `<span class="health-chip" data-level="${c.level}" title="${esc(c.title ?? '')}">
      <span class="health-k">${c.label}</span>
      <span class="health-v">${esc(c.value)}</span>
    </span>`)
    .join('')}</div>`;
}

/** Inline 1-hour CPU/memory line, drawn from /api/metrics on demand. */
function metricSpark(m, deviceId) {
  const cache = state.sparkCache[deviceId];
  if (!cache) {
    loadSpark(deviceId);
    return `<div class="spark-slot" data-spark="${esc(deviceId)}">
      <div class="spark-hint">正在加载负载曲线…</div>
    </div>`;
  }
  if (cache.length < 2) {
    return `<div class="spark-slot"><div class="spark-hint">负载曲线数据不足</div></div>`;
  }
  return `<div class="spark-slot">
    <div class="spark-head">
      <span>近 1 小时</span>
      <span class="spark-keys"><i class="sw cpu"></i>CPU <i class="sw mem"></i>内存</span>
    </div>
    ${sparkSVG(cache)}
  </div>`;
}

function sparkSVG(samples) {
  const w = 560, h = 64;
  const pts = samples.filter((s) => s.cpu_pct != null);
  if (pts.length < 2) return '';
  const t0 = pts[0].ts, t1 = pts[pts.length - 1].ts;
  const span = Math.max(1, t1 - t0);

  const path = (key) =>
    pts.map((s, i) => {
      const x = ((s.ts - t0) / span) * w;
      const y = h - (Math.min(100, s[key] ?? 0) / 100) * h;
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');

  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" class="spark-svg">
    <path d="${path('cpu_pct')}" class="spark-cpu"/>
    <path d="${path('mem_pct')}" class="spark-mem"/>
  </svg>`;
}

async function loadSpark(deviceId) {
  if (state.sparkLoading[deviceId]) return;
  state.sparkLoading[deviceId] = true;
  try {
    const d = await getJSON(`/api/metrics?deviceId=${encodeURIComponent(deviceId)}&minutes=60`);
    state.sparkCache[deviceId] = d.samples ?? [];
    const slot = document.querySelector(`[data-spark="${CSS.escape(deviceId)}"]`);
    if (slot) slot.outerHTML = metricSpark({}, deviceId);
  } catch {
    /* leave the placeholder */
  } finally {
    state.sparkLoading[deviceId] = false;
  }
}

/** Timeline of state changes and app switches, newest first. */
function renderEvents() {
  const el = $('eventFeed');
  if (!el) return;
  const ev = state.events ?? [];

  if (!ev.length) {
    el.innerHTML = '<div class="feed-empty">还没有事件 · 状态变化和应用切换会出现在这里</div>';
    return;
  }

  const META = {
    state: { online: ['变绿', 'online'], away: ['暂离', 'away'], offline: ['离线', 'offline'] },
  };

  el.innerHTML = ev.slice(0, 24).map((e) => {
    let text, cls;
    if (e.kind === 'state') {
      const label = e.detail === 'online' ? '上线' : e.detail === 'away' ? '暂离' : '离线';
      text = label;
      cls = e.detail ?? 'offline';
    } else if (e.kind === 'app') {
      text = `切换到 ${esc(e.detail ?? '')}`;
      cls = 'app';
    } else {
      text = esc(e.detail ?? e.kind);
      cls = 'misc';
    }
    void META;
    return `<li class="feed-row">
      <span class="feed-dot ${cls}"></span>
      <span class="feed-time mono">${hhmm(e.ts)}</span>
      <span class="feed-text">${text}</span>
      <span class="feed-dev">${esc(e.device)}</span>
    </li>`;
  }).join('');
}

/** Keep the per-device spark lines warm without refetching on every frame. */
function refreshSparkCache() {
  const s = state.status;
  if (!s) return;
  const now = Date.now();
  state.lastSparkAt = state.lastSparkAt ?? 0;
  if (now - state.lastSparkAt < 30_000) return;
  state.lastSparkAt = now;
  for (const d of s.devices) loadSpark(d.id);
}

function bytes(n) {
  if (n == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function uptime(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分钟`;
}

// ------------------------------------------------------------ history

function renderHistory() {
  const h = state.history;
  if (!h) return;
  const days = h.days ?? [];
  const isMonth = h.range === '1mo';

  $('historySub').textContent = isMonth ? '近 30 天 · 最右为今天' : '本周 · 浅色为上周同期';
  $('ghostLegend').style.display = isMonth ? 'none' : '';

  $('plot').innerHTML = days
    .map((d) => {
      const segs = (d.segments ?? [])
        .map((s) => `<span class="seg s-${s.status}" style="top:${(s.start / 1440) * 100}%;height:${((s.end - s.start) / 1440) * 100}%"></span>`)
        .join('');
      const ghosts = (d.ghost ?? [])
        .map((s) => `<span class="seg s-${s.status} ghost" style="top:${(s.start / 1440) * 100}%;height:${((s.end - s.start) / 1440) * 100}%"></span>`)
        .join('');
      const nowLine =
        d.isToday && h.now
          ? `<span class="nowline" style="top:${(nowMinute(h) / 1440) * 100}%"></span>`
          : '';
      return `<div class="col${d.isToday ? ' today' : ''}" data-date="${d.date}" role="button" tabindex="0" title="${d.date} · ${dur(d.onlineMinutes ?? 0)}">${segs}${ghosts}${nowLine}</div>`;
    })
    .join('');

  const n = days.length;
  $('axisX').innerHTML = days
    .map((d, i) => {
      const show = !isMonth || i === 0 || i === n - 1 || (i % 7 === 0 && n - i >= 3);
      return `<span class="${d.isToday ? 'today' : ''}">${show ? (isMonth ? d.label : d.weekday) : ''}</span>`;
    })
    .join('');
}

function nowMinute(h) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: h.timezone || 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(h.now));
    const hh = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
    const mm = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    return hh * 60 + mm;
  } catch {
    return 0;
  }
}

// ------------------------------------------------------------ device switch

function renderDeviceSwitch() {
  const s = state.status;
  const el = $('deviceSwitch');
  if (!s || s.devices.length <= 1) {
    el.innerHTML = '';
    return;
  }
  const opts = [{ id: 'all', name: '全部' }, ...s.devices.map((d) => ({ id: d.id, name: d.name }))];
  el.innerHTML = opts
    .map((o) => `<button data-device="${esc(o.id)}" class="${state.deviceFilter === o.id ? 'active' : ''}">${esc(o.name)}</button>`)
    .join('');
}

function historyUrl() {
  const base = `/api/status/history?range=${state.range}`;
  return state.deviceFilter === 'all' ? base : `${base}&device=${encodeURIComponent(state.deviceFilter)}`;
}

// ------------------------------------------------------------ day detail

async function openDay(date) {
  const dlg = $('dayDialog');
  $('dayTitle').textContent = '加载中…';
  $('daySub').textContent = date;
  $('dayBody').innerHTML = '<div class="skeleton-row"></div><div class="skeleton-row"></div>';
  if (!dlg.open) dlg.showModal();

  try {
    const d = await getJSON(`/api/status/day?date=${encodeURIComponent(date)}`);
    $('dayTitle').textContent = `${d.date} · ${d.weekday}`;
    const totalOnline = d.devices.reduce((a, x) => a + x.onlineMinutes, 0);
    $('daySub').textContent = d.isToday
      ? `今天 · 共在线 ${dur(totalOnline)}`
      : `共在线 ${dur(totalOnline)}`;

    const parts = [];

    // per-device lanes
    parts.push('<h3 class="day-h3">设备时间线</h3>');
    for (const dev of d.devices) {
      const lane = (dev.segments ?? [])
        .map((s) => `<span class="seg s-${s.status}" style="left:${(s.start / 1440) * 100}%;width:${((s.end - s.start) / 1440) * 100}%"></span>`)
        .join('');
      parts.push(`
        <div class="day-dev">
          <div class="day-dev-head">
            <span>${platformGlyph(dev.icon)} ${esc(dev.name)}</span>
            <span class="mono muted">${dur(dev.onlineMinutes)}</span>
          </div>
          <div class="day-lane">${lane}</div>
        </div>`);
    }

    // transitions
    parts.push('<h3 class="day-h3">状态切换</h3>');
    const allTrans = d.devices.flatMap((dev) =>
      (dev.transitions ?? []).map((t) => ({ ...t, device: dev.name }))
    ).sort((a, b) => a.at - b.at);
    if (allTrans.length) {
      parts.push('<div class="day-trans">' + allTrans.slice(0, 60).map((t) => `
        <div class="day-trans-row">
          <span class="mono muted">${hhmm(t.at)}</span>
          <span class="state-pill ${t.status}">${t.status === 'online' ? '在线' : t.status === 'away' ? '暂离' : '离线'}</span>
          <span class="muted">${esc(t.device)}</span>
          <span class="mono muted" style="margin-left:auto">${dur(t.durationMin)}</span>
        </div>`).join('') + '</div>');
    } else {
      parts.push('<p class="muted">当天没有记录。</p>');
    }

    // apps
    if (d.apps?.length) {
      const total = d.apps.reduce((a, x) => a + x.seconds, 0);
      parts.push('<h3 class="day-h3">应用使用</h3>');
      parts.push('<div class="day-apps">' + d.apps.slice(0, 12).map((a) => {
        const pct = total > 0 ? (a.seconds / total) * 100 : 0;
        return `<div class="day-app">
          <span class="day-app-name">${esc(a.appName)}</span>
          <div class="day-app-bar"><i style="width:${pct}%"></i></div>
          <span class="mono muted">${secs(a.seconds)}</span>
        </div>`;
      }).join('') + '</div>');
    }

    // metrics
    if (d.metrics?.length) {
      parts.push('<h3 class="day-h3">系统负载</h3>');
      parts.push(renderMetricSpark(d.metrics));
    }

    $('dayBody').innerHTML = parts.join('');
  } catch (e) {
    $('dayBody').innerHTML = `<p class="muted">加载失败：${esc(e.message)}</p>`;
  }
}

/** Small inline sparkline for CPU / memory across the day. */
function renderMetricSpark(samples) {
  const w = 560, h = 90;
  const pts = samples.filter((s) => s.cpu_pct != null);
  if (!pts.length) return '<p class="muted">没有负载数据。</p>';

  const t0 = pts[0].ts, t1 = pts[pts.length - 1].ts;
  const span = Math.max(1, t1 - t0);
  const path = (key) =>
    pts.map((s, i) => {
      const x = ((s.ts - t0) / span) * w;
      const y = h - (Math.min(100, s[key] ?? 0) / 100) * h;
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');

  const last = pts[pts.length - 1];
  return `<div class="spark">
    <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" class="spark-svg">
      <path d="${path('cpu_pct')}" class="spark-cpu"/>
      <path d="${path('mem_pct')}" class="spark-mem"/>
    </svg>
    <div class="spark-legend">
      <span><i class="sw cpu"></i>CPU ${Math.round(last.cpu_pct ?? 0)}%</span>
      <span><i class="sw mem"></i>内存 ${Math.round(last.mem_pct ?? 0)}%</span>
      ${last.disk_pct != null ? `<span class="muted">磁盘 ${Math.round(last.disk_pct)}%</span>` : ''}
    </div>
  </div>`;
}

// ------------------------------------------------------------ data

async function getJSON(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

async function loadAll() {
  try {
    const [status, stats, history] = await Promise.all([
      getJSON('/api/status'),
      getJSON('/api/stats'),
      getJSON(historyUrl()),
    ]);
    state.status = status;
    state.stats = stats;
    state.history = history;
    renderAll();
  } catch {
    setConn('dead', '加载失败');
  }
}

function renderAll() {
  renderHero();
  renderTiles();
  renderTrend();
  renderDevices();
  renderDeviceSwitch();
  renderHeat();
  renderHistory();
  renderEvents();
  updateFoot();
}

function updateFoot() {
  const s = state.status;
  $('footUpdated').textContent = s ? `更新于 ${relTime(s.updatedAt)}` : '—';
  $('footViewers').textContent = state.viewers > 0 ? `${state.viewers} 人正在看` : '实时连接中';
}

// ------------------------------------------------------------ realtime

function setConn(kind, text) {
  $('connDot').className = `live-dot ${kind}`;
  $('connText').textContent = text;
}

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/api/events`);
  state.ws = ws;

  ws.onopen = () => {
    state.retry = 0;
    setConn('live', '实时');
  };

  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.type === 'status' && msg.data) {
      // The server now pushes the aggregates along with the status, so one
      // frame updates the whole page without any follow-up requests.
      const d = msg.data;
      const status = d.status ?? d;        // tolerate a status-only frame
      state.status = status;

      if (d.stats) state.stats = d.stats;
      if (d.events) { state.events = d.events; renderEvents(); }
      if (d.history) {
        const h = d.history[state.range] ?? d.history['7d'];
        // A device filter is applied client-side from the merged lane only
        // when the server could not supply it; refetch is the accurate path.
        if (state.deviceFilter === 'all' && h) state.history = h;
      }

      renderHero();
      renderDevices();
      renderDeviceSwitch();
      renderTiles();
      renderTrend();
      if (!d.light) refreshSparkCache();

      if (state.deviceFilter === 'all' && d.history) {
        renderHeat();
        renderHistory();
      } else {
        // Filtered view: the pushed history is the merged lane, so refetch.
        getJSON(historyUrl())
          .then((h) => { state.history = h; renderHeat(); renderHistory(); })
          .catch(() => {});
      }
      updateFoot();
    } else if (msg.type === 'viewers') {
      state.viewers = msg.data?.viewers ?? 0;
      updateFoot();
    } else if (msg.type === 'hello') {
      setConn('live', '实时');
    }
  };

  ws.onclose = () => {
    setConn('dead', '重连中');
    setTimeout(connect, Math.min(1000 * 2 ** state.retry++, 30_000));
  };
  ws.onerror = () => ws.close();
}

setInterval(() => {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send('ping');
}, 25_000);

setInterval(async () => {
  renderHero();
  renderDevices();
  updateFoot();
  try {
    state.stats = await getJSON('/api/stats');
    renderTiles();
    renderTrend();
  } catch { /* keep what we have */ }
}, 60_000);

// ------------------------------------------------------------ theme

function applyTheme(t) {
  state.theme = t;
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t === 'dark' ? '#0a0c10' : '#f7f8fa');
  try { localStorage.setItem('devmon-theme', t); } catch { /* private mode */ }
}

(function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem('devmon-theme'); } catch { /* ignore */ }
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  applyTheme(saved ?? (prefersDark === false ? 'light' : 'dark'));
})();

$('themeBtn').addEventListener('click', () => {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
});

// ------------------------------------------------------------ events

$('rangeSwitch').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-range]');
  if (!btn) return;
  state.range = btn.dataset.range;
  [...$('rangeSwitch').children].forEach((b) => b.classList.toggle('active', b === btn));
  getJSON(historyUrl())
    .then((h) => {
      state.history = h;
      renderHistory();
      renderHeat();
    })
    .catch(() => {});
});

$('deviceSwitch').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-device]');
  if (!btn) return;
  state.deviceFilter = btn.dataset.device;
  renderDeviceSwitch();
  getJSON(historyUrl())
    .then((h) => {
      state.history = h;
      renderHistory();
      renderHeat();
    })
    .catch(() => {});
});

// Both the trend bars and the history columns open the day sheet.
function onDayClick(e) {
  const el = e.target.closest('[data-date]');
  if (el) openDay(el.dataset.date);
}
$('trend').addEventListener('click', onDayClick);
$('plot').addEventListener('click', onDayClick);
$('trend').addEventListener('keydown', (e) => { if (e.key === 'Enter') onDayClick(e); });

$('dayClose').addEventListener('click', () => $('dayDialog').close());
$('dayDialog').addEventListener('click', (e) => {
  // Clicking the backdrop (the dialog element itself) closes it.
  if (e.target === $('dayDialog')) $('dayDialog').close();
});

// ------------------------------------------------------------ boot

loadAll().then(connect);
