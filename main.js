const { app, BrowserWindow, ipcMain, Tray, Menu, globalShortcut, screen, nativeImage, dialog, net, session } = require('electron');
const path = require('path');
const fs = require('fs');
const Store = require('electron-store');
const io = require('socket.io-client');
const os = require('os');
const WebSocket = require('ws');
const { createKickChat, REQUIRED_ORIGIN: KICK_ORIGIN } = require('./kick-chat');

// Only one overlay at a time: a second copy would open a second window and a
// second Streamlabs connection, and its global shortcuts would silently fail
// to register (the first copy already owns them). The second launch just
// hands over to the running one (see the 'second-instance' handler below) and
// exits.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();

const store = new Store({
  defaults: {
    kickChannel: '',
    kickChatroomId: '',
    streamlabsToken: '',
    showTwitchChat: false,
    twitchChannel: '',
    kickForcePlatformColor: false,
    twitchForcePlatformColor: false,
    maxBadges: 3,
    animateEmotes: true,
    riseAnimation: false,
    chatBatchMs: 150,
    fontSize: 16,
    bgOpacity: 0.45,
    dragBarOpacity: 0.35,
    showChat: true,
    showFollows: true,
    showSubs: true,
    showGiftedSubs: true,
    showTips: true,
    showBits: true,
    showRaids: true,
    showViewerCount: true,
    showKickTimer: true,
    showTwitchTimer: true,
    showNanodrops: true,
    nanodropsFaucetId: 'a4552cef',
    nanodropsFaucetId2: '',
    showOfflineFaucets: false,
    nanodropsSharedFaucet: false,
    showRateUsd: true,
    showRateXno: false,
    keepOnTop: true,
    useIntegratedGpu: true,
    softwareRendering: false,
    dropDecimals: 4,
    xnoDecimals: 2,
    obsEnabled: false,
    obsWsHost: '127.0.0.1',
    obsWsPort: 4455,
    obsWsPassword: '',
    obsMicSource: 'Mic/Aux',
    obsDesktopSource: 'Desktop Audio',
    obsWebcamSource: 'Webcam',
    lockShortcut: 'Control+Shift+L',
    clearChatShortcut: 'F21',
    bookmarkShortcut: 'F22',
    toggleVisibilityShortcut: 'F23',
    resizeModeShortcut: 'F24',
    nanoSymbolShortcut: '', // blank = unbound; types the Nano symbol
    enDashShortcut: '',     // blank = unbound; types an en dash
    bookmarksFolder: null,
    clearChatGraceMs: 3000,
    windowBounds: { x: undefined, y: undefined, width: 480, height: 640 },
    clickThrough: false,
    resizeMode: false,
    resizeSpeedMin: 40,  // px/s at the start of a key hold
    resizeSpeedMax: 320, // px/s after holding for a moment
    resizeKeys: {
      moveUp: 'W', moveLeft: 'A', moveDown: 'S', moveRight: 'D',
      sizeUp: 'Down', sizeLeft: 'Left', sizeDown: 'Up', sizeRight: 'Right'
    }
  }
});

// Which custom badge images exist in assets/badges (names without .png).
// The renderer only asks for a badge image that's in this list - requesting
// files that aren't there fails once per badge on every chat message, which
// is thousands of doomed file loads and console errors in a busy chat.
function listCustomBadges() {
  try {
    return fs.readdirSync(path.join(__dirname, 'assets', 'badges'))
      .filter((f) => f.toLowerCase().endsWith('.png'))
      .map((f) => f.slice(0, -4));
  } catch (_) {
    return [];
  }
}
const customBadges = listCustomBadges();

// Setting from the removed low-impact (CPU rendering) mode; nothing reads it now.
store.delete('lowImpactMode');

// ---- Integrated graphics (Windows "Power saving" GPU preference) ----
// Windows lets each app be pinned to the power-saving GPU (on a desktop CPU
// with built-in graphics, that's the integrated one) in Settings > System >
// Display > Graphics. This does the same thing for the overlay's own exe, so
// its drawing stays off the main GPU the game is using. Windows reads the
// preference when a process starts, so a change only takes effect on the next
// launch; if startup has to change it, the overlay restarts itself once.
const { execFileSync } = require('child_process');
const GPU_PREF_KEY = 'HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences';

function readGpuPrefValue() {
  try {
    const out = execFileSync('reg', ['query', GPU_PREF_KEY, '/v', process.execPath], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = out.match(/REG_SZ\s+(.*)\r?$/m);
    return m ? m[1].trim() : '';
  } catch (_) {
    return ''; // no entry yet
  }
}

// Sets (enabled) or clears (disabled) GpuPreference=1 for this exe, leaving any
// other flags Windows keeps in the same value (e.g. windowed-game optimisation)
// alone. Returns true when the registry actually changed.
function applyIntegratedGpuPreference(enabled) {
  if (process.platform !== 'win32' || !app.isPackaged) return false;
  const current = readGpuPrefValue();
  const parts = current.split(';').map((x) => x.trim()).filter(Boolean);
  const others = parts.filter((x) => !/^GpuPreference=/i.test(x));
  const hadPower = parts.some((x) => /^GpuPreference=1$/i.test(x));
  if (enabled === hadPower) return false;
  const next = enabled ? ['GpuPreference=1', ...others] : others;
  try {
    if (next.length) {
      execFileSync('reg', ['add', GPU_PREF_KEY, '/v', process.execPath, '/t', 'REG_SZ', '/d', `${next.join(';')};`, '/f'], { windowsHide: true, stdio: 'ignore' });
    } else {
      execFileSync('reg', ['delete', GPU_PREF_KEY, '/v', process.execPath, '/f'], { windowsHide: true, stdio: 'ignore' });
    }
    return true;
  } catch (_) {
    return false;
  }
}

// At launch only the "on" side is enforced, so someone who set the Windows
// preference by hand isn't overridden while the option is off. Turning it off in
// Settings clears it (see 'set-settings').
if (gotSingleInstanceLock && store.get('useIntegratedGpu') && applyIntegratedGpuPreference(true)) {
  app.releaseSingleInstanceLock();
  app.relaunch();
  app.exit(0);
}

// Software rendering: run Chromium without its GPU process, so the overlay's
// drawing never competes with the game for the graphics card. Text/stat panels
// are cheap on the CPU. Chromium reads this switch at startup, so changing the
// setting restarts the overlay (see 'set-settings').
const softwareRenderingAtLaunch = !!store.get('softwareRendering');
if (softwareRenderingAtLaunch) app.commandLine.appendSwitch('disable-gpu');

// Chromium builds (and keeps updating) an accessibility tree whenever any
// Windows tool says it's listening, and every new chat line then costs extra
// work. A game overlay doesn't need screen-reader support, so switch it off.
app.commandLine.appendSwitch('disable-renderer-accessibility');

// Chromium pauses rendering and timers for a window Windows reports as covered
// by another window (a fullscreen or borderless game, say) and for a process it
// judges to be in the background. For an overlay that has to react to key binds
// while a game is in front, that looks like the binds "stop working" until the
// window is clicked. Switch both behaviours off.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

// Run the overlay at below-normal CPU priority so the game always wins when
// the two compete. Windows child processes inherit this from the parent, and
// it's re-applied to every Electron process once the window is up (the GPU and
// renderer processes) in case any were started before it took effect.
function lowerOverlayPriority() {
  const low = os.constants.priority.PRIORITY_BELOW_NORMAL;
  const pids = new Set([process.pid]);
  try { app.getAppMetrics().forEach((m) => pids.add(m.pid)); } catch (_) { /* before ready */ }
  pids.forEach((pid) => {
    try { os.setPriority(pid, low); } catch (_) { /* process gone / not permitted */ }
  });
}
lowerOverlayPriority();

let mainWindow = null;
let tray = null;
let locked = false; // click-through state
let streamlabsSocket = null;
let currentLockAccelerator = null; // whatever's actually registered right now
let currentClearChatAccelerator = null; // whatever's actually registered right now
let currentBookmarkAccelerator = null; // whatever's actually registered right now
let currentToggleVisibilityAccelerator = null; // whatever's actually registered right now
let currentResizeModeAccelerator = null; // whatever's actually registered right now

// A bookmark "session" spans from the moment any platform goes live to the
// moment none are - Kick and Twitch share one file rather than getting one
// each. The file itself is created lazily, on the first bookmark actually
// written during the session, so a session with zero bookmarks never leaves
// an empty file behind (nothing to clean up afterwards).
let bookmarkSessionActive = false;
let bookmarkSessionStamp = null; // Date the current session started, for the filename
let bookmarkSessionFile = null; // path, once created

// A few messages are sent once and never repeated (Streamlabs' "Connected" /
// "No token set", the first nanodrops poll). Main starts them the moment the
// window is created, which is usually *before* the page has loaded and
// registered its listeners – so they were silently lost, leaving the startup
// "loading" indicator stuck and the status lines on "Not connected". The
// latest of each is remembered and replayed when the renderer says it's ready.
const REPLAYABLE_CHANNELS = ['nanodrops-data', 'nanodrops-status', 'streamlabs-status'];
const lastSent = {};

function sendToRenderer(channel, payload) {
  if (REPLAYABLE_CHANNELS.includes(channel)) lastSent[channel] = payload;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

// ---- Kick chat ----
// Kick moved chat off Pusher onto its own server, which only accepts requests
// carrying an Origin of https://kick.com. A web page can't set that header, so
// the connection lives here in the main process and hands events to the page.
// (Uses Chromium's network stack via net.request, same as a browser would.)
function kickHttpPost(url, body) {
  return new Promise((resolve, reject) => {
    const req = net.request({ method: 'POST', url });
    req.setHeader('Content-Type', 'application/json');
    req.setHeader('Accept', 'application/json');
    req.setHeader('Origin', KICK_ORIGIN);
    req.setHeader('Referer', `${KICK_ORIGIN}/`);
    const timer = setTimeout(() => { try { req.abort(); } catch (_) { /* noop */ } reject(new Error('timed out')); }, 10000);
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }); });
      res.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.write(JSON.stringify(body));
    req.end();
  });
}

