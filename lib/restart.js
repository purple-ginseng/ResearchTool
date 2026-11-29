// Starting again by itself once the program files have changed (an update by lib/update.js, a `git pull` by hand,
// a copy over the folder). A process cannot replace itself, so `node server.js` is two processes:
//   the launcher   starts the server as a child (same node, same arguments, same terminal) and waits. When the
//                  child asks for it and ends with RESTART_CODE, it starts a new one - which loads the new files.
//                  Whatever else ends the child (Ctrl+C, an error, a kill) ends the launcher too, with that code.
//                  It holds no port, opens no file and loads nothing but this module, so it never needs the new code.
//   the server     looks every few seconds (attach) whether the files on disk are another version than it loaded -
//                  the updater's own answer, the one the restart notice shows - and asks for the restart when
//                    - no update stopped half way (a restart would start a mix of two versions),
//                    - git is not at work in the folder and the program files have not changed for a moment,
//                    - every program file can be read as JavaScript and package.json allows this Node
//                      (a file half written, or a version that would not start, never takes the app down),
//                    - nothing is being done: no request is being answered, nothing was saved in the last seconds,
//                      no tool (an AI call, LaTeX, git) is running and no job (a venue check, a backup) is under way.
//                  It never waits "at most" some time: an answer that is being written is not cut off.
// RT_NO_RESTART=1 switches all of it off (one process, as before); so do a debugger (--inspect) and node --watch. Nothing here reads a setting, a request or anything a page sends.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const cp = require('node:child_process');

const RESTART_CODE = 75;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

// what this process is: 'plain' (no restarts), 'child' (the server under a launcher) or 'launcher'
function role(proc = process) {
  const env = proc.env || {};
  if (env.RT_NO_RESTART === '1') return 'plain';
  // a debugger (two processes cannot share its port) and node --watch (it watches the files of the process it
  // started, which would be the launcher's): one process, as a developer expects
  if ((proc.execArgv || []).some((a) => /^--(?:inspect|watch)/.test(a)) || /(?:^|\s)--inspect/.test(String(env.NODE_OPTIONS || '')) || env.WATCH_REPORT_DEPENDENCIES) return 'plain';
  // the launcher's own child and nothing further down: the variable is inherited by every tool the server starts,
  // so it counts only together with the launcher's process id and its message channel
  if (env.RT_CHILD && env.RT_CHILD === String(proc.ppid) && typeof proc.send === 'function') return 'child';
  return 'launcher';
}

