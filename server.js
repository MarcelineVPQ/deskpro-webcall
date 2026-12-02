#!/usr/bin/env node
// Optional self-hosted signaling relay for deskpro-webcall (Node stdlib, no dependencies).
//
// The page uses https://ntfy.sh by default. Run this instead when ntfy.sh is
// blocked by a firewall, or to keep signaling on your own network. It speaks
// the subset of the ntfy protocol the page uses:
//   GET  /<topic>/sse                 Server-Sent Events: "open", then one "message" per publish
//   GET  /<topic>/json?poll=1&since=S messages since unix time S, one JSON per line (polling fallback)
//   POST /<topic>                     publish the request body (text, max 4096 bytes)
//   GET  /v1/health                   {"healthy":true}
// and also serves the page itself (index.html, check.html, assets/).
//
// Usage (Windows: double-click start-relay.cmd):
//   node server.js [--port 8443] [--name extra-host-or-ip ...]
//   node server.js --cert my.pem --key my-key.pem   (use your own certificate instead)
//   (--break-sse makes /sse fail, for testing the page's polling fallback)
// Without --cert/--key it manages certs/ itself (scripts/make-cert.js): a local CA
// created once (upload certs/ca.pem to the Desk Pro one time), and a server
// certificate re-issued on start whenever this machine's IP addresses change.
// On start it prints the URLs to open on the Desk Pro and the laptop.
'use strict';

const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {ensureCerts} = require('./scripts/make-cert.js');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const PORT = Number(arg('port', process.env.PORT || 8443));
const OWN_CERT = arg('cert', null);
const OWN_KEY = arg('key', null);
const CERT_DIR = path.join(__dirname, 'certs');
const MAX_MESSAGE = 4096;       // same limit as ntfy.sh
const KEEPALIVE_MS = 25000;     // SSE comment so proxies keep the stream open
const KEEP_MESSAGES = 200;      // per topic, for polling clients
const KEEP_SECONDS = 15 * 60;
const BREAK_SSE = process.argv.includes('--break-sse');
const STATIC = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/check.html', 'check.html'],
  ['/assets/app.js', 'assets/app.js'],
  ['/assets/app.css', 'assets/app.css'],
]);
const TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8'};
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

let CERT, KEY, certInfo = null;
if (OWN_CERT || OWN_KEY) {
  if (!OWN_CERT || !OWN_KEY || !fs.existsSync(OWN_CERT) || !fs.existsSync(OWN_KEY)) {
    console.error('--cert and --key must both name existing PEM files.');
    process.exit(1);
  }
  CERT = OWN_CERT;
  KEY = OWN_KEY;
} else {
  const extra = [];
  process.argv.forEach((a, i) => { if (a === '--name' && process.argv[i + 1]) extra.push(process.argv[i + 1]); });
  certInfo = ensureCerts(CERT_DIR, extra);
  CERT = path.join(CERT_DIR, 'cert.pem');
  KEY = path.join(CERT_DIR, 'key.pem');
}

const topics = new Map(); // topic -> Set(res)
const history = new Map(); // topic -> recent messages, for polling

function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function subscribe(req, res, topic) {
  res.writeHead(200, Object.assign({'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache'}, CORS));
  sse(res, 'open', {id: crypto.randomUUID(), time: Math.floor(Date.now() / 1000), event: 'open', topic});
  const subs = topics.get(topic) || new Set();
  subs.add(res);
  topics.set(topic, subs);
  const keepalive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS);
  req.on('close', () => {
    clearInterval(keepalive);
    subs.delete(res);
    if (subs.size === 0) topics.delete(topic);
  });
}

