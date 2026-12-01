#!/usr/bin/env node
// deskpro-webcall server: serves public/ over HTTPS and relays WebRTC
// signaling between the two peers of a room. No dependencies (Node stdlib).
//
// Signaling: each peer opens an EventSource on /signal/events?room=R&id=ID
// and POSTs JSON to /signal/send?room=R&id=ID; the server forwards each POST
// to the other peer in the room. Rooms hold at most two peers.
//
// Usage: node server.js [--port 8443] [--cert certs/cert.pem] [--key certs/key.pem]
// ICE servers (optional, for calls across NAT): ICE_SERVERS='[{"urls":"stun:..."}]'
'use strict';

const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const PORT = Number(arg('port', process.env.PORT || 8443));
const CERT = arg('cert', path.join(__dirname, 'certs', 'cert.pem'));
const KEY = arg('key', path.join(__dirname, 'certs', 'key.pem'));
const PUBLIC = path.join(__dirname, 'public');
const KEEPALIVE_MS = 20000; // SSE comment so proxies/WebEngine keep the stream open

let iceServers = [];
if (process.env.ICE_SERVERS) {
  try {
    iceServers = JSON.parse(process.env.ICE_SERVERS);
  } catch (e) {
    console.error('ICE_SERVERS is not valid JSON:', e.message);
    process.exit(1);
  }
}

if (!fs.existsSync(CERT) || !fs.existsSync(KEY)) {
  console.error(`Missing TLS cert/key (${CERT}, ${KEY}).\n` +
    'getUserMedia only works on a secure (HTTPS) origin. Run scripts/make-cert.sh <server-ip> first,\n' +
    'or pass --cert/--key for a certificate the Desk Pro trusts.');
  process.exit(1);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

// room name -> Map(peerId -> SSE response)
const rooms = new Map();

function send(res, msg) {
  res.write(`data: ${JSON.stringify(msg)}\n\n`);
}

function validName(s) {
  return typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s);
}

function handleEvents(req, res, room, id) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });
  const peers = rooms.get(room) || new Map();
  if (peers.size >= 2 && !peers.has(id)) {
    send(res, {type: 'full'});
    res.end();
    return;
  }
  const others = [...peers.keys()].filter(p => p !== id);
  peers.set(id, res);
  rooms.set(room, peers);
  // The newcomer is the "polite" peer in perfect negotiation.
  send(res, {type: 'joined', peers: others, polite: others.length > 0});
  for (const p of others) send(peers.get(p), {type: 'peer-joined', id});
  console.log(`[${room}] ${id} joined (${peers.size}/2)`);

  const keepalive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS);
  req.on('close', () => {
    clearInterval(keepalive);
    if (peers.get(id) !== res) return;
    peers.delete(id);
    for (const other of peers.values()) send(other, {type: 'peer-left', id});
    if (peers.size === 0) rooms.delete(room);
    console.log(`[${room}] ${id} left (${peers.size}/2)`);
  });
}

function handleSend(req, res, room, id) {
  let body = '';
  req.on('data', chunk => {
    body += chunk;
    if (body.length > 256 * 1024) req.destroy(); // SDP is a few KB; refuse junk
  });
  req.on('end', () => {
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      res.writeHead(400).end('bad json');
      return;
    }
    const peers = rooms.get(room);
    if (!peers || !peers.has(id)) {
      res.writeHead(409).end('not in room');
      return;
    }
    let delivered = 0;
    for (const [p, out] of peers) {
      if (p !== id) {
        send(out, {...msg, from: id});
        delivered++;
      }
    }
    res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({delivered}));
  });
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

const server = https.createServer({cert: fs.readFileSync(CERT), key: fs.readFileSync(KEY)}, (req, res) => {
  const url = new URL(req.url, 'https://localhost');
  const room = url.searchParams.get('room');
  const id = url.searchParams.get('id');

  if (url.pathname === '/config.json') {
    res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-cache'});
    res.end(JSON.stringify({iceServers}));
  } else if (url.pathname.startsWith('/signal/')) {
    if (!validName(room) || !validName(id)) {
      res.writeHead(400).end('room and id must be 1-64 chars of A-Z a-z 0-9 _ -');
    } else if (url.pathname === '/signal/events' && req.method === 'GET') {
      handleEvents(req, res, room, id);
    } else if (url.pathname === '/signal/send' && req.method === 'POST') {
      handleSend(req, res, room, id);
    } else {
      res.writeHead(404).end();
    }
  } else if (req.method === 'GET') {
    serveStatic(req, res, url.pathname);
  } else {
    res.writeHead(405).end();
  }
});

server.listen(PORT, () => {
  console.log(`deskpro-webcall on https://0.0.0.0:${PORT}  (ICE servers: ${iceServers.length || 'none, LAN only'})`);
});
