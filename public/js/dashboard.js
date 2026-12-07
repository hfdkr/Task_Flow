// ─── Dashboard — chart theming helpers ────────────────────────────────────────
function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function chartFontDefaults() {
    return { family: "'DM Sans', sans-serif", size: 12 };
}

function chartTooltipTheme() {
    return {
        backgroundColor: cssVar('--bg-element'),
        borderColor: cssVar('--border-strong'),
        borderWidth: 1,
        titleColor: cssVar('--text-main'),
        bodyColor: cssVar('--text-muted'),
        padding: 10,
        cornerRadius: 8,
        displayColors: true,
        boxPadding: 4,
        titleFont: chartFontDefaults(),
        bodyFont: chartFontDefaults(),
    };
}

function chartLegendTheme(extra = {}) {
    return {
        position: 'bottom',
        labels: {
            color: cssVar('--text-muted'),
            font: chartFontDefaults(),
            usePointStyle: true,
            pointStyle: 'circle',
            padding: 14,
            boxWidth: 8,
            boxHeight: 8,
        },
        ...extra,
    };
}

function chartGridTheme() {
    return { color: cssVar('--border-subtle'), drawTicks: false };
}

function chartTickTheme() {
    return { color: cssVar('--text-muted'), font: chartFontDefaults() };
}

// ─── Dashboard — chart instances (destroyed + recreated on every render) ─────
const dashCharts = {};

function destroyChart(key) {
    if (dashCharts[key]) { dashCharts[key].destroy(); delete dashCharts[key]; }
}

function renderStatusChart(todoN, progN, doneN) {
    const canvas = document.getElementById('status-chart');
    if (!canvas) return;
    destroyChart('status');
    const total = todoN + progN + doneN;
    dashCharts.status = new Chart(canvas, {
        type: 'doughnut',
        data: {
            labels: ['To Do', 'In Progress', 'Done'],
            datasets: [{
                data: [todoN, progN, doneN],
                backgroundColor: [cssVar('--chart-todo'), cssVar('--chart-prog'), cssVar('--chart-done')],
                borderColor: cssVar('--bg-surface'),
                borderWidth: 2,
                hoverOffset: 6,
            }],
        },
        options: {
            responsive: true, maintainAspectRatio: false, cutout: '70%',
            plugins: {
                legend: chartLegendTheme(),
                tooltip: { ...chartTooltipTheme(), callbacks: { label: ctx => ` ${ctx.label}: ${ctx.parsed}` } },
            },
        },
        plugins: [{
            id: 'centerText',
            afterDraw(chart) {
                const { ctx, chartArea } = chart;
                if (!chartArea) return;
                const cx = (chartArea.left + chartArea.right) / 2;
                const cy = (chartArea.top + chartArea.bottom) / 2;
                ctx.save();
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.font = "800 24px 'Plus Jakarta Sans', sans-serif";
                ctx.fillStyle = cssVar('--text-main');
                ctx.fillText(String(total), cx, cy - 8);
                ctx.font = "11px 'DM Sans', sans-serif";
                ctx.fillStyle = cssVar('--text-muted');
                ctx.fillText('tasks', cx, cy + 12);
                ctx.restore();
            },
        }],
    });
}

function renderPriorityChart(high, medium, low) {
    const canvas = document.getElementById('priority-chart');
    if (!canvas) return;
    destroyChart('priority');
    dashCharts.priority = new Chart(canvas, {
        type: 'bar',
        data: {
            labels: ['High', 'Medium', 'Low'],
            datasets: [{
                data: [high, medium, low],
                backgroundColor: [cssVar('--chart-danger'), cssVar('--chart-prog'), cssVar('--chart-done')],
                borderRadius: 6,
                maxBarThickness: 56,
            }],
        },
        options: {
            responsive: true, maintainAspectRatio: false,
            plugins: { legend: { display: false }, tooltip: chartTooltipTheme() },
            scales: {
                x: { grid: { display: false }, ticks: chartTickTheme() },
                y: { beginAtZero: true, ticks: { ...chartTickTheme(), precision: 0 }, grid: chartGridTheme() },
            },
        },
    });
}

