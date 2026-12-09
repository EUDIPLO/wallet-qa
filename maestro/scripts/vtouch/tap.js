// Taps an element by its text through the virtual touchscreen (tap-server.mjs), for wallets
// that ignore Maestro's own taps. Use it like tapOn with a text regex:
//
//   - runScript:
//       file: ../../scripts/vtouch/tap.js
//       env:
//         TEXT: ${output.t.add}
//
// TEXT matches the element's whole text or content-desc, ignoring case (like Maestro).
// Optional: INDEX (which match; default the topmost), TIMEOUT (ms to wait for it, default
// 10000), VTOUCH_URL (default http://127.0.0.1:8790).

const get = (name) => (typeof globalThis[name] === 'undefined' || globalThis[name] === '' ? undefined : globalThis[name]);
const base = String(get('VTOUCH_URL') || 'http://127.0.0.1:8790').replace(/\/+$/, '');
const text = get('TEXT');
if (!text) throw new Error('tap.js needs TEXT, a regex for the element to tap');

const request = { text: String(text) };
if (get('INDEX') !== undefined) request.index = Number(get('INDEX'));
if (get('TIMEOUT') !== undefined) request.timeout = Number(get('TIMEOUT'));

let response;
try {
  response = http.post(base + '/tap', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
} catch (e) {
  throw new Error(
    'No tap helper at ' + base + ' (' + e + '). Start it in a terminal: node maestro/scripts/vtouch/tap-server.mjs',
  );
}
if (!response.ok) {
  let why = response.body;
  try { why = JSON.parse(response.body).error; } catch (e) {}
  throw new Error('Virtual tap on "' + text + '" failed: ' + why);
}
