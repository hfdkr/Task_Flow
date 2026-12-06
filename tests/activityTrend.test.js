const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { chooseGranularity, buildTrendSeries } = require('../public/js/activity-trend');
const DashboardRange = require('../public/js/dashboard-range');
const { parseDateInput, daySpan } = DashboardRange;
const resolveTrendRange = (state, now, tasks) => DashboardRange.resolve(state, now, tasks);

// Fixed "now" in local time; tasks are built from local dates too, so the
// assertions hold in any time zone the tests run in.
const NOW = new Date(2026, 11, 6, 15, 0, 0); // Dec 6 2026, 15:00 local
const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min).toISOString();
const sum = a => a.reduce((s, n) => s + n, 0);

const tasks = [
    { id: 1, status: 'To Do', createdAt: at(2026, 12, 6, 9) },                                       // today
    { id: 2, status: 'Done', createdAt: at(2026, 12, 1), completedAt: at(2026, 12, 5, 23, 30) },      // late evening, local
    { id: 3, status: 'Done', createdAt: at(2026, 11, 20), completedAt: at(2026, 11, 21) },            // 16 days ago
    { id: 4, status: 'In Progress', createdAt: at(2026, 9, 20) },                                      // ~77 days ago
    { id: 5, status: 'Done', createdAt: at(2026, 6, 14), updatedAt: at(2026, 12, 4) },                 // legacy: no completedAt
    { id: 6, status: 'In Progress', createdAt: at(2026, 12, 2), completedAt: at(2026, 12, 3) },        // stale completedAt ignored (not Done)
    { id: 7, status: 'To Do', createdAt: 'not a date' },                                               // ignored safely
];

test('presets 7D / 30D / 90D cover exactly that many local days, ending today', () => {
    for (const [id, days] of [['7d', 7], ['30d', 30], ['90d', 90]]) {
        const range = resolveTrendRange({ preset: id }, NOW);
        assert.equal(daySpan(range.start, range.end), days, id);
        assert.equal(range.end.getDate(), 6);
        assert.equal(range.start.getHours(), 0);
        const series = buildTrendSeries(tasks, range);
        assert.equal(series.granularity, 'day');
        assert.equal(series.labels.length, days, `${id}: one point per day`);
        assert.equal(series.created.length, days);
    }
    assert.deepEqual(DashboardRange.PRESETS.map(p => p.id), ['7d', '30d', '90d', 'all', 'custom']);
});

test('counts come from real createdAt / completedAt only', () => {
    const s7 = buildTrendSeries(tasks, resolveTrendRange({ preset: '7d' }, NOW));
    assert.equal(s7.totalCreated, 3, 'tasks 1, 2, 6 created in the last 7 days');
    assert.equal(s7.totalCompleted, 1, 'only task 2 (task 5 has no completedAt, task 6 is not Done)');
    assert.equal(s7.completed[s7.labels.length - 2], 1, 'completed at 23:30 local stays on Dec 5, not the next UTC day');
    assert.equal(s7.created[s7.labels.length - 1], 1, 'task 1 today');

    const s30 = buildTrendSeries(tasks, resolveTrendRange({ preset: '30d' }, NOW));
    assert.equal(s30.totalCreated, 4);
    assert.equal(s30.totalCompleted, 2);

    const s90 = buildTrendSeries(tasks, resolveTrendRange({ preset: '90d' }, NOW));
    assert.equal(s90.totalCreated, 5);
    assert.equal(s90.missingCompletion, 1, 'legacy Done task reported, never given a guessed date');
});

test('custom range: inclusive bounds, validation, and granularity', () => {
    const r = resolveTrendRange({ preset: 'custom', customStart: '2026-11-21', customEnd: '2026-12-05' }, NOW);
    const s = buildTrendSeries(tasks, r);
    assert.equal(s.labels.length, 15);
    assert.equal(s.totalCompleted, 2, 'completions on both boundary days are included');
    assert.equal(s.totalCreated, 2, 'tasks 2 and 6; task 3 (Nov 20) is outside, task 1 (Dec 6) is after');

    assert.match(resolveTrendRange({ preset: 'custom', customStart: '', customEnd: '2026-12-01' }, NOW).error, /start and an end/);
    assert.match(resolveTrendRange({ preset: 'custom', customStart: '2026-12-05', customEnd: '2026-12-01' }, NOW).error, /on or before/);
    assert.ok(resolveTrendRange({ preset: 'custom', customStart: '2026-02-31', customEnd: '2026-03-01' }, NOW).error, 'impossible date rejected');
    assert.equal(parseDateInput('2026-03-08').getHours(), 0, 'parsed as local midnight, not UTC');

    const year = resolveTrendRange({ preset: 'custom', customStart: '2025-12-07', customEnd: '2026-12-06' }, NOW);
    assert.equal(chooseGranularity(year.start, year.end), 'week');
    const weekly = buildTrendSeries(tasks, year);
    assert.equal(weekly.totalCreated, 6, 'tasks 1-6 all fall in the last year');
    assert.ok(weekly.labels.length >= 52 && weekly.labels.length <= 54);
    const decade = resolveTrendRange({ preset: 'custom', customStart: '2020-01-01', customEnd: '2026-12-06' }, NOW);
    const monthly = buildTrendSeries(tasks, decade);
    assert.equal(monthly.granularity, 'month');
    assert.equal(monthly.labels.length, 84);
    assert.equal(monthly.totalCreated, 6, 'every valid createdAt counted once');
});

test('empty data and empty periods produce zero series, not errors', () => {
    const range = resolveTrendRange({ preset: '30d' }, NOW);
    const none = buildTrendSeries([], range);
    assert.equal(none.labels.length, 30);
    assert.equal(sum(none.created) + sum(none.completed), 0);
    assert.equal(none.missingCompletion, 0);
    const quiet = buildTrendSeries(tasks, resolveTrendRange({ preset: 'custom', customStart: '2024-01-01', customEnd: '2024-01-31' }, NOW));
    assert.equal(quiet.totalCreated + quiet.totalCompleted, 0);
});

test('real data/data.json: June 2026 shows the 49 real creations and no invented completions', () => {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'data.json'), 'utf8'));
    const june = resolveTrendRange({ preset: 'custom', customStart: '2026-06-01', customEnd: '2026-06-30' }, NOW);
    const s = buildTrendSeries(data.tasks, june);
    assert.equal(s.totalCreated, data.tasks.length);
    assert.equal(s.totalCompleted, 0, 'original tasks have no completedAt, so none are plotted as completed');
    assert.equal(s.missingCompletion, data.tasks.filter(t => t.status === 'Done').length);
});
