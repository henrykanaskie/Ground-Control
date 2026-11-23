/**
 * Ground Control Shell: type a command for a project and see what it prints.
 *
 * Run (lib/runner.js) only ever runs commands it read out of the project's
 * own files. This module is the one deliberate exception: the person types the
 * command. That makes it the most powerful route in the server, so it carries
 * three guards that the others do not need all at once (see server.js):
 * loopback callers only, a Host header naming this machine (DNS rebinding),
 * and a JSON content type (a cross-site form cannot send one without a CORS
 * preflight, which this server never grants).
 *
 * How a command runs:
 *
 *   - Through the person's own login shell (`$SHELL -l -c`), so aliases are
 *     not there but PATH, nvm, pyenv and friends are, the same as a new
 *     Terminal tab. Each command is its own process: environment variables
 *     do not carry over between commands, but the working folder does.
 *   - The working folder is tracked with a fourth pipe. After the command the
 *     wrapper writes `$PWD` to fd 3, so `cd src` then `ls` behaves the way it
 *     reads. A command that `exit`s early simply leaves the folder unchanged.
 *   - One command at a time per project. While it runs, typed lines go to its
 *     stdin, so a "Continue? [y/N]" can be answered from the dashboard.
 *   - Its own process group, so Stop reaches everything it started.
 */

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

const LOG_MAX_LINES = 1500;
const LINE_MAX = 2000;
const COMMAND_MAX = 4000;
const SIGKILL_GRACE_MS = 3000;
const IS_WIN = process.platform === 'win32';
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\r(?!\n)/g;

const sessions = new Map();   // projectId -> Session
const emitter = new EventEmitter();
emitter.setMaxListeners(0);

let envFn = () => Object.assign({}, process.env);
/** server.js hands in runner.runEnv so both find tools the same way. */
function setEnv(fn) { if (typeof fn === 'function') envFn = fn; }

function shellPath() {
  const s = process.env.SHELL;
  if (s && fs.existsSync(s)) return s;
  return process.platform === 'darwin' ? '/bin/zsh' : '/bin/sh';
}

function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }

function sessionFor(project) {
  let s = sessions.get(project.id);
  if (!s) {
    s = {
      projectId: project.id, root: project.path, cwd: project.path,
      lines: [], seq: 0, running: null, last: null, _child: null, _carry: { out: '', err: '' },
    };
    sessions.set(project.id, s);
  }
  // The project may have moved or been rescanned: the root always follows it.
  if (s.root !== project.path) { s.root = project.path; s.cwd = project.path; }
  if (!isDir(s.cwd)) s.cwd = s.root;
  return s;
}

function addLine(s, kind, text) {
  const t = String(text).slice(0, LINE_MAX);
  const line = { n: ++s.seq, k: kind, t };
  s.lines.push(line);
  if (s.lines.length > LOG_MAX_LINES) s.lines.splice(0, s.lines.length - LOG_MAX_LINES);
  s._pending = s._pending || [];
  s._pending.push(line);
  if (!s._flush) {
    s._flush = setTimeout(() => {
      s._flush = null;
      const batch = s._pending; s._pending = [];
      if (batch.length) emitter.emit(s.projectId, 'lines', batch);
    }, 60);
    if (s._flush.unref) s._flush.unref();
  }
}

function pushChunk(s, stream, chunk) {
  const text = String(chunk).replace(ANSI_RE, '');
  const parts = (s._carry[stream] + text).split('\n');
  s._carry[stream] = parts.pop();
  for (const p of parts) addLine(s, stream, p);
  // A prompt with no newline still needs to show up.
  clearTimeout(s._promptTimer);
  if (s._carry.out || s._carry.err) {
    s._promptTimer = setTimeout(() => flushCarry(s), 250);
    if (s._promptTimer.unref) s._promptTimer.unref();
  }
}

function flushCarry(s) {
  for (const k of ['out', 'err']) {
    if (s._carry[k]) { addLine(s, k, s._carry[k]); s._carry[k] = ''; }
  }
}

function emitState(s) { emitter.emit(s.projectId, 'state', toJSON(s)); }

function toJSON(s, opts = {}) {
  if (!s) return null;
  const out = {
    projectId: s.projectId,
    cwd: s.cwd,
    root: s.root,
    rel: relCwd(s),
    running: s.running ? { command: s.running.command, startedAt: s.running.startedAt, pid: s.running.pid } : null,
    last: s.last,
    seq: s.seq,
  };
  if (opts.withLog) out.lines = s.lines.slice();
  return out;
}

function relCwd(s) {
  if (s.cwd === s.root) return '';
  if (s.cwd.startsWith(s.root + '/')) return s.cwd.slice(s.root.length + 1);
  return s.cwd;
}

