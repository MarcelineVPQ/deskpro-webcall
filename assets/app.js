/*
 * deskpro-webcall: two-party WebRTC call (Cisco Desk Pro <-> laptop browser).
 *
 * Media: getUserMedia({video, audio}) -> RTCPeerConnection, peer-to-peer.
 *
 * Signaling: an ntfy-compatible HTTP pub/sub relay (default https://ntfy.sh,
 * override with ?signal=https://host:port, e.g. the bundled server.js).
 *   receive: EventSource  GET  {signal}/{topic}/sse
 *   send:    fetch        POST {signal}/{topic}   (body = one text message)
 * The topic is a hash of the room ID, and every message is AES-GCM encrypted
 * with a key derived from the room ID, so the relay (which caches messages)
 * only ever sees ciphertext. Messages are split into <=3000-char chunks
 * because ntfy turns bodies over 4096 bytes into file attachments. No
 * compression (keeps the wire format simple; a few chunks per call is fine).
 *
 * The Desk Pro WebEngine (RoomOS, QtWebEngine 6.10 / Chromium 134) refuses
 * every request from a page to another site (fetch, no-cors fetch,
 * EventSource, WebSocket), while it opens the same URLs as pages. So on the
 * Desk Pro the relay must serve this page itself: open https://relay/ with
 * ?signal= pointing at that same relay (server.js does this).
 *
 * Transport: EventSource on {signal}/{topic}/sse. If that keeps failing
 * before it ever connects, the page checks {signal}/v1/health: unreachable
 * means the relay is blocked on this network (reported on screen); reachable
 * means only streaming is broken, so it falls back to polling
 * {signal}/{topic}/json?poll=1&since=<unix s> (deduplicated by message id).
 * ?transport=poll forces polling.
 *
 * The relay echoes our own messages back to us; that echo is the proof that
 * signaling actually works end to end, and its absence is reported on screen.
 *
 * Call setup is non-trickle and glare-free:
 *   1. each side announces itself with "hello" (repeated with backoff while
 *      alone); whoever hears a fresh hello replies once;
 *   2. the side with the lower random id sends the offer (ICE candidates included);
 *   3. the other side answers. "bye" on hang-up.
 *
 * URL options: ?room=ID  ?signal=URL  ?stun=url1,url2|none  ?turn=url&user=U&pass=P  ?transport=poll
 */
'use strict';

const APP_VERSION = '6';         // keep in step with ?v= in index.html (cache busting)
const WIRE = 'dpwc3';            // message prefix; bump when the wire format changes
const CHUNK_CHARS = 3000;
const GATHER_TIMEOUT_MS = 4000;
const STATS_INTERVAL_MS = 1000;
const ECHO_TIMEOUT_MS = 8000;    // own message not back from the relay by then = delivery broken
const HELLO_BACKOFF_MS = [3000, 6000, 12000, 24000, 30000];
const STREAM_FAILS_BEFORE_PROBE = 2;  // EventSource errors before first open -> run the health probe
const POLL_MS = 2500;                 // polling interval while setting up a call
const POLL_IN_CALL_MS = 5000;         // only "bye" is expected once connected
const POLL_MAX_MS = 30000;            // ceiling when the relay rate-limits (HTTP 429)
const POLL_OVERLAP_S = 10;            // re-ask for this many seconds; ntfy's cache can land late/out of order
const LOG_MAX = 80;

const params = new URLSearchParams(location.search);
const SIGNAL = (params.get('signal') || 'https://ntfy.sh').replace(/\/+$/, '');
const ICE_SERVERS = buildIceServers();

const $ = id => document.getElementById(id);
const ui = {
  status: $('status'), room: $('room'), join: $('join'), mute: $('mute'), hangup: $('hangup'),
  diagToggle: $('diagToggle'), diag: $('diag'), diagList: $('diagList'), log: $('log'),
  errors: $('errors'), local: $('local'), remote: $('remote'), remoteHint: $('remoteHint'),
};

