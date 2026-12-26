// tools/test-domain-check.js
// The pre-publish domain check (lib/web-studio/dns.js): a domain behind a proxy resolves to the
// proxy, so it is accepted only when a test file really arrives from this server.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { assert, cleanupAndFinish, serverSource } = require('./test-util');
require('./test-util').requireFinish();
const D = require('../lib/web-studio/dns');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aios-domain-check-'));
const dns = (v4, v6 = []) => ({ resolve4: async () => v4, resolve6: async () => { if (!v6.length) throw new Error('ENODATA'); return v6; } });
const publicIps = async () => ({ v4: ['178.16.0.1'], v6: [] });
const PROXY = ['104.21.0.1', '172.67.0.1'];

(async () => {
  // --- which answer each kind of domain gets
  let probes = 0;
  const reaches = (yes) => async () => { probes++; return yes; };
  const direct = await D.checkDomainDns('a.test', { resolver: dns(['178.16.0.1']), publicIps, reaches: reaches(false) });
  assert(direct.ok && !direct.warning && probes === 0, 'a domain that resolves here is accepted without a test request');
  const proxied = await D.checkDomainDns('a.test', { resolver: dns(PROXY), publicIps, reaches: reaches(true) });
  assert(proxied.ok && /proxy/.test(proxied.warning) && probes === 1, 'a proxied domain that reaches this server is accepted, and says why');
  const elsewhere = await D.checkDomainDns('a.test', { resolver: dns(PROXY), publicIps, reaches: reaches(false) });
  assert(!elsewhere.ok && elsewhere.reason.includes('104.21.0.1') && elsewhere.reason.includes('178.16.0.1'), 'a domain that goes elsewhere is still refused, naming both addresses');
  probes = 0;
  const none = await D.checkDomainDns('a.test', { resolver: dns([]), publicIps, reaches: reaches(true) });
  assert(!none.ok && /No A\/AAAA record/.test(none.reason) && probes === 0, 'a domain without records is refused without a test request');
  const unknown = await D.checkDomainDns('a.test', { resolver: dns(PROXY), publicIps: async () => ({ v4: [], v6: [] }), reaches: reaches(true) });
  assert(unknown.ok && /Could not determine/.test(unknown.warning) && probes === 0, 'an unknown server address behaves as before');

  // --- the test request itself, over real HTTP. The domain name maps to a local server here; safeRequest
  // refuses private addresses, which is why the transport is passed in.
  let mode = 'webroot', asked = '';
  const server = http.createServer((q, r) => {
    asked = q.url;
    const name = q.url.split('/').pop();
    if (mode === 'webroot') { const b = D.readChallenge(name, dir); r.statusCode = b === null ? 404 : 200; return r.end(b || ''); }
    if (mode === 'echo') return r.end(name);
    if (mode === 'home') return r.end('<h1>Home</h1>');
    r.statusCode = 500; r.end(D.readChallenge(name, dir));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const request = (url) => new Promise((ok, no) => {
    const u = new URL(url);
    http.get({ host: '127.0.0.1', port: server.address().port, path: u.pathname, headers: { host: u.hostname } }, (r) => {
      let body = ''; r.on('data', (c) => { body += c; }); r.on('end', () => ok({ status: r.statusCode, body }));
    }).on('error', no);
  });
  const probe = (over = {}) => D.reachesThisServer('a.test', { dir, request, ...over });
  assert(await probe() === true, 'the file arrives from this server: yes');
  assert(/^\/\.well-known\/acme-challenge\/aios-check-[0-9a-f]{32}$/.test(asked), 'it asks for the path Let\'s Encrypt will use');
  for (const [m, what] of [['echo', 'a page that repeats the address'], ['home', 'a page that answers everything with 200'], ['error', 'the right text with an error status']]) {
    mode = m; assert(await probe() === false, `${what}: no`);
  }
  assert(await probe({ request: async () => { throw new Error('timed out'); } }) === false, 'a failed request: no');
  assert(await probe({ dir: path.join(dir, 'missing') }) === false, 'a webroot that cannot be written: no, not an error');
  assert(fs.readdirSync(dir).length === 0, 'no test file is left behind');

  // --- the public reader stays inside the webroot
  fs.mkdirSync(path.join(dir, 'in')); fs.writeFileSync(path.join(dir, 'secret'), 'x'); fs.writeFileSync(path.join(dir, 'in', 'tok_en-1'), 'body');
  const inner = path.join(dir, 'in');
  assert(D.readChallenge('tok_en-1', inner) === 'body' && D.readChallenge('nope', inner) === null, 'reads a challenge by name');
  for (const bad of ['../secret', '..', '.', '', 'a/b', '..\\secret', 'tok_en-1\0', undefined, 'a'.repeat(129)]) assert(D.readChallenge(bad, inner) === null, `refuses ${JSON.stringify(bad)?.slice(0, 20)}`);
  assert(D.readChallenge('in', dir) === null, 'a folder is not a challenge');

  // --- wiring
  const src = serverSource();
  assert(src.includes("app.get('/.well-known/acme-challenge/:name'") && src.includes('webStudioDns.readChallenge(req.params.name)'), 'the app serves challenges for a domain that has no vhost yet');
  server.close();
  cleanupAndFinish(dir);
})();
