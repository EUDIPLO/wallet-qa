#!/usr/bin/env node
// Taps Android screen elements by their text through a virtual touchscreen, for wallets that
// ignore Maestro's taps (d-you ignores every injected touch: Maestro's, `adb shell input`).
//
//   node maestro/scripts/vtouch/tap-server.mjs        # keep running while the flows run
//
// Maestro flows call it with tap.js (POST /tap {"text": "<regex>"}). The helper reads the
// screen from Maestro's own driver on the phone (gRPC on device port 7001, which runs while a
// flow or Maestro Studio is connected; the port is looked up each time), finds the element whose text or content-desc matches
// the whole regex (ignoring case, like Maestro's selectors), and taps its centre on a virtual
// HID touchscreen (vtouch.sh over /dev/uhid). Android treats that device like the phone's own
// touchscreen, so the wallet sees a finger.
//
// Environment: VTOUCH_PORT (default 8790), ANDROID_SERIAL (default: the only device), ADB (path
// to adb; default: the Android SDK's platform-tools, then the first adb on PATH).
// Needs adb and Node 20+. No packages.

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import http2 from 'node:http2';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.VTOUCH_PORT || 8790);
const REMOTE = '/data/local/tmp/vtouch';
const DRIVER_PORT = 7001; // Maestro's driver on the phone (maestro_android.proto)

// adb is run by its full path, found once at start, so that a later change of PATH or of the
// working directory cannot swap in another program.
function findAdb() {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const sdks = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT,
    join(homedir(), 'Library/Android/sdk'), join(homedir(), 'Android/Sdk')].filter(Boolean);
  const candidates = [
    process.env.ADB,
    ...sdks.map((sdk) => join(sdk, 'platform-tools', exe)),
    ...(process.env.PATH || '').split(delimiter).filter(Boolean).map((dir) => join(dir, exe)),
  ].filter(Boolean).map((file) => resolve(file));
  const found = candidates.find((file) => existsSync(file));
  if (!found) fail('adb not found: set ADB to its path, or ANDROID_HOME to the Android SDK');
  return found;
}
const ADB = findAdb();

const adbArgs = () => (serial ? ['-s', serial] : []);
const adb = (...args) =>
  execFileSync(ADB, [...adbArgs(), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let serial = process.env.ANDROID_SERIAL;
if (!serial) {
  const devices = execFileSync(ADB, ['devices'], { encoding: 'utf8' })
    .split('\n').slice(1).map((l) => l.split('\t')).filter((p) => p[1] === 'device').map((p) => p[0]);
  if (devices.length !== 1)
    fail(`Found ${devices.length} Android devices; set ANDROID_SERIAL to one of: ${devices.join(', ') || '(none)'}`);
  serial = devices[0];
}

// UHID_CREATE2 for a one-finger multitouch digitizer. Report 1: tip switch, padding, contact
// id, X, Y (0..32767), contact count. The contact id makes the kernel's hid-multitouch driver
// take the device and mark it INPUT_PROP_DIRECT; without it Android sees a mouse pointer.
const DESCRIPTOR = Buffer.from([
  0x05, 0x0d, 0x09, 0x04, 0xa1, 0x01, //            Digitizer, Touch Screen, Application
  0x85, 0x01, 0x09, 0x22, 0xa1, 0x02, //              Report 1, Finger, Logical
  0x15, 0x00, 0x25, 0x01, 0x75, 0x01, 0x95, 0x01,
  0x09, 0x42, 0x81, 0x02, //                            Tip Switch
  0x75, 0x07, 0x81, 0x03, //                            padding
  0x25, 0x0f, 0x75, 0x08, 0x09, 0x51, 0x81, 0x02, //    Contact Identifier
  0x05, 0x01, 0x26, 0xff, 0x7f, 0x75, 0x10,
  0x09, 0x30, 0x81, 0x02, //                            X
  0x09, 0x31, 0x81, 0x02, //                            Y
  0xc0,
  0x05, 0x0d, 0x25, 0x0a, 0x75, 0x08, 0x09, 0x54, 0x81, 0x02, // Contact Count
  0xc0,
]);

function createEvent() {
  const head = Buffer.alloc(4 + 128 + 64 + 64 + 2 + 2 + 16);
  let o = head.writeUInt32LE(11, 0); // UHID_CREATE2
  head.write('wallet-qa-touch', o); o += 128;
  head.write('wallet-qa', o); o += 64 + 64; // phys, uniq
  o = head.writeUInt16LE(DESCRIPTOR.length, o);
  o = head.writeUInt16LE(0x06, o); // BUS_VIRTUAL
  o = head.writeUInt32LE(0x1209, o); // vendor
  o = head.writeUInt32LE(0x0001, o); // product
  o = head.writeUInt32LE(1, o); // version
  head.writeUInt32LE(0, o); // country
  return Buffer.concat([head, DESCRIPTOR]);
}

// --- the virtual touchscreen on the phone -------------------------------------------------
const local = mkdtempSync(join(tmpdir(), 'vtouch-'));
writeFileSync(join(local, 'create.bin'), createEvent());
adb('shell', 'mkdir', '-p', REMOTE);
adb('push', join(local, 'create.bin'), join(HERE, 'vtouch.sh'), `${REMOTE}/`);

const touch = spawn(ADB, [...adbArgs(), 'shell', 'sh', `${REMOTE}/vtouch.sh`], { stdio: ['pipe', 'pipe', 'inherit'] });
let lineWaiters = [];
let buffered = '';
touch.stdout.on('data', (chunk) => {
  buffered += chunk;
  let i;
  while ((i = buffered.indexOf('\n')) >= 0) {
    const line = buffered.slice(0, i).trim();
    buffered = buffered.slice(i + 1);
    const waiter = lineWaiters.shift();
    if (waiter) waiter(line);
  }
});
touch.on('exit', (code) => fail(`The virtual touchscreen on ${serial} stopped (exit ${code}).`));
const nextLine = (ms) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The virtual touchscreen did not answer')), ms);
    lineWaiters.push((line) => { clearTimeout(timer); resolve(line); });
  });

