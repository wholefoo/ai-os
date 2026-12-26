// tools/test-zip-update.js
// "Update from ZIP": a new ZIP replaces the files of an imported site. What must hold: a ZIP that
// cannot be used changes nothing, the site keeps its domain, and the live copy is never touched.
// The route is sliced out of server.js and run in a real Express server on real files.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const express = require('express');
const AdmZip = require('adm-zip');
const { assert, cleanupAndFinish, serverSource, readRepoFile } = require('./test-util');
require('./test-util').requireFinish();
const webStudioImport = require('../lib/web-studio/import');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aios-zip-update-'));
const zip = (files) => { const z = new AdmZip(); for (const [n, b] of Object.entries(files)) z.addFile(n, Buffer.from(b)); return z.toBuffer(); };
const tree = (d) => {
  const out = {};
  const walk = (c) => { for (const e of fs.readdirSync(c, { withFileTypes: true })) { const f = path.join(c, e.name); if (e.isDirectory()) walk(f); else out[path.relative(d, f).replace(/\\/g, '/')] = fs.readFileSync(f, 'utf8'); } };
  walk(d);
  return JSON.stringify(out, Object.keys(out).sort());
};
const V1 = { 'src/index.html': 'one', 'src/old.html': 'old', 'dist/index.html': 'one', 'dist/old.html': 'old' };
const seed = (id) => { const d = path.join(root, id); for (const [n, b] of Object.entries(V1)) { fs.mkdirSync(path.dirname(path.join(d, n)), { recursive: true }); fs.writeFileSync(path.join(d, n), b); } return d; };
const V2 = { 'index.html': '<h1>two</h1>', 'new/page.html': 'new', '.env': 'x' };

// --- the route, with its real middleware order
const src = serverSource().replace(/\r\n/g, '\n');
const cut = (from, to) => { const i = src.indexOf(from); const j = src.indexOf(to, i); if (i < 0 || j < 0) throw new Error('not found: ' + from); return src.slice(i, j + to.length); };
const code = cut('const wsZipBody = ', '\n') + cut("app.post('/api/web-studio/sites/:id/update-archive'", '\n});\n');
assert(code.includes('requireClientOrAdmin, heavyLimiter, wsZipBody') && code.includes('wsFindSite(req, res); if (!site) return;'), 'the route needs a sign-in, is rate limited, and finds only your own sites');
const sites = [], events = [];
let saves = 0;
const app = express();
const pass = (q, r, next) => next();
new Function('app', 'express', 'requireClientOrAdmin', 'heavyLimiter', 'wsFindSite', 'webStudioSites', 'webStudioImport', 'wsWorkspaceDir', 'saveState', 'logActivity', 'broadcast', code)(
  app, express, pass, pass,
  (q, r) => { const s = sites.find((x) => x.id === q.params.id); if (!s) r.status(404).json({ error: 'Site not found' }); return s; },
  sites, webStudioImport, (id) => path.join(root, id), () => { saves++; }, () => {}, (e) => events.push(e.event));