function renderMemberChart(byMember) {
    const canvas = document.getElementById('member-chart');
    if (!canvas) return;
    destroyChart('member');
    const entries = Object.entries(byMember).sort((a, b) => b[1] - a[1]).slice(0, 8);
    dashCharts.member = new Chart(canvas, {
        type: 'bar',
        data: {
            labels: entries.map(([name]) => name),
            datasets: [{
                data: entries.map(([, count]) => count),
                backgroundColor: cssVar('--brand'),
                borderRadius: 6,
                maxBarThickness: 18,
            }],
        },
        options: {
            indexAxis: 'y', responsive: true, maintainAspectRatio: false,
            plugins: { legend: { display: false }, tooltip: chartTooltipTheme() },
            scales: {
                x: { beginAtZero: true, ticks: { ...chartTickTheme(), precision: 0 }, grid: chartGridTheme() },
                y: { grid: { display: false }, ticks: chartTickTheme() },
            },
        },
    });
}

function renderProjectChart(byProject) {
    const canvas = document.getElementById('project-chart');
    if (!canvas) return;
    destroyChart('project');
    const entries = Object.entries(byProject).sort((a, b) => b[1].total - a[1].total).slice(0, 8);
    dashCharts.project = new Chart(canvas, {
        type: 'bar',
        data: {
            labels: entries.map(([name]) => name),
            datasets: [
                { label: 'Done', data: entries.map(([, d]) => d.done), backgroundColor: cssVar('--chart-done'), borderRadius: 4, maxBarThickness: 18 },
                { label: 'Remaining', data: entries.map(([, d]) => d.total - d.done), backgroundColor: cssVar('--border-strong'), borderRadius: 4, maxBarThickness: 18 },
            ],
        },
        options: {
            indexAxis: 'y', responsive: true, maintainAspectRatio: false,
            plugins: { legend: chartLegendTheme(), tooltip: chartTooltipTheme() },
            scales: {
                x: { stacked: true, beginAtZero: true, ticks: { ...chartTickTheme(), precision: 0 }, grid: chartGridTheme() },
                y: { stacked: true, grid: { display: false }, ticks: chartTickTheme() },
            },
        },
    });
}

// ─── Dashboard Render ─────────────────────────────────────────────────────────
// Every card, chart and list below uses the SAME period (DashboardRange) and
// the same stats object, computed from the tasks this user is allowed to see.
async function renderDashboard() {
    let tasks;
    try {
        tasks = await fetchTasks();
        allTasksCache = tasks;
    } catch { return; }
    renderDashboardFrom(tasks);
}

function setDashboardRange(presetId) {
    DashboardRange.setState({ preset: presetId });
    syncDashboardRangeControls();
    if (presetId === 'custom') {
        const startEl = document.getElementById('dash-range-start');
        const endEl = document.getElementById('dash-range-end');
        const today = new Date();
        if (startEl && !startEl.value) startEl.value = DashboardRange.toDateInputValue(DashboardRange.addDays(today, -29));
        if (endEl && !endEl.value) endEl.value = DashboardRange.toDateInputValue(today);
        startEl?.focus();
        return; // a custom range is applied with the Apply button
    }
    renderDashboardFrom(allTasksCache);
}

function applyCustomDashboardRange() {
    DashboardRange.setState({
        preset: 'custom',
        customStart: document.getElementById('dash-range-start')?.value || '',
        customEnd: document.getElementById('dash-range-end')?.value || '',
    });
    renderDashboardFrom(allTasksCache);
}

function syncDashboardRangeControls() {
    const { preset } = DashboardRange.getState();
    document.querySelectorAll('[data-range-preset]').forEach(btn => {
        const active = btn.dataset.rangePreset === preset;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
    });
    const custom = document.getElementById('dash-range-custom');
    if (custom) custom.hidden = preset !== 'custom';
    const today = DashboardRange.toDateInputValue(new Date());
    ['dash-range-start', 'dash-range-end'].forEach(id => { const el = document.getElementById(id); if (el) el.max = today; });
}

function setDashboardRangeError(message) {
    const el = document.getElementById('dash-range-error');
    if (el) el.textContent = message || '';
}

