// App usage page: donut of shares, ranked bars, daily totals.

const state = { days: 1, theme: 'dark', data: null };

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// A categorical palette that stays distinguishable in both themes and works
// for colour-blind viewers (the ordering matters, not just the hues).
const PALETTE = [
  '#34d399', '#60a5fa', '#a78bfa', '#fbbf24', '#f472b6',
  '#22d3ee', '#fb923c', '#a3e635', '#e879f9', '#94a3b8',
];

function secs(s) {
  if (!s || s <= 0) return '0';
  const m = Math.round(s / 60);
  const h = Math.floor(m / 60);
  const mm = m % 60;
  if (h === 0) return `${mm}m`;
  if (mm === 0) return `${h}h`;
  return `${h}h ${mm}m`;
}

async function getJSON(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

// ------------------------------------------------------------ donut

function renderDonut(apps) {
  const svg = $('donut');
  const total = apps.reduce((a, x) => a + x.seconds, 0);

  if (!total) {
    svg.innerHTML = `<circle cx="21" cy="21" r="15.9" fill="none" stroke="var(--heat-empty)" stroke-width="6"/>`;
    $('donutLegend').innerHTML = '<p class="muted">这段时间没有应用使用记录。</p>';
    return;
  }

  // Keep the top 8 slices; fold the rest into "其他" so the ring stays legible.
  const top = apps.slice(0, 8);
  const restSum = apps.slice(8).reduce((a, x) => a + x.seconds, 0);
  const slices = restSum > 0 ? [...top, { appName: '其他', seconds: restSum }] : top;

  const r = 15.9;
  const circumference = 2 * Math.PI * r;
  let offset = 0;

  svg.innerHTML = slices
    .map((a, i) => {
      const frac = a.seconds / total;
      const len = frac * circumference;
      const color = PALETTE[i % PALETTE.length];
      const seg = `<circle cx="21" cy="21" r="${r}" fill="none"
        stroke="${color}" stroke-width="6"
        stroke-dasharray="${len.toFixed(3)} ${(circumference - len).toFixed(3)}"
        stroke-dashoffset="${(-offset).toFixed(3)}"
        transform="rotate(-90 21 21)">
        <title>${esc(a.appName)} · ${secs(a.seconds)} (${(frac * 100).toFixed(1)}%)</title>
      </circle>`;
      offset += len;
      return seg;
    })
    .join('');

  $('donutLegend').innerHTML = slices
    .map((a, i) => {
      const pct = (a.seconds / total) * 100;
      return `<div class="donut-legend-row">
        <i class="sw" style="background:${PALETTE[i % PALETTE.length]}"></i>
        <span class="name">${esc(a.appName)}</span>
        <span class="val">${pct.toFixed(1)}%</span>
      </div>`;
    })
    .join('');
}

// ------------------------------------------------------------ bars

function renderBars(apps) {
  const total = apps.reduce((a, x) => a + x.seconds, 0);
  $('totalLabel').textContent = total > 0 ? `合计 ${secs(total)}` : '暂无数据';

  if (!apps.length) {
    $('appBars').innerHTML = '<p class="muted">这段时间没有应用使用记录。</p>';
    return;
  }

  const max = apps[0].seconds;
  $('appBars').innerHTML = apps
    .slice(0, 30)
    .map((a, i) => {
      const pct = max > 0 ? (a.seconds / max) * 100 : 0;
      const color = i < PALETTE.length ? PALETTE[i] : 'var(--accent)';
      return `<div class="app-bar-row">
        <span class="name">${esc(a.appName)}</span>
        <span class="bar"><i style="width:${pct}%;background:${color}"></i></span>
        <span class="val">${secs(a.seconds)}</span>
      </div>`;
    })
    .join('');
}

// ------------------------------------------------------------ daily trend

function renderDaily(series) {
  const FULL_DAY = 24 * 60;
  const max = Math.max(1, ...series.map((s) => s.seconds / 60));

  $('dailyTrend').innerHTML = series.length
    ? series
        .map((s) => {
          const mins = s.seconds / 60;
          const pct = (mins / FULL_DAY) * 100;
          const [, m, d] = s.day.split('-');
          return `<div class="trend-col">
            <span class="tip">${Number(m)}/${Number(d)} · ${secs(s.seconds)}</span>
            <i style="height:${mins > 0 ? Math.max(pct, 1.5) : 0}%"></i>
          </div>`;
        })
        .join('')
    : '<p class="muted">暂无数据。</p>';

  void max;
}

// ------------------------------------------------------------ load

async function load() {
  $('rangeLabel').textContent = state.days === 1 ? '今天' : `近 ${state.days} 天`;
  try {
    const data = await getJSON(`/api/apps?days=${state.days}`);
    state.data = data;
    renderDonut(data.apps ?? []);
    renderBars(data.apps ?? []);
    renderDaily(data.series ?? []);
    $('footNote').textContent =
      data.from === data.to ? `${data.from} · 数据来自前台应用采样` : `${data.from} 至 ${data.to}`;
  } catch (e) {
    $('footNote').textContent = `加载失败：${e.message}`;
  }
}

// ------------------------------------------------------------ theme

function applyTheme(t) {
  state.theme = t;
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t === 'dark' ? '#0a0c10' : '#f7f8fa');
  try { localStorage.setItem('devmon-theme', t); } catch { /* ignore */ }
}

(function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem('devmon-theme'); } catch { /* ignore */ }
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  applyTheme(saved ?? (prefersDark === false ? 'light' : 'dark'));
})();

$('themeBtn').addEventListener('click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark'));

$('rangeSwitch').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-days]');
  if (!btn) return;
  state.days = Number(btn.dataset.days);
  [...$('rangeSwitch').children].forEach((b) => b.classList.toggle('active', b === btn));
  load();
});

load();
