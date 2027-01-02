import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  detail, isFailed, isSensitiveKey, maskBody, maskHeader, maskText, maskUrl, parseArgs, parseHar, readHar, selectRows, summary,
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

// Relative redirects too
assert.equal(maskHeader({ name: 'Location', value: '/oauth/callback?code=4/0AX4Xb-whatever&state=ok' }), 'Location: /oauth/callback?code=[REDACTED]&state=ok');
assert.equal(maskHeader({ name: 'location', value: '/cb?email=a%40b.co#access_token=opaque9xyz' }), 'location: /cb?email=[REDACTED]#access_token=[REDACTED]');
assert.equal(maskHeader({ name: 'Location', value: '//app.example/cb?code=AUTH123' }), 'Location: //app.example/cb?code=[REDACTED]');
assert.equal(maskHeader({ name: 'Location', value: '../cb?code=AUTH123' }), 'Location: ../cb?code=[REDACTED]', 'a relative path stays as written');
assert.equal(maskHeader({ name: 'Location', value: '//user:hunter2@app.example/' }), 'Location: //[REDACTED]@app.example/');
for (const link of ['/\\user:hunter2@intranet/cb', '\\\\user:hunter2@intranet', '//hunter2@intranet/', '//user:hunter2@bad host/', 'https:/user:hunter2@intranet/', 'https://user:hunter2@bad host/']) {
  const shown = maskHeader({ name: 'Location', value: link });
  assert.ok(!shown.includes('hunter2') && shown.includes('intranet') !== shown.includes('bad host'), shown);
}
// The host starts after the last @, and a browser accepts quotes and spaces in a password
for (const link of ['//user:p@hunter2@intranet/cb', '/\\user:p@hunter2@intranet/cb', "//us'er:hunter2@intranet/", '//user:a"hunter2@intranet/', '//user:a<hunter2@intranet/', '//user:a hunter2@intranet/', 'https:user:hunter2@intranet/', 'https://user:p@hunter2@bad host/']) {
  const shown = maskHeader({ name: 'Location', value: link });
  assert.ok(!shown.includes('hunter2') && /intranet|bad host/.test(shown), shown);
}
for (const path of ['/@qa/list', '/a/@2x/b', '../cb', '/x:y/z']) {
  assert.equal(maskHeader({ name: 'Location', value: path }), `Location: ${path}`);
}
for (const hostile of ['/'.repeat(200_000), ' /'.repeat(100_000), `/${' '.repeat(200_000)}a`, '/a:@'.repeat(50_000)]) {
  const started = Date.now();
  maskHeader({ name: 'Location', value: hostile });
  assert.ok(Date.now() - started < 2000, `slow on ${JSON.stringify(hostile.slice(0, 6))}`);
}
assert.equal(maskText("see https://user:p@hunt'er2@intranet/a"), 'see https://[REDACTED]@intranet/a');
assert.equal(maskText('see https://user:hunter2@intranet/a and https://x.test/@qa'), 'see https://[REDACTED]@intranet/a and https://x.test/@qa', 'login details in a link in text');
assert.equal(maskHeader({ name: 'Refresh', value: '0; url=/cb?code=AUTH123' }), 'Refresh: 0; url=/cb?code=[REDACTED]');