const kickChatOptions = {
  httpPost: kickHttpPost,
  WebSocketImpl: WebSocket,
  userAgent: null, // set to the app's own browser user agent once it's ready (see whenReady)
  onEvent: (evt) => sendToRenderer('kick-chat-event', evt),
  onStatus: (text, cls) => sendToRenderer('kick-chat-status', { text, cls }),
  log: (...args) => console.log('[kick-chat]', ...args)
};
const kickChat = createKickChat(kickChatOptions);

function connectStreamlabs() {
  if (streamlabsSocket) {
    streamlabsSocket.close();
    streamlabsSocket = null;
  }
  const token = store.get('streamlabsToken');
  if (!token) {
    sendToRenderer('streamlabs-status', { connected: false, message: 'No token set' });
    return;
  }
  sendToRenderer('streamlabs-status', { connected: false, message: 'Connecting…' });

  streamlabsSocket = io(`https://sockets.streamlabs.com?token=${encodeURIComponent(token)}`, {
    transports: ['websocket'],
    reconnection: true,
    reconnectionDelay: 3000
  });

  streamlabsSocket.on('connect', () => {
    sendToRenderer('streamlabs-status', { connected: true, message: 'Connected' });
  });

  streamlabsSocket.on('disconnect', () => {
    sendToRenderer('streamlabs-status', { connected: false, message: 'Disconnected, retrying…' });
  });

  streamlabsSocket.on('connect_error', (err) => {
    sendToRenderer('streamlabs-status', { connected: false, message: `Connect error: ${err.message}` });
  });

  streamlabsSocket.on('event', (eventData) => {
    // Raw payload is forwarded as-is; renderer decides how to display it and
    // logs unrecognized shapes to the devtools console so platform-specific
    // fields (e.g. how a Kicks tip differs from a PayPal tip) can be checked
    // against what actually arrives, since Streamlabs doesn't fully document
    // per-platform payload differences.
    sendToRenderer('streamlabs-event', eventData);
  });
}

// ---------------------------------------------------------------------------
// NanoDrops – public, unauthenticated JSON endpoints, so this is fetched from
// the main process (not the renderer) to sidestep any browser CORS policy
// entirely rather than relying on the site sending permissive headers.
// ---------------------------------------------------------------------------

let nanodropsTimer = null;

// Every request gets a deadline: polls never overlap (see pollNanodrops), so a
// request that hung forever would otherwise wedge polling for good.
const NANODROPS_FETCH_TIMEOUT_MS = 8000;

// How many polls in a row a source (a faucet, or the network stats) may fail
// before its numbers are treated as gone. Until then its last good values keep
// showing, so a single dropped request doesn't blank the stat chips. Polls are
// 5s apart, so this is roughly 15 seconds.
const NANODROPS_MAX_STALE_POLLS = 3;

