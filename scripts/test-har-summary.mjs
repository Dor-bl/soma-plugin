import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  detail, inWindow, isFailed, isSensitiveKey, maskBody, maskHeader, maskText, maskUrl, parseArgs, parseHar, readHar, resolveAround, selectRows, summary,
} from './har-summary.mjs';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl';

// Key names: credentials and session values are masked, ordinary fields are not
for (const name of ['Authorization', 'Cookie', 'Set-Cookie', 'X-Api-Key', 'api_key', 'access_token', 'password', 'otp', 'X-CSRF-Token', 'session_id', 'key', 'subscription-key']) {
  assert.ok(isSensitiveKey(name), name);
}
for (const name of ['Content-Type', 'Accept', 'status', 'error', 'message', 'code', 'monkey', 'id']) {
  assert.ok(!isSensitiveKey(name), name);
}

// Value patterns, whatever the key
assert.equal(maskText(`Bearer ${JWT}`), 'Bearer [REDACTED]');
assert.equal(maskText(`token in text ${JWT} end`), 'token in text [REDACTED] end');
assert.equal(maskText('mail tester@example.com now'), 'mail [REDACTED] now');
assert.equal(maskText('card 4111 1111 1111 1111 ok'), 'card [REDACTED] ok');
assert.equal(maskText('at 1734249600000 ms'), 'at 1734249600000 ms', 'a timestamp that fails the Luhn check stays');
assert.equal(maskText('HTTP 503 Service Unavailable'), 'HTTP 503 Service Unavailable');
assert.equal(maskText('basic login flow'), 'basic login flow');

// URLs: user info and sensitive query values masked, the rest kept for triage
assert.equal(
  maskUrl('https://user:pw@api.example.com/v1/login?client=android&access_token=abc123&page=2#id_token=xyz'),
  'https://[REDACTED]@api.example.com/v1/login?client=android&access_token=[REDACTED]&page=2#id_token=[REDACTED]',
);
assert.equal(maskUrl('https://api.example.com/users/tester@example.com'), 'https://api.example.com/users/[REDACTED]');
assert.equal(maskUrl('not a url token=1'), 'not a url token=1');
// Percent-encoded values are checked decoded; OAuth codes and nonces in URLs are masked
assert.equal(
  maskUrl('https://api.example.com/users/alice%40example.com?email=alice%40example.com&q=ok%20go&code=AUTH123&nonce=n1'),
  'https://api.example.com/users/[REDACTED]?email=[REDACTED]&q=ok%20go&code=[REDACTED]&nonce=[REDACTED]',
);

// Headers
assert.equal(maskHeader({ name: 'Authorization', value: 'Bearer abc' }), 'Authorization: [REDACTED]');
assert.equal(maskHeader({ name: 'Content-Type', value: 'application/json' }), 'Content-Type: application/json');
// URL-valued headers get URL masking (OAuth redirects carry tokens in the query)
assert.equal(maskHeader({ name: 'Location', value: 'https://app.example/cb?access_token=opaque9xyz&state=ok' }), 'Location: https://app.example/cb?access_token=[REDACTED]&state=ok');
assert.equal(maskHeader({ name: 'Referer', value: 'https://app.example/cb#id_token=opaque9xyz' }), 'Referer: https://app.example/cb#id_token=[REDACTED]');

// The value patterns cannot backtrack for long on a hostile body (was 19 s for 200k characters)
const started = Date.now();
for (const hostile of ['a'.repeat(400000) + '@', 'eyJ'.repeat(200000), `a@${'b'.repeat(400000)}`, `${'a.'.repeat(200000)}@x`]) maskText(hostile);
assert.ok(Date.now() - started < 5000, `value patterns took ${Date.now() - started} ms`);