// The value patterns cannot backtrack for long on a hostile body (was 19 s for 200k characters)
const started = Date.now();
for (const hostile of ['a'.repeat(400000) + '@', '//a:'.repeat(100000), `//${':'.repeat(400000)}`, 'eyJ'.repeat(200000), `a@${'b'.repeat(400000)}`, `${'a.'.repeat(200000)}@x`]) maskText(hostile);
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
assert.equal(maskBody('{"password": "hunter2", "n": 1', 'application/json'), '{"password": "[REDACTED]", "n": 1', 'broken JSON');
// XML and HTML: by element name (any prefix, nested, CDATA, unclosed) and by attribute
const xml = (text) => maskBody(text, 'text/xml');
assert.equal(xml('<Login><user>qa</user><password>hunter2</password></Login>'), '<Login><user>qa</user><password>[REDACTED]</password></Login>');
assert.equal(xml('<s:Body><w:Password Type="text">hun&lt;ter2</w:Password><code>E1</code></s:Body>'), '<s:Body><w:Password Type="text">[REDACTED]</w:Password><code>E1</code></s:Body>');
assert.equal(xml('<token><token>a1</token><v>b2</v></token><ok>1</ok>'), '<token>[REDACTED]</token><ok>1</ok>');
assert.equal(xml('<password><![CDATA[a<b>hunter2]]></password>'), '<password>[REDACTED]</password>');
assert.equal(xml('<a/><password>hunter2'), '<a/><password>[REDACTED]');
assert.equal(xml('<user name="qa" password="hunter2"/>'), '<user name="qa" password="[REDACTED]"/>');
assert.equal(xml('<input name="password" value="hunter2"><p>ok</p>'), '<input name="password" value="[REDACTED]"><p>ok</p>');
assert.equal(xml('<string name="token">hunter2</string><p>ok</p>'), '<string name="token">[REDACTED]</string><p>ok</p>');
assert.ok(!xml('<password name="password">hunter2</password>').includes('hunter2'));
// The other attributes of such a tag are masked like any tag's
const attributes = xml('<input name="password" value="hunter2" data-secret="hunter2" title="alice@example.com"><p>ok</p>');
assert.ok(!/hunter2|alice/.test(attributes) && attributes.endsWith('<p>ok</p>'), attributes);
// A field named by an attribute or by the element before it, with its value further in
assert.equal(xml('<param name="password"><value>hunter2</value></param><p>ok</p>'), '<param name="password">[REDACTED]</param><p>ok</p>');
assert.equal(xml('<p name="password"><![CDATA[hunter2]]></p><q>ok</q>'), '<p name="password">[REDACTED]</p><q>ok</q>');
assert.equal(xml('<input type="password" value="hunter2"><p>ok</p>'), '<input type="password" value="[REDACTED]"><p>ok</p>');
for (const name of ['input name="password"', 'password']) {
  const close = name.split(' ')[0];
  assert.equal(xml(`<${name}>hunter2</${close} note="Bearer abcdefgh123456"><b>ok</b>`), `<${name}>[REDACTED]</${close}><b>ok</b>`, 'malformed closing tag');
}
// In XML these names can hold content: as text, child elements or CDATA, closed or not
for (const element of ['<input name="password">hunter2</input>', '<meta name="password"><v>hunter2</v></meta>', '<link id="token"><![CDATA[hunter2]]></link>', '<source key="secret"><v a="1">x</v>hunter2</source>', '<input name="password">hunter2', '<input name="password"><![CDATA[a]b<i>hunter2]]>', '<input type="password">hunter2<p>x</p>']) {
  assert.ok(!xml(`<r>${element}<b>ok</b></r>`).includes('hunter2'), element);
  assert.ok(xml(`<r>${element}<b>ok</b></r>`).includes('<b>ok</b>'), element);
}
{
  const started = Date.now();
  for (const hostile of ['<input name="password">'.repeat(20_000), `<input name="password">${'a'.repeat(400_000)}`, `<input name="password">${'<![CDATA['.repeat(40_000)}`]) xml(hostile);
  assert.ok(Date.now() - started < 3000, 'slow on unclosed input tags');
}
assert.equal(xml('<input type="text" name="user" value="qa">'), '<input type="text" name="user" value="qa">');
assert.equal(xml('<meta name="csrf-token" content="hunter2"><p>ok</p>'), '<meta name="csrf-token" content="[REDACTED]"><p>ok</p>');
assert.equal(xml('<f><name>password</name><value>hunter2</value></f><p>ok</p>'), '<f><name>password</name><value>[REDACTED]</value></f><p>ok</p>');
assert.equal(xml('<key>password</key><string>hunter2</string><p>ok</p>'), '<key>[REDACTED]</key><string>[REDACTED]</string><p>ok</p>');
for (const odd of ['<input name="password" value="a>hunter2">', '<input name="password" value="a<hunter2">', "<password hint=it's>hunter2</password>", '<input name="password" value="hunter2', "<input value='hunter2' name='password'>"]) {
  assert.ok(!xml(odd).includes('hunter2'), xml(odd));
}
assert.equal(maskBody('[{"name":"password","value":"hunter2"},{"name":"user","value":"qa"}]', 'application/json'), '[{"name":"password","value":"[REDACTED]"},{"name":"user","value":"qa"}]');
// A closing tag in a comment or CDATA section does not end the masking; elements in them are masked
assert.equal(xml('<password><![CDATA[</password>]]>hunter2</password><p>ok</p>'), '<password>[REDACTED]</password><p>ok</p>');
assert.equal(xml('<password><!-- </password> -->hunter2</password><p>ok</p>'), '<password>[REDACTED]</password><p>ok</p>');
assert.equal(xml('<password><![CDATA[</password>hunter2'), '<password>[REDACTED]');
assert.ok(!xml('<!-- <password>hunter2</password> --><x><![CDATA[<pwd>hunter2</pwd>]]></x>').includes('hunter2'));
// Other text: name=value pairs, links, and a pair inside another value
const plain = (text) => maskBody(text, 'text/plain');
assert.equal(plain('user=qa\npassword=hunter2\nstatus=ok'), 'user=qa\npassword=[REDACTED]\nstatus=ok');
assert.equal(plain('password: "hunter 2" next'), 'password: "[REDACTED]" next');
assert.equal(plain('msg="password=hunter2 x"'), 'msg="password=[REDACTED] x"');
assert.equal(plain('password:abc:hunter2 next'), 'password:[REDACTED] next');
assert.equal(plain('password=a&hunter2&user=qa'), 'password=[REDACTED]&user=qa');
assert.equal(plain('ns:password:abc:hunter2 a:b:token=hunter2'), 'ns:password:[REDACTED] a:b:token=[REDACTED]');
assert.equal(plain('Cookie: a=hunter2; b=hunter2\nAccept: */*'), 'Cookie: [REDACTED]\nAccept: */*');
assert.equal(plain('Found. Redirecting to /cb?code=AUTH123&state=ok'), 'Found. Redirecting to /cb?code=[REDACTED]&state=ok');
assert.equal(plain('HTTP 503 Service Unavailable, retry in 5 s'), 'HTTP 503 Service Unavailable, retry in 5 s');
// Secrets inside JSON strings: links, and JSON or XML carried as a string
assert.equal(maskBody('{"next":"/cb?code=AUTH123","code":"E1"}', 'application/json'), '{"next":"/cb?code=[REDACTED]","code":"E1"}');
assert.ok(!maskBody(JSON.stringify({ body: '{"password":"hunter2"}', soap: '<pwd>hunter2</pwd>' }), 'application/json').includes('hunter2'));
// multipart/form-data
const multipart = maskBody('--B1\r\nContent-Disposition: form-data; name="user"\r\n\r\nqa\r\n--B1\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n--B1--', 'multipart/form-data; boundary=B1');
assert.ok(multipart.includes('qa') && multipart.includes('[REDACTED]') && !multipart.includes('hunter2'), multipart);
// base64-encoded XML is decoded first
const soap = detail([{ request: { url: 'https://x.test/' }, response: { status: 200, content: { mimeType: 'text/xml', encoding: 'base64', text: Buffer.from('<password>hunter2</password>').toString('base64') } } }], 1);
assert.ok(soap.includes('<password>[REDACTED]</password>'), soap);
// Linear on hostile bodies here too
const bodyStarted = Date.now();
for (const hostile of [`<a ${'"'.repeat(400000)}`, '<key>'.repeat(60000), '<a name="'.repeat(50000), '<a '.repeat(100000), '<token>'.repeat(60000), '<x name='.repeat(50000), 'a="'.repeat(100000), 'password="\\'.repeat(40000), 'a:'.repeat(200000), 'a'.repeat(400000), `password=${'&a'.repeat(200000)}`, `password=${'&<'.repeat(200000)}`, `<password>${'<!--'.repeat(100000)}`, `<password>${'<![CDATA[]]>'.repeat(40000)}`, '?a='.repeat(100000), `<x ${' name'.repeat(80000)}>`]) maskBody(hostile, 'text/xml');
assert.ok(Date.now() - bodyStarted < 5000, `body masking took ${Date.now() - bodyStarted} ms`);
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
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('har-summary: all tests passed');