function publish(req, res, topic) {
  const chunks = [];
  let size = 0;
  req.on('data', c => {
    size += c.length;
    if (size > MAX_MESSAGE) {
      res.writeHead(413, CORS).end('message too large');
      req.destroy();
    } else {
      chunks.push(c);
    }
  });
  req.on('end', () => {
    if (res.headersSent) return;
    const msg = {id: crypto.randomUUID(), time: Math.floor(Date.now() / 1000), event: 'message', topic, message: Buffer.concat(chunks).toString('utf8')};
    const subs = topics.get(topic);
    if (subs) for (const s of subs) sse(s, 'message', msg);
    const now = msg.time;
    const kept = (history.get(topic) || []).filter(m => m.time > now - KEEP_SECONDS).slice(-(KEEP_MESSAGES - 1));
    kept.push(msg);
    history.set(topic, kept);
    res.writeHead(200, Object.assign({'Content-Type': 'application/json'}, CORS)).end(JSON.stringify(msg));
  });
}

const server = https.createServer({cert: fs.readFileSync(CERT), key: fs.readFileSync(KEY)}, (req, res) => {
  const {pathname} = new URL(req.url, 'https://localhost');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS).end();
    return;
  }
  if (req.method === 'GET' && STATIC.has(pathname)) {
    const file = path.join(__dirname, STATIC.get(pathname));
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, {'Content-Type': TYPES[path.extname(file)], 'Cache-Control': 'no-cache'}).end(data);
    });
    return;
  }
  if (req.method === 'GET' && pathname === '/v1/health') {
    res.writeHead(200, Object.assign({'Content-Type': 'application/json'}, CORS)).end('{"healthy":true}');
    return;
  }
  const sub = /^\/([A-Za-z0-9_-]{1,64})\/sse$/.exec(pathname);
  if (req.method === 'GET' && sub) {
    if (BREAK_SSE) {
      res.writeHead(503, CORS).end('event stream disabled (--break-sse)');
      return;
    }
    subscribe(req, res, sub[1]);
    return;
  }
  const poll = /^\/([A-Za-z0-9_-]{1,64})\/json$/.exec(pathname);
  if (req.method === 'GET' && poll) {
    const since = Number(new URL(req.url, 'https://localhost').searchParams.get('since')) || 0;
    const lines = (history.get(poll[1]) || []).filter(m => m.time >= since).map(m => JSON.stringify(m) + '\n');
    res.writeHead(200, Object.assign({'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache'}, CORS)).end(lines.join(''));
    return;
  }
  const pub = /^\/([A-Za-z0-9_-]{1,64})$/.exec(pathname);
  if ((req.method === 'POST' || req.method === 'PUT') && pub) {
    publish(req, res, pub[1]);
    return;
  }
  res.writeHead(404, CORS).end('not found');
});

server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use (is the relay already running?). Use --port.` : e.message);
  process.exit(1);
});

server.listen(PORT, () => {
  if (BREAK_SSE) console.log('--break-sse: /sse returns 503 (testing the polling fallback)');
  console.log(`deskpro-webcall relay listening on port ${PORT}\n`);
  if (certInfo) {
    if (certInfo.caCreated) {
      console.log('NEW local CA created. One time only: upload this file to the Desk Pro as a trusted CA,');
      console.log('and trust it on this laptop (see README, "Relay on the work laptop"):');
    } else {
      console.log('Local CA (already set up; upload it again only if the Desk Pro lost it):');
    }
    console.log(`  ${path.join(CERT_DIR, 'ca.pem')}`);
    console.log(`Server certificate ${certInfo.serverIssued ? 'issued' : 'kept'} for: ${certInfo.names.join(', ')}\n`);
    const ips = certInfo.names.filter(n => /^\d+\.\d+\.\d+\.\d+$/.test(n) && n !== '127.0.0.1');
    for (const ip of ips) {
      const base = `https://${ip}:${PORT}`;
      console.log(`If the Desk Pro reaches this laptop as ${ip}:`);
      console.log(`  check:    ${base}/check.html?signal=${base}   (camera + relay tests; verdict should be green)`);
      console.log(`  call:     ${base}/?signal=${base}`);
      console.log(`  Desk Pro: xCommand UserInterface WebView Display Url: "${base}/?signal=${base}"\n`);
    }
  }
  console.log('Leave this window open during the call. Ctrl+C stops the relay.');
});