// Bodies: JSON keys at any depth, form fields, then value patterns, then the length cap
assert.equal(
  maskBody('{"user":{"email":"a@b.co","password":"hunter2"},"tokens":[1],"error":"INVALID_OTP","refresh_token":null}', 'application/json'),
  '{"user":{"email":"[REDACTED]","password":"[REDACTED]"},"tokens":["[REDACTED]"],"error":"INVALID_OTP","refresh_token":null}',
);
// Everything under a sensitive key is masked, including nested objects and arrays
assert.equal(
  maskBody('{"token":{"value":"sk-live-9f3a"},"password":["hunter2"],"session":{"id":"sid-abc123"},"error":{"code":"E1"}}', 'application/json'),
  '{"token":{"value":"[REDACTED]"},"password":["[REDACTED]"],"session":{"id":"[REDACTED]"},"error":{"code":"E1"}}',
);
assert.equal(maskBody('username=qa&password=hunter2', 'application/x-www-form-urlencoded'), 'username=qa&password=[REDACTED]');
assert.equal(maskBody('{broken json, token eyJa.eyJb.c', 'application/json'), '{broken json, token [REDACTED]');
const long = maskBody('x'.repeat(2500), 'text/plain');
assert.ok(long.startsWith('x'.repeat(2000)) && long.endsWith('… [cut, 2500 characters]'), long.slice(-40));
assert.equal(maskBody('', 'text/plain'), '');

// HAR structure
assert.throws(() => parseHar('not json'), /not valid JSON/);
// The parser's message is dropped: newer ones quote the text around the error
assert.throws(() => parseHar('{"token":"sk_live_SECRETXYZ",'), (err) => err.message === 'not valid JSON');
assert.throws(() => parseHar('{"log":{}}'), /not a HAR file/);

const at = (s) => new Date(Date.UTC(2026, 11, 15, 6, 0, s)).toISOString();
const entry = (s, method, url, status, mimeType = 'application/json', extra = {}) => ({
  startedDateTime: at(s),
  time: 120.4,
  request: { method, url, headers: [{ name: 'Authorization', value: `Bearer ${JWT}` }, { name: 'Accept', value: '*/*' }] },
  response: { status, statusText: status === 401 ? 'Unauthorized' : '', headers: [{ name: 'Set-Cookie', value: 'sid=abc' }], content: { mimeType, text: '' } },
  ...extra,
});
const entries = [
  entry(0, 'GET', 'https://api.example.com/config', 200),
  entry(1, 'GET', 'https://cdn.example.com/logo.png', 200, 'image/png'),
  entry(2, 'POST', 'https://api.example.com/login', 401, 'application/json', {
    request: {
      method: 'POST',
      url: 'https://api.example.com/login',
      headers: [{ name: 'Cookie', value: 'sid=abc' }],
      postData: { mimeType: 'application/json', text: '{"email":"qa@example.com","password":"hunter2"}' },
    },
  }),
  entry(3, 'GET', 'https://cdn.example.com/broken.png', 404, 'image/png'),
  { startedDateTime: at(4), time: -1, request: { method: 'GET', url: 'https://api.example.com/feed' }, response: { status: 0, _error: 'net::ERR_CONNECTION_RESET', content: {} } },
  entry(5, 'GET', 'https://api.example.com/avatar', 200, 'image/jpeg', {}),
];
entries[2].response.content.text = '{"error":"bad credentials","session":"s3cr3t"}';
entries[5].response.content = { mimeType: 'image/jpeg', text: '/9j/4AAQ', encoding: 'base64' };

assert.deepEqual(entries.map(isFailed), [false, false, true, true, true, false]);

// Static assets are hidden unless they failed; failures are always kept
assert.deepEqual(selectRows(entries), [0, 2, 3, 4]);
assert.deepEqual(selectRows(entries, { all: true }), [0, 1, 2, 3, 4, 5]);
assert.deepEqual(selectRows(entries, { limit: 1 }), [2, 3, 4], 'failures are never capped');
const outage = Array.from({ length: 61 }, (_, i) => ({ request: { url: `https://x.test/${i}` }, response: { status: 500 } }));
assert.equal(selectRows(outage).length, 61, 'all 61 failures listed with the default limit of 60');
assert.doesNotMatch(summary(outage), /older successful requests not listed/);
assert.deepEqual(selectRows(entries, { limit: 4, all: true }), [2, 3, 4, 5], 'the latest successes fill the rest');

const table = summary(entries);
assert.match(table, /^6 requests, 3 failed \(status 400 or more, or no response\)\. First at 2026-12-15T06:00:00\.000Z\./);
assert.match(table, /2 image, font, style and script requests not listed/);
assert.match(table, /\| 3 \| 2\.0 \| POST \| 401 ✗ \| 120 \| application\/json \| https:\/\/api\.example\.com\/login \|/);
assert.match(table, /\| 5 \| 4\.0 \| GET \| none ✗ \| - \| - \| https:\/\/api\.example\.com\/feed \|/);
assert.ok(!table.includes('logo.png'));
assert.match(summary(entries, { limit: 3 }), /1 older successful requests not listed/);
assert.match(summary([]), /^0 requests, 0 failed/);