(async () => {
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const send = async (id, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/web-studio/sites/${id}/update-archive`, { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body });
    return { status: r.status, ...(await r.json()) };
  };
  const site = (id, over = {}) => { const s = { id, name: id, kind: 'imported', status: 'ready', domain: 'a.test', published: true, hostingSetup: true, url: 'https://a.test', importInfo: { files: 2 }, security: { available: true }, ...over }; sites.push(s); return s; };

  // --- a good ZIP
  const good = site('good'), dir = seed('good');
  const r = await send('good', zip(V2));
  assert(r.status === 200 && r.files === 2 && r.before === 2 && r.skippedCount === 1 && /\.env/.test(r.skipped[0]), 'reports the new count, the old count and what was skipped');
  const want = JSON.stringify({ 'dist/index.html': V2['index.html'], 'dist/new/page.html': 'new', 'src/index.html': V2['index.html'], 'src/new/page.html': 'new' });
  assert(tree(dir) === want, 'src/ and dist/ hold exactly the new files: old pages are gone, nothing else is left behind');
  assert(good.domain === 'a.test' && good.published && good.hostingSetup && good.url === 'https://a.test', 'the site keeps its domain and stays published');
  assert(good.importInfo.files === 2 && good.importInfo.dropped === 1 && !('security' in good) && good.lastBuiltAt, 'the record describes the new files, without the old security scan');
  assert(saves === 1 && events.join() === 'web_studio_site', 'it is saved and announced once');
  assert(!/deploy|publish\(|Background/.test(code), 'the route never deploys: the live copy changes only through Publish');

  // --- ZIPs that cannot be used
  const bad = {
    'an app\'s source (server templates)': [{ 'templates/index.html': '\n{% extends "base.html" %}' }, /source code of an app/],
    'an unbuilt app': [{ 'index.html': '<script type="module" src="/src/main.tsx"></script>', 'package.json': '{}' }, /SOURCE of an app/],
    'no index.html': [{ 'about.html': 'x' }, /index\.html/],
  };
  const keep = site('keep', { status: 'ready' }), kdir = seed('keep'), before = tree(kdir), record = JSON.stringify(keep);
  saves = 0;
  for (const [what, [files, why]] of Object.entries(bad)) {
    const b = await send('keep', zip(files));
    assert(b.status === 400 && why.test(b.error) && tree(kdir) === before, `${what}: refused with the reason, files unchanged`);
  }
  const junk = await send('keep', Buffer.from('not a zip'));
  assert(junk.status === 400 && junk.error && tree(kdir) === before, 'a file that is no ZIP: refused, files unchanged');
  assert((await send('keep', Buffer.alloc(0))).status === 400, 'an empty upload is refused');
  assert(JSON.stringify(keep) === record && saves === 0, 'a refused ZIP leaves the site\'s record alone');
  const prose = site('prose'); seed('prose');
  assert((await send('prose', zip({ 'index.html': '<pre>{% extends %}</pre>' }))).status === 200 && prose.importInfo.files === 1, 'a page that only shows template code is a website');

  // --- sites that may not be updated now
  for (const status of ['publishing', 'deleting', 'unpublishing']) {
    keep.status = status;
    assert((await send('keep', zip(V2))).status === 409 && tree(kdir) === before && keep.status === status, `not while ${status}`);
  }
  keep.status = 'ready';
  site('gen', { kind: 'generated' }); const gdir = seed('gen');
  assert((await send('gen', zip(V2))).status === 400 && tree(gdir) === before, 'a generated site is refused');
  assert((await send('nobody', zip(V2))).status === 404, 'an unknown site is a 404');
  const half = site('half', { status: 'delete_failed', error: 'x' }); seed('half');
  await send('half', zip(V2));
  assert(half.status === 'delete_failed' && half.error === 'x', 'a failed teardown is still shown after an update');

  // --- changed while waiting, and a failure halfway through the swap
  const swap = (canSwap) => webStudioImport.replaceFromZip({ workspaceDir: kdir, zipBuffer: zip(V2), canSwap }).then(() => null, (e) => e.message);
  assert(/changed while/.test(await swap(() => false)) && tree(kdir) === before, 'a site published meanwhile keeps its files');
  const rename = fs.renameSync;
  for (const failAt of [2, 3, 4]) {
    let n = 0;
    fs.renameSync = (...a) => { if (++n === failAt) throw new Error('disk says no'); return rename(...a); };
    const e = await swap(() => true);
    fs.renameSync = rename;
    assert(e === 'disk says no' && Object.entries(V1).every(([f, b]) => fs.readFileSync(path.join(kdir, f), 'utf8') === b) && !fs.existsSync(path.join(kdir, 'dist', 'new')), `step ${failAt} of the swap fails: the old files are back`);
  }
  const [a, b] = await Promise.all([send('keep', zip({ 'index.html': 'A' })), send('keep', zip({ 'index.html': 'B' }))]);
  assert(a.status === 200 && b.status === 200 && ['A', 'B'].includes(fs.readFileSync(path.join(kdir, 'dist/index.html'), 'utf8')) && fs.readFileSync(path.join(kdir, 'src/index.html'), 'utf8') === fs.readFileSync(path.join(kdir, 'dist/index.html'), 'utf8'), 'two updates at once run one after the other');
  server.close();

  // --- the dashboard
  const js = readRepoFile('dashboard/js/web-studio.js').replace(/\r\n/g, '\n'), html = readRepoFile('dashboard/app.html');
  for (const id of ['wsUpdateZipPanel', 'wsUpdateZipFile', 'wsUpdateZipBtn', 'wsUpdateZipHint']) assert(html.split(`id="${id}"`).length === 2 && js.includes(`'${id}'`), `${id} exists once and is used`);
  const ui = js.slice(js.indexOf('function wsRenderUpdateZip('), js.indexOf('\nasync function wsImportZip('));
  const run = async ({ file, yes = true, answer, leave }) => {
    const el = {}; for (const id of ['wsUpdateZipPanel', 'wsUpdateZipFile', 'wsUpdateZipBtn', 'wsUpdateZipHint']) el[id] = { style: {}, textContent: '', files: file ? [{ name: 'n.zip' }] : [], value: 'n.zip' };
    const st = { currentId: 's', currentSite: { id: 's', name: 'S', published: true }, currentFile: 'src/old.html' }, calls = [];
    const f = new Function('document', 'window', 'wsState', 'wsUploadZip', 'wsSetEditorStatus', 'wsRefreshPreview', 'wsReloadFiles', ui + '\nreturn { wsUpdateZip, wsRenderUpdateZip };')(
      { getElementById: (id) => el[id] }, { confirm: (t) => { calls.push(t); return yes; } }, st,
      async (u) => { calls.push(u); if (leave) st.currentId = 'other'; return answer; }, () => {}, () => calls.push('preview'), async () => calls.push('files'));
    await f.wsUpdateZip();
    return { el, st, calls, f, hint: el.wsUpdateZipHint.textContent };
  };
  const okAnswer = { ok: true, site: { id: 's', status: 'ready', published: true }, files: 931, before: 930, skipped: [], skippedCount: 0 };
  const u = await run({ file: true, answer: okAnswer });
  assert(u.hint === 'Updated: 931 files (before: 930). Check the preview, then press Re-publish to make it live.', 'says what changed and what to do next');
  assert(u.calls.includes('/api/web-studio/sites/s/update-archive') && u.calls.includes('preview') && u.calls.includes('files') && u.st.currentFile === null, 'refreshes the preview and files, and forgets the open file');
  assert(/live site stays as it is/.test(u.calls[0]), 'asks first, and says the live site is not touched');
  assert((await run({ file: true, yes: false })).calls.length === 1, 'Cancel uploads nothing');
  assert(/Choose a \.zip/.test((await run({ file: false })).hint), 'asks for a file when there is none');
  const no = await run({ file: true, answer: { error: 'Because.' } });
  assert(no.hint === 'Not updated, the site is unchanged. Because.' && no.st.currentFile === 'src/old.html' && no.el.wsUpdateZipBtn.disabled === false, 'a refusal shows the reason and can be tried again');
  const left = await run({ file: true, answer: okAnswer, leave: true });
  assert(left.st.currentFile === 'src/old.html' && !left.calls.includes('files'), 'another site opened meanwhile is left alone');
  u.f.wsRenderUpdateZip({ kind: 'generated' }); const hidden = u.el.wsUpdateZipPanel.style.display; u.f.wsRenderUpdateZip({ kind: 'imported' });
  assert(hidden === 'none' && u.el.wsUpdateZipPanel.style.display === '', 'the panel shows for imported sites only');
  cleanupAndFinish(root);
})();
