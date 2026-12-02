#!/usr/bin/env node
// Local CA + server certificate for the deskpro-webcall relay, in pure Node
// (no openssl needed, so it works the same on Windows, macOS and Linux).
//
//   node scripts/make-cert.js [--dir certs] [--name extra-host-or-ip ...]
//
// Files in --dir (default certs/):
//   ca.pem / ca-key.pem      the local CA. Created once; upload ca.pem to the Desk Pro
//                            (and trust it on the laptop) one time only.
//   cert.pem / key.pem       the server certificate, signed by the CA. Re-issued
//                            whenever this machine's IP addresses are no longer all
//                            covered, or it is within 30 days of expiry.
//   cert-names.json          the names/IPs the server certificate covers.
//
// server.js calls ensureCerts() on every start, so an IP change from DHCP only
// needs a relay restart, never a new upload to the Desk Pro.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CA_DAYS = 3650;
const SERVER_DAYS = 397;        // browsers reject longer-lived server certificates
const RENEW_BEFORE_DAYS = 30;

// ---------- minimal DER encoder ----------

function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
const explicit = (n, ...p) => tlv(0xa0 + n, ...p);
const bool = v => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const octets = b => tlv(0x04, b);
const utf8 = s => tlv(0x0c, Buffer.from(s, 'utf8'));
const bits = (b, unused = 0) => tlv(0x03, Buffer.from([unused]), b);

function int(buf) {
  let b = buf;
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}

function oid(str) {
  const p = str.split('.').map(Number);
  const out = [40 * p[0] + p[1]];
  for (const v of p.slice(2)) {
    const chunk = [v & 0x7f];
    for (let x = Math.floor(v / 128); x > 0; x = Math.floor(x / 128)) chunk.unshift(0x80 | (x & 0x7f));
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

function time(d) {
  const z = n => String(n).padStart(2, '0');
  const body = `${z(d.getUTCMonth() + 1)}${z(d.getUTCDate())}${z(d.getUTCHours())}${z(d.getUTCMinutes())}${z(d.getUTCSeconds())}Z`;
  const y = d.getUTCFullYear();
  return y < 2050 ? tlv(0x17, Buffer.from(z(y % 100) + body)) : tlv(0x18, Buffer.from(y + body));
}

const OID = {
  ecdsaSha256: '1.2.840.10045.4.3.2',
  cn: '2.5.4.3',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  subjectKeyId: '2.5.29.14',
  authorityKeyId: '2.5.29.35',
  serverAuth: '1.3.6.1.5.5.7.3.1',
};

const name = cn => seq(set(seq(oid(OID.cn), utf8(cn))));
const ext = (id, critical, value) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));

function keyId(publicKey) {
  // SHA-1 of the subjectPublicKey bits (RFC 5280 method 1). SPKI DER for P-256 ends with the 65-byte point.
  const spki = publicKey.export({type: 'spki', format: 'der'});
  return crypto.createHash('sha1').update(spki.subarray(spki.length - 65)).digest();
}

function isIp(s) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(s) || s.includes(':');
}

function ipBytes(s) {
  if (!s.includes(':')) return Buffer.from(s.split('.').map(Number));
  // IPv6: expand "::" then pack 8 groups
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  return Buffer.concat(groups.map(g => { const b = Buffer.alloc(2); b.writeUInt16BE(parseInt(g, 16)); return b; }));
}

function san(names) {
  return seq(...names.map(n => isIp(n)
    ? tlv(0x87, ipBytes(n))                    // [7] iPAddress
    : tlv(0x82, Buffer.from(n, 'ascii'))));    // [2] dNSName
}

function certificate({subject, issuer, publicKey, signingKey, days, extensions}) {
  const now = new Date(Date.now() - 5 * 60 * 1000); // tolerate small clock skew
  const until = new Date(now.getTime() + days * 86400000);
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  const algo = seq(oid(OID.ecdsaSha256));
  const tbs = seq(
    explicit(0, int(Buffer.from([2]))),       // v3
    int(serial),
    algo,
    name(issuer),
    seq(time(now), time(until)),
    name(subject),
    publicKey.export({type: 'spki', format: 'der'}),
    explicit(3, seq(...extensions)),
  );
  const sig = crypto.sign('sha256', tbs, signingKey); // DER-encoded ECDSA signature
  return seq(tbs, algo, bits(sig));
}

function pem(der, label) {
  const b64 = der.toString('base64').replace(/.{1,64}/g, '$&\n');
  return `-----BEGIN ${label}-----\n${b64}-----END ${label}-----\n`;
}

// ---------- what this machine should be reachable as ----------