// --around: only requests near the failing step; failures outside it are counted, not listed
const timeline = [
  entry(0, 'GET', 'https://api.example.com/config', 500),
  entry(100, 'GET', 'https://api.example.com/cart', 200),
  entry(110, 'GET', 'https://cdn.example.com/item.png', 200, 'image/png'),
  entry(125, 'POST', 'https://api.example.com/checkout', 502),
  { request: { method: 'GET', url: 'https://api.example.com/undated' }, response: { status: 200 } },
  entry(200, 'GET', 'https://api.example.com/feed', 200),
];
const t120 = Date.parse(at(120));
assert.equal(resolveAround(timeline, '2026-12-15T06:02:00Z'), t120);
assert.equal(resolveAround(timeline, '2026-12-15T07:02:00+01:00'), t120, 'an offset is honored');
assert.equal(resolveAround(timeline, '+120'), t120, '+S counts from the first request');
assert.equal(resolveAround(timeline, ' +119.5 '), t120 - 500);
assert.throws(() => resolveAround(timeline, '2026-12-15T06:02:00'), /with a zone/, 'a time without a zone is refused, not guessed');
assert.throws(() => resolveAround(timeline, '06:02:00'), /with a zone/);
assert.throws(() => resolveAround(timeline, '2026-13-45T06:02:00Z'), /with a zone/);
for (const impossible of ['2026-02-29T06:02:00Z', '2026-02-30T06:02:00Z', '2026-04-31T06:02:00Z', '2026-00-10T06:02:00Z', '2026-01-00T06:02:00Z']) {
  assert.throws(() => resolveAround(timeline, impossible), /with a zone/, `${impossible} is refused, not rolled into another day`);
}
assert.equal(resolveAround(timeline, '2024-02-29T06:02:00Z'), Date.parse('2024-02-29T06:02:00Z'), 'a leap day is accepted');
assert.equal(resolveAround(timeline, '2026-01-31T23:59:59-01:00'), Date.parse('2026-02-01T00:59:59Z'), 'a month-end time with an offset is accepted');
assert.throws(() => resolveAround([{ request: {} }], '+5'), /start time on the first request/);
assert.ok(inWindow(timeline[1], t120, 30) && inWindow(timeline[1], t120, 20) && !inWindow(timeline[1], t120, 19));
assert.ok(!inWindow(timeline[4], t120, 86400), 'an undated request is never in a window');
assert.deepEqual(selectRows(timeline, { around: t120 }), [1, 3], 'static and out-of-window requests left out');
assert.deepEqual(selectRows(timeline, { around: t120, all: true }), [1, 2, 3]);
assert.deepEqual(selectRows(timeline, { around: t120, window: 5 }), [3]);
assert.deepEqual(selectRows(timeline, { around: t120, limit: 1 }), [3], 'failures in the window are never capped');
const near = summary(timeline, { around: '2026-12-15T06:02:00Z' });
assert.match(near, /^6 requests, 2 failed/);
assert.match(near, /\nWindow: 30 s either side of 2026-12-15T06:02:00\.000Z, \+120\.0 s; 3 requests in it\.\n/);
assert.match(near, /3 requests outside the window not listed, 1 of them failed \(drop --around to see them\)/);
assert.match(near, /\n1 image, font, style and script requests not listed/);
assert.doesNotMatch(near, /older successful requests not listed/);
assert.match(near, /\| 4 \| 125\.0 \| POST \| 502 ✗ \|/);
assert.ok(!near.includes('/config') && !near.includes('/feed') && !near.includes('/undated'));
assert.match(summary(timeline, { around: '+120', limit: 1 }), /1 older successful requests not listed/);
assert.match(summary(timeline, { around: '+1000' }), /0 requests in it[^]*\| - \| - \| - \| - \| - \| - \| \(no requests\) \|/);
assert.equal(summary(timeline), summary(timeline, {}), 'no --around, no window lines');
assert.doesNotMatch(summary(timeline), /Window:/);

