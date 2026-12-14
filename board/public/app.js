// Columns are lanes of work; rows are projects.
const LANES = ['review', 'working', 'settled'];
const WORKING_STATUSES = new Set(['preparing', 'queued', 'starting', 'running']);
const SETTLED_PREVIEW = 5;

const STATUS_LABELS = {
  idle: 'Idle',
  preparing: 'Preparing',
  queued: 'Queued',
  starting: 'Starting',
  running: 'Running',
  waiting: 'Waiting',
  completed: 'Done',
  interrupted: 'Stopped',
  failed: 'Failed',
  cancelled: 'Cancelled',
  rolled_back: 'Rolled back',
};

const prefs = loadPrefs();
let view = null;
let dragging = null;
let renderQueued = false;
// threadId -> lane, applied until the server's state catches up.
const optimistic = new Map();

const $ = (id) => document.getElementById(id);

function loadPrefs() {
  const defaults = { showSnoozed: false, showSubagents: false, showEmpty: false, collapsed: {}, expanded: {} };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem('pinchy-board') ?? '{}') };
  } catch {
    return defaults;
  }
}

function savePrefs() {
  try {
    localStorage.setItem('pinchy-board', JSON.stringify(prefs));
  } catch {}
}

function laneOf(thread) {
  if (optimistic.has(thread.id)) return optimistic.get(thread.id);
  if (WORKING_STATUSES.has(thread.status)) return 'working';
  return thread.settled ? 'settled' : 'review';
}

function isVisible(thread, now) {
  if (!prefs.showSubagents && thread.parentThreadId) return false;
  if (!prefs.showSnoozed && thread.snoozedUntil && Date.parse(thread.snoozedUntil) > now) return false;
  return true;
}

function threadUrl(threadId) {
  const base = view.publicUrl ?? `${location.protocol}//${location.hostname}:3773`;
  return view.environmentId ? `${base}/${view.environmentId}/${threadId}` : base;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function timeAgo(iso) {
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 60) return 'just now';
  const units = [['d', 86400], ['h', 3600], ['m', 60]];
  for (const [unit, size] of units) if (seconds >= size) return `${Math.floor(seconds / size)}${unit} ago`;
}

function statusPill(thread, lane) {
  if (thread.needsInput) return '<span class="pill attention">Needs input</span>';
  if (thread.status === 'failed' || thread.error) return '<span class="pill failed">Failed</span>';
  if (lane === 'settled') return '';
  const cls = lane === 'working' ? 'working' : '';
  return `<span class="pill ${cls}">${escapeHtml(STATUS_LABELS[thread.status] ?? thread.status)}</span>`;
}

function cardState(thread) {
  if (thread.needsInput) return 'attention';
  if (thread.status === 'failed' || thread.error) return 'failed';
  return '';
}

function renderCard(thread, lane) {
  const movable = lane !== 'working';
  const prs = thread.pullRequests
    .filter((pr) => pr.url)
    .map((pr) => `<a href="${escapeHtml(pr.url)}" target="_blank" rel="noopener">#${escapeHtml(pr.number)}</a>`)
    .join(' ');
  const action = movable
    ? `<button class="card-action" data-action="${lane === 'settled' ? 'unsettle' : 'settle'}">${lane === 'settled' ? 'Reopen' : 'Settle'}</button>`
    : '';
  return `
    <article class="card${optimistic.has(thread.id) ? ' pending' : ''}" data-lane="${lane}" data-state="${cardState(thread)}" data-id="${thread.id}" draggable="${movable}">
      <a class="card-title" href="${escapeHtml(threadUrl(thread.id))}" target="t3">${thread.pinned ? '<span class="pin" title="Pinned"></span>' : ''}${escapeHtml(thread.title)}</a>
      <div class="card-meta">
        ${statusPill(thread, lane)}
        ${thread.branch ? `<span class="branch">${escapeHtml(thread.branch)}</span>` : ''}
        ${prs}
        <span title="${escapeHtml(thread.updatedAt)}">${timeAgo(thread.updatedAt)}</span>
        ${action}
      </div>
    </article>`;
}

const URGENCY = { attention: 2, failed: 1, '': 0 };

