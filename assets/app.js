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
 * because ntfy turns bodies over 4096 bytes into file attachments.
 *
 * Call setup is non-trickle and glare-free:
 *   1. each side announces itself with "hello"; whoever hears a fresh hello replies once;
 *   2. the side with the lower random id sends the offer (ICE candidates included);
 *   3. the other side answers. "bye" on hang-up.
 *
 * URL options: ?room=ID  ?signal=URL  ?stun=url1,url2|none  ?turn=url&user=U&pass=P
 */
'use strict';

const CHUNK_CHARS = 3000;
const GATHER_TIMEOUT_MS = 4000;
const STATS_INTERVAL_MS = 1000;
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
let es = null;
let peerId = null;
let room = null;
let topic = null;
let key = null;
let signalState = 'closed';
let statsTimer = null;
let prevStats = new Map();   // stat id -> {bytes, timestamp} for bitrate
let lastStats = [];          // rendered rows from the latest getStats
const partials = new Map();  // message id -> {parts[], got}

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

// ---------- crypto: room ID -> topic + key; encrypt/compress messages ----------

async function deriveRoom(roomId) {
  const enc = new TextEncoder();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('deskpro-webcall topic:' + roomId)));
  const base = await crypto.subtle.importKey('raw', enc.encode(roomId), 'PBKDF2', false, ['deriveKey']);
  const aes = await crypto.subtle.deriveKey(
    {name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode('deskpro-webcall key v1'), iterations: 100000},
    base, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
  return {topic: 'dpwc-' + hex(digest).slice(0, 32), key: aes};
}

async function pipeBytes(bytes, transform) {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function seal(obj) {
  let body = new TextEncoder().encode(JSON.stringify(obj));
  let flag = 0;
  if (window.CompressionStream) {
    body = await pipeBytes(body, new CompressionStream('deflate-raw'));
    flag = 1;
  }
  const plain = new Uint8Array(body.length + 1);
  plain[0] = flag;
  plain.set(body, 1);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({name: 'AES-GCM', iv}, key, plain));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64(out);
}

async function unseal(str) {
  const data = unb64(str);
  const plain = new Uint8Array(await crypto.subtle.decrypt({name: 'AES-GCM', iv: data.subarray(0, 12)}, key, data.subarray(12)));
  let body = plain.subarray(1);
  if (plain[0] === 1) body = await pipeBytes(body, new DecompressionStream('deflate-raw'));
  return JSON.parse(new TextDecoder().decode(body));
}

// ---------- signaling over the relay ----------

async function send(obj) {
  const msg = Object.assign({from: myId}, obj);
  const sealed = await seal(msg);
  const mid = hex(crypto.getRandomValues(new Uint8Array(4)));
  const n = Math.ceil(sealed.length / CHUNK_CHARS);
  for (let i = 0; i < n; i++) {
    const res = await fetch(`${SIGNAL}/${topic}`, {method: 'POST', body: `dpwc1|${mid}|${i}|${n}|${sealed.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS)}`});
    if (!res.ok) throw new Error(`relay POST ${res.status} ${res.statusText}`);
  }
  log(`sent ${msg.type}${msg.to ? ' to ' + msg.to : ''} (${sealed.length} chars, ${n} chunk${n > 1 ? 's' : ''})`);
}

function sendSafe(obj) {
  send(obj).catch(e => showError(`Signaling send failed (${obj.type}): ${e.message}`, e));
}

function openSignaling() {
  signalState = 'connecting';
  es = new EventSource(`${SIGNAL}/${topic}/sse`);
  es.onopen = e => {
    // ntfy also sends a server event named "open", which lands here too; act only on the real connect.
    if (e.data !== undefined) return;
    signalState = 'open';
    log(`signaling connected (${SIGNAL})`);
    sendSafe({type: 'hello'});
    renderDiag();
  };
  es.onerror = () => {
    signalState = es && es.readyState === EventSource.CLOSED ? 'closed (error)' : 'reconnecting';
    log(`signaling ${signalState}`, true);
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

function onWire(text) {
  const m = /^dpwc1\|([0-9a-f]{8})\|(\d+)\|(\d+)\|(.*)$/s.exec(text);
  if (!m) return;
  const [, mid, iStr, nStr, part] = m;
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
    .catch(() => log('ignored a relay message that does not decrypt with this room ID'));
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
  setStatus('Other side hung up. Waiting...', 'warn');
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
    ['Room', room || '-'],
    ['My id', myId],
    ['Peer id', peerId || '-'],
    ['Signaling', `${signalState} via ${SIGNAL}`],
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
  if (!window.CompressionStream) log('CompressionStream not available: sending signaling uncompressed');
  return missing.length === 0;
}

async function join() {
  ui.errors.textContent = '';
  const id = ui.room.value.trim();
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
  log(`joined room; my id ${myId}`);
  setStatus('Waiting for the other side...', 'warn');
  openSignaling();
  renderDiag();
}

function hangup(sayBye) {
  if (sayBye !== false && peerId && es) sendSafe({type: 'bye', to: peerId});
  closePeer();
  peerId = null;
  if (es) {
    es.close();
    es = null;
  }
  signalState = 'closed';
  partials.clear();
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
window.addEventListener('pagehide', () => { if (peerId && es) hangup(true); });

ui.room.value = params.get('room') || '';
if (!checkSupport()) ui.join.disabled = true;
renderDiag();
