// ─── Activity Trend — bucketing and chart for the shared Dashboard period ─────
// The period comes from dashboard-range.js (one selection for the whole
// Dashboard). Counts come only from real timestamps stored on tasks:
//   created   ← task.createdAt
//   completed ← task.completedAt (recorded by the server when a task enters Done)
// Tasks completed before completion times were recorded have no completedAt;
// they are never back-filled with a guessed date, only reported in a note.

const TrendRange = (typeof module !== 'undefined' && module.exports) ? require('./dashboard-range.js') : DashboardRange;

const TREND_DAILY_MAX_DAYS = 92;   // up to ~3 months: one point per day
const TREND_WEEKLY_MAX_DAYS = 731; // up to ~2 years: one point per week, beyond: per month
const TREND_GRANULARITY_LABEL = { day: 'daily', week: 'weekly', month: 'monthly' };

function chooseGranularity(start, end) {
    const days = TrendRange.daySpan(start, end);
    if (days <= TREND_DAILY_MAX_DAYS) return 'day';
    if (days <= TREND_WEEKLY_MAX_DAYS) return 'week';
    return 'month';
}

/** First moment of the bucket that contains `d`. Weeks start on Monday. */
function trendBucketStart(d, granularity) {
    if (granularity === 'month') return new Date(d.getFullYear(), d.getMonth(), 1);
    const day = TrendRange.startOfDay(d);
    if (granularity === 'week') return TrendRange.addDays(day, -((day.getDay() + 6) % 7));
    return day;
}

function trendNextBucket(d, granularity) {
    if (granularity === 'month') return new Date(d.getFullYear(), d.getMonth() + 1, 1);
    return TrendRange.addDays(d, granularity === 'week' ? 7 : 1);
}

const bucketKey = (d, granularity) => TrendRange.toDateInputValue(trendBucketStart(d, granularity));

function trendBucketLabels(d, granularity) {
    if (granularity === 'month') {
        return { label: d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' }),
                 title: d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) };
    }
    const short = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const long = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    if (granularity === 'week') return { label: short, title: `Week of ${long}` };
    return { label: short, title: d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) };
}

/**
 * Count real created/completed events per bucket in [range.start, range.end].
 * Empty buckets are kept (as 0) so gaps show on the chart.
 */
function buildTrendSeries(tasks, range, granularity = chooseGranularity(range.start, range.end)) {
    const buckets = new Map();
    for (let b = trendBucketStart(range.start, granularity); b <= range.end; b = trendNextBucket(b, granularity)) {
        buckets.set(TrendRange.toDateInputValue(b), { ...trendBucketLabels(b, granularity), created: 0, completed: 0 });
    }
    let missingCompletion = 0;
    for (const t of tasks) {
        const created = TrendRange.toDate(t.createdAt);
        if (TrendRange.inRange(created, range)) buckets.get(bucketKey(created, granularity)).created++;
        const completed = t.status === 'Done' ? TrendRange.toDate(t.completedAt) : null;
        if (TrendRange.inRange(completed, range)) buckets.get(bucketKey(completed, granularity)).completed++;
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
function renderActivityTrend(tasks, range) {
    const series = buildTrendSeries(tasks || [], range);
    const sub = document.getElementById('trend-subtitle');
    if (sub) sub.textContent = `Tasks created vs. completed · ${TREND_GRANULARITY_LABEL[series.granularity]}`;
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
                x: { grid: { display: false }, ticks: { ...chartTickTheme(), maxRotation: 0, autoSkip: true, maxTicksLimit: 6 } },
                y: { beginAtZero: true, suggestedMax: 4, ticks: { ...chartTickTheme(), precision: 0 }, grid: chartGridTheme() },
            },
        },
    });
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { chooseGranularity, buildTrendSeries, bucketKey };
}
