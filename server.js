#!/usr/bin/env node
// Optional self-hosted signaling relay for deskpro-webcall (Node stdlib, no dependencies).
//
// The page uses https://ntfy.sh by default. Run this instead when ntfy.sh is
// blocked by a firewall, or to keep signaling on your own network. It speaks
// the subset of the ntfy protocol the page uses:
//   GET  /<topic>/sse   Server-Sent Events: "open", then one "message" per publish
//   POST /<topic>       publish the request body (text, max 4096 bytes)
// and also serves the page itself (index.html, check.html, assets/).
//
// Usage:
//   scripts/make-cert.sh <server-ip>       # once; trust certs/ca.pem on the Desk Pro
//   node server.js [--port 8443] [--cert certs/cert.pem] [--key certs/key.pem]
// Then open https://<server-ip>:8443/?signal=https://<server-ip>:8443 on both clients
// (or the GitHub Pages URL with the same ?signal= parameter).
'use strict';

const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const PORT = Number(arg('port', process.env.PORT || 8443));
const CERT = arg('cert', path.join(__dirname, 'certs', 'cert.pem'));
const KEY = arg('key', path.join(__dirname, 'certs', 'key.pem'));
const MAX_MESSAGE = 4096;       // same limit as ntfy.sh
const KEEPALIVE_MS = 25000;     // SSE comment so proxies keep the stream open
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

if (!fs.existsSync(CERT) || !fs.existsSync(KEY)) {
  console.error(`Missing TLS cert/key (${CERT}, ${KEY}).\n` +
    'Browsers only allow camera access and mixed requests from HTTPS. Run scripts/make-cert.sh <server-ip> first,\n' +
    'or pass --cert/--key for a certificate the Desk Pro trusts.');
  process.exit(1);
}

const topics = new Map(); // topic -> Set(res)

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
  const sub = /^\/([A-Za-z0-9_-]{1,64})\/sse$/.exec(pathname);
  if (req.method === 'GET' && sub) {
    subscribe(req, res, sub[1]);
    return;
  }
  const pub = /^\/([A-Za-z0-9_-]{1,64})$/.exec(pathname);
  if ((req.method === 'POST' || req.method === 'PUT') && pub) {
    publish(req, res, pub[1]);
    return;
  }
  res.writeHead(404, CORS).end('not found');
});

server.listen(PORT, () => {
  console.log(`deskpro-webcall relay on https://0.0.0.0:${PORT}  (open https://<this-ip>:${PORT}/?signal=https://<this-ip>:${PORT})`);
});
