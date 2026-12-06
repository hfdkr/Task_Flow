// ─── Activity Trend — date range, bucketing and chart ─────────────────────────
// Counts come only from real timestamps stored on tasks:
//   created   ← task.createdAt
//   completed ← task.completedAt (recorded by the server when a task enters Done)
// Tasks completed before completion times were recorded have no completedAt;
// they are never back-filled with a guessed date, only reported in a note.
// All dates are bucketed in the viewer's local time zone.

const TREND_PRESETS = Object.freeze([
    { id: '7d',  label: '7D',  days: 7 },
    { id: '30d', label: '30D', days: 30 },
    { id: '90d', label: '90D', days: 90 },
    { id: 'custom', label: 'Custom' },
]);
const TREND_DEFAULT_PRESET = '30d';
const DAY_MS = 24 * 60 * 60 * 1000;
const DAILY_MAX_DAYS = 92;   // up to ~3 months: one point per day
const WEEKLY_MAX_DAYS = 731; // up to ~2 years: one point per week, beyond: per month

// ── Pure helpers (no DOM; exported for tests) ──────────────────────────────────
const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const endOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const pad2 = n => String(n).padStart(2, '0');
const toDateInputValue = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/** 'YYYY-MM-DD' -> local midnight Date, or null. (new Date('YYYY-MM-DD') would be UTC.) */
function parseDateInput(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return d.getMonth() === Number(m[2]) - 1 ? d : null; // rejects 2026-02-31
}

/** Whole calendar days in [start, end], DST-safe. */
const daySpan = (start, end) => Math.round((startOfDay(end) - startOfDay(start)) / DAY_MS) + 1;

/**
 * @param {{ preset: string, customStart?: string, customEnd?: string }} state
 * @param {Date} now
 * @returns {{ start: Date, end: Date } | { error: string }}
 */
function resolveTrendRange(state, now) {
    const preset = TREND_PRESETS.find(p => p.id === state.preset);
    if (preset && preset.days) return { start: addDays(startOfDay(now), -(preset.days - 1)), end: endOfDay(now) };
    const start = parseDateInput(state.customStart);
    const end = parseDateInput(state.customEnd);
    if (!start || !end) return { error: 'Choose a start and an end date.' };
    if (start > end) return { error: 'The start date must be on or before the end date.' };
    return { start, end: endOfDay(end) };
}

function chooseGranularity(start, end) {
    const days = daySpan(start, end);
    if (days <= DAILY_MAX_DAYS) return 'day';
    if (days <= WEEKLY_MAX_DAYS) return 'week';
    return 'month';
}

/** First moment of the bucket that contains `d`. Weeks start on Monday. */
function bucketStart(d, granularity) {
    if (granularity === 'month') return new Date(d.getFullYear(), d.getMonth(), 1);
    const day = startOfDay(d);
    if (granularity === 'week') return addDays(day, -((day.getDay() + 6) % 7));
    return day;
}

function nextBucket(d, granularity) {
    if (granularity === 'month') return new Date(d.getFullYear(), d.getMonth() + 1, 1);
    return addDays(d, granularity === 'week' ? 7 : 1);
}

const bucketKey = (d, granularity) => toDateInputValue(bucketStart(d, granularity));

function bucketLabels(d, granularity) {
    if (granularity === 'month') {
        return { label: d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' }),
                 title: d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) };
    }
    const short = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const long = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    if (granularity === 'week') return { label: short, title: `Week of ${long}` };
    return { label: short, title: d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) };
}