const myId = hex(crypto.getRandomValues(new Uint8Array(4)));
let localStream = null;
let pc = null;
let joined = false;          // signaling session active (any transport)
let transport = null;        // 'stream' | 'poll'
let es = null;               // EventSource when transport === 'stream'
let streamFails = 0;
let probed = false;
let pollTimer = null;
let pollDelay = POLL_MS;
let pollSince = 0;           // unix seconds
const seenIds = new Set();   // relay message ids already handled (polling)
let peerId = null;
let room = null;
let topic = null;
let key = null;
let signalState = 'closed';
let statsTimer = null;
let prevStats = new Map();   // stat id -> {bytes, timestamp} for bitrate
let lastStats = [];          // rendered rows from the latest getStats
const partials = new Map();  // message id -> {parts[], got}
const sentAt = new Map();    // our message ids -> send time, to detect the relay echo
let relayState = 'unverified'; // 'unverified' | 'ok' | 'no echo'
let echoTimer = null;
let helloTimer = null;
let helloCount = 0;
let warnedVersion = false;

// ---------- small helpers ----------

function hex(bytes) {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function unb64(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function buildIceServers() {
  const list = [];
  const stun = params.get('stun');
  if (stun !== 'none') {
    for (const url of (stun ? stun.split(',') : ['stun:stun.l.google.com:19302'])) list.push({urls: url.trim()});
  }
  const turn = params.get('turn');
  if (turn) list.push({urls: turn.split(',').map(u => u.trim()), username: params.get('user') || '', credential: params.get('pass') || ''});
  return list;
}

function log(text, isError) {
  const li = document.createElement('li');
  li.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  if (isError) li.className = 'error';
  ui.log.prepend(li);
  while (ui.log.children.length > LOG_MAX) ui.log.lastChild.remove();
  (isError ? console.error : console.log)('[webcall]', text);
}

function showError(text, err) {
  ui.errors.textContent += text + '\n';
  log(text, true);
  if (err) console.error(err);
}

function setStatus(text, kind) {
  ui.status.textContent = text;
  ui.status.className = 'pill' + (kind ? ' ' + kind : '');
}

// ---------- crypto: room ID -> topic + key; encrypt messages ----------

async function deriveRoom(roomId) {
  const enc = new TextEncoder();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('deskpro-webcall topic:' + roomId)));
  const base = await crypto.subtle.importKey('raw', enc.encode(roomId), 'PBKDF2', false, ['deriveKey']);
  const aes = await crypto.subtle.deriveKey(
    {name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('deskpro-webcall key v1'), iterations: 100000},
    base, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
  return {topic: 'dpwc-' + hex(digest).slice(0, 32), key: aes};
}

// Short code both screens show, so a room ID typo is visible at a glance.
function roomCode() {
  return topic ? topic.slice(5, 9).toUpperCase() : '-';
}

async function seal(obj) {
  const plain = new TextEncoder().encode(JSON.stringify(obj));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({name: 'AES-GCM', iv}, key, plain));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64(out);
}

