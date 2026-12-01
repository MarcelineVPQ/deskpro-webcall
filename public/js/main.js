/*
 *  Based on the WebRTC samples getUserMedia demo
 *  (https://github.com/webrtc/samples/tree/gh-pages/src/content/getusermedia/gum).
 *  Copyright (c) 2015 The WebRTC project authors. All Rights Reserved.
 *  Use of this source code is governed by a BSD-style license
 *  that can be found in LICENSE-webrtc-samples.md.
 *
 *  Extended into a two-party call: camera + mic via getUserMedia, an
 *  RTCPeerConnection using the "perfect negotiation" pattern, and signaling
 *  over EventSource (receive) + fetch POST (send) to server.js.
 */
'use strict';

// Kept on window like the original sample, for inspection from remote devtools.
const constraints = window.constraints = {
  audio: true, // echoCancellation etc. are on by default
  video: true
};

const $ = sel => document.querySelector(sel);
const localVideo = $('#local');
const remoteVideo = $('#remote');
const startBtn = $('#startCamera');
const callBtn = $('#call');
const hangupBtn = $('#hangup');
const muteBtn = $('#mute');
const roomInput = $('#room');

const myId = Math.random().toString(36).slice(2, 10);
let localStream = null;
let pc = null;
let events = null;
let room = null;
let polite = false;
let makingOffer = false;
let ignoreOffer = false;
let iceServers = [];

function setStatus(text) {
  $('#status').textContent = text;
}

function errorMsg(msg, error) {
  const p = document.createElement('p');
  p.textContent = msg;
  $('#errorMsg').appendChild(p);
  if (typeof error !== 'undefined') {
    console.error(error);
  }
}

function handleError(error) {
  if (error.name === 'OverconstrainedError') {
    errorMsg(`OverconstrainedError: no device satisfies ${JSON.stringify(constraints)}`);
  } else if (error.name === 'NotAllowedError') {
    errorMsg('NotAllowedError: camera/microphone permission was not granted to this page. ' +
      'On a Desk Pro, check that the WebEngine is allowed to use the camera and microphone.');
  } else if (error.name === 'NotFoundError') {
    errorMsg('NotFoundError: no camera or microphone was exposed to this page.');
  }
  errorMsg(`getUserMedia error: ${error.name}`, error);
}

async function startCamera() {
  if (!window.isSecureContext) {
    errorMsg('This page is not a secure context (HTTPS), so the browser blocks getUserMedia.');
    return;
  }
  try {
    localStream = await navigator.mediaDevices.getUserMedia(constraints);
    window.stream = localStream;
    localVideo.srcObject = localStream;
    const v = localStream.getVideoTracks()[0];
    const a = localStream.getAudioTracks()[0];
    console.log('Got stream with constraints:', constraints);
    console.log(`Using video device: ${v ? v.label : 'none'}, audio device: ${a ? a.label : 'none'}`);
    startBtn.disabled = true;
    callBtn.disabled = false;
    muteBtn.disabled = !a;
    setStatus('Camera on. Enter a room and press Call.');
  } catch (e) {
    handleError(e);
  }
}

async function signal(msg) {
  const res = await fetch(`/signal/send?room=${encodeURIComponent(room)}&id=${myId}`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(msg),
  });
  if (!res.ok) throw new Error(`signal ${res.status}: ${await res.text()}`);
}

function createPeerConnection() {
  pc = new RTCPeerConnection({iceServers});
  window.pc = pc;
  for (const track of localStream.getTracks()) pc.addTrack(track, localStream);

  pc.ontrack = ({streams}) => {
    if (remoteVideo.srcObject !== streams[0]) remoteVideo.srcObject = streams[0];
  };
  pc.onicecandidate = ({candidate}) => {
    signal({type: 'candidate', candidate}).catch(e => errorMsg(e.message, e));
  };
  pc.onnegotiationneeded = async () => {
    try {
      makingOffer = true;
      await pc.setLocalDescription();
      await signal({type: 'description', description: pc.localDescription});
    } catch (e) {
      errorMsg(`Negotiation failed: ${e.message}`, e);
    } finally {
      makingOffer = false;
    }
  };
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    setStatus({
      new: 'Connecting...',
      connecting: 'Connecting...',
      connected: `In call (room ${room})`,
      disconnected: 'Connection interrupted, retrying...',
      failed: 'Call failed: no media path between the two sides (see README: ICE servers)',
      closed: 'Call ended',
    }[s] || s);
  };
}

async function onSignal(msg) {
  switch (msg.type) {
    case 'full':
      errorMsg(`Room "${room}" already has two people in it.`);
      teardown('Room full');
      break;
    case 'joined':
      polite = msg.polite;
      if (msg.peers.length) {
        createPeerConnection();
      } else {
        setStatus(`Waiting for the other side to join room "${room}"...`);
      }
      break;
    case 'peer-joined':
      if (pc) closePeer(); // stale connection from a previous peer
      createPeerConnection();
      break;
    case 'peer-left':
      closePeer();
      setStatus(`Other side left. Waiting in room "${room}"...`);
      break;
    case 'description': {
      if (!pc) createPeerConnection();
      const desc = msg.description;
      const collision = desc.type === 'offer' && (makingOffer || pc.signalingState !== 'stable');
      ignoreOffer = !polite && collision;
      if (ignoreOffer) return;
      await pc.setRemoteDescription(desc);
      if (desc.type === 'offer') {
        await pc.setLocalDescription();
        await signal({type: 'description', description: pc.localDescription});
      }
      break;
    }
    case 'candidate':
      if (!pc) return;
      try {
        await pc.addIceCandidate(msg.candidate);
      } catch (e) {
        if (!ignoreOffer) throw e;
      }
      break;
  }
}

async function call() {
  room = roomInput.value.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(room)) {
    errorMsg('Room name: 1-64 letters, digits, _ or -');
    return;
  }
  try {
    iceServers = (await (await fetch('/config.json')).json()).iceServers || [];
  } catch (e) {
    errorMsg(`Could not load /config.json: ${e.message}`, e);
    return;
  }
  callBtn.disabled = true;
  roomInput.disabled = true;
  hangupBtn.disabled = false;
  setStatus(`Joining room "${room}"...`);

  events = new EventSource(`/signal/events?room=${encodeURIComponent(room)}&id=${myId}`);
  events.onmessage = e => onSignal(JSON.parse(e.data)).catch(err => errorMsg(err.message, err));
  events.onerror = () => {
    if (events && events.readyState === EventSource.CONNECTING) setStatus('Signaling server unreachable, retrying...');
  };
}

function closePeer() {
  if (pc) {
    pc.close();
    pc = null;
    window.pc = null;
  }
  remoteVideo.srcObject = null;
  makingOffer = false;
  ignoreOffer = false;
}

function teardown(statusText) {
  closePeer();
  if (events) {
    events.close();
    events = null;
  }
  callBtn.disabled = !localStream;
  roomInput.disabled = false;
  hangupBtn.disabled = true;
  setStatus(statusText);
}

function toggleMute() {
  const tracks = localStream.getAudioTracks();
  const muted = tracks.every(t => !t.enabled);
  for (const t of tracks) t.enabled = muted;
  muteBtn.textContent = muted ? 'Mute' : 'Unmute';
}

startBtn.addEventListener('click', startCamera);
callBtn.addEventListener('click', call);
hangupBtn.addEventListener('click', () => teardown('Call ended'));
muteBtn.addEventListener('click', toggleMute);
window.addEventListener('pagehide', () => teardown('Call ended'));
