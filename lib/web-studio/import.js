// lib/web-studio/import.js
// ============================================================
//  Import a site to host AS-IS from an uploaded ZIP or a GitHub repo. The content is
//  UNTRUSTED, so the whole module is built around that:
//   - We NEVER run the import's build scripts / npm install (no code execution).
//   - Every path is sanitized: no absolute paths, no `..` traversal (zip-slip), no
//     backslash traversal, no control chars/null bytes, no dotfiles / .git / node_modules.
//   - Only an allowlist of static web asset extensions is accepted.
//   - Caps: total bytes, file count, per-file bytes, examined-entry budget, and a
//     compression-ratio ceiling — checked BEFORE decompression (zip-bomb defense).
//   - Imports are single-flighted (one at a time) so a flood can't pile up sync work.
//   - git clone is restricted to https://github.com/<owner>/<repo> (no SSRF), shallow,
//     protocol-pinned, with prompts disabled and the token scrubbed from any error.
//  Result lands in <workspace>/src as plain static files; build.js staticBuild() mirrors
//  it to dist/. From there it edits/previews/publishes like any other site.
// ============================================================

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { staticBuild } = require('./build');

const MAX_TOTAL_BYTES = 30 * 1024 * 1024; // 30 MB uncompressed
const MAX_FILES = 3000;
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_ENTRIES_EXAMINED = 20000;       // central-dir / dir-walk iteration budget
const MAX_COMPRESSION_RATIO = 200;        // declared/compressed ceiling (zip-bomb)

const SAFE_EXT = new Set([
  'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'json', 'map', 'txt', 'md', 'xml',
  'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'bmp',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'mp4', 'webm', 'ogg', 'mp3', 'wav', 'pdf', 'wasm', 'csv', 'yml', 'yaml', 'webmanifest',
]);

function sanitizeRelPath(name) {
  const n = String(name == null ? '' : name).replace(/\\/g, '/').trim();
  if (!n || n.endsWith('/')) return null;                       // empty or directory marker
  if (/[\x00-\x1f\x7f]/.test(n)) return null;                   // control chars / null bytes
  if (n.startsWith('/') || /^[a-zA-Z]:/.test(n)) return null;   // absolute (posix or windows)
  const parts = n.split('/').filter((p) => p && p !== '.');
  if (!parts.length) return null;
  if (parts.some((p) => p === '..')) return null;               // traversal (zip-slip)
  if (parts.some((p) => p === '.git' || p === 'node_modules' || p.startsWith('.'))) return null;
  const rel = parts.join('/');
  const ext = (rel.match(/\.([a-zA-Z0-9]+)$/) || [])[1];
  if (!ext || !SAFE_EXT.has(ext.toLowerCase())) return null;    // not an allowlisted static asset
  return rel;
}

function within(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t === r || t.startsWith(r + path.sep);
}

function extractZip(buffer, destDir) {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip(buffer);
  const entries = zip.getEntries();
  if (entries.length > MAX_ENTRIES_EXAMINED) throw new Error(`archive has too many entries (>${MAX_ENTRIES_EXAMINED})`);

  // Reject up front, BEFORE decompressing anything, if the declared uncompressed total
  // already blows the cap (avoids inflating a zip-bomb just to discover it's too big).
  let declaredTotal = 0;
  for (const e of entries) { if (!e.isDirectory) declaredTotal += (e.header && e.header.size) || 0; }
  if (declaredTotal > MAX_TOTAL_BYTES) throw new Error('archive declares more than the 30 MB uncompressed cap');

  let total = 0, count = 0;
  const written = [], warnings = [];
  for (const e of entries) {
    if (e.isDirectory) continue;
    try {
      const safe = sanitizeRelPath(e.entryName);
      if (!safe) { warnings.push(`skipped ${String(e.entryName).slice(0, 120)}`); continue; }
      const declared = (e.header && e.header.size) || 0;
      const comp = (e.header && e.header.compressedSize) || 0;
      if (declared > MAX_FILE_BYTES) { warnings.push(`too large: ${safe}`); continue; }
      if (comp > 0 && declared / comp > MAX_COMPRESSION_RATIO) { warnings.push(`suspicious ratio: ${safe}`); continue; }
      if (count + 1 > MAX_FILES) throw new Error(`import exceeds file-count cap (${MAX_FILES})`);
      if (total + declared > MAX_TOTAL_BYTES) throw new Error('import exceeds size cap (30 MB)');
      const data = e.getData();                                 // decompress only after the gates pass
      if (data.length > MAX_FILE_BYTES || total + data.length > MAX_TOTAL_BYTES) { warnings.push(`too large: ${safe}`); continue; }
      const target = path.join(destDir, safe);
      if (!within(destDir, target)) { warnings.push(`escape blocked: ${safe}`); continue; }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      total += data.length; count++; written.push(safe);
    } catch (err) {
      if (/cap|too many/.test(err.message)) throw err;          // caps are hard stops
      warnings.push(`error on ${String(e.entryName).slice(0, 80)}: ${err.message}`); // one bad entry can't kill the import
    }
  }
  return { written, warnings, bytes: total, count };
}

