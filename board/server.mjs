// Pinchy board: a swimlane view of T3 Code threads.
//
// Keeps one WebSocket open to the T3 Code server, subscribed to the
// orchestration "shell" stream (projects + threads), and pushes the current
// state to browsers over Server-Sent Events. Settle/unsettle requests are
// forwarded as orchestration commands.
//
// The T3 Code WebSocket API is internal to T3 Code (Effect RPC, orchestration
// protocol 2). It was worked out against T3 Code 0.1.8, checked against 0.1.16,
// and may need updating when T3_VERSION is bumped.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';

const PORT = Number(process.env.PORT ?? 3774);
const T3_URL = (process.env.T3_URL ?? 'http://t3code:3773').replace(/\/$/, '');
const T3_PUBLIC_URL = (process.env.T3_PUBLIC_URL ?? '').replace(/\/$/, '');
const TOKEN = process.env.T3_BOARD_TOKEN ?? '';
const PUBLIC_DIR = join(import.meta.dirname, 'public');

const ORCHESTRATION_PROTOCOL = 2;
const SHELL_REQUEST_ID = '1';
const PING_INTERVAL_MS = 10_000;
const PONG_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 15_000;

const state = {
  connected: false,
  error: TOKEN ? null : 'T3_BOARD_TOKEN is not set. See the README for how to issue one.',
  environmentId: null,
  projects: new Map(),
  threads: new Map(),
};

// ---------------------------------------------------------------------------
// T3 Code connection

let ws = null;
let nextRequestId = 2;
let reconnectDelay = 1000;
let pingTimer = null;
let lastPongAt = 0;
const pending = new Map();

async function connect() {
  if (!TOKEN) return;
  try {
    if (!state.environmentId) {
      const res = await fetch(`${T3_URL}/.well-known/t3/environment`);
      if (res.ok) state.environmentId = (await res.json()).environmentId ?? null;
    }

    const res = await fetch(`${T3_URL}/api/auth/websocket-ticket/rpc`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error('T3 Code rejected T3_BOARD_TOKEN. It may have expired or been revoked.');
    }
    if (!res.ok) throw new Error(`Could not get a WebSocket ticket (HTTP ${res.status}).`);
    const { ticket } = await res.json();

    const url = new URL('/ws', T3_URL);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('orchestrationProtocol', String(ORCHESTRATION_PROTOCOL));
    url.searchParams.set('wsTicket', ticket);
    url.searchParams.set('clientSurface', 'web');

    const socket = new WebSocket(url);
    ws = socket;
    socket.onopen = () => {
      reconnectDelay = 1000;
      lastPongAt = Date.now();
      send({ _tag: 'Request', id: SHELL_REQUEST_ID, tag: 'orchestration.subscribeShell', payload: {}, headers: [] });
      pingTimer = setInterval(() => {
        if (Date.now() - lastPongAt > PONG_TIMEOUT_MS) return socket.close();
        send({ _tag: 'Ping' });
      }, PING_INTERVAL_MS);
    };
    socket.onmessage = (event) => onMessage(JSON.parse(String(event.data)));
    socket.onclose = (event) => {
      if (ws !== socket) return;
      // T3 Code answers an incompatible client with HTTP 426 before upgrading.
      onDisconnect(state.connected ? null : `WebSocket closed (${event.code}). Is T3 Code reachable at ${T3_URL}?`);
    };
    socket.onerror = () => socket.close();
  } catch (err) {
    onDisconnect(err.message);
  }
}