/** Run `command` for `project`. Throws `{status}` errors the route reports as-is. */
function run(project, command) {
  if (IS_WIN) throw Object.assign(new Error('The command box needs macOS or Linux.'), { status: 501 });
  const cmd = String(command == null ? '' : command).replace(/\r/g, '').trim();
  if (!cmd) throw Object.assign(new Error('type a command first'), { status: 400 });
  if (cmd.length > COMMAND_MAX) throw Object.assign(new Error('that command is too long'), { status: 413 });
  if (cmd.includes('\0')) throw Object.assign(new Error('invalid command'), { status: 400 });

  const s = sessionFor(project);
  if (s.running) throw Object.assign(new Error('a command is still running here: stop it first'), { status: 409 });

  // The command reaches the shell as one argv element, never spliced into
  // the wrapper. `eval` runs it in the wrapper's own shell so a `cd` in it
  // moves the $PWD the wrapper then reports.
  const wrapper = 'eval "$GC_CMD"; __gc_s=$?; printf "%s" "$PWD" >&3 2>/dev/null; exit $__gc_s';
  const env = envFn({ GC_CMD: cmd, TERM: 'dumb', CLICOLOR: '0', PAGER: 'cat', GIT_PAGER: 'cat' });

  addLine(s, 'cmd', cmd);
  let child;
  try {
    // The test suite promises never to source anyone's shell profile.
    const flags = process.env.GROUND_CONTROL_NO_LOGIN_SHELL ? ['-c'] : ['-l', '-c'];
    child = spawn(shellPath(), flags.concat([wrapper]), {
      cwd: s.cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    addLine(s, 'sys', 'could not start the shell: ' + ((err && err.message) || err));
    emitState(s);
    throw Object.assign(new Error('the shell could not be started'), { status: 500 });
  }

  const startedAt = new Date().toISOString();
  s.running = { command: cmd, startedAt, pid: child.pid };
  s._child = child;
  let reportedCwd = '';

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (c) => pushChunk(s, 'out', c));
  child.stderr.on('data', (c) => pushChunk(s, 'err', c));
  const fd3 = child.stdio[3];
  if (fd3) {
    fd3.setEncoding('utf8');
    fd3.on('data', (c) => { reportedCwd += c; });
    fd3.on('error', () => { /* ignore */ });
  }
  child.stdin.on('error', () => { /* the command closed stdin: fine */ });

  let finished = false;
  const finish = (code, signal, error) => {
    if (finished) return;
    finished = true;
    clearTimeout(s._killTimer);
    flushCarry(s);
    const p = reportedCwd.trim();
    if (p && isDir(p)) s.cwd = p;
    const stoppedByUs = s._stopping;
    s._stopping = false;
    s.last = {
      command: cmd, startedAt, endedAt: new Date().toISOString(),
      exitCode: typeof code === 'number' ? code : null,
      signal: signal || null,
      stopped: Boolean(stoppedByUs),
    };
    if (error) addLine(s, 'sys', error);
    else if (stoppedByUs) addLine(s, 'sys', 'stopped');
    else if (signal) addLine(s, 'sys', 'ended by ' + signal);
    else if (code) addLine(s, 'sys', 'exit ' + code);
    s.running = null;
    s._child = null;
    emitState(s);
  };
  child.on('error', (err) => finish(null, null, 'could not start: ' + ((err && err.message) || err)));
  child.on('close', (code, signal) => finish(code, signal));

  emitState(s);
  return s;
}

function stop(projectId) {
  const s = sessions.get(projectId);
  if (!s || !s.running || !s._child) return s || null;
  s._stopping = true;
  const pid = s._child.pid;
  const signalGroup = (sig) => {
    try { process.kill(-pid, sig); } catch { try { s._child && s._child.kill(sig); } catch { /* gone */ } }
  };
  signalGroup('SIGINT');
  s._killTimer = setTimeout(() => { if (s.running) signalGroup('SIGKILL'); }, SIGKILL_GRACE_MS);
  if (s._killTimer.unref) s._killTimer.unref();
  // SIGINT is what Ctrl-C sends; a program that ignores it gets SIGTERM next.
  setTimeout(() => { if (s.running) signalGroup('SIGTERM'); }, 800).unref?.();
  return s;
}

/** Type a line into the running command. False when nothing is running. */
function input(projectId, text) {
  const s = sessions.get(projectId);
  const child = s && s._child;
  if (!child || !child.stdin || child.stdin.destroyed) return false;
  const line = String(text == null ? '' : text).replace(/\r?\n$/, '').slice(0, COMMAND_MAX);
  try { child.stdin.write(line + '\n'); } catch { return false; }
  addLine(s, 'in', line);
  return true;
}

/** Forget the scrollback. A running command keeps writing into the fresh log. */
function clearLog(projectId) {
  const s = sessions.get(projectId);
  if (!s) return null;
  s.lines = [];
  emitState(s);
  emitter.emit(s.projectId, 'cleared');
  return s;
}

/** Back to the project's own folder. */
function resetCwd(projectId) {
  const s = sessions.get(projectId);
  if (!s || s.running) return s || null;
  s.cwd = s.root;
  emitState(s);
  return s;
}

function get(projectId) { return sessions.get(projectId) || null; }

function subscribe(projectId, fn) {
  const listener = (event, payload) => fn(event, payload);
  emitter.on(projectId, listener);
  return () => emitter.off(projectId, listener);
}

function stopAll() {
  for (const s of sessions.values()) {
    if (s._child) { try { process.kill(-s._child.pid, 'SIGTERM'); } catch { /* gone */ } }
  }
}

/** An empty view of a project that has never run anything, for the first paint. */
function blank(project) {
  return { projectId: project.id, cwd: project.path, root: project.path, rel: '', running: null, last: null, seq: 0, lines: [] };
}

export { run, stop, input, clearLog, resetCwd, get, subscribe, toJSON, stopAll, blank, setEnv, COMMAND_MAX };