/** A valid Date from an ISO string, or null. */
function toDate(value) {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Count real created/completed events per bucket in [range.start, range.end].
 * Empty buckets are kept (as 0) so gaps show on the chart.
 */
function buildTrendSeries(tasks, range, granularity = chooseGranularity(range.start, range.end)) {
    const buckets = new Map();
    for (let b = bucketStart(range.start, granularity); b <= range.end; b = nextBucket(b, granularity)) {
        buckets.set(toDateInputValue(b), { ...bucketLabels(b, granularity), created: 0, completed: 0 });
    }
    const inRange = d => d && d >= range.start && d <= range.end;
    let missingCompletion = 0;
    for (const t of tasks) {
        const created = toDate(t.createdAt);
        if (inRange(created)) buckets.get(bucketKey(created, granularity)).created++;
        const completed = t.status === 'Done' ? toDate(t.completedAt) : null;
        if (inRange(completed)) buckets.get(bucketKey(completed, granularity)).completed++;
        if (t.status === 'Done' && !completed) missingCompletion++;
    }
    const values = [...buckets.values()];
    const created = values.map(v => v.created);
    const completed = values.map(v => v.completed);
    const sum = a => a.reduce((s, n) => s + n, 0);
    return {
        granularity,
        labels: values.map(v => v.label),
        titles: values.map(v => v.title),
        created, completed,
        totalCreated: sum(created), totalCompleted: sum(completed),
        missingCompletion,
    };
}

// ── UI ─────────────────────────────────────────────────────────────────────────
let trendState = { preset: TREND_DEFAULT_PRESET, customStart: '', customEnd: '' };
const GRANULARITY_LABEL = { day: 'daily', week: 'weekly', month: 'monthly' };

function setTrendPreset(id) {
    if (!TREND_PRESETS.some(p => p.id === id)) return;
    trendState = { ...trendState, preset: id };
    syncTrendControls();
    if (id === 'custom') {
        const startEl = document.getElementById('trend-start');
        const endEl = document.getElementById('trend-end');
        const today = new Date();
        if (startEl && !startEl.value) startEl.value = toDateInputValue(addDays(today, -29));
        if (endEl && !endEl.value) endEl.value = toDateInputValue(today);
        startEl?.focus();
        return; // custom range renders on Apply
    }
    renderActivityTrend(allTasksCache);
}

function applyCustomTrendRange() {
    trendState = {
        ...trendState,
        preset: 'custom',
        customStart: document.getElementById('trend-start')?.value || '',
        customEnd: document.getElementById('trend-end')?.value || '',
    };
    renderActivityTrend(allTasksCache);
}

function syncTrendControls() {
    document.querySelectorAll('[data-trend-preset]').forEach(btn => {
        const active = btn.dataset.trendPreset === trendState.preset;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
    });
    const custom = document.getElementById('trend-custom');
    if (custom) custom.hidden = trendState.preset !== 'custom';
    const today = toDateInputValue(new Date());
    ['trend-start', 'trend-end'].forEach(id => { const el = document.getElementById(id); if (el) el.max = today; });
}

function setTrendError(message) {
    const el = document.getElementById('trend-error');
    if (el) el.textContent = message || '';
}

function describeRange(range, granularity) {
    const fmt = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    return `Tasks created vs. completed · ${fmt(range.start)} – ${fmt(range.end)} · ${GRANULARITY_LABEL[granularity]}`;
}

function renderActivityTrend(tasks) {
    syncTrendControls();
    const range = resolveTrendRange(trendState, new Date());
    if (range.error) { setTrendError(range.error); return; }
    setTrendError('');
    const series = buildTrendSeries(tasks || [], range);

    const sub = document.getElementById('trend-subtitle');
    if (sub) sub.textContent = describeRange(range, series.granularity);
    const empty = document.getElementById('trend-empty');
    if (empty) empty.hidden = series.totalCreated + series.totalCompleted > 0;
    const note = document.getElementById('trend-note');
    if (note) {
        const n = series.missingCompletion;
        note.hidden = n === 0;
        note.textContent = n === 0 ? '' : `${n} completed task${n === 1 ? ' has' : 's have'} no recorded completion date (completed before completion times were tracked), so ${n === 1 ? 'it is' : 'they are'} not counted under Completed.`;
    }
    drawTrendChart(series);
}

function drawTrendChart(series) {
    const canvas = document.getElementById('trend-chart');
    if (!canvas) return;
    destroyChart('trend');
    const showPoints = series.labels.length <= 31;
    dashCharts.trend = new Chart(canvas, {
        type: 'line',
        data: {
            labels: series.labels,
            datasets: [
                { label: 'Created', data: series.created, borderColor: cssVar('--brand'), backgroundColor: cssVar('--brand-dim'), fill: true, tension: 0.35, pointRadius: showPoints ? 2 : 0, pointHoverRadius: 5, borderWidth: 2 },
                { label: 'Completed', data: series.completed, borderColor: cssVar('--status-done'), backgroundColor: 'transparent', fill: false, tension: 0.35, pointRadius: showPoints ? 2 : 0, pointHoverRadius: 5, borderWidth: 2 },
            ],
        },
        options: {
            responsive: true, maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: chartLegendTheme(),
                tooltip: {
                    ...chartTooltipTheme(),
                    callbacks: {
                        title: items => (items.length ? series.titles[items[0].dataIndex] : ''),
                        label: ctx => ` ${ctx.dataset.label}: ${ctx.parsed.y} task${ctx.parsed.y === 1 ? '' : 's'}`,
                    },
                },
            },
            scales: {
                x: { grid: { display: false }, ticks: { ...chartTickTheme(), maxRotation: 0, autoSkip: true, maxTicksLimit: 7 } },
                y: { beginAtZero: true, suggestedMax: 4, ticks: { ...chartTickTheme(), precision: 0 }, grid: chartGridTheme() },
            },
        },
    });
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { TREND_PRESETS, resolveTrendRange, chooseGranularity, buildTrendSeries, parseDateInput, bucketKey, daySpan };
}