function localNames(extra = []) {
  const names = new Set(['localhost', '127.0.0.1', os.hostname().toLowerCase()]);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' || a.family === 4) names.add(a.address);
    }
  }
  for (const n of extra) names.add(n.toLowerCase());
  return [...names];
}

// ---------- create / renew ----------

function ensureCerts(dir, extraNames = []) {
  fs.mkdirSync(dir, {recursive: true});
  const f = n => path.join(dir, n);
  const result = {dir, caCreated: false, serverIssued: false, names: localNames(extraNames)};

  let caKey, caCert;
  if (fs.existsSync(f('ca.pem')) && fs.existsSync(f('ca-key.pem'))) {
    caKey = crypto.createPrivateKey(fs.readFileSync(f('ca-key.pem')));
    caCert = new crypto.X509Certificate(fs.readFileSync(f('ca.pem')));
  } else {
    const kp = crypto.generateKeyPairSync('ec', {namedCurve: 'P-256'});
    const id = keyId(kp.publicKey);
    const der = certificate({
      subject: 'deskpro-webcall local CA', issuer: 'deskpro-webcall local CA',
      publicKey: kp.publicKey, signingKey: kp.privateKey, days: CA_DAYS,
      extensions: [
        ext(OID.basicConstraints, true, seq(bool(true))),
        ext(OID.keyUsage, true, bits(Buffer.from([0x06]), 1)),     // keyCertSign, cRLSign
        ext(OID.subjectKeyId, false, octets(id)),
      ],
    });
    fs.writeFileSync(f('ca-key.pem'), kp.privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600});
    fs.writeFileSync(f('ca.pem'), pem(der, 'CERTIFICATE'));
    caKey = kp.privateKey;
    caCert = new crypto.X509Certificate(fs.readFileSync(f('ca.pem')));
    result.caCreated = true;
  }

  let covered = [];
  let expiresSoon = true;
  if (fs.existsSync(f('cert.pem')) && fs.existsSync(f('key.pem')) && fs.existsSync(f('cert-names.json'))) {
    covered = JSON.parse(fs.readFileSync(f('cert-names.json'), 'utf8'));
    const cert = new crypto.X509Certificate(fs.readFileSync(f('cert.pem')));
    expiresSoon = new Date(cert.validTo).getTime() - Date.now() < RENEW_BEFORE_DAYS * 86400000;
    if (!cert.checkIssued(caCert) || !cert.verify(caCert.publicKey)) expiresSoon = true; // CA was replaced
  }
  const missing = result.names.filter(n => !covered.includes(n));
  if (result.caCreated || expiresSoon || missing.length) {
    const kp = crypto.generateKeyPairSync('ec', {namedCurve: 'P-256'});
    const cn = result.names.find(n => isIp(n) && n !== '127.0.0.1') || os.hostname();
    const der = certificate({
      subject: cn, issuer: 'deskpro-webcall local CA',
      publicKey: kp.publicKey, signingKey: caKey, days: SERVER_DAYS,
      extensions: [
        ext(OID.basicConstraints, true, seq()),
        ext(OID.keyUsage, true, bits(Buffer.from([0x80]), 7)),     // digitalSignature
        ext(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
        ext(OID.subjectAltName, false, san(result.names)),
        ext(OID.subjectKeyId, false, octets(keyId(kp.publicKey))),
        ext(OID.authorityKeyId, false, seq(tlv(0x80, keyId(caCert.publicKey)))),
      ],
    });
    fs.writeFileSync(f('key.pem'), kp.privateKey.export({type: 'pkcs8', format: 'pem'}), {mode: 0o600});
    fs.writeFileSync(f('cert.pem'), pem(der, 'CERTIFICATE'));
    fs.writeFileSync(f('cert-names.json'), JSON.stringify(result.names, null, 2) + '\n');
    result.serverIssued = true;
  } else {
    result.names = covered;
  }
  return result;
}

module.exports = {ensureCerts, localNames};

if (require.main === module) {
  const argv = process.argv.slice(2);
  let dir = path.join(__dirname, '..', 'certs');
  const extra = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir') dir = argv[++i];
    else if (argv[i] === '--name') extra.push(argv[++i]);
    else {
      console.error('usage: node scripts/make-cert.js [--dir certs] [--name host-or-ip ...]');
      process.exit(2);
    }
  }
  const r = ensureCerts(path.resolve(dir), extra);
  console.log(`${r.caCreated ? 'Created CA' : 'Kept CA'}: ${path.join(r.dir, 'ca.pem')}`);
  console.log(`${r.serverIssued ? 'Issued' : 'Kept'} server certificate for: ${r.names.join(', ')}`);
}