async function fetchNanodropsJson(url, label) {
  const res = await fetch(url, { signal: AbortSignal.timeout(NANODROPS_FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${label} HTTP ${res.status}`);
  return res.json();
}

function fetchFaucet(faucetId) {
  return fetchNanodropsJson(`https://nanodrops.org/api/faucets/${encodeURIComponent(faucetId)}`, 'faucet endpoint');
}

function fetchNanodropsStats() {
  return fetchNanodropsJson('https://nanodrops.org/api/stats', 'stats endpoint');
}

// Just the network-wide numbers the renderer shows from /api/stats.
function extractStats(stats) {
  const hourlyRateXno = Number(stats?.hourlyRate?.xno ?? 0);
  const usdPerXno = Number(stats?.usdPerXno ?? 0);
  return {
    hourlyRateUsd: usdPerXno ? hourlyRateXno * usdPerXno : null,
    hourlyRateXno: stats?.hourlyRate?.xno != null ? hourlyRateXno : null,
    activeUsers: stats?.activeUsers ?? null,
    activeNanoXno: stats?.activeNano?.xno ?? null
  };
}

// Each request is tracked on its own – a faucet ID typo, or the stats endpoint
// having a bad moment, only affects *that* source rather than failing the
// whole poll (they used to share one Promise.all, so any one failure blanked
// everything, including a perfectly healthy first faucet).
//   key      `faucet:<id>` or `stats`
//   data     last good result (null if never fetched, or failing for too long)
//   fresh    true only if this very poll fetched it successfully
//   failures consecutive failed polls, error = the latest failure's message
const nanodropsSources = new Map();

// Token for the poll currently running, if any. Polls never overlap: a slow
// response could otherwise land *after* a newer one and make the faucet
// balance appear to jump backwards then forwards, firing a false JUICED alert.
let nanodropsActivePoll = null;

function recordNanodropsResult(key, result, transform) {
  const src = nanodropsSources.get(key) || { data: null, fresh: false, failures: 0, error: null };
  let outcome = result;
  if (outcome.status === 'fulfilled') {
    try {
      src.data = transform(outcome.value);
    } catch (err) {
      outcome = { status: 'rejected', reason: err }; // a response we couldn't make sense of counts as a failure
    }
  }
  if (outcome.status === 'fulfilled') {
    src.fresh = true;
    src.failures = 0;
    src.error = null;
  } else {
    src.fresh = false;
    src.failures += 1;
    src.error = (outcome.reason && outcome.reason.message) || String(outcome.reason);
    if (src.failures >= NANODROPS_MAX_STALE_POLLS) src.data = null;
  }
  nanodropsSources.set(key, src);
  return src;
}

// Which platforms are currently live, reported by the renderer (see
// notifyFaucetLiveState). Only used to pick the faucet ID in shared mode.
let faucetLivePlatforms = { kick: false, twitch: false };

// Faucet IDs that should currently be polled (none while the feature is off).
function activeNanodropsFaucetIds() {
  if (!store.get('showNanodrops')) return [];
  const twitchId = store.get('nanodropsFaucetId');
  const kickId = store.get('nanodropsFaucetId2');
  // Shared faucet: one combined faucet, tracked once, so only ONE ID is ever
  // polled. While only Kick is live it's the Kick Faucet ID; otherwise (Twitch
  // live, both live, or neither live) it's the Twitch Faucet ID. If the
  // preferred box is empty the other one is used.
  if (store.get('nanodropsSharedFaucet')) {
    const kickOnly = faucetLivePlatforms.kick && !faucetLivePlatforms.twitch;
    const pick = kickOnly ? (kickId || twitchId) : (twitchId || kickId);
    return pick ? [pick] : [];
  }
  return [twitchId, kickId].filter(Boolean);
}

// Called when the nanodrops settings change (or the shared faucet's ID
// switches with the live platform). Forgets everything tracked for a faucet
// that's no longer active so that if it comes back it starts from a clean
// baseline. Left in place, the stale balance from before made the first poll
// after re-enabling look like a big unnamed deposit – a false JUICED alert.
// Also abandons any poll still in flight, since it was fetched under the old
// settings.
function pruneNanodropsState() {
  const active = new Set(activeNanodropsFaucetIds());
  const enabled = !!store.get('showNanodrops');
  Object.keys(prevFaucetState).forEach((id) => {
    if (!active.has(id)) delete prevFaucetState[id];
  });
  Array.from(nanodropsSources.keys()).forEach((key) => {
    const keep = key === 'stats' ? enabled : active.has(key.slice('faucet:'.length));
    if (!keep) nanodropsSources.delete(key);
  });
  if (!enabled) {
    delete lastSent['nanodrops-data'];
    delete lastSent['nanodrops-status'];
  }
  nanodropsActivePoll = null;
}

// Trims one faucet's response down to just what the renderer needs, and
// namespaces message/drop ids by faucet so two faucets' ids can never
// collide once merged together.
function extractFaucetData(faucet, faucetId) {
  return {
    watchers: faucet?.faucet?.watchers ?? null,
    balanceXno: faucet?.faucet?.balance?.xno ?? null,
    // `null` here means the API didn't report a status (older/partial
    // response) – treated as "online" downstream so that case doesn't
    // silently hide a balance that's otherwise fine to show.
    online: faucet?.faucet?.online ?? faucet?.online ?? null,
    messages: Array.isArray(faucet?.messages)
      ? faucet.messages.map((m) => ({ id: `${faucetId}:${m.id}`, faucetId, name: m.name, text: m.text, amount: m.amount, kind: m.kind ?? null }))
      : [],
    drops: Array.isArray(faucet?.drops)
      ? faucet.drops.map((d) => ({
          id: `${faucetId}:${d.id}`,
          faucetId,
          at: d.at,
          viewerName: d.viewerName,
          streamer: d.streamer,
          amountXno: d.amount && d.amount.xno != null ? Number(d.amount.xno) : null
        }))
      : []
  };
}

// Tracks each faucet's balance and message ids poll-to-poll, purely to spot
// balance increases that don't come with a message attached (someone
// deposited without leaving a name/note) – see computeAnonymousDeposit.
let prevFaucetState = {};

// Below this, a candidate "anonymous deposit" reading is treated as noise
// rather than a real one, mainly to absorb tiny floating-point residue
// between the balance total and the sum of named message amounts.
const ANONYMOUS_DEPOSIT_NOISE_FLOOR_XNO = 0.0001;

function computeAnonymousDeposit(faucetId, data) {
  if (!data) return null;
  const prev = prevFaucetState[faucetId];
  const currentBalance = data.balanceXno != null ? Number(data.balanceXno) : null;
  // Accumulated across polls (not just replaced with the latest snapshot),
  // so a message that briefly drops out of the faucet's "recent" window and
  // later reappears in it is never mistaken for a fresh one and wrongly
  // netted a second time.
  const knownMessageIds = prev ? new Set(prev.messageIds) : new Set();

  let anonymousXno = 0;
  let debugInfo = null;
  if (prev && prev.balanceXno != null && currentBalance != null) {
    const rawDelta = currentBalance - prev.balanceXno;
    // Deliberately NOT correcting for drops paid out in the same window
    // (an earlier version tried adding those back in, reasoning that a
    // drop landing alongside a deposit shrinks the reported delta). That
    // assumed the drops list and the balance figure are captured in sync
    // within a single API response, but they evidently aren't – the
    // balance doesn't (yet) reflect a drop by the time it's already in the
    // drops list, so "adding it back" fabricated a phantom deposit
    // tracking (a fraction of) every drop's amount, firing constantly.
    // Only messages that are new since the last poll and represent a
    // faucet contribution (not a direct viewer tip, which bypasses the
    // pool) plausibly account for part of a balance increase; whatever the
    // raw delta isn't explained by those must be an unnamed deposit – if it
    // clears the noise floor above. A real deposit landing in the exact
    // same ~5s window as viewer drops can still undershoot slightly as a
    // result, but that's a smaller, occasional error – not an alert firing
    // on essentially every drop.
    const newNamed = data.messages.filter((m) => !knownMessageIds.has(m.id) && m.kind !== 'tip');
    const newNamedXno = newNamed.reduce((sum, m) => sum + (m.amount && m.amount.xno != null ? Number(m.amount.xno) : 0), 0);
    const candidateXno = rawDelta - newNamedXno;
    if (candidateXno > ANONYMOUS_DEPOSIT_NOISE_FLOOR_XNO) {
      anonymousXno = candidateXno;
      debugInfo = {
        rawDelta,
        newNamedXno,
        candidateXno,
        netted: newNamed.map((m) => ({ id: m.id, kind: m.kind, xno: m.amount?.xno }))
      };
    }
  }

  data.messages.forEach((m) => knownMessageIds.add(m.id));
  // Cap like the renderer's own dedup sets do, so this can't grow forever.
  const trimmedMessageIds = knownMessageIds.size > 1000
    ? new Set(Array.from(knownMessageIds).slice(-500))
    : knownMessageIds;
  prevFaucetState[faucetId] = { balanceXno: currentBalance, messageIds: trimmedMessageIds };

  // No previous balance to diff against yet (first poll for this faucet) –
  // skip rather than treat the faucet's whole existing balance as a fresh
  // deposit. anonymousXno is otherwise already either 0 or above the noise
  // floor from the check above.
  if (!prev || anonymousXno <= 0) return null;

  // Also skip anything that would render as all zeros at the user's chosen
  // decimal precision (Settings → nanodrops → "Balance & JUICED alert
  // decimal places") – there's no point announcing a JUICED alert for an
  // amount the alert itself can't actually display, and the noise floor
  // above is intentionally smaller than that so it doesn't get in the way
  // of tightening the decimal setting for a more precise faucet. Mirrors the
  // renderer's round-up-to-display-precision behavior for this figure (see
  // fmtXnoRoundedUp) – including only letting the single digit right after
  // the display precision decide the rounding, so floating-point noise
  // further out (this balance-delta math can produce something like
  // 0.5500000000000003 for what is really just 0.55) can't itself push an
  // otherwise-zero amount into being announced.
  const storedDecimals = store.get('xnoDecimals');
  const displayDecimals = Math.max(0, Math.min(8, storedDecimals != null ? Number(storedDecimals) : 2));
  const extended = anonymousXno.toFixed(displayDecimals + 1);
  const truncated = Number(extended.slice(0, -1) || '0');
  const lastDigit = extended[extended.length - 1];
  const roundedUpForDisplay = lastDigit === '0' ? truncated : Number((truncated + 1 / 10 ** displayDecimals).toFixed(displayDecimals));
  if (roundedUpForDisplay <= 0) return null;

  return {
    id: `${faucetId}:anon:${Date.now()}`,
    faucetId,
    name: null,
    text: null,
    amount: { xno: anonymousXno },
    kind: 'faucet-deposit',
    // Not shown in the alert – just so the renderer can log the underlying
    // balance-delta math to the DevTools console for troubleshooting.
    debug: debugInfo
  };
}

async function pollNanodrops({ force = false } = {}) {
  if (!store.get('showNanodrops')) return;
  const faucetIds = activeNanodropsFaucetIds();
  if (faucetIds.length === 0) {
    sendToRenderer('nanodrops-status', { ok: false, message: 'No faucet ID set' });
    return;
  }
  // The previous poll is still running (slow network) – skip this tick rather
  // than let two overlap. `force` (used when settings change) starts a new
  // poll regardless and abandons the old one.
  if (nanodropsActivePoll && !force) return;
  const token = {};
  nanodropsActivePoll = token;

  try {
    const results = await Promise.allSettled([
      ...faucetIds.map((id) => fetchFaucet(id)),
      fetchNanodropsStats()
    ]);
    // Settings changed while this was in flight: what came back is for the old
    // configuration, so drop it on the floor.
    if (nanodropsActivePoll !== token) return;

    const faucets = faucetIds.map((id, i) => ({
      id,
      src: recordNanodropsResult(`faucet:${id}`, results[i], (v) => extractFaucetData(v, id))
    }));
    const statsSrc = recordNanodropsResult('stats', results[faucetIds.length], extractStats);
    const stats = statsSrc.data;

    // Only faucets fetched *this* poll contribute messages, drops and
    // anonymous-deposit checks. A faucet that failed this time is still shown
    // via its last good stats below, but its history isn't re-fed to the
    // balance-delta logic.
    const fresh = faucets.filter(({ src }) => src.fresh);
    const anonDeposits = fresh.map(({ id, src }) => computeAnonymousDeposit(id, src.data)).filter(Boolean);

    // Everything below works off whatever data each faucet currently has: this
    // poll's, or (for up to NANODROPS_MAX_STALE_POLLS failures) its last good.
    const faucetData = faucets.map(({ src }) => src.data).filter(Boolean);

    // Faucet balance: only faucets whose stream is currently online count.
    // If a faucet is offline, its balance is left out entirely – if the
    // other one is online, only that one's balance shows; if both are
    // offline, no balance is shown. If both are online, show whichever
    // balance is bigger rather than combining them. A faucet with no
    // `online` status reported (null) is treated as online, so this
    // doesn't hide balances for setups where that field isn't present.
    const onlineFaucets = faucetData.filter((d) => d.online !== false);
    const balanceValues = onlineFaucets.map((d) => d.balanceXno).filter((v) => v != null);
    const faucetBalanceXno = balanceValues.length ? Math.max(...balanceValues.map(Number)) : null;

    const failing = [
      ...faucets.map(({ src }, i) => ({ label: faucetIds.length > 1 ? `faucet ${i + 1}` : 'faucet', src })),
      { label: 'stats', src: statsSrc }
    ].filter(({ src }) => src.failures > 0);

    // Nothing usable at all (every source down for too long) – this is the
    // only case that blanks the stats line.
    if (faucetData.length === 0 && !stats) {
      sendToRenderer('nanodrops-status', {
        ok: false,
        message: failing.length ? failing[0].src.error : 'No data'
      });
      return;
    }

    sendToRenderer('nanodrops-data', {
      faucetBalanceXno,
      // Every faucet's own balance/online status, so the overlay can show one
      // chip per platform instead of just the larger of the two.
      faucets: faucets
        .filter(({ src }) => src.data)
        .map(({ id, src }) => ({ id, balanceXno: src.data.balanceXno, online: src.data.online, watchers: src.data.watchers })),
      hourlyRateUsd: stats ? stats.hourlyRateUsd : null,
      hourlyRateXno: stats ? stats.hourlyRateXno : null,
      networkActiveUsers: stats ? stats.activeUsers : null,
      networkActiveNanoXno: stats ? stats.activeNanoXno : null,
      // Which faucets this payload carries fresh history for – including ones
      // whose history happens to be empty. The renderer uses this to know
      // when it has seen a faucet's baseline (see handleNanodropsData).
      freshFaucetIds: fresh.map(({ id }) => id),
      // Every faucet ID being polled right now (shared mode swaps it with the
      // live platform), so the renderer can forget baselines of the others.
      polledFaucetIds: faucetIds,
      // TTS/faucet messages (viewers leaving a note with their drop), any
      // synthetic anonymous-deposit entries, and the raw per-drop log,
      // merged from both faucets and sorted oldest-first.
      messages: [...fresh.flatMap(({ src }) => src.data.messages), ...anonDeposits],
      drops: fresh.flatMap(({ src }) => src.data.drops).sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    });

    if (failing.length) {
      // Still showing data (fresh or held over), but something's wrong – say
      // what, so a mistyped faucet ID is discoverable rather than silent.
      sendToRenderer('nanodrops-status', {
        ok: true,
        warn: true,
        message: `Connected – ${failing.map(({ label, src }) => `${label}: ${src.error}`).join('; ')}`
      });
    } else {
      sendToRenderer('nanodrops-status', {
        ok: true,
        message: faucetIds.length > 1 ? 'Connected (2 faucets)' : 'Connected'
      });
    }
  } catch (err) {
    sendToRenderer('nanodrops-status', { ok: false, message: err.message });
  } finally {
    if (nanodropsActivePoll === token) nanodropsActivePoll = null;
  }
}

function startNanodropsPolling() {
  clearInterval(nanodropsTimer);
  pollNanodrops({ force: true });
  nanodropsTimer = setInterval(() => pollNanodrops(), 5000);
}

// ---------------------------------------------------------------------------
// Window position safety. The saved position was previously used as-is, so
// unplugging the monitor the overlay last lived on (or a resolution/layout
// change) left the frameless window opening entirely off-screen with no way
// to grab it.
// ---------------------------------------------------------------------------

const DRAG_STRIP_HEIGHT = 26; // matches #drag-strip in style.css
const MIN_VISIBLE_STRIP_WIDTH = 80;
const MIN_VISIBLE_STRIP_HEIGHT = 20;

// The window counts as reachable if enough of its top drag strip is showing on
// some connected display for the user to be able to grab it.
function isWindowReachable(b) {
  if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) return false;
  return screen.getAllDisplays().some((d) => {
    const w = Math.min(b.x + b.width, d.bounds.x + d.bounds.width) - Math.max(b.x, d.bounds.x);
    const h = Math.min(b.y + DRAG_STRIP_HEIGHT, d.bounds.y + d.bounds.height) - Math.max(b.y, d.bounds.y);
    return w >= MIN_VISIBLE_STRIP_WIDTH && h >= MIN_VISIBLE_STRIP_HEIGHT;
  });
}

// Same size (shrunk if it's bigger than the screen), centred on the primary display.
function recenterOnPrimary(b) {
  const wa = screen.getPrimaryDisplay().workArea;
  const width = Math.min(b.width, wa.width);
  const height = Math.min(b.height, wa.height);
  return {
    x: wa.x + Math.round((wa.width - width) / 2),
    y: wa.y + Math.round((wa.height - height) / 2),
    width,
    height
  };
}

// Startup: keep the saved position if it's still reachable, otherwise fall
// back to the primary display. A first run (no saved position yet) is left
// to Electron's default placement. Nothing is written back here, so if the
// saved monitor is just temporarily off/asleep, the saved spot survives until
// the user actually moves the window.
function fitBoundsToDisplays(saved) {
  const b = { ...saved };
  if (!Number.isFinite(b.width) || !Number.isFinite(b.height)) {
    b.width = 480;
    b.height = 640;
  }
  if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) return { width: b.width, height: b.height };
  return isWindowReachable(b) ? b : recenterOnPrimary(b);
}

function ensureWindowOnScreen() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const b = mainWindow.getBounds();
  if (!isWindowReachable(b)) mainWindow.setBounds(recenterOnPrimary(b));
}

function showAndFocusWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  ensureWindowOnScreen();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Bounds used to be written to disk on every single move/resize event (dozens
// per second while dragging). Now they're saved once the window has been still
// for a moment, and flushed straight away when it closes or the app quits.
const BOUNDS_SAVE_DELAY_MS = 500;
let boundsSaveTimer = null;

function flushWindowBounds() {
  if (boundsSaveTimer === null) return;
  clearTimeout(boundsSaveTimer);
  boundsSaveTimer = null;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  store.set('windowBounds', mainWindow.getBounds());
}

function scheduleWindowBoundsSave() {
  clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(flushWindowBounds, BOUNDS_SAVE_DELAY_MS);
}

// Some games (borderless windowed ones included) grab the topmost slot when
// they take focus, which puts them above the overlay. Re-asserting topmost
// puts the overlay back above them. This only restacks the window - it doesn't
// activate it, so it can't pull focus away from the game. It can't help with
// true exclusive fullscreen, where Windows doesn't composite other windows.
let keepOnTopTimer = null;
const KEEP_ON_TOP_INTERVAL_MS = 3000;

// Is any other visible window stacked above the overlay? Walks up the Z-order
// (GW_HWNDPREV) from the overlay; cheap, and doesn't touch the stacking itself.
function somethingVisibleAboveOverlay() {
  const buf = mainWindow.getNativeWindowHandle();
  const hwnd = Number(buf.length >= 8 ? buf.readBigUInt64LE(0) : buf.readUInt32LE(0));
  let w = winGetWindow(hwnd, 3 /* GW_HWNDPREV */);
  for (let i = 0; w && i < 200; i++) {
    if (winIsWindowVisible(w)) return true;
    w = winGetWindow(w, 3);
  }
  return false;
}

// The old version dropped and re-applied always-on-top every 3 seconds. Each
// of those is two Z-order changes the desktop compositor has to process, which
// can knock a borderless game out of its low-latency presentation path and show
// up as a small hitch every few seconds. Now the overlay is only restacked when
// something visible has actually ended up above it, and then with a single
// SetWindowPos call (topmost, no move/resize/activate).
function assertOnTop() {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
  if (winGetWindow && winIsWindowVisible && winSetWindowPos) {
    try {
      if (!somethingVisibleAboveOverlay()) return;
      const buf = mainWindow.getNativeWindowHandle();
      const hwnd = Number(buf.length >= 8 ? buf.readBigUInt64LE(0) : buf.readUInt32LE(0));
      // HWND_TOPMOST = -1; SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE = 0x13
      winSetWindowPos(hwnd, -1, 0, 0, 0, 0, 0x13);
      return;
    } catch (_) { /* fall through to the old method */ }
  }
  mainWindow.setAlwaysOnTop(false);
  mainWindow.setAlwaysOnTop(true, 'screen-saver');
}

function applyKeepOnTop(enabled) {
  clearInterval(keepOnTopTimer);
  keepOnTopTimer = null;
  if (enabled) keepOnTopTimer = setInterval(assertOnTop, KEEP_ON_TOP_INTERVAL_MS);
}

function createWindow() {
  const bounds = fitBoundsToDisplays(store.get('windowBounds'));

  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 260,
    minHeight: 200,
    frame: false,
    transparent: true,
    hasShadow: false,
    alwaysOnTop: true,
    resizable: true,
    // A tool window (WS_EX_TOOLWINDOW on Windows) is left out of Alt-Tab, and
    // skipTaskbar drops the taskbar button too. The tray icon (Show / Focus,
    // Settings, Quit) is how to reach the overlay instead.
    type: 'toolbar',
    skipTaskbar: true,
    backgroundColor: '#00000000',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // The overlay can be hidden with a shortcut but has to keep running:
      // chat, alerts, timers and reconnects must not be throttled (or paused)
      // just because the window isn't on screen.
      backgroundThrottling: false
    }
  });

  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  applyKeepOnTop(store.get('keepOnTop'));
  mainWindow.webContents.once('did-finish-load', () => {
    lowerOverlayPriority();
    setTimeout(lowerOverlayPriority, 5000);
  });
  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));

  mainWindow.on('focus', () => sendToRenderer('window-focus-changed', true));
  mainWindow.on('blur', () => sendToRenderer('window-focus-changed', false));
  mainWindow.webContents.on('did-finish-load', () => {
    sendToRenderer('window-focus-changed', mainWindow.isFocused());
  });

  mainWindow.on('resize', scheduleWindowBoundsSave);
  mainWindow.on('move', scheduleWindowBoundsSave);
  mainWindow.on('close', flushWindowBounds);

  // Ctrl+Shift+I toggles DevTools – there's no menu bar (frameless window) to
  // reveal it from otherwise, and it's handy for checking console.debug
  // output. Handled here, per window, so it only fires while the overlay
  // itself has keyboard focus and never touches other apps. (While the overlay
  // is locked/click-through it can't take focus – use the tray icon's
  // "Developer Tools" entry then.) preventDefault also stops Electron's
  // default menu accelerator from toggling it a second time.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (
      input.type === 'keyDown' && input.control && input.shift && !input.alt && !input.meta &&
      String(input.key).toLowerCase() === 'i'
    ) {
      event.preventDefault();
      mainWindow.webContents.toggleDevTools();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ---- Key-state backup for the binds ----
// RegisterHotKey (what globalShortcut uses) only works while Windows delivers
// the press to us as a hotkey. Some games and tools in the foreground stop that
// from happening. So each bind is also checked by asking Windows directly
// whether the key is down (GetAsyncKeyState), about 60 times a second. That
// needs no keyboard hook and doesn't watch the mouse; it only looks at the keys
// that are bound. Both paths share one de-dupe, so a press that reaches both
// only fires once. If the call can't be set up, the binds behave as before.
let GetAsyncKeyState = null;
let winGetWindow = null;
let winIsWindowVisible = null;
let winSetWindowPos = null;
let winSendInput = null;
let INPUT_SIZE = 0;
if (process.platform === 'win32') {
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    GetAsyncKeyState = user32.func('int16_t __stdcall GetAsyncKeyState(int vKey)');
    try {
      // SendInput, used by the "type a symbol" binds below.
      const MOUSEINPUT = koffi.struct('MOUSEINPUT', {
        dx: 'int32', dy: 'int32', mouseData: 'uint32', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t'
      });
      const KEYBDINPUT = koffi.struct('KEYBDINPUT', {
        wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t'
      });
      const INPUT_UNION = koffi.union('INPUT_UNION', { mi: MOUSEINPUT, ki: KEYBDINPUT });
      const INPUT = koffi.struct('INPUT', { type: 'uint32', u: INPUT_UNION });
      INPUT_SIZE = koffi.sizeof(INPUT);
      winSendInput = user32.func('uint32 __stdcall SendInput(uint32 cInputs, INPUT *pInputs, int cbSize)');
    } catch (err) {
      winSendInput = null;
      console.warn('[shortcut] SendInput unavailable, symbol binds will do nothing:', err && err.message);
    }
    try {
      winGetWindow = user32.func('intptr_t __stdcall GetWindow(intptr_t hWnd, uint32_t uCmd)');
      winIsWindowVisible = user32.func('int __stdcall IsWindowVisible(intptr_t hWnd)');
      winSetWindowPos = user32.func('int __stdcall SetWindowPos(intptr_t hWnd, intptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint32_t uFlags)');
    } catch (_) {
      winGetWindow = winIsWindowVisible = winSetWindowPos = null; // falls back to the old restack
    }
  } catch (err) {
    console.warn('[shortcut] key-state backup unavailable, using RegisterHotKey only:', err && err.message);
  }
}
const pollBinds = new Map(); // accelerator -> { key, ctrl, alt, shift, meta, handler, wasDown }
const lastBindFire = new Map(); // accelerator -> timestamp of last fire
let pollTimer = null;