// Framework configs that mark a directory as application SOURCE (it must be built before it is a
// website). Shared by the shell detector and by diagnoseNoIndex.
const FRAMEWORK_CONFIGS = ['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'next.config.js', 'next.config.mjs', 'next.config.ts', 'astro.config.mjs', 'astro.config.ts', 'nuxt.config.ts', 'svelte.config.js', 'gatsby-config.js', 'angular.json', 'remix.config.js'];
// A script entry that only a build step can turn into something a browser runs.
const SOURCE_ENTRY_EXT = /\.(tsx?|mts|cts|jsx|vue|svelte)(?:[?#]|$)/i;

/**
 * Is <root>/index.html an UNBUILT app shell rather than a website?
 *
 * THE INCIDENT (2026-09-10): a Vite + React repo imported from GitHub published a BLANK page. Vite
 * keeps a SOURCE index.html at the repo root whose only content is
 * `<script type="module" src="/src/main.tsx">`. .tsx is not a static asset, so main.tsx was dropped
 * on import and the page loaded a file that did not exist. The "build it first" message never fired
 * because it only ran when there was NO index.html, and a Vite repo always has one.
 *
 * Three signals, each specific enough not to catch a hand-written site:
 *   - a <script src> ending in a source extension (.ts/.tsx/.jsx/.vue/.svelte) — never valid in a
 *     browser as-is;
 *   - Create React App's template placeholder %PUBLIC_URL%, which only its build substitutes;
 *   - a /src/ script entry sitting beside package.json AND a framework config. A plain static site
 *     with /src/app.js and no package.json is NOT flagged — that is a real site.
 */
function isUnbuiltAppShell(root) {
  let html; try { html = fs.readFileSync(path.join(root, 'index.html'), 'utf8'); } catch { return false; }
  if (/%PUBLIC_URL%/.test(html)) return true;
  const srcs = [...html.matchAll(/<script\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
  if (srcs.some((u) => SOURCE_ENTRY_EXT.test(u))) return true;
  if (!srcs.some((u) => /^\/?src\//i.test(u))) return false;
  let names; try { names = new Set(fs.readdirSync(root)); } catch { return false; }
  return names.has('package.json') && FRAMEWORK_CONFIGS.some((c) => names.has(c));
}

/**
 * Is <root>/index.html a server template (Jinja, Django, Twig, Liquid) rather than a web page?
 * A Flask app imported on 2026-12-25 "succeeded" with templates/ as its site: 18 pages full of
 * {% block %} tags and none of its lessons. Only {% tag %} counts: {{ }} is also what Vue and Angular
 * pages contain. Code shown to the reader, scripts and comments do not count.
 */
function isServerTemplate(root) {
  let html; try { html = fs.readFileSync(path.join(root, 'index.html'), 'utf8'); } catch { return false; }
  const visible = html.replace(/<!--[\s\S]*?-->|<(script|style|pre|code|textarea)\b[\s\S]*?<\/\1\s*>/gi, '');
  return /\{%[-+]?\s*(?:extends|block|include|import|from|load|if|for|set|assign|render|macro|with|url|static|csrf_token)\b[^{}]*%\}/.test(visible);
}

// A directory is a usable site root only if its index.html is a finished page.
const isSiteRoot = (p) => fs.existsSync(path.join(p, 'index.html')) && !isUnbuiltAppShell(p) && !isServerTemplate(p);

/**
 * Pick the folder to publish. Returns a directory; if every index.html found is an unbuilt shell or
 * a server template, returns that directory so the caller can REFUSE with an actionable reason (it
 * must never be published — see isUnbuiltAppShell and isServerTemplate).
 *
 * The repo root is still checked FIRST, so a real static site with a stale dist/ beside it keeps
 * winning. What changed is that a root holding only an unbuilt shell no longer wins by default: a
 * committed dist/, dist/public (Replit full-stack template), build/ etc. is preferred over it.
 */
function findStaticRoot(dir) {
  const candidates = ['', 'dist', 'dist/public', 'build', 'out', 'public', '_site', 'site', 'www', 'static', 'htdocs', 'web', 'wwwroot', 'docs', 'app', 'client/dist'];
  let shellRoot = null;
  const tryCandidates = (base) => {
    for (const c of candidates) {
      const p = c ? path.join(base, c) : base;
      if (isSiteRoot(p)) return p;
      if (!shellRoot && fs.existsSync(path.join(p, 'index.html'))) shellRoot = p;
    }
    return null;
  };
  const direct = tryCandidates(dir);
  if (direct) return direct;
  // single top-level dir (a downloaded zip) -> descend and re-check the candidates inside it
  try {
    const items = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => !d.name.startsWith('.'));
    if (items.length === 1 && items[0].isDirectory()) {
      const inner = tryCandidates(path.join(dir, items[0].name));
      if (inner) return inner;
    }
  } catch { /* fall through */ }
  // last resort: shallow search (depth <= 3) for the SHALLOWEST real index.html anywhere, skipping
  // dot-dirs and node_modules. A shell is not a match, so the search keeps descending past it.
  let best = null, bestDepth = Infinity;
  const seek = (cur, depth) => {
    if (depth > 3 || (best && depth >= bestDepth)) return;
    let items; try { items = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    if (items.some((it) => it.isFile() && it.name === 'index.html')) {
      if (isSiteRoot(cur)) { if (depth < bestDepth) { best = cur; bestDepth = depth; } return; }
      if (!shellRoot) shellRoot = cur;
    }
    for (const it of items) {
      if (it.isDirectory() && !it.name.startsWith('.') && it.name !== 'node_modules') seek(path.join(cur, it.name), depth + 1);
    }
  };
  seek(dir, 0);
  return best || shellRoot || dir;
}

// When no index.html is found, figure out WHY so we can tell the operator something actionable
// instead of a generic "no index.html". The common case is importing an app-SOURCE repo (React/Vue/
// Next/Astro/Vite/etc.) that must be built first — those have a package.json + a framework config but
// ship no pre-built HTML. Returns a short human sentence, or null if it just looks like an empty/odd repo.
function diagnoseNoIndex(dir) {
  const scan = (base) => {
    let items; try { items = fs.readdirSync(base, { withFileTypes: true }); } catch { return null; }
    return items;
  };
  // look at the repo root and, if there's a single wrapper dir, inside it too
  const roots = [dir];
  const top = (scan(dir) || []).filter((d) => !d.name.startsWith('.'));
  if (top.length === 1 && top[0].isDirectory()) roots.push(path.join(dir, top[0].name));
  const CONFIGS = FRAMEWORK_CONFIGS;
  for (const r of roots) {
    const names = new Set((scan(r) || []).map((d) => d.name));
    if (names.has('package.json')) {
      const cfg = CONFIGS.find((c) => names.has(c));
      const kind = cfg ? cfg.replace(/\.(config\.(ts|js|mjs)|json)$/, '').replace(/-config$/, '') : 'a Node/JS';
      return `This looks like ${cfg ? `a ${kind}` : 'an application-source'} project (found package.json${cfg ? ` + ${cfg}` : ''}) with no pre-built HTML. Web Studio imports static sites as-is and does not run a build. Build it first (e.g. "npm run build") and import the output folder (usually dist/ or build/), or push the built output to the repo.`;
    }
  }
  return 'No index.html was found at the imported site root. Import a pre-built static site (an index.html plus its assets), a committed dist/ or build/ folder, or a plain HTML/CSS/JS site.';
}

function ingestDir(srcRoot, destSrc) {
  let total = 0, count = 0, examined = 0;
  const written = [], warnings = [];
  const walk = (cur, relBase) => {
    let items;
    try { items = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (++examined > MAX_ENTRIES_EXAMINED) throw new Error(`import has too many entries (>${MAX_ENTRIES_EXAMINED})`);
      const rel = relBase ? `${relBase}/${it.name}` : it.name;
      if (it.isDirectory()) {
        if (it.name === '.git' || it.name === 'node_modules' || it.name.startsWith('.')) continue;
        walk(path.join(cur, it.name), rel);
        continue;
      }
      if (!it.isFile()) continue;                                // skip symlinks/devices/fifos
      const safe = sanitizeRelPath(rel);
      if (!safe) { warnings.push(`skipped ${rel.slice(0, 120)}`); continue; }
      const srcFile = path.join(cur, it.name);
      let st;
      try { st = fs.lstatSync(srcFile); } catch { continue; }
      if (!st.isFile()) continue;                                // symlink guard (lstat)
      if (st.size > MAX_FILE_BYTES) { warnings.push(`too large: ${safe}`); continue; }
      if (count + 1 > MAX_FILES) throw new Error(`import exceeds file-count cap (${MAX_FILES})`);
      if (total + st.size > MAX_TOTAL_BYTES) throw new Error('import exceeds size cap (30 MB)');
      const target = path.join(destSrc, safe);
      if (!within(destSrc, target)) { warnings.push(`escape blocked: ${safe}`); continue; }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(srcFile, target);
      total += st.size; count++; written.push(safe);
    }
  };
  walk(srcRoot, '');
  return { written, warnings, bytes: total, count };
}

function cloneGitHub(repoUrl, token, destDir) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(String(repoUrl)); } catch { return reject(new Error('invalid repo URL')); }
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com') {
      return reject(new Error('only https://github.com/<owner>/<repo> repositories are supported'));
    }
    const pathPart = u.pathname.replace(/\.git$/, '');
    if (!/^\/[\w.-]+\/[\w.-]+$/.test(pathPart)) return reject(new Error('invalid GitHub repo path'));
    const clean = token
      ? `https://${encodeURIComponent(token)}@github.com${pathPart}.git`
      : `https://github.com${pathPart}.git`;
    execFile('git',
      ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
        'clone', '--depth', '1', '--no-tags', '--single-branch', clean, destDir],
      { timeout: 120000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GIT_PROTOCOL_FROM_USER: '0' } },
      (err, stdout, stderr) => {
        if (err) {
          let msg = (stderr || err.message || 'git clone failed').toString();
          for (const t of [token, token && encodeURIComponent(token)]) { if (t) msg = msg.split(t).join('***'); }
          msg = msg.replace(/https:\/\/[^@\s/]*@/g, 'https://***@'); // backstop: redact any userinfo
          // Map git's cryptic auth failures to actionable guidance. GitHub returns 401 for BOTH private
          // and non-existent repos (to avoid leaking existence), and with prompts disabled that surfaces
          // as "could not read Username" / "terminal prompts disabled".
          if (/could not read Username|terminal prompts disabled|Authentication failed|HTTP Basic|403|401/i.test(msg)) {
            return reject(new Error(token
              ? 'GitHub authentication failed. The personal access token is invalid, expired, or lacks access to this repository (needs "repo" scope for private repos). Check the token and try again.'
              : 'This repository is private or does not exist. If it is private, paste a GitHub personal access token (with "repo" scope) into the token field. If it is public, double-check the URL.'));
          }
          if (/not found|repository not found|does not exist|Repository not found/i.test(msg)) {
            return reject(new Error('Repository not found. Check the URL, or if it is private, provide a GitHub personal access token with access to it.'));
          }
          return reject(new Error(`git clone failed: ${msg.slice(0, 300)}`));
        }
        resolve(destDir);
      });
  });
}

