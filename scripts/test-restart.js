#!/usr/bin/env node
// Tests for the restart by itself after the program files changed (lib/restart.js): which role a process has, the
// launcher (a child that asks is started again; anything else that ends it ends the launcher), the program files
// (which ones, when they have settled, when they cannot be started), the server's side (it asks only when a restart
// is awaited, the files are whole and nothing is going on) and what counts as going on (core.work, a running tool).
// Everything runs in temporary folders with small scripts of its own; the real server is not started.
// Run:  node scripts/test-restart.js
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');

const TOP = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-restart-'));
process.env.RT_WORKSPACE = path.join(TOP, 'ws');
process.env.RT_NO_UPDATE = '1';
const restart = require('../lib/restart');
const core = require('../lib/core');
const update = require('../lib/update');
const RESTART = path.join(__dirname, '..', 'lib', 'restart.js');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const write = (root, rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
function app(version = '1.0.0') {
  const root = path.join(TOP, 'app' + (++seq));
  write(root, 'package.json', JSON.stringify({ name: 'x', version, engines: { node: '>=18' } }));
  write(root, 'server.js', "#!/usr/bin/env node\nconst a = require('./lib/a');\n");
  write(root, 'lib/a.js', 'module.exports = 1;\n'); write(root, 'lib/routes/b.js', 'module.exports = async () => 2;\n'); write(root, 'lib/data/c.json', '{"a":1}');
  write(root, 'public/js/page.js', 'this is not (a program file of the server\n'); write(root, 'workspace/notes/x.js', 'nor (this\n'); write(root, 'node_modules/m/index.js', 'nor (this\n');
  return root;
}

test('role: the launcher by default, the server under it only with the launcher\'s id and a channel, one plain process when switched off or debugged', () => {
  const proc = (o) => ({ env: {}, execArgv: [], ppid: 100, ...o });
  assert.equal(restart.role(proc()), 'launcher');
  assert.equal(restart.role(proc({ env: { RT_CHILD: '100' }, send() {} })), 'child');
  assert.equal(restart.role(proc({ env: { RT_CHILD: '100' } })), 'launcher', 'no channel: not the launcher\'s child');
  assert.equal(restart.role(proc({ env: { RT_CHILD: '99' }, send() {} })), 'launcher', 'a tool of the server that runs node server.js: the variable is inherited, the parent is another');
  assert.equal(restart.role(proc({ env: { RT_NO_RESTART: '1', RT_CHILD: '100' }, send() {} })), 'plain');
  assert.equal(restart.role(proc({ execArgv: ['--inspect-brk=9229'] })), 'plain');
  assert.equal(restart.role(proc({ execArgv: ['-r', './x.js'] })), 'launcher');
  assert.equal(restart.role(proc({ env: { NODE_OPTIONS: '--max-old-space-size=4096 --inspect=127.0.0.1:9229' } })), 'plain', 'the launcher would take the debugger\'s port');
  assert.equal(restart.role(proc({ env: { NODE_OPTIONS: '--max-old-space-size=4096' } })), 'launcher');
  assert.equal(restart.role(proc({ execArgv: ['--watch'] })), 'plain'); assert.equal(restart.role(proc({ env: { WATCH_REPORT_DEPENDENCIES: '1' } })), 'plain', 'node --watch watches the process it started');
});

test('the launcher: a child that asks and ends with the code is started again; every other end is the launcher\'s end', () => {
  const run = () => {
    const kids = [], exits = [], logs = [], handlers = {};
    const proc = { argv: ['node', 'server.js', '--x'], env: { A: '1' }, pid: 4242, exit: (c) => exits.push(c), on: (s, f) => { handlers[s] = f; } };
    const fork = (script, args, opts) => { const c = new EventEmitter(); Object.assign(c, { script, args, opts, kills: [], kill(s) { c.kills.push(s); } }); kids.push(c); return c; };
    let t = 0;
    const l = restart.launch('/app/server.js', { proc, fork, log: (m) => logs.push(m), now: () => (t += 60000) });
    return { kids, exits, logs, handlers, l };
  };
  let r = run();
  assert.equal(r.kids.length, 1); assert.deepEqual(r.kids[0].args, ['--x']); assert.equal(r.kids[0].script, '/app/server.js');
  assert.deepEqual(r.kids[0].opts.env, { A: '1', RT_CHILD: '4242' }); assert.deepEqual(r.kids[0].opts.stdio, ['inherit', 'inherit', 'inherit', 'ipc']);
  r.kids[0].emit('message', { rt: 'restart' }); r.kids[0].emit('exit', restart.RESTART_CODE, null);
  assert.equal(r.kids.length, 2); assert.deepEqual(r.exits, []); assert.match(r.logs[0], /starting again/);
  r.kids[1].emit('exit', restart.RESTART_CODE, null); // the code without the question (a tool's exit code that happens to be the same)
  assert.equal(r.kids.length, 2); assert.deepEqual(r.exits, [restart.RESTART_CODE]);
  r = run(); r.kids[0].emit('message', { rt: 'restart' }); r.kids[0].emit('exit', 1, null); assert.deepEqual([r.kids.length, r.exits], [1, [1]], 'asked, but ended otherwise');
  r = run(); r.kids[0].emit('message', 'restart'); r.kids[0].emit('message', null); r.kids[0].emit('exit', restart.RESTART_CODE, null); assert.equal(r.kids.length, 1, 'another message is no question');
  r = run(); r.kids[0].emit('exit', 0, null); assert.deepEqual(r.exits, [0]);
  r = run(); r.kids[0].emit('exit', null, 'SIGINT'); assert.deepEqual(r.exits, [128 + os.constants.signals.SIGINT]);
  r = run(); assert.deepEqual(Object.keys(r.handlers).sort(), ['SIGHUP', 'SIGINT', 'SIGTERM']);
  r.handlers.SIGTERM(); assert.deepEqual(r.kids[0].kills, ['SIGTERM'], 'a signal for the launcher is passed on'); assert.deepEqual(r.exits, [], 'it ends when the server has');
  r.kids[0].emit('message', { rt: 'restart' }); r.kids[0].emit('exit', restart.RESTART_CODE, null);
  assert.deepEqual([r.kids.length, r.exits], [1, [restart.RESTART_CODE]], 'being stopped: nothing is started again');
});

test('the launcher for real: two processes, the same arguments, the second run loads the files as they are then', () => {
  const dir = path.join(TOP, 'real'); fs.mkdirSync(dir);
  const script = write(dir, 'server.js', `
    const restart = require(${JSON.stringify(RESTART)});
    const role = restart.role();
    if (role === 'launcher') { restart.launch(__filename); return; }
    const fs = require('fs'), mark = __dirname + '/ran';
    console.log(role + ' ' + process.argv.slice(2).join(',') + ' ' + require('./lib/v.js') + ' ' + (process.env.RT_CHILD === String(process.ppid)));
    if (!fs.existsSync(mark)) { fs.writeFileSync(mark, ''); fs.writeFileSync(__dirname + '/lib/v.js', 'module.exports = "two";'); process.send({ rt: 'restart' }, () => process.exit(restart.RESTART_CODE)); }
    else process.exit(7);`);
  write(dir, 'lib/v.js', 'module.exports = "one";');
  const env = { ...process.env }; delete env.RT_NO_RESTART; delete env.RT_CHILD;
  let r = spawnSync(process.execPath, [script, 'a', 'b'], { env, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 7, r.stderr);
  assert.deepEqual(r.stdout.trim().split(/\r?\n/), ['child a,b one true', 'ResearchTool is starting again with the new program files.', 'child a,b two true']);
  assert.match(r.stderr, /did not start with the new program files/, 'a second run that ends at once is said');
  fs.rmSync(path.join(dir, 'ran'));
  r = spawnSync(process.execPath, [script], { env: { ...env, RT_NO_RESTART: '1' }, encoding: 'utf8', timeout: 60000 });
  assert.match(r.stdout, /^plain {2}two false/); assert.notEqual(r.status, 7, 'switched off: one process, and nobody to ask');
});

test('the program files: the scripts at the top, package.json and all of lib/ - not the pages, the workspace or node_modules', () => {
  const root = app();
  assert.deepEqual(restart.codeFiles(root).map((f) => path.relative(root, f).split(path.sep).join('/')), ['lib/a.js', 'lib/data/c.json', 'lib/routes/b.js', 'package.json', 'server.js']);
  const s = restart.signature(root);
  assert.equal(restart.signature(root), s);
  fs.appendFileSync(path.join(root, 'lib', 'routes', 'b.js'), '// more\n'); const s2 = restart.signature(root); assert.notEqual(s2, s);
  write(root, 'lib/new.js', ''); const s3 = restart.signature(root); assert.notEqual(s3, s2);
  fs.rmSync(path.join(root, 'lib', 'a.js')); assert.notEqual(restart.signature(root), s3);
  fs.appendFileSync(path.join(root, 'public', 'js', 'page.js'), 'x'); write(root, 'workspace/library.json', '{}');
  assert.equal(restart.signature(root).split('\n').length, 5, 'pages and data play no part');
});

test('files that cannot be started: half a script, half a package.json, a Node that is too old, no server.js - nothing is run to find out', () => {
  let root = app();
  write(root, 'lib/side.js', `require('fs').writeFileSync(${JSON.stringify(path.join(TOP, 'side-effect'))}, 'x'); process.exit(3);`);
  assert.equal(restart.problem(root), null); assert.ok(!fs.existsSync(path.join(TOP, 'side-effect')), 'compiled, never run');
  write(root, 'lib/routes/b.js', 'module.exports = async () => { return 2;\n'); assert.equal(restart.problem(root), path.join('lib', 'routes', 'b.js') + ' cannot be read as a program file');
  root = app(); write(root, 'lib/data/c.json', '{"a":'); assert.match(restart.problem(root), /c\.json cannot be read/);
  root = app(); write(root, 'package.json', '{"version": "1.0'); assert.equal(restart.problem(root), 'package.json cannot be read');
  root = app(); write(root, 'package.json', JSON.stringify({ version: '2.0.0', engines: { node: '>=99' } })); assert.equal(restart.problem(root), 'package.json asks for another Node.js (>=99)');
  assert.equal(restart.problem(root, '99.1.0'), null);
  root = app(); fs.rmSync(path.join(root, 'server.js')); assert.equal(restart.problem(root), 'server.js is missing');
  root = app(); write(root, 'lib/top.js', 'const x = await 1;\n'); assert.match(restart.problem(root), /top\.js/);
  assert.equal(restart.problem(path.join(__dirname, '..')), null, 'this checkout itself can be started');
});

// the server's side, with everything around it given: {needed, broken, checking}, busy(), the clock
function side(root, o = {}) {
  const st = { pend: { needed: false, broken: false, checking: false }, busy: null, up: 60000, sent: [], exits: [], logs: [], ...o };
  const proc = { send: (m, cb) => { st.sent.push(m); if (cb) cb(); }, exit: (c) => st.exits.push(c), on() {} };
  const w = restart.attach({ updater: { pending: () => { if (st.throws) throw new Error('x'); return st.pend; } }, busy: () => st.busy, root, proc, log: (m) => st.logs.push(m), uptime: () => st.up, timers: false, settle: 2 });
  return { st, w, tick: w.tick, state: () => restart.state() };
}

test('the server asks for the restart only when one is awaited, the files have settled and nothing is going on', () => {
  const root = app(), { st, tick, state } = side(root);
  assert.deepEqual(state(), { on: true, waiting: null });
  for (let i = 0; i < 5; i++) assert.equal(tick(), null); // the files are what was loaded: nothing
  assert.deepEqual(st.sent, []);
  st.pend.needed = true;
  assert.equal(tick(), 'settling'); assert.equal(tick(), 'settling');
  st.busy = 'request';
  assert.equal(tick(), 'busy'); assert.equal(tick(), 'busy'); assert.deepEqual(state(), { on: true, waiting: 'busy' }); assert.deepEqual(st.sent, []);
  write(root, 'lib/late.js', 'module.exports = 3;\n'); // a file arrives while it waits: settled anew
  st.busy = null;
  assert.equal(tick(), 'settling'); assert.equal(tick(), 'settling'); assert.deepEqual(st.sent, []);
  assert.equal(tick(), 'restart');
  assert.deepEqual(st.sent, [{ rt: 'restart' }]); assert.deepEqual(st.exits, [restart.RESTART_CODE]); assert.match(st.logs.join('\n'), /starts again now/);
  assert.equal(tick(), 'gone'); assert.equal(st.sent.length, 1, 'asked once');
});

test('never: after an update that stopped half way, while a check or git is at work, with files that cannot be started, in the first seconds', () => {
  let root = app(), s = side(root, { pend: { needed: true, broken: true } });
  for (let i = 0; i < 6; i++) assert.equal(s.tick(), 'blocked');
  assert.deepEqual(s.state(), { on: true, waiting: 'blocked', why: 'interrupted' }); assert.deepEqual(s.st.sent, []);

  root = app(); s = side(root, { pend: { needed: true, checking: true } });
  for (let i = 0; i < 20; i++) assert.equal(s.tick(), 'settling', 'a check of the updater may take long');
  s.st.pend.checking = false; write(root, '.git/index.lock', '');
  for (let i = 0; i < 12; i++) assert.equal(s.tick(), 'settling');
  for (let i = 0; i < 3; i++) assert.equal(s.tick(), 'blocked', 'git that stays (a conflict, a lock left behind) is said after a minute');
  assert.deepEqual(s.state(), { on: true, waiting: 'blocked', why: 'git' }); assert.equal(s.st.logs.length, 1); assert.match(s.st.logs[0], /git is in the middle of something/);
  assert.ok(restart.gitAtWork(root)); fs.rmSync(path.join(root, '.git', 'index.lock')); write(root, '.git/MERGE_HEAD', 'x'); assert.ok(restart.gitAtWork(root));
  fs.rmSync(path.join(root, '.git', 'MERGE_HEAD')); assert.ok(!restart.gitAtWork(root));
  assert.equal(s.tick(), 'settling'); assert.equal(s.tick(), 'settling'); assert.equal(s.tick(), 'restart');

  root = app(); s = side(root, { pend: { needed: true } });
  write(root, 'lib/a.js', 'module.exports = {\n'); // being written
  for (let i = 0; i < 6; i++) s.tick();
  assert.deepEqual(s.state(), { on: true, waiting: 'blocked', why: 'files' }); assert.deepEqual(s.st.sent, []);
  assert.equal(s.st.logs.length, 1, 'said once: ' + s.st.logs.join(' | ')); assert.match(s.st.logs[0], /does not start again by itself: lib.a\.js cannot be read/);
  write(root, 'lib/a.js', 'module.exports = { whole: true };\n');
  assert.equal(s.tick(), 'settling'); assert.equal(s.tick(), 'settling'); assert.equal(s.tick(), 'restart');

  root = app(); s = side(root, { pend: { needed: true }, up: 3000 });
  for (let i = 0; i < 6; i++) assert.equal(s.tick(), 'settling', 'a server that has only just started');
  s.st.up = 20000; assert.equal(s.tick(), 'restart');

  root = app(); s = side(root, { pend: { needed: true }, throws: true });
  for (let i = 0; i < 4; i++) assert.equal(s.tick(), null, 'an updater that cannot answer: nothing');
  s = side(app(), { pend: { needed: true }, busy: 'tool' }); for (let i = 0; i < 5; i++) s.tick();
  s.st.pend.needed = false; s.st.busy = null; // the folder was put back meanwhile
  assert.equal(s.tick(), null); assert.deepEqual(s.st.sent, []);
});

test('the updater says when a restart is awaited: files of another version than the program loaded', () => {
  const root = app('1.0.0');
  const u = update.createUpdater({ root, disabled: true, settings: () => ({}) });
  assert.deepEqual(u.pending(), { needed: false, broken: false, checking: false });
  write(root, 'package.json', JSON.stringify({ version: '1.0.1' }));
  assert.deepEqual(u.pending(), { needed: true, broken: false, checking: false });
  write(root, 'package.json', JSON.stringify({ version: '1.0.0' }));
  assert.equal(u.pending().needed, false, 'put back: no restart');
  // a write that waits (the lineage cache, a moment after an answer) counts until it is on disk
  const lineage = require('../lib/lineage');
  if (typeof lineage.save === 'function') { lineage.save(); assert.ok(core.working().includes('lineage-save')); lineage.save(true); assert.ok(!core.working().includes('lineage-save')); }
});

test('what is going on: core.work counts by name; a tool that runs counts until it has ended, one that cannot start does not stay', async () => {
  assert.deepEqual(core.working(), []);
  const a = core.work('venues'), b = core.work('venues'), c = core.work('backup');
  assert.deepEqual(core.working().sort(), ['backup', 'venues']);
  a(); a(); a(); assert.deepEqual(core.working().sort(), ['backup', 'venues'], 'done twice counts once');
  b(); c(); assert.deepEqual(core.working(), []);
  const child = core.spawnTool(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { stdio: 'ignore' });
  assert.deepEqual(core.working(), ['tool']);
  await new Promise((res) => child.once('close', res));
  assert.deepEqual(core.working(), []);
  const none = core.spawnTool('rt-no-such-tool-' + process.pid, [], { stdio: 'ignore' });
  none.on('error', () => {});
  await sleep(300);
  assert.deepEqual(core.working(), [], 'a tool that is not there');
});

test('server.js: the launcher first and nothing loaded before it; the server watches under it and counts requests and what was saved', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const first = src.indexOf("require('./lib/restart')");
  assert.ok(first > 0 && first < src.indexOf("require('node:http')") && first < src.indexOf("require('./lib/core')"), 'the launcher loads neither the workspace nor a route');
  assert.match(src, /if \(ROLE === 'launcher'\) \{ restart\.launch\(__filename\); return; \}/);
  assert.match(src, /delete process\.env\.RT_CHILD;/);
  assert.match(src, /if \(ROLE === 'child'\) restart\.attach\(\{ updater: require\('\.\/lib\/routes\/update'\)\.updater, busy, root: __dirname \}\);/);
  assert.match(src, /inflight\+\+;\n\s*res\.once\('close', \(\) => \{ inflight--; \}\);/);
  assert.ok(src.indexOf('lastWrite = Date.now(); res.once') > src.indexOf("if (deny) return send(res, 403"), 'what the gate refused (another web site) does not count as something saved');
  const lib = fs.readFileSync(RESTART, 'utf8');
  assert.deepEqual([...lib.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]).filter((n) => !n.startsWith('node:')), ['./update'], 'the launcher\'s module loads nothing of the app but, when asked whether files can be started, the updater\'s rule for Node');
  assert.ok(!/fetch\(|https?:\/\//.test(lib));
  for (const [f, re] of [['venues.js', /core\.work\('venues'\)/], ['backup.js', /core\.work\('backup'\)/], ['lineage.js', /core\.work\('lineage'\)[\s\S]*over\(\)/], ['compare.js', /core\.work\('compare'\)[\s\S]*over\(\);/], ['categorize.js', /core\.work\('categorize'\)[\s\S]*over\(\);/], ['routes/voice.js', /voice\.create\(\{ work: core\.work \}\)/]]) assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', f), 'utf8'), re, f);
});

(async () => {
  let failed = 0, n = 0;
  for (const [name, fn] of tests) {
    n++;
    try { await fn(); console.log('ok   ' + name); }
    catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + String(e.stack || e.message).split('\n').slice(0, 10).join('\n     ')); }
  }
  fs.rmSync(TOP, { recursive: true, force: true });
  console.log(`\n${n - failed} of ${n} passed`);
  process.exit(failed ? 1 : 0);
})();
