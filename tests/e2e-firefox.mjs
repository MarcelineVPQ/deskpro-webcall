// Two headless Firefox sessions (fake camera/mic) call each other through the page:
// connect, both receive video, mute/unmute, hang up. Run via tests/run-e2e.sh.
// usage: node tests/e2e-firefox.mjs <pageUrl>   (geckodrivers on 4444 and 4445)
const page = process.argv[2];
const drivers = ['http://127.0.0.1:4444', 'http://127.0.0.1:4445'];

async function wd(base, method, path, body) {
  const r = await fetch(base + path, {method, headers: {'Content-Type': 'application/json'}, body: body ? JSON.stringify(body) : undefined});
  const j = await r.json();
  if (j.value && j.value.error) throw new Error(`${path}: ${j.value.error} ${j.value.message}`);
  return j.value;
}

async function session(base) {
  const v = await wd(base, 'POST', '/session', {capabilities: {alwaysMatch: {
    acceptInsecureCerts: true,
    'moz:firefoxOptions': {args: ['-headless'], prefs: {
      'media.navigator.streams.fake': true,
      'media.navigator.permission.disabled': true,
      'media.autoplay.default': 0,
    }},
  }}});
  const id = v.sessionId;
  const run = (script, args = []) => wd(base, 'POST', `/session/${id}/execute/sync`, {script, args});
  return {id, base, run, go: url => wd(base, 'POST', `/session/${id}/url`, {url}), quit: () => wd(base, 'DELETE', `/session/${id}`)};
}

const snapshot = `
  const v = document.getElementById('remote');
  const rows = [...document.querySelectorAll('#diagList dt, #diagList dd')].map(e => e.textContent);
  return {
    status: document.getElementById('status').textContent,
    errors: document.getElementById('errors').textContent,
    conn: window.pc ? window.pc.connectionState : null,
    remoteW: v.videoWidth, remoteH: v.videoHeight, remoteTime: v.currentTime,
    mute: document.getElementById('mute').textContent,
    audioEnabled: (document.getElementById('local').srcObject || {getAudioTracks: () => []}).getAudioTracks().map(t => t.enabled),
    diag: rows.join(' | '),
    log: [...document.querySelectorAll('#log li')].map(l => l.textContent).reverse(),
  };`;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const [a, b] = await Promise.all(drivers.map(session));
let ok = false;
try {
  await Promise.all([a.go(page), b.go(page)]);
  for (const s of [a, b]) await s.run(`document.getElementById('diagToggle').click(); document.getElementById('join').click();`);
  let sa, sb;
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    [sa, sb] = await Promise.all([a.run(snapshot), b.run(snapshot)]);
    if (sa.conn === 'connected' && sb.conn === 'connected' && sa.remoteW > 0 && sb.remoteW > 0 && sa.remoteTime > 1 && sb.remoteTime > 1) {
      ok = true;
      break;
    }
  }
  await sleep(2500); // let a couple of stats samples land
  [sa, sb] = await Promise.all([a.run(snapshot), b.run(snapshot)]);
  for (const [n, s] of [['A', sa], ['B', sb]]) {
    console.log(`--- ${n}: status="${s.status}" conn=${s.conn} remote=${s.remoteW}x${s.remoteH} t=${s.remoteTime.toFixed(1)}s errors="${s.errors.trim()}"`);
    console.log('diag:', s.diag);
    console.log('log:\n  ' + s.log.join('\n  '));
  }
  console.log(ok ? 'CONNECTED: both sides receiving video' : 'FAILED to connect');

  await a.run(`document.getElementById('mute').click();`);
  const am = await a.run(snapshot);
  console.log(`mute: button="${am.mute}" audioEnabled=${JSON.stringify(am.audioEnabled)}`);
  await a.run(`document.getElementById('mute').click();`);
  const au = await a.run(snapshot);
  console.log(`unmute: button="${au.mute}" audioEnabled=${JSON.stringify(au.audioEnabled)}`);

  await a.run(`document.getElementById('hangup').click();`);
  let ha, hb;
  for (let i = 0; i < 15; i++) {  // polling transport can take a few seconds to deliver "bye"
    await sleep(1000);
    [ha, hb] = await Promise.all([a.run(snapshot), b.run(snapshot)]);
    if (hb.conn === null) break;
  }
  console.log(`hangup: A status="${ha.status}" conn=${ha.conn} | B status="${hb.status}" conn=${hb.conn}`);
} finally {
  await Promise.allSettled([a.quit(), b.quit()]);
}
process.exit(ok ? 0 : 1);