const VK_NAMED = {
  space: 0x20, esc: 0x1B, escape: 0x1B, return: 0x0D, enter: 0x0D, tab: 0x09, backspace: 0x08,
  delete: 0x2E, insert: 0x2D, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  up: 0x26, down: 0x28, left: 0x25, right: 0x27, capslock: 0x14, numlock: 0x90,
  scrolllock: 0x91, printscreen: 0x2C
};
const VK_PUNCT = {
  '`': 0xC0, '-': 0xBD, '=': 0xBB, '[': 0xDB, ']': 0xDD, '\\': 0xDC,
  ';': 0xBA, "'": 0xDE, ',': 0xBC, '.': 0xBE, '/': 0xBF
};

// Electron accelerator ("Control+Shift+L", "F22") -> Windows virtual-key code
// plus required modifiers, or null for keys this can't express (media keys and
// the like stay RegisterHotKey-only).
function parseAcceleratorToVk(accelerator) {
  const out = { key: null, ctrl: false, alt: false, shift: false, meta: false };
  let main = null;
  for (const raw of String(accelerator).split('+')) {
    const p = raw.toLowerCase();
    if (p === 'control' || p === 'ctrl' || p === 'commandorcontrol' || p === 'cmdorctrl') out.ctrl = true;
    else if (p === 'alt' || p === 'option') out.alt = true;
    else if (p === 'shift') out.shift = true;
    else if (p === 'super' || p === 'meta' || p === 'cmd' || p === 'command') out.meta = true;
    else if (main === null && raw !== '') main = raw;
    else return null;
  }
  if (main === null) return null;
  const lower = main.toLowerCase();
  let vk = null;
  if (VK_NAMED[lower] !== undefined) vk = VK_NAMED[lower];
  else if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(main)) vk = 0x70 + parseInt(main.slice(1), 10) - 1;
  else if (/^[a-z]$/i.test(main)) vk = main.toUpperCase().charCodeAt(0);
  else if (/^[0-9]$/.test(main)) vk = main.charCodeAt(0);
  else if (VK_PUNCT[main] !== undefined) vk = VK_PUNCT[main];
  if (vk === null) return null;
  out.key = vk;
  return out;
}

function keyIsDown(vk) {
  return (GetAsyncKeyState(vk) & 0x8000) !== 0;
}