const one = detail(entries, 3);
assert.match(one, /^#3 POST https:\/\/api\.example\.com\/login\nStatus: 401 Unauthorized\n/);
assert.match(one, /Cookie: \[REDACTED\]/);
assert.match(one, /Set-Cookie: \[REDACTED\]/);
assert.match(one, /"email":"\[REDACTED\]","password":"\[REDACTED\]"/);
assert.match(one, /"error":"bad credentials","session":"\[REDACTED\]"/);
for (const secret of ['hunter2', 's3cr3t', 'qa@example.com', 'sid=abc', JWT]) assert.ok(!one.includes(secret), secret);
assert.match(detail(entries, 5), /Status: none \(error: net::ERR_CONNECTION_RESET\)/);
assert.match(detail(entries, 6), /Response body: binary image\/jpeg, not shown/);
assert.throws(() => detail(entries, 7), /no request #7; the log has 6/);
// Form fields given as postData.params (no text) are shown, masked
const form = detail([{ request: { method: 'POST', url: 'https://x.test/login', postData: { mimeType: 'application/x-www-form-urlencoded', params: [{ name: 'user', value: 'qa' }, { name: 'password', value: 'hunter2' }, { name: 'contact', value: 'qa@example.com' }] } }, response: { status: 200 } }], 1);
assert.ok(form.includes('Request body (application/x-www-form-urlencoded fields):\n  user=qa\n  password=[REDACTED]\n  contact=[REDACTED]'), form);
assert.ok(!form.includes('hunter2') && !form.includes('qa%40example.com'));
const bigForm = detail([{ request: { method: 'POST', url: 'https://x.test/', postData: { params: [{ name: 'note', value: 'x'.repeat(5000) }] } }, response: { status: 200 } }], 1);
assert.ok(bigForm.length < 2300 && /… \[cut, \d+ characters\]\n/.test(bigForm), 'form fields are cut like text bodies');

// Arguments
assert.deepEqual(parseArgs(['run.har']), { all: false, limit: 60, file: 'run.har' });
assert.deepEqual(parseArgs(['--entry', '3', 'run.har', '--all']), { all: true, limit: 60, entry: 3, file: 'run.har' });
assert.throws(() => parseArgs(['run.har', '--entry', '0']), /whole number/);
assert.throws(() => parseArgs(['run.har', '--bogus']), /unknown option/);
assert.throws(() => parseArgs([]), /usage/);
assert.throws(() => parseArgs(['a.har', 'b.har']), /one HAR file/);
assert.deepEqual(parseArgs(['run.har', '--around', '+12', '--window', '5']), { all: false, limit: 60, around: '+12', window: 5, file: 'run.har' });
assert.throws(() => parseArgs(['run.har', '--around']), /needs a time/);
assert.throws(() => parseArgs(['run.har', '--window', '5']), /only with --around/);
assert.throws(() => parseArgs(['run.har', '--around', '+1', '--window', '0']), /seconds/);
assert.throws(() => parseArgs(['run.har', '--around', '+1', '--window', 'soon']), /seconds/);
assert.throws(() => parseArgs(['run.har', '--around', '+1', '--entry', '2']), /without it/);

// Files: only .har is read, and the CLI masks end to end
const dir = mkdtempSync(join(tmpdir(), 'soma-har-'));
try {
  const har = join(dir, 'run.har');
  writeFileSync(har, JSON.stringify({ log: { version: '1.2', entries } }));
  writeFileSync(join(dir, 'caps.json'), '{}');
  assert.equal(readHar(har).length, 6);
  assert.throws(() => readHar(join(dir, 'caps.json')), /only \.har files/);

  const script = fileURLToPath(new URL('./har-summary.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const ok = run(har, '--entry', '3');
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.ok(!ok.stdout.includes('hunter2'));
  const bad = run(join(dir, 'caps.json'));
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^ERROR: only \.har files are read/);
  assert.match(run(join(dir, 'missing.har')).stdout, /^ERROR: file not found/);
  const windowed = run(har, '--around', '2026-12-15T06:00:02Z', '--window', '1');
  assert.equal(windowed.status, 0, windowed.stdout + windowed.stderr);
  assert.match(windowed.stdout, /Window: 1 s either side of 2026-12-15T06:00:02\.000Z, \+2\.0 s; 3 requests in it\./);
  assert.ok(!windowed.stdout.includes('hunter2') && !windowed.stdout.includes('/config'));
  const noZone = run(har, '--around', '2026-12-15T06:00:02');
  assert.equal(noZone.status, 1);
  assert.match(noZone.stdout, /^ERROR: --around needs an ISO time with a zone/);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('har-summary: all tests passed');