function renderDashboardFrom(tasks) {
    syncDashboardRangeControls();
    const now = new Date();
    const range = DashboardRange.resolve(DashboardRange.getState(), now, tasks);
    if (range.error) { setDashboardRangeError(range.error); return; }
    setDashboardRangeError('');
    const stats = DashboardRange.computeStats(tasks, range, now);

    const label = document.getElementById('dash-range-label');
    if (label) label.textContent = DashboardRange.describe(range);
    renderNoAccessNotice('dash-no-access', tasks);

    animateCount('ds-total', stats.createdCount);
    animateCount('ds-rate', stats.completionRate, '%');
    animateCount('ds-overdue-count', stats.overdue.length);
    animateCount('ds-members', stats.activeMembers);
    setText('ds-total-sub', 'created in this period');
    setText('ds-rate-sub', stats.createdCount ? `${stats.createdDoneCount} of ${stats.createdCount} done · ${stats.completedCount} completed in period` : `${stats.completedCount} completed in period`);
    setText('ds-overdue-sub', 'due in period, still open');
    setText('ds-members-sub', 'with task activity in period');
    const updatedEl = document.getElementById('ds-updated');
    if (updatedEl) updatedEl.textContent = `Updated ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

    renderStatusChart(stats.status['To Do'], stats.status['In Progress'], stats.status.Done);
    renderActivityTrend(tasks, range);
    renderPriorityChart(stats.priority.High, stats.priority.Medium, stats.priority.Low);
    renderMemberChart(stats.byMember);
    renderProjectChart(stats.byProject);
    renderOverdueList(stats.overdue);
    renderRecentActivity(stats.recent);
}

function setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
}

function renderOverdueList(overdue) {
    const overdueList = document.getElementById('overdue-list');
    if (!overdueList) return;
    overdueList.innerHTML = overdue.length === 0
        ? `<p style="font-size:13px;color:var(--status-done)">✓ No overdue tasks in this period</p>`
        : overdue.map(t => `
            <div class="dash-list-row overdue-row">
                <div style="min-width:0">
                    <div class="dash-list-title">${escapeHtml(t.title)}</div>
                    <div class="dash-list-meta">${escapeHtml(t.member)} · ${escapeHtml(t.project || '—')}</div>
                </div>
                <span style="font-size:11px;color:var(--status-danger);flex-shrink:0">⚠ ${DashboardRange.parseDateInput(t.dueDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>
            </div>`).join('');
}

const ACTIVITY_LABELS = { created: 'created', completed: 'completed', updated: 'updated' };
const ACTIVITY_COLORS = { created: 'var(--brand)', completed: 'var(--status-done)', updated: 'var(--status-prog)' };

function renderRecentActivity(events) {
    const recentList = document.getElementById('recent-list');
    if (!recentList) return;
    recentList.innerHTML = events.map(e => `
        <div style="display:flex;align-items:flex-start;gap:10px">
            <div style="width:8px;height:8px;border-radius:50%;background:${ACTIVITY_COLORS[e.type]};flex-shrink:0;margin-top:4px"></div>
            <div style="flex:1;min-width:0">
                <div class="dash-list-title">${escapeHtml(e.task.title)}</div>
                <div class="dash-list-meta">${escapeHtml(e.task.member)} · <span style="color:${ACTIVITY_COLORS[e.type]}">${ACTIVITY_LABELS[e.type]}</span> · ${relativeTime(e.at.toISOString())}</div>
            </div>
        </div>`).join('') || `<p style="font-size:13px;color:var(--text-muted)">No activity in this period</p>`;
}

/** Shown when nothing has been shared with a non-owner yet. */
function renderNoAccessNotice(id, tasks) {
    const el = document.getElementById(id);
    if (!el) return;
    const nothingShared = !isOwner() && !tasks.length && !hasAnyProjectAccess();
    el.hidden = !nothingShared;
    if (nothingShared) el.innerHTML = `<strong>Nothing has been shared with you yet.</strong> Ask the workspace owner to share a project with <span class="no-access-email">${escapeHtml(currentUser?.email || 'your email')}</span>.`;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function animateCount(id, target, suffix = '') {
    const el = document.getElementById(id);
    if (!el) return;
    const start = parseInt(el.textContent) || 0;
    const dur = 600; const t0 = performance.now();
    function step(now) {
        const p = Math.min((now - t0) / dur, 1);
        const e = 1 - Math.pow(1 - p, 3);
        el.textContent = Math.round(start + (target - start) * e) + suffix;
        if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
}

function relativeTime(iso) {
    if (!iso) return '';
    const diff = Date.now() - new Date(iso).getTime();
    const m = Math.floor(diff / 60000);
    if (m < 1)  return 'just now';
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
}