// --- the screen, from Maestro's driver ----------------------------------------------------
// Maestro Studio runs the driver on device port 7001; `maestro test` picks a random port per
// session. Find the port the driver app (dev.mobile.maestro) listens on, and forward to it.
let forward = null; // { device, local }

function driverPort() {
  const uids = adb('shell', 'pm', 'list', 'packages', '-U', 'dev.mobile.maestro')
    .split('\n').map((l) => /uid:(\d+)/.exec(l)?.[1]).filter(Boolean);
  const listening = adb('shell', 'cat', '/proc/net/tcp6', '/proc/net/tcp')
    .split('\n').map((l) => l.trim().split(/\s+/))
    .filter((f) => f[3] === '0A' && uids.includes(f[7])) // LISTEN, owned by the driver
    .map((f) => parseInt(f[1].split(':').pop(), 16));
  if (!listening.length)
    throw Object.assign(new Error('Maestro\'s driver is not running on the phone; taps work only while a flow (or Maestro Studio) runs'), { status: 503 });
  return listening.includes(DRIVER_PORT) ? DRIVER_PORT : listening[0];
}

function connectDriver() {
  const device = driverPort();
  if (forward?.device === device) return forward.local;
  dropForward();
  forward = { device, local: Number(adb('forward', 'tcp:0', `tcp:${device}`)) };
  return forward.local;
}

function dropForward() {
  if (!forward) return;
  try { adb('forward', '--remove', `tcp:${forward.local}`); } catch {}
  forward = null;
}

async function viewHierarchy() {
  try {
    return await fetchHierarchy(connectDriver());
  } catch (e) {
    if (e.status) throw e;
    dropForward(); // the driver may have restarted on another port
    return fetchHierarchy(connectDriver());
  }
}

