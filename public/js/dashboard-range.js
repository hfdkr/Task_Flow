// ─── Dashboard date range — ONE shared period for every Dashboard component ───
// The selected period (7D / 30D / 90D / All / Custom) is resolved once into
// { start, end } and every card, chart and list is computed from it here, so
// there is a single filtering implementation. Input tasks are already limited
// to what the signed-in user may see (the server filters /api/tasks).
//
// Date semantics (real timestamps only, never invented):
//   created   ← task.createdAt
//   completed ← task.completedAt (set by the server on entering Done)
//   overdue   ← task.dueDate (a calendar date) before today, task still open
//   activity  ← createdAt / completedAt / updatedAt events
// Periods end "now": nothing in the future is counted. Bucketing and day
// boundaries use the viewer's local time zone.

var DashboardRange = (function () {
    const PRESETS = Object.freeze([
        { id: '7d',  label: '7D',  days: 7,  title: 'Last 7 days' },
        { id: '30d', label: '30D', days: 30, title: 'Last 30 days' },
        { id: '90d', label: '90D', days: 90, title: 'Last 90 days' },
        { id: 'all', label: 'All', title: 'All time' },
        { id: 'custom', label: 'Custom', title: 'Custom date range' },
    ]);
    const DEFAULT_PRESET = 'all';
    const DAY_MS = 24 * 60 * 60 * 1000;
    const FALLBACK_DAYS = 30; // "All" with no data at all
    const RECENT_LIMIT = 5;

    const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const endOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
    const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
    const pad2 = n => String(n).padStart(2, '0');
    const toDateInputValue = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const daySpan = (start, end) => Math.round((startOfDay(end) - startOfDay(start)) / DAY_MS) + 1;

    /** 'YYYY-MM-DD' -> local midnight Date, or null. (new Date('YYYY-MM-DD') would be UTC.) */
    function parseDateInput(value) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
        if (!m) return null;
        const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        return d.getMonth() === Number(m[2]) - 1 ? d : null; // rejects 2026-02-31
    }

    /** A valid Date from an ISO timestamp, or null. */
    function toDate(value) {
        if (!value) return null;
        const d = new Date(value);
        return Number.isNaN(d.getTime()) ? null : d;
    }

    const inRange = (d, range) => Boolean(d) && d >= range.start && d <= range.end;

    function earliestTimestamp(tasks, now) {
        let min = null;
        for (const t of tasks) {
            for (const v of [t.createdAt, t.completedAt, t.updatedAt]) {
                const d = toDate(v);
                if (d && d <= now && (!min || d < min)) min = d;
            }
        }
        return min;
    }

    /**
     * @param {{ preset: string, customStart?: string, customEnd?: string }} state
     * @param {Date} now
     * @param {Array<object>} [tasks] needed for "All"
     * @returns {{ start: Date, end: Date } | { error: string }}
     */
    function resolve(state, now, tasks = []) {
        const preset = PRESETS.find(p => p.id === state.preset) || PRESETS.find(p => p.id === DEFAULT_PRESET);
        if (preset.days) return { start: addDays(startOfDay(now), -(preset.days - 1)), end: now };
        if (preset.id === 'all') {
            const first = earliestTimestamp(tasks, now);
            return { start: first ? startOfDay(first) : addDays(startOfDay(now), -(FALLBACK_DAYS - 1)), end: now };
        }
        const start = parseDateInput(state.customStart);
        const end = parseDateInput(state.customEnd);
        if (!start || !end) return { error: 'Choose a start and an end date.' };
        if (start > end) return { error: 'The start date must be on or before the end date.' };
        if (start > now) return { error: 'The start date cannot be in the future.' };
        const endBound = endOfDay(end);
        return { start, end: endBound > now ? now : endBound };
    }

    /** Overdue = still open, due date (a calendar day) in the period and before today. */
    function isOverdueIn(task, range, now) {
        if (task.status === 'Done') return false;
        const due = parseDateInput(task.dueDate);
        return Boolean(due) && due < startOfDay(now) && due >= startOfDay(range.start) && due <= range.end;
    }

    function activityEvents(task) {
        const created = toDate(task.createdAt);
        const completed = task.status === 'Done' ? toDate(task.completedAt) : null;
        const updated = toDate(task.updatedAt);
        const events = [];
        if (created) events.push({ type: 'created', at: created, task });
        if (completed) events.push({ type: 'completed', at: completed, task });
        // A plain update only when it is not the same moment as creation/completion.
        if (updated && (!created || +updated !== +created) && (!completed || +updated !== +completed)) events.push({ type: 'updated', at: updated, task });
        return events;
    }

    /**
     * Everything the Dashboard shows, for one period. Pure: same input, same output.
     * @param {Array<object>} tasks tasks the user may see
     * @param {{ start: Date, end: Date }} range
     * @param {Date} now
     */
    function computeStats(tasks, range, now) {
        const created = tasks.filter(t => inRange(toDate(t.createdAt), range));
        const completedInPeriod = tasks.filter(t => t.status === 'Done' && inRange(toDate(t.completedAt), range));
        const createdDone = created.filter(t => t.status === 'Done').length;
        const overdue = tasks.filter(t => isOverdueIn(t, range, now));
        const events = tasks.flatMap(activityEvents).filter(e => inRange(e.at, range)).sort((a, b) => b.at - a.at);
        const count = (list, key, values) => Object.fromEntries(values.map(v => [v, list.filter(t => t[key] === v).length]));

        const byMember = {};
        for (const t of created) byMember[t.member] = (byMember[t.member] || 0) + 1;
        const byProject = {};
        for (const t of created) {
            const key = t.project || '(no project)';
            byProject[key] = byProject[key] || { total: 0, done: 0 };
            byProject[key].total++;
            if (t.status === 'Done') byProject[key].done++;
        }
        return {
            createdCount: created.length,
            completedCount: completedInPeriod.length,
            createdDoneCount: createdDone,
            completionRate: created.length ? Math.round((createdDone / created.length) * 100) : 0,
            overdue,
            activeMembers: new Set(events.map(e => e.task.member).filter(Boolean)).size,
            status: count(created, 'status', ['To Do', 'In Progress', 'Done']),
            priority: count(created, 'priority', ['High', 'Medium', 'Low']),
            byMember,
            byProject,
            recent: events.slice(0, RECENT_LIMIT),
            eventCount: events.length,
        };
    }

    // ── Shared UI state ────────────────────────────────────────────────────────
    let state = { preset: DEFAULT_PRESET, customStart: '', customEnd: '' };
    const getState = () => state;
    const setState = next => { state = { ...state, ...next }; return state; };

    function describe(range) {
        const fmt = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        return `${fmt(range.start)} – ${fmt(range.end)}`;
    }

    return {
        PRESETS, DEFAULT_PRESET, startOfDay, endOfDay, addDays, toDateInputValue, daySpan, parseDateInput, toDate,
        inRange, resolve, computeStats, isOverdueIn, activityEvents, getState, setState, describe,
    };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = DashboardRange;