function pollBindKeys() {
  for (const b of pollBinds.values()) {
    let state;
    try { state = GetAsyncKeyState(b.key); } catch (_) { continue; }
    const down = (state & 0x8000) !== 0;
    // Bit 0 = "pressed since the last check", which also catches a tap that
    // came and went between two checks (macro keys can be that quick).
    const tapped = (state & 1) !== 0 && !down;
    const pressed = (down && !b.wasDown) || tapped;
    b.wasDown = down;
    if (!pressed) continue;
    try {
      if (b.ctrl !== keyIsDown(0x11) || b.alt !== keyIsDown(0x12) || b.shift !== keyIsDown(0x10)) continue;
      if (b.meta !== (keyIsDown(0x5B) || keyIsDown(0x5C))) continue;
      b.handler();
    } catch (err) {
      console.warn('[shortcut] key-state handler failed:', err && err.message);
    }
  }
}

function addPollBind(accelerator, parsed, handler) {
  let wasDown = false;
  try { wasDown = keyIsDown(parsed.key); } catch (_) { /* first read also clears stale "pressed" history */ }
  pollBinds.set(accelerator, { ...parsed, handler, wasDown });
  if (!pollTimer) pollTimer = setInterval(pollBindKeys, 16);
}

function stopBindPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  pollBinds.clear();
}

// Wraps a bind's handler so one press can't fire twice (once from each path)
// and a held key doesn't repeat it.
function guardBind(accelerator, handler) {
  return () => {
    const now = Date.now();
    if (now - (lastBindFire.get(accelerator) || 0) < 250) return;
    lastBindFire.set(accelerator, now);
    handler();
  };
}

// Drops a bind from both paths.
function releaseShortcut(accelerator) {
  if (!accelerator) return;
  try { globalShortcut.unregister(accelerator); } catch (_) { /* not registered */ }
  pollBinds.delete(accelerator);
}


// globalShortcut.register() *throws* (rather than returning false) when handed
// an accelerator string Electron can't parse – e.g. a bare "+", or a key name
// it doesn't know. That used to propagate all the way back to the settings
// panel and leave the rebind button stuck on "Press a key combination…".
// This wraps it so the outcome is always one of:
//   { ok: true }                 – registered
//   { ok: false, invalid: false } – valid, but already taken by something else
//   { ok: false, invalid: true }  – not an accelerator Electron understands
function tryRegisterShortcut(accelerator, handler) {
  const guarded = guardBind(accelerator, handler);
  let registered = false;
  try {
    registered = !!globalShortcut.register(accelerator, guarded);
  } catch (err) {
    console.warn(`[shortcut] could not register "${accelerator}":`, err && err.message);
    return { ok: false, invalid: true };
  }
  // Even when Windows refused the registration (another app owns the key), the
  // key-state check can still serve the bind, so that counts as success.
  const parsed = GetAsyncKeyState ? parseAcceleratorToVk(accelerator) : null;
  if (parsed) addPollBind(accelerator, parsed, guarded);
  return { ok: registered || !!parsed, invalid: false };
}

// Tries to register `accelerator` for the lock/click-through toggle. On
// success, unregisters whatever was previously bound and adopts the new one.
// On failure (already in use by the OS/another app, or not a valid
// accelerator), leaves the existing binding untouched and reports why so the
// caller can say so.
function applyLockShortcut(accelerator) {
  if (currentLockAccelerator === accelerator) return { ok: true, invalid: false };
  const result = tryRegisterShortcut(accelerator, () => setClickThrough(!locked));
  if (!result.ok) return result;
  releaseShortcut(currentLockAccelerator);
  currentLockAccelerator = accelerator;
  return result;
}

// Tries to register `accelerator` for the clear-chat action. Same
// register-then-swap approach as applyLockShortcut above, and supports a
// bare single key (e.g. "F21") with no modifiers, not just combinations.
function applyClearChatShortcut(accelerator) {
  if (currentClearChatAccelerator === accelerator) return { ok: true, invalid: false };
  const result = tryRegisterShortcut(accelerator, () => sendToRenderer('clear-chat'));
  if (!result.ok) return result;
  releaseShortcut(currentClearChatAccelerator);
  currentClearChatAccelerator = accelerator;
  return result;
}

// Same register-then-swap approach again. The handler just tells the
// renderer a bookmark was requested - the renderer owns the live/elapsed-time
// state needed to build the label and chat line, and calls back via
// append-bookmark to actually write it.
function applyBookmarkShortcut(accelerator) {
  if (currentBookmarkAccelerator === accelerator) return { ok: true, invalid: false };
  const result = tryRegisterShortcut(accelerator, () => sendToRenderer('bookmark-requested'));
  if (!result.ok) return result;
  releaseShortcut(currentBookmarkAccelerator);
  currentBookmarkAccelerator = accelerator;
  return result;
}

// Hides the overlay window without closing or pausing anything - chat, alerts
// and timers keep running behind the scenes - and brings it back the same
// way. Showing uses showInactive() so it never pulls focus off the game.
function toggleOverlayVisibility() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible()) {
    mainWindow.hide();
  } else {
    ensureWindowOnScreen();
    mainWindow.showInactive();
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
  }
}

// Same register-then-swap approach once more, for the show / hide toggle.
function applyToggleVisibilityShortcut(accelerator) {
  if (currentToggleVisibilityAccelerator === accelerator) return { ok: true, invalid: false };
  const result = tryRegisterShortcut(accelerator, toggleOverlayVisibility);
  if (!result.ok) return result;
  releaseShortcut(currentToggleVisibilityAccelerator);
  currentToggleVisibilityAccelerator = accelerator;
  return result;
}

// Turns resize mode on/off from the keyboard (same effect as the Settings checkbox).
function toggleResizeMode() {
  store.set('resizeMode', !store.get('resizeMode'));
  refreshResizeConfig();
}

// Same register-then-swap approach, for the resize mode toggle.
function applyResizeModeShortcut(accelerator) {
  if (currentResizeModeAccelerator === accelerator) return { ok: true, invalid: false };
  const result = tryRegisterShortcut(accelerator, toggleResizeMode);
  if (!result.ok) return result;
  releaseShortcut(currentResizeModeAccelerator);
  currentResizeModeAccelerator = accelerator;
  return result;
}

// ---- "Type a symbol" binds ----
// Pressing the bind types a fixed character into whatever window has focus.
// Uses SendInput with KEYEVENTF_UNICODE, so it works on any keyboard layout and
// doesn't depend on the symbol having a key. Both binds are blank by default.
const NANO_SYMBOL = '\u04FE'; // Ӿ
const EN_DASH = '\u2013';     // –
const typeBinds = { nanoSymbol: { current: null }, enDash: { current: null } };

function typeText(text) {
  if (!winSendInput) return;
  const KEYEVENTF_KEYUP = 0x0002;
  const KEYEVENTF_UNICODE = 0x0004;
  const inputs = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    inputs.push({ type: 1, u: { ki: { wVk: 0, wScan: code, dwFlags: KEYEVENTF_UNICODE, time: 0, dwExtraInfo: 0 } } });
    inputs.push({ type: 1, u: { ki: { wVk: 0, wScan: code, dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, time: 0, dwExtraInfo: 0 } } });
  }
  try {
    winSendInput(inputs.length, inputs, INPUT_SIZE);
  } catch (err) {
    console.warn('[shortcut] typing failed:', err && err.message);
  }
}

// Same register-then-swap approach. An empty accelerator means "unbound".
function applyTypeShortcut(slotName, accelerator, text) {
  const slot = typeBinds[slotName];
  if (!accelerator) {
    releaseShortcut(slot.current);
    slot.current = null;
    return { ok: true, invalid: false };
  }
  if (slot.current === accelerator) return { ok: true, invalid: false };
  const result = tryRegisterShortcut(accelerator, () => typeText(text));
  if (!result.ok) return result;
  releaseShortcut(slot.current);
  slot.current = accelerator;
  return result;
}

// Called by the renderer whenever "is any platform live" changes, so this
// process (which owns the bookmark file) knows when a session starts/ends.
function noteBookmarkLiveState(anyLive) {
  if (anyLive && !bookmarkSessionActive) {
    bookmarkSessionActive = true;
    bookmarkSessionStamp = new Date();
    bookmarkSessionFile = null;
  } else if (!anyLive && bookmarkSessionActive) {
    bookmarkSessionActive = false;
    bookmarkSessionStamp = null;
    bookmarkSessionFile = null; // nothing to delete - see the lazy-create note above
  }
}