async function _importToWorkspace({ workspaceDir, zipBuffer, githubUrl, githubToken }) {
  const src = path.join(workspaceDir, 'src');
  const tmp = path.join(workspaceDir, '.import-tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  try {
    let staging = tmp;
    let skipped = [];                                           // files the ZIP stage left out
    if (zipBuffer) {
      skipped = extractZip(zipBuffer, tmp).warnings;
    } else if (githubUrl) {
      const cloneDir = path.join(tmp, 'repo');
      await cloneGitHub(githubUrl, githubToken, cloneDir);
      staging = cloneDir;
    } else {
      throw new Error('no archive or repo provided');
    }
    const root = findStaticRoot(staging);
    fs.rmSync(src, { recursive: true, force: true });           // re-import replaces source
    fs.mkdirSync(src, { recursive: true });
    // Only an unbuilt app shell was found. Ingesting it would publish a BLANK page (the 2026-09-10
    // incident). Copy nothing, so staticBuild fails and the site shows this reason as build_failed.
    if (isUnbuiltAppShell(root)) {
      const html = (() => { try { return fs.readFileSync(path.join(root, 'index.html'), 'utf8'); } catch { return ''; } })();
      const entry = ([...html.matchAll(/<script\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]).find((u) => SOURCE_ENTRY_EXT.test(u) || /^\/?src\//i.test(u))) || null;
      const reason = `This is the SOURCE of an app, not a built website: its index.html ${entry ? `loads ${entry}, which` : 'is a template that'} has to be compiled first, and Web Studio never runs a build. Run the build (usually "npm run build") and either commit the output folder to the repo (a dist/ or build/ folder is picked up automatically) or import that folder as a ZIP.`;
      return { ok: false, hasIndex: false, reason, unbuilt: true, written: [], warnings: [], bytes: 0, count: 0 };
    }
    if (isServerTemplate(root)) {
      const reason = 'This is the source code of an app, not a finished website: its index.html is a template that a server has to fill in, and Web Studio hosts static files only. Export the site as plain HTML pages and import those.';
      return { ok: false, hasIndex: false, reason, written: [], warnings: [], bytes: 0, count: 0 };
    }
    const result = ingestDir(root, src);
    const hasIndex = fs.existsSync(path.join(src, 'index.html'));
    const reason = hasIndex ? null : diagnoseNoIndex(staging);
    return { ok: result.count > 0, hasIndex, reason, ...result, warnings: [...skipped, ...result.warnings] };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Replace an imported site's files with a new ZIP. The ZIP is imported and built in a side folder
 * first, so one that is unusable leaves the site exactly as it was. Throws with the reason.
 * canSwap() is asked last, right before the files change: the site may have been published or
 * deleted while this waited its turn.
 */
async function _replaceFromZip({ workspaceDir, zipBuffer, canSwap }) {
  const stage = path.join(workspaceDir, '.update');
  const old = path.join(workspaceDir, '.update-old');
  const drop = (d) => fs.rmSync(d, { recursive: true, force: true });
  drop(stage);
  try {
    const r = await _importToWorkspace({ workspaceDir: stage, zipBuffer });
    if (!r.hasIndex) throw new Error(r.reason || 'No index.html was found in the ZIP.');
    const b = staticBuild(stage);
    if (!b.ok) throw new Error(b.error);
    if (!canSwap()) throw new Error('The site changed while the ZIP was being read. Try again.');
    drop(old);
    fs.mkdirSync(old, { recursive: true });
    const moved = [];
    try {
      for (const name of ['src', 'dist']) {
        const live = path.join(workspaceDir, name);
        if (fs.existsSync(live)) { fs.renameSync(live, path.join(old, name)); moved.push(name); }
        fs.renameSync(path.join(stage, name), live);
      }
    } catch (e) {
      for (const name of moved) {
        drop(path.join(workspaceDir, name));
        fs.renameSync(path.join(old, name), path.join(workspaceDir, name));
      }
      throw e;
    }
    drop(old);
    return r;
  } finally {
    drop(stage);
  }
}

// Single-flight: serialize all imports so a burst can't pile up synchronous extraction /
// concurrent git clones and starve the shared event loop / disk / memory.
let _importChain = Promise.resolve();
function _queued(job) {
  const run = _importChain.then(job);
  _importChain = run.then(() => {}, () => {});
  return run;
}
const importToWorkspace = (opts) => _queued(() => _importToWorkspace(opts));
const replaceFromZip = (opts) => _queued(() => _replaceFromZip(opts));

module.exports = { importToWorkspace, replaceFromZip, sanitizeRelPath, extractZip, ingestDir, findStaticRoot, isUnbuiltAppShell, isServerTemplate, cloneGitHub, SAFE_EXT, MAX_TOTAL_BYTES, MAX_FILES };
