// lib/web-studio/dns.js
// ============================================================
//  Pre-flight DNS check for custom-domain publishing (a locked, MANDATORY gate).
//
//  Before we ever ask certbot for a cert, confirm the domain actually resolves to
//  THIS box. A wrong/missing A record makes the Let's Encrypt http-01 challenge fail,
//  and repeated failures burn the LE rate limits (5 failures/host/hour). Catching it
//  here turns a 2-minute certbot timeout + a wasted attempt into an instant, clear
//  "point your DNS here" message.
//
//  A domain behind a proxy (Cloudflare) resolves to the PROXY, never to this box, so
//  its addresses cannot answer the question. For those we do what Let's Encrypt is
//  about to do: put a file in the ACME webroot and fetch it through the domain.
// ============================================================

const dnsp = require('dns').promises;
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { safeRequest } = require('../net/safe-fetch');

// Owned by the app user, and served on port 80 by every hosted vhost (deploy/hosting/site-vhost.sh).
const ACME_DIR = '/var/www/aios-acme/.well-known/acme-challenge';

let _ipCache = null; // { v4:[], v6:[], at }

/** This server's public IP(s): an operator-set AIOS_PUBLIC_IP wins; else an echo service (cached 10m). */
async function getPublicIps() {
  const envIp = (process.env.AIOS_PUBLIC_IP || '').trim();
  if (envIp) {
    const o = { v4: [], v6: [] };
    (envIp.includes(':') ? o.v6 : o.v4).push(envIp);
    return o;
  }
  if (_ipCache && (Date.now() - _ipCache.at) < 600000) return _ipCache;
  const out = { v4: [], v6: [], at: Date.now() };
  try {
    const r = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(5000) });
    const j = await r.json();
    if (j && j.ip) (String(j.ip).includes(':') ? out.v6 : out.v4).push(String(j.ip));
  } catch { /* detection failed — caller treats expected[] empty as "unknown" */ }
  _ipCache = out;
  return out;
}

/** A challenge file from the ACME webroot, or null. The app serves these for a domain that has no vhost yet. */
function readChallenge(name, dir = ACME_DIR) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(name))) return null;
  try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return null; }
}

/** Does a request for this domain end up at THIS server? Any failure is a no. */
async function reachesThisServer(domain, { dir = ACME_DIR, request = safeRequest } = {}) {
  const name = 'aios-check-' + crypto.randomBytes(16).toString('hex');
  const value = crypto.randomBytes(16).toString('hex'); // not derivable from the address: an echoing page is no proof
  const file = path.join(dir, name);
  try {
    fs.writeFileSync(file, value, { mode: 0o644, flag: 'wx' });
    const r = await request(`http://${domain}/.well-known/acme-challenge/${name}`, { timeoutMs: 10000, maxBytes: 100000 });
    return r.status === 200 && String(r.body).trim() === value;
  } catch {
    return false;
  } finally {
    try { fs.unlinkSync(file); } catch { /* was never written */ }
  }
}

async function resolveSafe(fn, name) {
  try { return await fn(name); } catch { return []; }
}

/**
 * @returns {Promise<{ok:boolean, found:string[], expected:string[], warning?:string, reason?:string}>}
 *   ok:true  -> safe to issue a cert. May carry a `warning` if the box IP is unknown.
 *   ok:false -> `reason` explains what to fix (no record / points elsewhere).
 */
async function checkDomainDns(domain, { resolver = dnsp, publicIps = getPublicIps, reaches = reachesThisServer } = {}) {
  const [a, aaaa, ips] = await Promise.all([
    resolveSafe(resolver.resolve4.bind(resolver), domain),
    resolveSafe(resolver.resolve6.bind(resolver), domain),
    publicIps(),
  ]);
  const found = [...a, ...aaaa];
  const expected = [...(ips.v4 || []), ...(ips.v6 || [])];

  if (found.length === 0) {
    return { ok: false, found, expected,
      reason: `No A/AAAA record found for ${domain}. Add a DNS record pointing to ${expected[0] || 'this server'} and allow time to propagate.` };
  }
  if (expected.length === 0) {
    return { ok: true, found, expected,
      warning: `Could not determine this server's public IP (set AIOS_PUBLIC_IP for a strict check). ${domain} resolves to ${found.join(', ')}; proceeding.` };
  }
  if (!found.some((ip) => expected.includes(ip))) {
    if (await reaches(domain)) {
      return { ok: true, found, expected,
        warning: `${domain} reaches this server through a proxy such as Cloudflare.` };
    }
    return { ok: false, found, expected,
      reason: `${domain} resolves to ${found.join(', ')} but this server is ${expected.join(', ')}, and a test request to the domain did not arrive here. Update the DNS record and wait for it to propagate. If the domain uses a proxy such as Cloudflare, the record there must point to ${expected[0]}.` };
  }
  return { ok: true, found, expected };
}

module.exports = { checkDomainDns, getPublicIps, reachesThisServer, readChallenge };
