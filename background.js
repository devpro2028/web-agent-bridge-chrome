/* Web Agent Bridge — service worker.
 * Holds the WebSocket to the editor and routes messages between chat tabs and the editor.
 */
importScripts('defaults.js');

const VERSION = chrome.runtime.getManifest().version;
const D = self.WAB_DEFAULTS;

let ws = null;
let state = 'disconnected'; // disconnected | connecting | connected | no-token
let lastError = '';
let welcome = null;
let workspaces = [];        // workspace names reported by the editor
let activeWorkspace = '';   // workspace the user selected
let pingTimer = null;
let seq = 0;
let activeTabId = null;
const pending = new Map();
const tabs = new Set();

async function getCfg() {
  return chrome.storage.local.get(D);
}

function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

let connecting = null;   // in-flight connect attempt (callers share it)
let authFailed = false; // editor is up but refused the token: stop retrying until the token changes

/**
 * Is the editor listening? A plain fetch to its /ping route fails silently (the
 * rejection is caught), whereas a refused WebSocket is always logged by Chrome as
 * an extension error. Probing first keeps chrome://extensions free of noise.
 */
async function editorReachable(port) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 1500);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/ping`, { cache: 'no-store', signal: ctl.signal });
    return r.status === 204 || r.ok;
  } catch (_) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** force: skip the probe (manual "Save & connect", also works with older editor versions). */
function connect(opts = {}) {
  if (!connecting) connecting = doConnect(opts).finally(() => { connecting = null; });
  return connecting;
}

async function doConnect({ force = false } = {}) {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  const c = await refreshCfg();
  if (!c.token) {
    state = 'no-token';
    lastError = 'Paste the pairing token from the editor (command: "Web Agent Bridge: Copy Pairing Token").';
    broadcastStatus();
    return;
  }
  if (authFailed && !force) return;
  const port = Number(c.port) || D.port;
  if (!force && !(await editorReachable(port))) {
    state = 'disconnected';
    lastError = `Editor not reachable on port ${port}. Open VS Code / Cursor / Antigravity with Web Agent Bridge running (and updated).`;
    broadcastStatus();
    scheduleReconnect();
    return;
  }
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  state = 'connecting';
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${port}/bridge?token=${encodeURIComponent(c.token)}`);
  } catch (e) {
    state = 'disconnected';
    lastError = String(e.message || e);
    broadcastStatus();
    return;
  }
  ws = sock;
  let opened = false;
  sock.onopen = () => {
    if (ws !== sock) return;
    opened = true;
    authFailed = false;
    state = 'connected';
    lastError = '';
    reconnectDelay = 500;
    wsSend({ type: 'hello', client: 'chrome', version: VERSION });
    if (activeWorkspace) wsSend({ type: 'set_workspace', workspace: activeWorkspace });
    clearInterval(pingTimer);
    pingTimer = setInterval(() => wsSend({ type: 'ping' }), 20000);
    broadcastStatus();
  };
  sock.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (_) { return; }
    onEditorMessage(msg);
  };
  sock.onerror = () => { /* handled in onclose */ };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    state = 'disconnected';
    clearInterval(pingTimer);
    if (!opened) {
      // The port answered but the handshake was refused: almost always a stale token.
      // Don't retry in a loop (each refusal is logged by Chrome); wait for a new token.
      if (!force) authFailed = true;
      lastError = force
        ? `Could not connect on port ${port}. Is the editor extension running, and is the token correct?`
        : 'The editor refused the pairing token. Copy it again ("Web Agent Bridge: Copy Pairing Token") and click Save & connect.';
    } else {
      lastError = 'Editor connection closed. Reconnecting…';
    }
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, output: 'Bridge to the editor disconnected.' });
      pending.delete(id);
    }
    broadcastStatus();
    if (!authFailed) scheduleReconnect(); // next attempts probe first, so they stay silent
  };
}

