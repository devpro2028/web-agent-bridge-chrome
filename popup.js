const D = self.WAB_DEFAULTS;
const $ = (id) => document.getElementById(id);
const NUMBERS = ['responseGapMs', 'minSendDelayMs', 'maxSendDelayMs', 'betweenToolsMs', 'pollMs', 'maxAutoTurns', 'toolTimeoutMs'];
const CHECKS = ['enabled', 'autoRun', 'autoSubmit', 'showPanel', 'focusChatTab'];
const PRESETS = {
  presetFast: { responseGapMs: 1000, minSendDelayMs: 200, maxSendDelayMs: 600, betweenToolsMs: 50, pollMs: 250 },
  presetNormal: { responseGapMs: 2000, minSendDelayMs: 700, maxSendDelayMs: 1800, betweenToolsMs: 150, pollMs: 400 },
  presetSlow: { responseGapMs: 4000, minSendDelayMs: 2000, maxSendDelayMs: 5000, betweenToolsMs: 400, pollMs: 700 }
};

const CUSTOM = 'presetCustom';
const MODES = [...Object.keys(PRESETS), CUSTOM];

let tab = null;

function say(text) {
  $('msg').textContent = text || '';
}

function fillWorkspaces(s) {
  const sel = $('workspace');
  const list = (s && Array.isArray(s.workspaces) && s.workspaces.length) ? s.workspaces : (s && s.workspace ? [s.workspace] : []);
  const current = (s && s.workspace) || '';
  const wanted = list.slice();
  if (current && !wanted.includes(current)) wanted.unshift(current);
  if (!wanted.length) {
    sel.innerHTML = '<option value="">(no workspace yet)</option>';
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  const keep = sel.value;
  sel.innerHTML = wanted.map((w) => `<option value="${w.replace(/"/g, '&quot;')}">${w}</option>`).join('');
  sel.value = current || keep || wanted[0];
}

function showStatus(s) {
  if (!s) return;
  const dot = $('dot');
  dot.className = 'dot ' + (s.state === 'connected' ? 'on' : s.state === 'connecting' ? 'wait' : 'off');
  $('status').textContent =
    s.state === 'connected' ? `Connected${s.workspace ? ' · ' + s.workspace : ''}`
      : s.state === 'connecting' ? 'Connecting…'
        : s.lastError || 'Not connected';
  fillWorkspaces(s);
  if (tab) {
    const active = s.activeTabId === tab.id;
    $('tabinfo').textContent = `${new URL(tab.url || 'about:blank').hostname || 'this tab'}${active ? ' — agent tab ✓' : ''}`;
  }
}

async function load() {
  const c = await chrome.storage.local.get(D);
  $('port').value = c.port;
  $('token').value = c.token;
  NUMBERS.forEach((k) => { $(k).value = c[k]; });
  CHECKS.forEach((k) => { $(k).checked = !!c[k]; });
  const { timingPreset } = await chrome.storage.local.get('timingPreset');
  // A saved preset only counts if the stored values still match it.
  renderMode(timingPreset === CUSTOM ? CUSTOM : (currentPreset() || CUSTOM));
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  showStatus(await chrome.runtime.sendMessage({ type: 'get_status' }));
}

function num(id, min) {
  const v = Number($(id).value);
  return Number.isFinite(v) ? Math.max(min, v) : D[id];
}

async function saveTiming() {
  const patch = {};
  NUMBERS.forEach((k) => { patch[k] = num(k, Number($(k).min) || 0); }); // honour each input's min
  if (patch.maxSendDelayMs < patch.minSendDelayMs) patch.maxSendDelayMs = patch.minSendDelayMs;
  NUMBERS.forEach((k) => { $(k).value = patch[k]; }); // show what was actually saved
  renderMode(CUSTOM);
  await chrome.storage.local.set({ ...patch, timingPreset: CUSTOM });
  say('Custom timing saved.');
}

$('connect').onclick = async () => {
  await chrome.storage.local.set({ port: num('port', 1), token: $('token').value.trim() });
  say('Connecting…');
  const s = await chrome.runtime.sendMessage({ type: 'reconnect' });
  showStatus(s);
  say(s.state === 'connected' ? 'Connected.' : '');
};

$('disconnect').onclick = async () => showStatus(await chrome.runtime.sendMessage({ type: 'disconnect' }));

$('workspace').onchange = async () => {
  const s = await chrome.runtime.sendMessage({ type: 'set_workspace', workspace: $('workspace').value });
  showStatus(s);
  say(`Routing to ${s.workspace || 'default'} workspace.`);
};

NUMBERS.forEach((k) => $(k).addEventListener('change', saveTiming));
CHECKS.forEach((k) => $(k).addEventListener('change', () => chrome.storage.local.set({ [k]: $(k).checked })));

Object.entries(PRESETS).forEach(([id, values]) => {
  $(id).onclick = async () => {
    Object.entries(values).forEach(([k, v]) => { $(k).value = v; });
    renderMode(id);
    await chrome.storage.local.set({ ...values, timingPreset: id });
    say(`${presetName(id)} timing applied.`);
  };
});

// Custom keeps the current values and opens every field for editing.
$(CUSTOM).onclick = async () => {
  renderMode(CUSTOM);
  await chrome.storage.local.set({ timingPreset: CUSTOM });
  $('responseGapMs').focus();
  say('Custom timing: edit any value below.');
};

// ---- Collapsible timing section + active preset ----
const OPEN_KEY = 'wab.timingOpen';

function presetName(id) {
  return (id || CUSTOM).replace('preset', '');
}

/** The preset whose values all match the inputs, or null for hand-edited ("Custom") values. */
function currentPreset() {
  return Object.keys(PRESETS).find((id) =>
    Object.entries(PRESETS[id]).every(([k, v]) => Number($(k).value) === v)) || null;
}

/** Highlight the selected mode; the individual fields are only shown in Custom. */
function renderMode(mode) {
  MODES.forEach((id) => {
    $(id).classList.toggle('active', id === mode);
    $(id).setAttribute('aria-checked', String(id === mode));
  });
  const custom = mode === CUSTOM;
  $('customFields').hidden = !custom;
  const badge = $('timingBadge');
  badge.textContent = presetName(mode);
  badge.classList.toggle('custom', custom);
  const p = PRESETS[mode];
  $('presetHint').innerHTML = custom
    ? 'Set each value yourself. Changes save when you leave a field.'
    : `Response gap <b>${p.responseGapMs} ms</b>, send delay ${p.minSendDelayMs}–${p.maxSendDelayMs} ms, poll ${p.pollMs} ms. Pick <b>Custom</b> to change values.`;
}

function setTimingOpen(open) {
  $('timingToggle').setAttribute('aria-expanded', String(open));
  $('timingDetails').hidden = !open;
  try { localStorage.setItem(OPEN_KEY, open ? '1' : '0'); } catch (_) { /* storage blocked */ }
}

$('timingToggle').onclick = () => setTimingOpen($('timingDetails').hidden);
try { if (localStorage.getItem(OPEN_KEY) === '1') setTimingOpen(true); } catch (_) { /* storage blocked */ }

async function contentAlive() {
  if (!tab || tab.id == null) return false;
  try {
    const r = await chrome.tabs.sendMessage(tab.id, { type: 'ping' });
    return !!(r && r.ok);
  } catch (_) {
    return false;
  }
}

$('useTab').onclick = async () => {
  if (!(await contentAlive())) return say('Bridge is not active on this page. Click "Enable on this site" first.');
  showStatus(await chrome.runtime.sendMessage({ type: 'set_active', tabId: tab.id }));
  say('This tab will receive text from the editor.');
};

$('inject').onclick = async () => {
  if (await contentAlive()) {
    await chrome.runtime.sendMessage({ type: 'set_active', tabId: tab.id });
    return say('Already active on this page.');
  }
  const r = await chrome.runtime.sendMessage({ type: 'inject', tabId: tab.id });
  say(r && r.ok ? 'Enabled on this tab (until reload). Uses generic detection.' : `Could not enable: ${r && r.error}`);
  showStatus(await chrome.runtime.sendMessage({ type: 'get_status' }));
};

async function insertPrompt(submit) {
  if (!(await contentAlive())) return say('Bridge is not active on this page. Click "Enable on this site" first.');
  const r = await chrome.tabs.sendMessage(tab.id, { type: 'insert_prompt', submit });
  say(r && r.ok ? (submit ? 'Protocol prompt sent.' : 'Protocol prompt inserted.') : `Failed: ${r && r.error}`);
}
$('prompt').onclick = () => insertPrompt(false);
$('promptSend').onclick = () => insertPrompt(true);

chrome.runtime.onMessage.addListener((m) => {
  if (m.type === 'popup_status') showStatus(m);
});

load();