function onDisconnect(error) {
  clearInterval(pingTimer);
  ws = null;
  state.connected = false;
  if (error) state.error = error;
  for (const { reject } of pending.values()) reject(new Error('Lost connection to T3 Code.'));
  pending.clear();
  broadcast();
  setTimeout(connect, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
}

function send(message) {
  ws?.send(JSON.stringify(message));
}

function onMessage(message) {
  switch (message._tag) {
    case 'Pong':
      lastPongAt = Date.now();
      return;
    case 'Ping':
      return send({ _tag: 'Pong' });
    case 'Chunk':
      send({ _tag: 'Ack', requestId: message.requestId });
      if (message.requestId === SHELL_REQUEST_ID) {
        for (const item of message.values) applyShellItem(item);
        broadcast();
      }
      return;
    case 'Exit': {
      if (message.requestId === SHELL_REQUEST_ID) {
        // The subscription should never end on its own; start over.
        return ws?.close();
      }
      const request = pending.get(message.requestId);
      if (!request) return;
      pending.delete(message.requestId);
      if (message.exit._tag === 'Success') request.resolve(message.exit.value);
      else request.reject(new Error(describeFailure(message.exit.cause)));
      return;
    }
    case 'Defect':
      console.error('T3 Code reported a defect:', message.defect);
      return ws?.close();
  }
}

function applyShellItem(item) {
  switch (item.kind) {
    case 'snapshot':
      if (item.resolvedRepositoryIdentityRoots) {
        // Not a full snapshot: only fills in repository identities for these
        // project roots, with no threads.
        const roots = new Set(item.resolvedRepositoryIdentityRoots);
        for (const project of item.snapshot.projects) {
          const known = state.projects.get(project.id);
          if (known && roots.has(project.workspaceRoot)) known.repositoryIdentity = project.repositoryIdentity;
        }
        break;
      }
      state.connected = true;
      state.error = null;
      state.projects = new Map(item.snapshot.projects.map((p) => [p.id, p]));
      state.threads = new Map(item.snapshot.threads.map((t) => [t.id, t]));
      break;
    case 'snapshot-required':
      // The server can't send a delta; reconnecting gets a fresh snapshot.
      ws?.close();
      break;
    case 'project.updated':
      state.projects.set(item.project.id, item.project);
      break;
    case 'project.removed':
      state.projects.delete(item.projectId);
      break;
    case 'thread.updated':
      if (item.location === 'active') state.threads.set(item.thread.id, item.thread);
      else state.threads.delete(item.thread.id);
      break;
    case 'thread.removed':
      state.threads.delete(item.threadId);
      break;
  }
}

function describeFailure(cause) {
  const first = Array.isArray(cause) ? cause[0] : cause;
  return first?.error?.message ?? first?.defect ?? 'T3 Code rejected the command.';
}

function dispatchCommand(command) {
  if (!state.connected) return Promise.reject(new Error('Not connected to T3 Code.'));
  const id = String(nextRequestId++);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('T3 Code did not answer in time.'));
    }, COMMAND_TIMEOUT_MS);
    pending.set(id, {
      resolve: (value) => (clearTimeout(timer), resolve(value)),
      reject: (err) => (clearTimeout(timer), reject(err)),
    });
    send({ _tag: 'Request', id, tag: 'orchestration.dispatchCommand', payload: command, headers: [] });
  });
}

// ---------------------------------------------------------------------------
// Browser-facing view of the state

function toView() {
  return {
    connected: state.connected,
    error: state.error,
    environmentId: state.environmentId,
    publicUrl: T3_PUBLIC_URL || null,
    projects: [...state.projects.values()]
      .filter((p) => !p.archivedAt)
      .map((p) => ({ id: p.id, title: p.repositoryIdentity?.displayName ?? p.title })),
    threads: [...state.threads.values()]
      .filter((t) => !t.archivedAt && !t.deletedAt)
      .map((t) => ({
        id: t.id,
        projectId: t.projectId,
        title: t.title,
        status: t.status,
        settled: t.settledOverride === 'settled',
        snoozedUntil: t.snoozedUntil,
        pinned: t.pinnedAt != null,
        parentThreadId: t.lineage?.parentThreadId ?? null,
        branch: t.branch,
        pullRequests: (t.pullRequests ?? []).map((pr) => ({ number: pr.number, url: pr.url, state: pr.state })),
        needsInput: t.pendingRuntimeRequest != null || t.hasActionableProposedPlan === true,
        error: t.lastError ?? null,
        model: t.modelSelection?.model ?? null,
        updatedAt: t.updatedAt,
      })),
  };
}

const clients = new Set();
let broadcastTimer = null;

// Thread updates arrive in bursts while agents work, so coalesce them.
function broadcast() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    const data = `data: ${JSON.stringify(toView())}\n\n`;
    for (const res of clients) res.write(data);
  }, 150);
}

// ---------------------------------------------------------------------------
// HTTP server

const CONTENT_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
const STATIC_FILES = new Set(['/index.html', '/app.js', '/style.css']);

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

// The board has no login of its own, so refuse writes from other sites.
function sameOrigin(req) {
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://board');

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(toView())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  const action = pathname.match(/^\/api\/threads\/([^/]+)\/(settle|unsettle)$/);
  if (req.method === 'POST' && action) {
    if (!sameOrigin(req)) return json(res, 403, { error: 'Cross-origin request refused.' });
    const [, encodedId, verb] = action;
    const threadId = decodeURIComponent(encodedId);
    const command =
      verb === 'settle'
        ? { type: 'thread.settle', commandId: randomUUID(), threadId }
        : { type: 'thread.unsettle', commandId: randomUUID(), threadId, reason: 'user' };
    try {
      await dispatchCommand(command);
      return json(res, 200, { ok: true });
    } catch (err) {
      return json(res, 502, { error: err.message });
    }
  }

  if (req.method === 'GET') {
    const file = pathname === '/' ? '/index.html' : pathname;
    if (STATIC_FILES.has(file)) {
      res.writeHead(200, { 'content-type': CONTENT_TYPES[extname(file)] });
      return res.end(await readFile(join(PUBLIC_DIR, file)));
    }
  }

  json(res, 404, { error: 'Not found.' });
});

server.listen(PORT, () => {
  console.log(`Board listening on :${PORT}, reading from ${T3_URL}`);
  connect();
});