async function unseal(str) {
  const data = unb64(str);
  const plain = await crypto.subtle.decrypt({name: 'AES-GCM', iv: data.subarray(0, 12)}, key, data.subarray(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

// ---------- signaling over the relay ----------

async function send(obj) {
  const msg = Object.assign({from: myId}, obj);
  const sealed = await seal(msg);
  const mid = hex(crypto.getRandomValues(new Uint8Array(4)));
  const n = Math.ceil(sealed.length / CHUNK_CHARS);
  sentAt.set(mid, performance.now());
  for (let i = 0; i < n; i++) {
    const res = await fetch(`${SIGNAL}/${topic}`, {method: 'POST', body: `${WIRE}|${mid}|${i}|${n}|${sealed.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS)}`});
    if (!res.ok) throw new Error(`relay POST ${res.status} ${res.statusText}`);
  }
  log(`sent ${msg.type}${msg.to ? ' to ' + msg.to : ''} (${sealed.length} chars, ${n} chunk${n > 1 ? 's' : ''})`);
  if (relayState !== 'ok' && !echoTimer) {
    echoTimer = setTimeout(() => {
      echoTimer = null;
      if (relayState === 'ok' || !joined) return;
      relayState = 'no echo';
      showError(`The relay accepted our messages but never delivered them back (${ECHO_TIMEOUT_MS / 1000} s). ` +
        'Something between this device and the relay is blocking or buffering the event stream (proxy/firewall). ' +
        'Try another network, or a self-hosted relay with ?signal=.');
      setStatus('Signaling not delivering', 'error');
      renderDiag();
    }, ECHO_TIMEOUT_MS);
  }
}

function sendSafe(obj) {
  send(obj).catch(e => {
    showError(`Signaling send failed (${obj.type}): ${e.name || 'Error'}: ${e.message}`, e);
    setStatus('Signaling send failed', 'error');
  });
}

function waitingStatus() {
  if (peerId || !joined) return;
  if (relayState === 'ok') setStatus(`Waiting for the other side (room code ${roomCode()})`, 'warn');
  else if (relayState === 'unverified') setStatus('Checking signaling...', 'warn');
}

// While alone in the room, repeat the hello with backoff so one lost message can't strand both sides.
function scheduleHello() {
  clearTimeout(helloTimer);
  if (peerId || !joined) return;
  const delay = HELLO_BACKOFF_MS[Math.min(helloCount, HELLO_BACKOFF_MS.length - 1)];
  helloTimer = setTimeout(() => {
    if (peerId || !joined || signalState !== 'open') return;
    helloCount++;
    sendSafe({type: 'hello'});
    scheduleHello();
  }, delay);
}

function signalingOpened(how) {
  signalState = 'open';
  log(`signaling connected (${how} via ${SIGNAL})`);
  sendSafe({type: 'hello'});
  helloCount = 0;
  scheduleHello();
  waitingStatus();
  renderDiag();
}

function openSignaling() {
  joined = true;
  signalState = 'connecting';
  setStatus('Connecting to signaling relay...', 'warn');
  if (params.get('transport') === 'poll') startPolling('forced by ?transport=poll');
  else startStream();
}

function startStream() {
  transport = 'stream';
  es = new EventSource(`${SIGNAL}/${topic}/sse`);
  es.onopen = e => {
    // ntfy also sends a server event named "open", which lands here too; act only on the real connect.
    if (e.data !== undefined) return;
    streamFails = 0;
    signalingOpened('event stream');
  };
  es.onerror = () => {
    const wasOpen = signalState === 'open';
    signalState = es && es.readyState === EventSource.CLOSED ? 'closed (error)' : 'reconnecting';
    log(`signaling event stream ${signalState}`, true);
    if (!pc || pc.connectionState !== 'connected') setStatus(`Signaling relay ${signalState}`, 'error');
    // An HTTP error response makes EventSource give up at once (CLOSED); a network error makes it retry.
    const closed = es && es.readyState === EventSource.CLOSED;
    if (!wasOpen && (closed || ++streamFails >= STREAM_FAILS_BEFORE_PROBE) && !probed) probeRelay();
    renderDiag();
  };
  es.onmessage = e => {
    let evt;
    try {
      evt = JSON.parse(e.data);
    } catch {
      return;
    }
    if (evt.event === 'message' && typeof evt.message === 'string') onWire(evt.message);
  };
}

// The event stream will not connect: find out whether the relay is reachable at all.
async function probeRelay() {
  probed = true;
  const url = `${SIGNAL}/v1/health`;
  log(`event stream keeps failing; checking ${url}`);
  let res, body;
  try {
    res = await fetch(url, {cache: 'no-store'});
    body = await res.text();
  } catch (e) {
    if (!joined) return;
    // "Failed to fetch" covers both a blocked network and a response the browser discarded for
    // lacking CORS headers. A no-cors request succeeds in the second case, so it tells them apart.
    let reachable = false;
    try {
      await fetch(url, {mode: 'no-cors', cache: 'no-store'});
      reachable = true;
    } catch { /* genuinely unreachable */ }
    if (!joined) return;
    const sameSite = new URL(SIGNAL).origin === location.origin;
    if (reachable) {
      showError(`The relay ${SIGNAL} is reachable, but this browser discards its responses (${e.name}: ${e.message} ` +
        'on a normal request, success without CORS). Either something on the network strips the CORS headers, or ' +
        'this browser restricts requests to other sites. Open check.html on this device for details, or use a relay ' +
        'that serves this page itself (README: "Relay on the work laptop").');
      setStatus('Relay responses blocked (CORS)', 'error');
    } else {
      showError(sameSite
        ? `This device cannot reach the signaling relay ${SIGNAL} (${e.name}: ${e.message}). Is the relay still running?`
        : `This browser refuses requests from this page to ${SIGNAL} (${e.name}: ${e.message}, also without CORS). ` +
          'The Cisco Desk Pro does this for every other site, even when the URL opens fine as a page. ' +
          'Open the page from a relay that serves it itself (README: "Relay on the work laptop").');
      setStatus(sameSite ? 'Signaling relay unreachable' : 'Requests to other sites blocked', 'error');
    }
    return;
  }
  if (!joined) return;
  let healthy = false;
  try {
    healthy = JSON.parse(body).healthy === true;
  } catch { /* not JSON: probably a filter's block page */ }
  if (!res.ok || !healthy) {
    showError(`The relay health check got HTTP ${res.status} and ${healthy ? 'a healthy answer' : 'not a relay answer'} ` +
      `(first bytes: ${JSON.stringify(body.slice(0, 80))}). A web filter or proxy is probably intercepting ${SIGNAL}.`);
    setStatus('Signaling relay blocked', 'error');
    return;
  }
  startPolling('relay reachable, but its event stream does not work from this device');
}

function startPolling(reason) {
  if (es) {
    es.close();
    es = null;
  }
  transport = 'poll';
  pollDelay = POLL_MS;
  pollSince = Math.floor(Date.now() / 1000) - POLL_OVERLAP_S;
  log(`switching to polling: ${reason}`);
  pollOnce(true);
}

async function pollOnce(first) {
  if (!joined || transport !== 'poll') return;
  try {
    const res = await fetch(`${SIGNAL}/${topic}/json?poll=1&since=${pollSince}`, {cache: 'no-store'});
    if (res.status === 429) {
      pollDelay = Math.min(pollDelay * 2, POLL_MAX_MS);
      log(`relay rate limit (HTTP 429): polling every ${pollDelay / 1000} s`, true);
    } else if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    } else {
      let newest = pollSince;
      for (const line of (await res.text()).split('\n')) {
        if (!line.trim()) continue;
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          continue;
        }
        if (evt.event !== 'message' || typeof evt.message !== 'string' || seenIds.has(evt.id)) continue;
        seenIds.add(evt.id);
        if (evt.time > newest) newest = evt.time;
        onWire(evt.message);
      }
      pollSince = Math.max(pollSince, newest - POLL_OVERLAP_S);
      const inCall = pc && pc.connectionState === 'connected';
      pollDelay = inCall ? POLL_IN_CALL_MS : POLL_MS;
      if (first || signalState !== 'open') signalingOpened('polling');
    }
  } catch (e) {
    if (!joined) return;
    signalState = 'poll failing';
    log(`signaling poll failed: ${e.message}`, true);
    if (!pc || pc.connectionState !== 'connected') setStatus('Signaling relay poll failing', 'error');
    renderDiag();
  }
  if (joined && transport === 'poll') pollTimer = setTimeout(() => pollOnce(false), pollDelay);
}

function onWire(text) {
  const prefix = text.slice(0, text.indexOf('|'));
  if (/^dpwc\d+$/.test(prefix) && prefix !== WIRE) {
    if (!warnedVersion) {
      warnedVersion = true;
      showError(`The other side runs a different version of this page (${prefix}, this is ${WIRE}). Reload the page on both devices.`);
    }
    return;
  }
  const m = new RegExp('^' + WIRE + '\\|([0-9a-f]{8})\\|(\\d+)\\|(\\d+)\\|([\\s\\S]*)$').exec(text);
  if (!m) return;
  const [, mid, iStr, nStr, part] = m;
  if (sentAt.has(mid)) {                 // our own message came back: the relay works end to end
    if (relayState !== 'ok') {
      relayState = 'ok';
      clearTimeout(echoTimer);
      echoTimer = null;
      log(`relay delivery confirmed (own message echoed back in ${Math.round(performance.now() - sentAt.get(mid))} ms)`);
      waitingStatus();
      renderDiag();
    }
    return; // ids stay in sentAt so later chunks of the same message are skipped too
  }
  const i = Number(iStr), n = Number(nStr);
  if (!(n >= 1 && n <= 50 && i < n)) return;
  let entry = partials.get(mid);
  if (!entry) partials.set(mid, entry = {parts: new Array(n), got: 0});
  if (entry.parts[i] === undefined) {
    entry.parts[i] = part;
    entry.got++;
  }
  if (entry.got < n) return;
  partials.delete(mid);
  unseal(entry.parts.join(''))
    .then(onSignal)
    .catch(e => showError(`Could not read a signaling message (${e.name || 'Error'}: ${e.message})`, e));
}

async function onSignal(msg) {
  if (!msg || msg.from === myId) return;           // the relay echoes our own messages
  if (msg.to && msg.to !== myId) return;
  try {
    switch (msg.type) {
      case 'hello': return onHello(msg);
      case 'offer': return await onOffer(msg);
      case 'answer': return await onAnswer(msg);
      case 'bye': return onBye(msg);
    }
  } catch (e) {
    showError(`Handling ${msg.type} failed: ${e.message}`, e);
  }
}

function onHello(msg) {
  log(`hello from ${msg.from}${msg.reply ? ' (reply)' : ''}`);
  // Only a live call blocks a newcomer; a reloaded peer (new id) replaces a dead or half-built connection.
  const busy = pc && peerId && peerId !== msg.from && pc.connectionState === 'connected';
  if (busy) {
    log(`room busy: ignoring a third participant (${msg.from})`, true);
    return;
  }
  if (peerId && peerId !== msg.from) closePeer();   // previous peer is gone; start over with the new one
  peerId = msg.from;
  clearTimeout(helloTimer);
  if (!msg.reply) sendSafe({type: 'hello', to: msg.from, reply: true});
  if (!pc && myId < peerId) {
    startOffer().catch(e => showError(`Creating offer failed: ${e.message}`, e));
  } else if (!pc) {
    setStatus('Waiting for offer...', 'warn');
  }
  renderDiag();
}

async function onOffer(msg) {
  log(`offer from ${msg.from}`);
  if (pc) closePeer();
  peerId = msg.from;
  createPeer();
  await pc.setRemoteDescription({type: 'offer', sdp: msg.sdp});
  await pc.setLocalDescription(await pc.createAnswer());
  await gatherComplete();
  await send({type: 'answer', to: peerId, sdp: pc.localDescription.sdp});
}

async function onAnswer(msg) {
  log(`answer from ${msg.from}`);
  if (!pc || pc.signalingState !== 'have-local-offer') {
    log(`answer ignored (signalingState=${pc ? pc.signalingState : 'no connection'})`, true);
    return;
  }
  await pc.setRemoteDescription({type: 'answer', sdp: msg.sdp});
}

function onBye(msg) {
  log(`bye from ${msg.from}`);
  if (msg.from !== peerId) return;
  closePeer();
  peerId = null;
  setStatus(`Other side hung up. Waiting (room code ${roomCode()})`, 'warn');
  helloCount = 0;
  scheduleHello();
}

// ---------- peer connection ----------

function createPeer() {
  pc = new RTCPeerConnection({iceServers: ICE_SERVERS});
  window.pc = pc; // for remote devtools
  for (const track of localStream.getTracks()) pc.addTrack(track, localStream);

  pc.ontrack = ({streams}) => {
    if (streams[0] && ui.remote.srcObject !== streams[0]) {
      ui.remote.srcObject = streams[0];
      ui.remoteHint.hidden = true;
    }
  };
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    log(`connectionState: ${s}`, s === 'failed');
    const map = {
      new: ['Connecting...', 'warn'], connecting: ['Connecting...', 'warn'], connected: ['Connected', 'ok'],
      disconnected: ['Connection interrupted', 'warn'],
      failed: ['Failed: no media path (see diagnostics; try ?turn=...)', 'error'], closed: ['Call ended', ''],
    };
    setStatus(...(map[s] || [s, '']));
    renderDiag();
  };
  pc.oniceconnectionstatechange = () => { log(`iceConnectionState: ${pc.iceConnectionState}`); renderDiag(); };
  pc.onicegatheringstatechange = () => { log(`iceGatheringState: ${pc.iceGatheringState}`); renderDiag(); };
  pc.onsignalingstatechange = () => { log(`signalingState: ${pc.signalingState}`); renderDiag(); };
  pc.onicecandidateerror = e => {
    log(`ICE candidate error ${e.errorCode} ${e.errorText || ''} (${e.url || 'host'})`, true);
  };

  prevStats = new Map();
  clearInterval(statsTimer);
  statsTimer = setInterval(pollStats, STATS_INTERVAL_MS);
  setStatus('Connecting...', 'warn');
}