// Appends one bookmark line, creating the session's file on first use.
function appendBookmark(label) {
  if (!bookmarkSessionActive) return { ok: false, reason: 'no-session' };
  const folder = store.get('bookmarksFolder');
  if (!folder) return { ok: false, reason: 'no-folder' };
  if (!bookmarkSessionFile) {
    const stamp = bookmarkSessionStamp.toISOString().replace(/[:.]/g, '-');
    bookmarkSessionFile = path.join(folder, `bookmarks-${stamp}.txt`);
  }
  try {
    fs.appendFileSync(bookmarkSessionFile, `${label}\n`);
    return { ok: true, file: bookmarkSessionFile };
  } catch (err) {
    console.warn('[bookmark] write failed:', err && err.message);
    return { ok: false, reason: 'write-failed', message: err && err.message };
  }
}

// ---- Resize mode ----
// While "resizeMode" is on, four keys nudge the overlay around the screen and
// four more change its width/height. It works while the overlay is locked
// (click-through) because it reads the key state straight from Windows
// (GetAsyncKeyState, same as the bind backup above) rather than needing focus.
// Keys are held-to-repeat: movement is time-based so it's smooth at any poll rate.
const RESIZE_DEFAULT_KEYS = {
  moveUp: 'W', moveLeft: 'A', moveDown: 'S', moveRight: 'D',
  sizeUp: 'Down', sizeLeft: 'Left', sizeDown: 'Up', sizeRight: 'Right'
};
// Speed ramps up the longer a key is held: a quick tap/short hold gives fine
// control (slow), holding on for ~1s reaches the full speed for big moves.
// Min/max are user settings (resizeSpeedMin / resizeSpeedMax) read each tick.
const RESIZE_RAMP_SECONDS = 1.2;
let resizeHeldSince = 0; // when the current continuous hold started
const RESIZE_MIN_W = 260;
const RESIZE_MIN_H = 200;
let resizeEnabled = false;
let resizeVks = null; // action -> virtual-key code
let resizeTimer = null;
let resizeLastTick = 0;
let resizeRect = null; // float bounds while a key is held
let settingsPanelOpen = false; // typing in the settings panel must not move the window

function refreshResizeConfig() {
  resizeEnabled = !!store.get('resizeMode') && !!GetAsyncKeyState;
  const keys = { ...RESIZE_DEFAULT_KEYS, ...(store.get('resizeKeys') || {}) };
  resizeVks = {};
  for (const action of Object.keys(RESIZE_DEFAULT_KEYS)) {
    const parsed = parseAcceleratorToVk(keys[action]) || parseAcceleratorToVk(RESIZE_DEFAULT_KEYS[action]);
    resizeVks[action] = parsed.key;
  }
  clearInterval(resizeTimer);
  resizeTimer = null;
  resizeRect = null;
  if (resizeEnabled) {
    resizeLastTick = Date.now();
    resizeTimer = setInterval(resizeTick, 16);
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('resize-mode-changed', !!store.get('resizeMode'));
}

function resizeTick() {
  const now = Date.now();
  const dt = Math.min(0.1, (now - resizeLastTick) / 1000);
  resizeLastTick = now;
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) { resizeRect = null; resizeHeldSince = 0; return; }
  if (settingsPanelOpen && mainWindow.isFocused()) { resizeRect = null; resizeHeldSince = 0; return; }
  // Ignore keys combined with Ctrl/Alt/Win so normal shortcuts (Ctrl+A, Alt+D…) don't move it.
  let down;
  try {
    if (keyIsDown(0x11) || keyIsDown(0x12) || keyIsDown(0x5B) || keyIsDown(0x5C)) { resizeRect = null; resizeHeldSince = 0; return; }
    down = {};
    for (const a of Object.keys(resizeVks)) down[a] = keyIsDown(resizeVks[a]);
  } catch (_) { return; }
  const dx = (down.moveRight ? 1 : 0) - (down.moveLeft ? 1 : 0);
  const dy = (down.moveDown ? 1 : 0) - (down.moveUp ? 1 : 0);
  const dw = (down.sizeRight ? 1 : 0) - (down.sizeLeft ? 1 : 0);
  const dh = (down.sizeUp ? 1 : 0) - (down.sizeDown ? 1 : 0);
  if (!dx && !dy && !dw && !dh) { resizeRect = null; resizeHeldSince = 0; return; }
  if (!resizeHeldSince) resizeHeldSince = now;
  const t = Math.min(1, (now - resizeHeldSince) / 1000 / RESIZE_RAMP_SECONDS);
  const ease = t * t; // slow start, then speeds up
  const sMin = Math.max(1, Number(store.get('resizeSpeedMin')) || 40);
  const sMax = Math.max(sMin, Number(store.get('resizeSpeedMax')) || 320);
  const RESIZE_MOVE_SPEED = sMin + (sMax - sMin) * ease;
  const RESIZE_SIZE_SPEED = RESIZE_MOVE_SPEED;

  const actual = mainWindow.getBounds();
  // Keep our own fractional position while keys stay held (setBounds rounds);
  // re-sync if something else moved the window in between.
  if (!resizeRect || Math.abs(resizeRect.x - actual.x) > 2 || Math.abs(resizeRect.y - actual.y) > 2 ||
      Math.abs(resizeRect.width - actual.width) > 2 || Math.abs(resizeRect.height - actual.height) > 2) {
    resizeRect = { ...actual };
  }
  const r = resizeRect;
  // Use the full display bounds, not workArea: workArea excludes space reserved by
  // other apps (e.g. a ScreenLock strip) and the taskbar, which would stop the
  // overlay short of them. The overlay is always on top, so it can sit over them.
  const display = screen.getDisplayMatching(actual).bounds;
  r.width = Math.max(RESIZE_MIN_W, Math.min(display.width, r.width + dw * RESIZE_SIZE_SPEED * dt));
  r.height = Math.max(RESIZE_MIN_H, Math.min(display.height, r.height + dh * RESIZE_SIZE_SPEED * dt));
  r.x += dx * RESIZE_MOVE_SPEED * dt;
  r.y += dy * RESIZE_MOVE_SPEED * dt;
  // Keep at least part of the window on the display so it can't be lost.
  const keep = 60;
  r.x = Math.max(display.x - r.width + keep, Math.min(display.x + display.width - keep, r.x));
  r.y = Math.max(display.y, Math.min(display.y + display.height - keep, r.y));
  if (!dw && !dh) {
    // Move only: keep the exact size we locked when the hold began, and verify it
    // after each step. On scaled (125%/150%) Windows displays the DIP->pixel
    // rounding can otherwise make the window grow/shrink by a pixel as it moves.
    const lw = Math.round(r.width), lh = Math.round(r.height);
    const mx = Math.round(r.x), my = Math.round(r.y);
    mainWindow.setBounds({ x: mx, y: my, width: lw, height: lh });
    // If Windows still changed the size, correct it straight away by the difference.
    const nb = mainWindow.getBounds();
    if (nb.width !== lw || nb.height !== lh) {
      mainWindow.setBounds({ x: mx, y: my, width: lw + (lw - nb.width), height: lh + (lh - nb.height) });
    }
    return;
  }
  mainWindow.setBounds({
    x: Math.round(r.x), y: Math.round(r.y),
    width: Math.round(r.width), height: Math.round(r.height)
  });
}

function setClickThrough(state) {
  locked = state;
  if (mainWindow) {
    // No { forward: true } here: on Windows that makes Electron install a
    // system-wide low-level mouse hook, so every mouse movement in the game is
    // routed through this process first. With a high-polling-rate mouse that
    // can cause stutter whenever this process is busy or starved of CPU. The
    // overlay doesn't use forwarded mouse-moves for anything.
    mainWindow.setIgnoreMouseEvents(state);
  }
  if (tray) buildTrayMenu();
  if (mainWindow) mainWindow.webContents.send('clickthrough-changed', state);
}