function sortThreads(threads) {
  return threads.sort((a, b) => URGENCY[cardState(b)] - URGENCY[cardState(a)] || b.pinned - a.pinned || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

function render() {
  if (dragging) {
    renderQueued = true;
    return;
  }
  renderQueued = false;

  const connection = $('connection');
  connection.dataset.state = view.connected ? 'live' : view.error ? 'error' : 'connecting';
  connection.textContent = view.connected ? 'Live' : view.error ? 'Disconnected' : 'Connecting…';
  $('banner').hidden = !view.error;
  $('banner').textContent = view.error ?? '';

  const now = Date.now();
  const totals = { review: 0, working: 0, settled: 0 };
  const byProject = new Map(view.projects.map((p) => [p.id, { project: p, lanes: { review: [], working: [], settled: [] } }]));
  for (const thread of view.threads) {
    if (!isVisible(thread, now)) continue;
    const row = byProject.get(thread.projectId);
    if (!row) continue;
    const lane = laneOf(thread);
    row.lanes[lane].push(thread);
    totals[lane]++;
  }

  // Projects with something waiting on you first, then by latest activity.
  const latest = (row) => Math.max(0, ...LANES.flatMap((l) => row.lanes[l].map((t) => Date.parse(t.updatedAt))));
  const rows = [...byProject.values()]
    .filter((row) => prefs.showEmpty || LANES.some((l) => row.lanes[l].length))
    .sort((a, b) => (b.lanes.review.length > 0) - (a.lanes.review.length > 0) || latest(b) - latest(a));

  for (const lane of LANES) $(`count-${lane}`).textContent = totals[lane] || '';
  $('empty').hidden = rows.length > 0 || !view.connected;

  $('lanes').innerHTML = rows
    .map(({ project, lanes }) => {
      const collapsed = prefs.collapsed[project.id];
      const counts = LANES.map((l) => `${lanes[l].length} ${l}`).join(' · ');
      const cells = LANES.map((lane) => {
        let threads = sortThreads(lanes[lane]);
        let more = '';
        const key = `${project.id}:${lane}`;
        if (lane === 'settled' && threads.length > SETTLED_PREVIEW && !prefs.expanded[key]) {
          more = `<button class="more" data-expand="${key}">Show ${threads.length - SETTLED_PREVIEW} more</button>`;
          threads = threads.slice(0, SETTLED_PREVIEW);
        }
        return `<div class="cell" data-lane="${lane}" data-project="${project.id}">${threads.map((t) => renderCard(t, lane)).join('')}${more}</div>`;
      }).join('');
      return `
        <section class="lane" data-project="${project.id}"${collapsed ? ' data-collapsed' : ''}>
          <button class="lane-head" data-toggle="${project.id}" aria-expanded="${!collapsed}">
            <span class="chevron">▾</span> ${escapeHtml(project.title)} <span class="lane-counts">${counts}</span>
          </button>
          <div class="lane-body">${cells}</div>
        </section>`;
    })
    .join('');
}

async function move(threadId, toLane) {
  const thread = view.threads.find((t) => t.id === threadId);
  if (!thread || laneOf(thread) === toLane || toLane === 'working') return;
  const verb = toLane === 'settled' ? 'settle' : 'unsettle';
  optimistic.set(threadId, toLane);
  render();
  try {
    const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/${verb}`, { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error ?? `HTTP ${res.status}`);
    // Normally the stream confirms the move first; don't hold it forever if not.
    setTimeout(() => optimistic.delete(threadId) && render(), 5000);
  } catch (err) {
    optimistic.delete(threadId);
    toast(`Could not ${verb} “${thread.title}”: ${err.message}`);
    render();
  }
}

function reconcileOptimistic() {
  for (const [id, lane] of optimistic) {
    const thread = view.threads.find((t) => t.id === id);
    if (!thread) {
      optimistic.delete(id);
      continue;
    }
    optimistic.delete(id);
    if (laneOf(thread) !== lane) optimistic.set(id, lane);
  }
}

function toast(message) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.setAttribute('role', 'status');
  el.textContent = message;
  document.body.append(el);
  setTimeout(() => el.remove(), 5000);
}

// --- Events

document.addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-toggle]');
  if (toggle) {
    const id = toggle.dataset.toggle;
    prefs.collapsed[id] = !prefs.collapsed[id];
    savePrefs();
    return render();
  }
  const expand = event.target.closest('[data-expand]');
  if (expand) {
    prefs.expanded[expand.dataset.expand] = true;
    savePrefs();
    return render();
  }
  const action = event.target.closest('[data-action]');
  if (action) {
    const id = action.closest('.card').dataset.id;
    move(id, action.dataset.action === 'settle' ? 'settled' : 'review');
  }
});

document.addEventListener('dragstart', (event) => {
  const card = event.target.closest?.('.card[draggable="true"]');
  if (!card) return;
  dragging = { id: card.dataset.id, from: card.dataset.lane };
  card.classList.add('dragging');
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', card.dataset.id);
});

document.addEventListener('dragend', () => {
  dragging = null;
  document.querySelectorAll('.dragging, .drop-target').forEach((el) => el.classList.remove('dragging', 'drop-target'));
  if (renderQueued) render();
});

function dropCell(event) {
  const cell = event.target.closest?.('.cell');
  if (!cell || !dragging) return null;
  const thread = view.threads.find((t) => t.id === dragging.id);
  // Cards only move between Review and Settled, within their own project.
  if (cell.dataset.project !== thread?.projectId) return null;
  if (cell.dataset.lane === 'working' || cell.dataset.lane === dragging.from) return null;
  return cell;
}

document.addEventListener('dragover', (event) => {
  const cell = dropCell(event);
  document.querySelectorAll('.drop-target').forEach((el) => el !== cell && el.classList.remove('drop-target'));
  if (!cell) return;
  event.preventDefault();
  cell.classList.add('drop-target');
});

document.addEventListener('drop', (event) => {
  const cell = dropCell(event);
  if (!cell) return;
  event.preventDefault();
  const { id } = dragging;
  dragging = null;
  move(id, cell.dataset.lane);
});

for (const [id, key] of [['show-snoozed', 'showSnoozed'], ['show-subagents', 'showSubagents'], ['show-empty', 'showEmpty']]) {
  const input = $(id);
  input.checked = prefs[key];
  input.addEventListener('change', () => {
    prefs[key] = input.checked;
    savePrefs();
    if (view) render();
  });
}

const events = new EventSource('/api/events');
events.onmessage = (event) => {
  view = JSON.parse(event.data);
  reconcileOptimistic();
  render();
};
events.onerror = () => {
  if (!view) return;
  view = { ...view, connected: false, error: 'Lost connection to the board server. Retrying…' };
  render();
};

// Keep the "5m ago" labels fresh.
setInterval(() => view && render(), 60_000);