async function startOffer() {
  createPeer();
  await pc.setLocalDescription(await pc.createOffer());
  await gatherComplete();
  await send({type: 'offer', to: peerId, sdp: pc.localDescription.sdp});
}

// Non-trickle: wait until candidates are in the local description (or give up after a timeout).
function gatherComplete() {
  const conn = pc;
  if (conn.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      conn.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => { if (conn.iceGatheringState === 'complete') done(); };
    const timer = setTimeout(() => {
      log(`ICE gathering still running after ${GATHER_TIMEOUT_MS} ms; sending the candidates found so far`, true);
      done();
    }, GATHER_TIMEOUT_MS);
    conn.addEventListener('icegatheringstatechange', check);
  });
}

function closePeer() {
  clearInterval(statsTimer);
  statsTimer = null;
  lastStats = [];
  if (pc) {
    pc.close();
    pc = null;
    window.pc = null;
  }
  ui.remote.srcObject = null;
  ui.remoteHint.hidden = false;
  renderDiag();
}

// ---------- diagnostics ----------

function bitrate(id, bytes, timestamp) {
  const prev = prevStats.get(id);
  prevStats.set(id, {bytes, timestamp});
  if (!prev || timestamp <= prev.timestamp) return '-';
  const kbps = (bytes - prev.bytes) * 8 / (timestamp - prev.timestamp); // bytes per ms * 8 = kbit/s
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(2)} Mbit/s` : `${Math.round(kbps)} kbit/s`;
}

function candidateText(c) {
  if (!c) return '-';
  const addr = c.address || c.ip || '?';
  return `${c.candidateType} ${c.protocol} ${addr}:${c.port}${c.relayProtocol ? ' via ' + c.relayProtocol : ''}`;
}

async function pollStats() {
  if (!pc || ui.diag.hidden) return; // nothing to show: skip the getStats work
  const conn = pc;
  const report = await conn.getStats();
  if (conn !== pc) return;
  const byId = new Map();
  report.forEach(s => byId.set(s.id, s));
  const codec = s => {
    const c = s && byId.get(s.codecId);
    return c ? `${c.mimeType.split('/')[1]} ${c.clockRate / 1000 | 0}k` : '-';
  };
  const rows = [];

  let pair = null;
  report.forEach(s => {
    if (s.type === 'transport' && s.selectedCandidatePairId) pair = byId.get(s.selectedCandidatePairId);
  });
  if (!pair) report.forEach(s => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
  rows.push(['§', 'Selected ICE pair']);
  rows.push(['Local', candidateText(pair && byId.get(pair.localCandidateId))]);
  rows.push(['Remote', candidateText(pair && byId.get(pair.remoteCandidateId))]);
  rows.push(['RTT', pair && pair.currentRoundTripTime !== undefined ? `${Math.round(pair.currentRoundTripTime * 1000)} ms` : '-']);
  rows.push(['Avail. out', pair && pair.availableOutgoingBitrate ? `${(pair.availableOutgoingBitrate / 1e6).toFixed(2)} Mbit/s` : '-']);

  report.forEach(s => {
    if (s.type === 'outbound-rtp' && s.kind === 'video') {
      rows.push(['§', 'Sending video']);
      rows.push(['Codec', codec(s)]);
      rows.push(['Size', s.frameWidth ? `${s.frameWidth}x${s.frameHeight} @ ${s.framesPerSecond || 0} fps` : '-']);
      rows.push(['Bitrate', bitrate(s.id, s.bytesSent, s.timestamp)]);
      rows.push(['Limited by', s.qualityLimitationReason || '-']);
    } else if (s.type === 'outbound-rtp' && s.kind === 'audio') {
      rows.push(['§', 'Sending audio']);
      rows.push(['Codec', codec(s)]);
      rows.push(['Bitrate', bitrate(s.id, s.bytesSent, s.timestamp)]);
    } else if (s.type === 'inbound-rtp' && s.kind === 'video') {
      rows.push(['§', 'Receiving video']);
      rows.push(['Codec', codec(s)]);
      rows.push(['Size', s.frameWidth ? `${s.frameWidth}x${s.frameHeight} @ ${s.framesPerSecond || 0} fps` : '-']);
      rows.push(['Bitrate', bitrate(s.id, s.bytesReceived, s.timestamp)]);
      rows.push(['Lost', `${s.packetsLost || 0} of ${(s.packetsReceived || 0) + (s.packetsLost || 0)} packets`]);
      rows.push(['Jitter', s.jitter !== undefined ? `${Math.round(s.jitter * 1000)} ms` : '-']);
      rows.push(['Dropped', `${s.framesDropped || 0} frames`]);
    } else if (s.type === 'inbound-rtp' && s.kind === 'audio') {
      rows.push(['§', 'Receiving audio']);
      rows.push(['Codec', codec(s)]);
      rows.push(['Bitrate', bitrate(s.id, s.bytesReceived, s.timestamp)]);
      rows.push(['Lost', `${s.packetsLost || 0} packets`]);
      rows.push(['Jitter', s.jitter !== undefined ? `${Math.round(s.jitter * 1000)} ms` : '-']);
    }
  });
  lastStats = rows;
  renderDiag();
}

function renderDiag() {
  if (ui.diag.hidden) return;
  const track = kind => {
    const t = localStream && localStream.getTracks().find(x => x.kind === kind);
    return t ? `${t.label || kind} (${t.readyState}${t.enabled ? '' : ', muted'})` : '-';
  };
  const rows = [
    ['§', 'Session'],
    ['App version', APP_VERSION],
    ['Room', room ? `${room} (code ${roomCode()})` : '-'],
    ['My id', myId],
    ['Peer id', peerId || '-'],
    ['Signaling', `${signalState} via ${SIGNAL}`],
    ['Transport', transport ? (transport === 'poll' ? `polling every ${pollDelay / 1000} s` : 'event stream') : '-'],
    ['Relay delivery', joined ? relayState : '-'],
    ['Topic', topic || '-'],
    ['ICE servers', ICE_SERVERS.length ? ICE_SERVERS.map(s => [].concat(s.urls).join(',')).join(' ') : 'none'],
    ['§', 'Local media'],
    ['Camera', track('video')],
    ['Microphone', track('audio')],
    ['§', 'Peer connection'],
    ['connection', pc ? pc.connectionState : '-'],
    ['ICE', pc ? pc.iceConnectionState : '-'],
    ['gathering', pc ? pc.iceGatheringState : '-'],
    ['signaling', pc ? pc.signalingState : '-'],
  ].concat(lastStats);

  const frag = document.createDocumentFragment();
  for (const [k, v] of rows) {
    if (k === '§') {
      const h = document.createElement('dt');
      h.className = 'section';
      h.textContent = v;
      frag.append(h);
      continue;
    }
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    frag.append(dt, dd);
  }
  ui.diagList.replaceChildren(frag);
}

// ---------- UI actions ----------

function setInCall(inCall) {
  ui.join.disabled = inCall;
  ui.room.disabled = inCall;
  ui.mute.disabled = !inCall;
  ui.hangup.disabled = !inCall;
  ui.mute.textContent = 'Mute';
}

function checkSupport() {
  const missing = [];
  if (!window.isSecureContext) missing.push('secure context (HTTPS)');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) missing.push('getUserMedia');
  if (!window.RTCPeerConnection) missing.push('RTCPeerConnection');
  if (!window.EventSource) missing.push('EventSource');
  if (!window.crypto || !crypto.subtle) missing.push('WebCrypto');
  if (missing.length) showError('This browser is missing: ' + missing.join(', '));
  return missing.length === 0;
}

async function join() {
  ui.errors.textContent = '';
  // Case-insensitive: on-screen keyboards like to capitalise the first letter.
  const id = ui.room.value.trim().toLowerCase();
  ui.room.value = id;
  if (id.length < 6) {
    showError('Room ID needs at least 6 characters (it is also the encryption key for signaling).');
    return;
  }
  setInCall(true);
  room = id;
  try {
    setStatus('Opening camera...', 'warn');
    localStream = await navigator.mediaDevices.getUserMedia({video: true, audio: true});
    ui.local.srcObject = localStream;
    ({topic, key} = await deriveRoom(room));
  } catch (e) {
    showError(`${e.name || 'Error'}: ${e.message}`, e);
    setStatus('Failed', 'error');
    hangup(false);
    return;
  }
  log(`joined room (code ${roomCode()}); my id ${myId}`);
  openSignaling();
  renderDiag();
}

function hangup(sayBye) {
  if (sayBye !== false && peerId && joined) sendSafe({type: 'bye', to: peerId});
  closePeer();
  peerId = null;
  joined = false;
  if (es) {
    es.close();
    es = null;
  }
  clearTimeout(pollTimer);
  pollTimer = null;
  transport = null;
  streamFails = 0;
  probed = false;
  seenIds.clear();
  signalState = 'closed';
  partials.clear();
  sentAt.clear();
  relayState = 'unverified';
  clearTimeout(echoTimer);
  echoTimer = null;
  clearTimeout(helloTimer);
  warnedVersion = false;
  if (localStream) {
    localStream.getTracks().forEach(t => t.stop()); // release the Desk Pro camera
    localStream = null;
  }
  ui.local.srcObject = null;
  setInCall(false);
  if (sayBye !== false) setStatus('Idle');
  renderDiag();
}

function toggleMute() {
  const tracks = localStream ? localStream.getAudioTracks() : [];
  const nowMuted = tracks.some(t => t.enabled);
  tracks.forEach(t => { t.enabled = !nowMuted; });
  ui.mute.textContent = nowMuted ? 'Unmute' : 'Mute';
  log(nowMuted ? 'microphone muted' : 'microphone unmuted');
  renderDiag();
}

ui.join.addEventListener('click', join);
ui.hangup.addEventListener('click', () => hangup(true));
ui.mute.addEventListener('click', toggleMute);
ui.room.addEventListener('keydown', e => { if (e.key === 'Enter' && !ui.join.disabled) join(); });
ui.diagToggle.addEventListener('click', () => {
  ui.diag.hidden = !ui.diag.hidden;
  renderDiag();
});
window.addEventListener('pagehide', () => { if (peerId && joined) hangup(true); });

ui.room.value = params.get('room') || '';
document.getElementById('version').textContent = 'v' + APP_VERSION;
log(`page loaded, version ${APP_VERSION}`);
if (!checkSupport()) ui.join.disabled = true;
renderDiag();