function buildTrayMenu() {
  const contextMenu = Menu.buildFromTemplate([
    { label: 'Kick Stream Overlay', enabled: false },
    { type: 'separator' },
    {
      label: locked ? 'Unlock (allow interaction)' : 'Lock (click-through)',
      click: () => setClickThrough(!locked)
    },
    {
      label: 'Show / Focus',
      click: () => showAndFocusWindow()
    },
    {
      label: 'Open Settings',
      click: () => {
        if (mainWindow) {
          ensureWindowOnScreen();
          mainWindow.show();
          mainWindow.webContents.send('open-settings');
        }
      }
    },
    {
      label: 'Developer Tools',
      click: () => {
        if (mainWindow) mainWindow.webContents.toggleDevTools();
      }
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() }
  ]);
  tray.setContextMenu(contextMenu);
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray-icon.png'));
  tray = new Tray(icon);
  tray.setToolTip('Kick Stream Overlay');
  buildTrayMenu();
  tray.on('click', () => showAndFocusWindow());
}

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return; // this is the duplicate launch – it's already quitting
  kickChatOptions.userAgent = session.defaultSession.getUserAgent();
  // Belt and braces for kickHttpPost: make sure Kick's server sees the Origin
  // and Referer it requires even if net.request drops a header it considers its own.
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['https://web.kick.com/*'] }, (details, callback) => {
    const headers = details.requestHeaders;
    headers.Origin = KICK_ORIGIN;
    headers.Referer = `${KICK_ORIGIN}/`;
    callback({ requestHeaders: headers });
  });
  createWindow();
  refreshResizeConfig();
  createTray();
  connectStreamlabs();
  startNanodropsPolling();

  // Toggles click-through so you can lock the overlay over a game then get
  // your mouse back without alt-tabbing. Rebindable from Settings; falls
  // back to the default if the saved accelerator can't be registered
  // (e.g. another app already grabbed it).
  if (!applyLockShortcut(store.get('lockShortcut')).ok) {
    applyLockShortcut('Control+Shift+L');
  }
  // Rebindable from Settings; falls back to the default (F21) if the saved
  // key can't be registered.
  if (!applyClearChatShortcut(store.get('clearChatShortcut')).ok) {
    applyClearChatShortcut('F21');
  }
  // Rebindable from Settings; falls back to the default (F22) if the saved
  // key can't be registered.
  if (!applyBookmarkShortcut(store.get('bookmarkShortcut')).ok) {
    applyBookmarkShortcut('F22');
  }
  // Rebindable from Settings; falls back to the default (F23) if the saved
  // key can't be registered.
  if (!applyToggleVisibilityShortcut(store.get('toggleVisibilityShortcut')).ok) {
    applyToggleVisibilityShortcut('F23');
  }
  if (!applyResizeModeShortcut(store.get('resizeModeShortcut')).ok) {
    applyResizeModeShortcut('F24');
  }
  // Blank by default; no fallback - if a saved bind can't be registered it stays unbound.
  applyTypeShortcut('nanoSymbol', store.get('nanoSymbolShortcut'), NANO_SYMBOL);
  applyTypeShortcut('enDash', store.get('enDashShortcut'), EN_DASH);
  // (DevTools' Ctrl+Shift+I is handled per-window in createWindow() – it used
  // to be a *global* shortcut here, which stole that combo from every other
  // app on the machine, including DevTools in Chrome, Edge and Discord.)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// A second launch lands here in the copy that's already running: bring the
// existing overlay forward (and back on-screen, if need be) instead.
app.on('second-instance', () => showAndFocusWindow());

app.on('before-quit', flushWindowBounds);

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  stopBindPolling();
  kickChat.stop();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ---- IPC ----
// What the renderer gets: the saved settings plus facts about this run that
// aren't saved settings (rendering mode in use, which badge images exist).
function settingsPayload() {
  return { ...store.store, customBadges };
}

ipcMain.handle('get-settings', () => settingsPayload());

ipcMain.handle('kick-chat-start', (event, target) => {
  if (!target || !target.chatroomId) return;
  kickChat.start({ chatroomId: target.chatroomId, channelId: target.channelId });
});

ipcMain.handle('kick-chat-stop', () => {
  kickChat.stop();
});

ipcMain.handle('renderer-ready', () => {
  REPLAYABLE_CHANNELS.forEach((channel) => {
    if (channel in lastSent && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(channel, lastSent[channel]);
    }
  });
});

let restartingForRendering = false;
ipcMain.handle('set-settings', (event, patch) => {
  const tokenChanged = 'streamlabsToken' in patch && patch.streamlabsToken !== store.get('streamlabsToken');
  store.set(patch);
  if (tokenChanged) connectStreamlabs();
  if ('keepOnTop' in patch) applyKeepOnTop(!!patch.keepOnTop);
  if ('resizeMode' in patch || 'resizeKeys' in patch) refreshResizeConfig();
  if ('useIntegratedGpu' in patch) applyIntegratedGpuPreference(!!patch.useIntegratedGpu);
  if ('softwareRendering' in patch && !!patch.softwareRendering !== softwareRenderingAtLaunch && !restartingForRendering) {
    restartingForRendering = true;
    // Let the settings reply reach the panel first, then restart with the new switch.
    setTimeout(() => {
      app.releaseSingleInstanceLock();
      app.relaunch();
      app.quit();
    }, 400);
  }
  if ('nanodropsFaucetId' in patch || 'nanodropsFaucetId2' in patch || 'nanodropsSharedFaucet' in patch || 'showNanodrops' in patch) {
    pruneNanodropsState();
    pollNanodrops({ force: true });
  }
  return settingsPayload();
});

ipcMain.on('settings-panel-open', (event, open) => { settingsPanelOpen = !!open; });

ipcMain.handle('reconnect-streamlabs', () => {
  connectStreamlabs();
});

ipcMain.handle('toggle-clickthrough', () => {
  setClickThrough(!locked);
  return locked;
});

ipcMain.handle('set-lock-shortcut', (event, accelerator) => {
  const { ok, invalid } = applyLockShortcut(accelerator);
  if (ok) store.set('lockShortcut', accelerator);
  return { ok, invalid, accelerator: currentLockAccelerator };
});

ipcMain.handle('set-clear-chat-shortcut', (event, accelerator) => {
  const { ok, invalid } = applyClearChatShortcut(accelerator);
  if (ok) store.set('clearChatShortcut', accelerator);
  return { ok, invalid, accelerator: currentClearChatAccelerator };
});

ipcMain.handle('set-bookmark-shortcut', (event, accelerator) => {
  const { ok, invalid } = applyBookmarkShortcut(accelerator);
  if (ok) store.set('bookmarkShortcut', accelerator);
  return { ok, invalid, accelerator: currentBookmarkAccelerator };
});

ipcMain.handle('set-toggle-visibility-shortcut', (event, accelerator) => {
  const { ok, invalid } = applyToggleVisibilityShortcut(accelerator);
  if (ok) store.set('toggleVisibilityShortcut', accelerator);
  return { ok, invalid, accelerator: currentToggleVisibilityAccelerator };
});

ipcMain.handle('set-resize-mode-shortcut', (event, accelerator) => {
  const { ok, invalid } = applyResizeModeShortcut(accelerator);
  if (ok) store.set('resizeModeShortcut', accelerator);
  return { ok, invalid, accelerator: currentResizeModeAccelerator };
});

ipcMain.handle('set-nano-symbol-shortcut', (event, accelerator) => {
  const { ok, invalid } = applyTypeShortcut('nanoSymbol', accelerator, NANO_SYMBOL);
  if (ok) store.set('nanoSymbolShortcut', accelerator || '');
  return { ok, invalid, accelerator: typeBinds.nanoSymbol.current || '' };
});

ipcMain.handle('set-en-dash-shortcut', (event, accelerator) => {
  const { ok, invalid } = applyTypeShortcut('enDash', accelerator, EN_DASH);
  if (ok) store.set('enDashShortcut', accelerator || '');
  return { ok, invalid, accelerator: typeBinds.enDash.current || '' };
});

ipcMain.handle('choose-bookmark-folder', async () => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
  if (result.canceled || !result.filePaths[0]) return null;
  store.set('bookmarksFolder', result.filePaths[0]);
  return result.filePaths[0];
});

// Shared faucet: which ID is polled depends on which platform is live, so the
// renderer reports live changes here. Only acts if that changes the ID.
ipcMain.on('faucet-live-state', (event, state) => {
  const next = { kick: !!(state && state.kick), twitch: !!(state && state.twitch) };
  if (next.kick === faucetLivePlatforms.kick && next.twitch === faucetLivePlatforms.twitch) return;
  const before = activeNanodropsFaucetIds().join(',');
  faucetLivePlatforms = next;
  if (activeNanodropsFaucetIds().join(',') !== before) {
    pruneNanodropsState();
    pollNanodrops({ force: true });
  }
});

ipcMain.on('bookmark-live-state', (event, anyLive) => noteBookmarkLiveState(!!anyLive));

ipcMain.handle('append-bookmark', (event, label) => appendBookmark(String(label)));

ipcMain.handle('quit-app', () => app.quit());