function fetchHierarchy(port) {
  return new Promise((resolve, reject) => {
    const client = http2.connect(`http://127.0.0.1:${port}`);
    client.on('error', reject);
    const req = client.request({
      ':method': 'POST',
      ':path': '/maestro_android.MaestroDriver/viewHierarchy',
      'content-type': 'application/grpc',
      te: 'trailers',
    });
    const chunks = [];
    let grpcStatus = '0';
    let grpcMessage = '';
    req.on('response', (h) => { if (h['grpc-status']) { grpcStatus = h['grpc-status']; grpcMessage = h['grpc-message'] || ''; } });
    req.on('trailers', (t) => { grpcStatus = t['grpc-status'] ?? grpcStatus; grpcMessage = t['grpc-message'] || grpcMessage; });
    req.on('data', (d) => chunks.push(d));
    req.on('error', reject);
    req.on('end', () => {
      client.close();
      if (grpcStatus !== '0') return reject(new Error(`Maestro's driver answered gRPC status ${grpcStatus} ${grpcMessage}`));
      // One gRPC frame (5-byte header) holding ViewHierarchyResponse { string hierarchy = 1; }.
      const all = Buffer.concat(chunks);
      if (all.length < 6) return reject(new Error(`Empty answer from Maestro's driver on port ${port}`));
      const body = all.subarray(5);
      if (all[0] !== 0 || body[0] !== 0x0a)
        return reject(Object.assign(new Error('Unexpected answer from Maestro\'s driver; did the Maestro version change? (maestro_android.proto)'), { status: 502 }));
      let len = 0, shift = 0, i = 1, b;
      do { b = body[i++]; len += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80);
      resolve(body.subarray(i, i + len).toString('utf8'));
    });
    req.end(Buffer.alloc(5)); // empty ViewHierarchyRequest
  });
}

const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
      : { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()]);

function findAll(xml, pattern) {
  const re = new RegExp(`^(?:${pattern})$`, 'is');
  const found = [];
  for (const [, attrs] of xml.matchAll(/<node\b([^>]*)>/g)) {
    const a = {};
    for (const [, k, v] of attrs.matchAll(/([\w-]+)="([^"]*)"/g)) a[k] = decode(v);
    if (a['visible-to-user'] === 'false') continue;
    const m = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(a.bounds || '');
    if (!m) continue;
    const [x1, y1, x2, y2] = m.slice(1).map(Number);
    if (x2 <= x1 || y2 <= y1) continue;
    const label = [a.text, a['content-desc'], a.hintText].find((t) => t && re.test(t));
    if (label) found.push({ label, x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) });
  }
  return found;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Waits up to `timeout` ms for the element, then taps it. With several matches it taps the
// last one in the hierarchy (the topmost: a dialog or sheet over the screen), or `index`.
async function tap({ text, index, timeout = 10000 }) {
  if (!text) throw Object.assign(new Error('Give "text", a regex for the element\'s text'), { status: 400 });
  const until = Date.now() + timeout;
  let matches = [];
  for (;;) {
    matches = findAll(await viewHierarchy(), text);
    if (matches.length || Date.now() >= until) break;
    await sleep(400);
  }
  if (!matches.length) throw Object.assign(new Error(`No element with text "${text}" on screen after ${timeout} ms`), { status: 404 });
  const target = index == null ? matches[matches.length - 1] : matches[index];
  if (!target) throw Object.assign(new Error(`Only ${matches.length} elements match "${text}"; no index ${index}`), { status: 404 });
  touch.stdin.write(`tap ${target.x} ${target.y}\n`);
  await nextLine(5000);
  return target;
}

// --- HTTP for the flows -------------------------------------------------------------------
const server = createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === 'GET' && req.url === '/health') return send(200, { ok: true, serial });
    if (req.method !== 'POST' || req.url !== '/tap') return send(404, { error: 'POST /tap or GET /health' });
    let raw = '';
    for await (const c of req) raw += c;
    const target = await tap(JSON.parse(raw || '{}'));
    console.log(`tapped "${target.label}" at ${target.x},${target.y}`);
    send(200, target);
  } catch (e) {
    console.error(`tap failed: ${e.message}`);
    send(e.status || 500, { error: e.message });
  }
});

await nextLine(15000).then((line) => {
  if (!line.startsWith('ready')) fail(`The virtual touchscreen did not start: ${line}`);
});
server.listen(PORT, '127.0.0.1', () =>
  console.log(`Virtual touchscreen on ${serial} (${ADB}); taps by text at http://127.0.0.1:${PORT}/tap (Ctrl-C stops it)`));

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  dropForward();
  touch.removeAllListeners('exit');
  touch.stdin.end('quit\n');
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

function fail(message) {
  console.error(message);
  process.exit(1);
}