// ---------- the launcher ----------
function launch(script, { proc = process, fork = cp.fork, log = console.log, now = Date.now } = {}) {
  let child = null, asked = false, stopping = false, starts = 0, startedAt = 0;
  const start = () => {
    asked = false; starts++; startedAt = now();
    child = fork(script, proc.argv.slice(2), { env: { ...proc.env, RT_CHILD: String(proc.pid) }, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
    child.on('message', (m) => { if (m && m.rt === 'restart') asked = true; });
    child.once('error', (e) => { console.error('ResearchTool could not be started:', e && e.message ? e.message : e); proc.exit(1); });
    child.once('exit', (code, signal) => {
      if (!stopping && asked && code === RESTART_CODE) { log('ResearchTool is starting again with the new program files.'); return start(); }
      if (starts > 1 && !stopping && now() - startedAt < 10000) console.error('ResearchTool did not start with the new program files. See the error above; then run node server.js again.');
      proc.exit(code != null ? code : 128 + ((os.constants.signals || {})[signal] || 1));
    });
  };
  // the terminal's Ctrl+C reaches both processes; a signal sent to the launcher alone is passed on. The launcher
  // ends when the server has ended.
  for (const sig of SIGNALS) proc.on(sig, () => { stopping = true; try { if (child) child.kill(sig); } catch { /* gone */ } });
  start();
  return { child: () => child, starts: () => starts };
}

// ---------- the program files ----------
// server.js and the other scripts at the top, package.json, and everything below lib/ (what `require` loads; the
// pages in public/ are read from disk at every request and need no restart)
function codeFiles(root) {
  const out = [];
  const walk = (dir, deep) => {
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) { if (deep && d.name !== 'node_modules' && !d.name.startsWith('.')) walk(p, true); }
      else if (d.isFile() && (/\.(?:js|json)$/.test(d.name)) && (deep || /\.js$/.test(d.name) || d.name === 'package.json')) out.push(p);
    }
  };
  walk(root, false); walk(path.join(root, 'lib'), true);
  return out.sort();
}
// which files there are, how long and of when: changes while they are being written
function signature(root) {
  return codeFiles(root).map((f) => { try { const s = fs.statSync(f); return `${path.relative(root, f)}:${s.size}:${s.mtimeMs}`; } catch { return `${path.relative(root, f)}:?`; } }).join('\n');
}
// the first reason not to start these files -> a short text, or null. Nothing is run: every script is only compiled.
function problem(root, nodeVersion = process.versions.node) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const range = pkg && pkg.engines && typeof pkg.engines === 'object' ? pkg.engines.node : undefined;
    if (!require('./update').nodeOk(range, nodeVersion)) return 'package.json asks for another Node.js (' + String(range).replace(/[^0-9A-Za-z.>=^~| *-]/g, '').slice(0, 30) + ')';
  } catch { return 'package.json cannot be read'; }
  if (!fs.existsSync(path.join(root, 'server.js'))) return 'server.js is missing';
  for (const f of codeFiles(root)) {
    const rel = path.relative(root, f);
    try {
      const src = fs.readFileSync(f, 'utf8');
      if (/\.json$/.test(f)) JSON.parse(src);
      else new vm.Script('(function (exports, require, module, __filename, __dirname) {' + src.replace(/^#!.*/, '') + '\n})', { filename: f }); // eslint-disable-line no-new
    } catch { return rel + ' cannot be read as a program file'; }
  }
  return null;
}
const GIT_BUSY = ['index.lock', 'MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'];
const gitAtWork = (root) => GIT_BUSY.some((n) => fs.existsSync(path.join(root, '.git', n)));

// ---------- the server's side ----------
// updater.pending() -> {needed, broken, checking}; busy() -> a word for what is going on, or null.
// state() -> {on, waiting: null | 'settling' | 'busy' | 'blocked', why?: 'interrupted' | 'files' | 'git'}  (what the page is told)
let current = { on: false, waiting: null };
const state = () => current;
function attach({ updater, busy, root, proc = process, log = console.log, interval = 5000, settle = 2, minUptime = 15000,
  uptime = () => process.uptime() * 1000, timers = true } = {}) {
  let sig = null, same = 0, checked, told = null, gone = false, gitTicks = 0;
  const set = (waiting, why) => { current = { on: true, waiting, ...(why ? { why } : {}) }; return waiting; };
  set(null);
  function tick() {
    if (gone) return 'gone';
    let p; try { p = updater.pending(); } catch { p = null; }
    if (!p || !p.needed) { sig = null; same = 0; checked = undefined; return set(null); }
    if (p.broken) return set('blocked', 'interrupted');
    // git at work in the folder: wait. One that stays (a pull that ended in a conflict, a lock left by a git that
    // was killed) is said after a minute - the page must not go on promising a restart that cannot come.
    if (p.checking) { sig = null; same = 0; return set('settling'); }
    if (gitAtWork(root)) {
      sig = null; same = 0;
      if (++gitTicks * interval <= 60000) return set('settling');
      if (told !== 'git') { told = 'git'; log('ResearchTool does not start again by itself: git is in the middle of something in its folder (a merge, a rebase, or the file .git/index.lock was left behind). Finish or abort that first.'); }
      return set('blocked', 'git');
    }
    gitTicks = 0;
    const s = signature(root);
    if (s !== sig) { sig = s; same = 0; checked = undefined; return set('settling'); }
    if (++same < settle) return set('settling');
    if (checked === undefined) checked = problem(root);
    if (checked) {
      if (told !== sig) { told = sig; log(`ResearchTool does not start again by itself: ${checked}. It keeps running the version it has. Put that right first - a restart by hand would not start either.`); }
      return set('blocked', 'files');
    }
    if (uptime() < minUptime) return set('settling');
    let b; try { b = busy(); } catch { b = 'unknown'; }
    if (b) return set('busy');
    gone = true;
    log('The ResearchTool program files have changed: it starts again now.');
    const exit = () => proc.exit(RESTART_CODE);
    try { proc.send({ rt: 'restart' }, exit); } catch { /* the launcher is gone: the disconnect ends this process */ }
    const t = setTimeout(exit, 2000); if (t.unref) t.unref();
    return 'restart';
  }
  if (timers) {
    setInterval(tick, interval).unref();
    // a server whose launcher is gone (killed outright) would hold the port with nobody to stop it
    proc.on('disconnect', () => proc.exit(0));
  }
  return { tick, state };
}

module.exports = { role, launch, attach, state, codeFiles, signature, problem, gitAtWork, RESTART_CODE };