let reconnectTimer = null;
let reconnectDelay = 500;
function scheduleReconnect() {
  if (reconnectTimer) return;
  const c = getCfgCached();
  if (!c || !c.token) return;
  if (tabs.size === 0) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    try {
      await connect();
    } catch (_) { /* ignore */ }
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  }, reconnectDelay);
}
function getCfgCached() {
  return lastCfg;
}
let lastCfg = null;
async function refreshCfg() {
  lastCfg = await chrome.storage.local.get(D);
  return lastCfg;
}

function disconnect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  reconnectDelay = 500;
  if (ws) {
    const s = ws;
    ws = null;
    try { s.close(); } catch (_) { /* ignore */ }
  }
  state = 'disconnected';
  clearInterval(pingTimer);
  broadcastStatus();
}

async function waitConnected(ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (state === 'connected') return true;
    if (state === 'no-token' || authFailed) return false;
    if (!ws) {
      await connect();
      if (!ws && state !== 'connected') return false; // editor not reachable: fail fast, no retry storm
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return state === 'connected';
}

async function pickTab() {
  if (activeTabId != null) {
    try {
      await chrome.tabs.get(activeTabId);
      return activeTabId;
    } catch (_) {
      activeTabId = null;
    }
  }
  for (const id of tabs) {
    try {
      await chrome.tabs.get(id);
      return id;
    } catch (_) {
      tabs.delete(id);
    }
  }
  return null;
}

async function onEditorMessage(msg) {
  switch (msg.type) {
    case 'welcome':
      welcome = msg;
      workspaces = Array.isArray(msg.workspaces) ? msg.workspaces : (msg.workspace ? [msg.workspace] : []);
      if (!activeWorkspace && msg.workspace) activeWorkspace = msg.workspace;
      chrome.storage.local.set({
        lastWorkspace: activeWorkspace || msg.workspace,
        protocolPrompt: msg.protocolPrompt
      });
      broadcastStatus();
      break;
    case 'workspaces':
      workspaces = Array.isArray(msg.workspaces) ? msg.workspaces : workspaces;
      if (activeWorkspace && !workspaces.includes(activeWorkspace)) {
        activeWorkspace = workspaces[0] || '';
        chrome.storage.local.set({ workspace: activeWorkspace });
      }
      broadcastStatus();
      break;
    case 'workspace_changed':
      workspaces = Array.isArray(msg.workspaces) ? msg.workspaces : workspaces;
      if (msg.workspace) {
        activeWorkspace = msg.workspace;
        chrome.storage.local.set({ workspace: activeWorkspace });
      }
      broadcastStatus();
      break;
    case 'prompt':
      if (msg.protocolPrompt) chrome.storage.local.set({ protocolPrompt: msg.protocolPrompt });
      resolvePending(msg);
      break;
    case 'tool_result':
      resolvePending(msg);
      break;
    case 'send_to_chat': {
      const tabId = await pickTab();
      if (tabId == null) {
        wsSend({ type: 'ack', id: msg.id, ok: false, error: 'No chat tab is open in the browser.' });
        return;
      }
      const c = await getCfg();
      if (c.focusChatTab) {
        try {
          const t = await chrome.tabs.update(tabId, { active: true });
          await chrome.windows.update(t.windowId, { focused: true });
        } catch (_) { /* ignore */ }
      }
      try {
        const r = await chrome.tabs.sendMessage(tabId, { type: 'send_to_chat', text: msg.text, autoSubmit: msg.autoSubmit });
        wsSend({ type: 'ack', id: msg.id, ok: !!(r && r.ok), error: r && r.error });
      } catch (e) {
        wsSend({ type: 'ack', id: msg.id, ok: false, error: 'Chat tab did not answer — reload the chat page.' });
      }
      break;
    }
    default:
      break;
  }
}

function resolvePending(msg) {
  const p = pending.get(msg.id);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(msg.id);
  p.resolve(msg);
}

function request(payload, timeoutMs) {
  return new Promise((resolve) => {
    const id = `${Date.now()}-${++seq}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, output: `Timed out after ${Math.round(timeoutMs / 1000)} s waiting for the editor.` });
    }, timeoutMs);
    pending.set(id, { resolve, timer });
    if (!wsSend({ ...payload, id })) {
      clearTimeout(timer);
      pending.delete(id);
      resolve({ ok: false, output: 'Not connected to the editor.' });
    }
  });
}

function statusPayload() {
  return {
    type: 'status',
    state,
    lastError,
    workspace: activeWorkspace || (welcome ? welcome.workspace : null),
    workspaces,
    activeTabId
  };
}

function broadcastStatus() {
  const s = statusPayload();
  for (const id of tabs) chrome.tabs.sendMessage(id, s).catch(() => tabs.delete(id));
  chrome.runtime.sendMessage({ ...s, type: 'popup_status' }).catch(() => {});
  chrome.action.setBadgeText({ text: state === 'connected' ? '' : '!' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: '#b3261e' }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg.type) {
      case 'register':
        if (sender.tab) {
          tabs.add(sender.tab.id);
          if (msg.focused || activeTabId == null) activeTabId = sender.tab.id;
        }
        connect();
        return statusPayload();
      case 'focus':
        if (sender.tab) activeTabId = sender.tab.id;
        return { ok: true };
      case 'tool': {
        const c = await getCfg();
        if (!(await waitConnected())) return { ok: false, output: lastError || 'Not connected to the editor.' };
        return request({ type: 'tool', tool: msg.tool, args: msg.args, content: msg.content, site: msg.site, workspace: activeWorkspace || c.workspace }, Number(c.toolTimeoutMs) || D.toolTimeoutMs);
      }
      case 'get_prompt': {
        if (await waitConnected(3000)) {
          const r = await request({ type: 'get_prompt' }, 5000);
          if (r.protocolPrompt) return { ok: true, prompt: r.protocolPrompt };
        }
        const { protocolPrompt } = await chrome.storage.local.get('protocolPrompt');
        return protocolPrompt ? { ok: true, prompt: protocolPrompt, cached: true } : { ok: false, error: 'Connect to the editor first.' };
      }
      case 'get_status':
        await connect();
        return statusPayload();
      case 'reconnect':
        // Manual "Save & connect": one direct attempt even if the probe fails (older editor versions).
        if (connecting) await connecting;
        if (state !== 'connected') {
          authFailed = false;
          disconnect();
          await connect({ force: true });
          await waitConnected(4000);
        }
        return statusPayload();
      case 'disconnect':
        disconnect();
        return statusPayload();
      case 'set_workspace': {
        activeWorkspace = String(msg.workspace || '');
        await chrome.storage.local.set({ workspace: activeWorkspace });
        if (state === 'connected') wsSend({ type: 'set_workspace', workspace: activeWorkspace });
        broadcastStatus();
        return statusPayload();
      }
      case 'set_active':
        activeTabId = msg.tabId;
        tabs.add(msg.tabId);
        return statusPayload();
      case 'inject':
        await chrome.scripting.executeScript({ target: { tabId: msg.tabId }, files: ['defaults.js', 'content.js'] });
        activeTabId = msg.tabId;
        tabs.add(msg.tabId);
        return { ok: true };
      default:
        return { ok: false, error: 'unknown message' };
    }
  })().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
  return true;
});

chrome.tabs.onRemoved.addListener((id) => {
  tabs.delete(id);
  if (activeTabId === id) activeTabId = null;
  if (tabs.size === 0) disconnect();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.port || changes.token) {
    authFailed = false;
    disconnect();
    if (tabs.size > 0) connect();
  }
  if (changes.workspace) {
    activeWorkspace = changes.workspace.newValue || '';
  }
});

function ensureAlarm() {
  chrome.alarms.create('wab-keepalive', { periodInMinutes: 0.5 });
}
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'wab-keepalive' && state !== 'connected' && tabs.size > 0) {
    connect(); // probes first, so a closed editor never adds errors to chrome://extensions
  }
});
chrome.runtime.onInstalled.addListener(() => { ensureAlarm(); });
chrome.runtime.onStartup.addListener(() => { ensureAlarm(); });
ensureAlarm();

chrome.storage.local.get(['token', 'workspace']).then((c) => {
  if (c.workspace) activeWorkspace = c.workspace;
  if (c.token && tabs.size > 0) {
    connect();
  }
});