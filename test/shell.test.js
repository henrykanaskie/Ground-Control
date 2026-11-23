/**
 * Shell: the command box. The only route that runs a command someone typed,
 * so most of this is about who is allowed to type one, then that a typed
 * command behaves the way it reads (cd carries over, exit codes, stdin, Stop).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { fixtureRoot, cleanupFixtures, project, startServer } from './helpers.js';

test.after(cleanupFixtures);

/** fetch() drops a forged Host header, so DNS-rebinding checks need raw http. */
function rawRequest(port, method, p, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body || undefined);
  });
}

async function settle(srv, id, pred, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const j = (await srv.json(`/api/shell/${id}`)).shell;
    if (pred(j)) return j;
    if (Date.now() > end) throw new Error('timed out: ' + JSON.stringify(j));
    await new Promise((r) => setTimeout(r, 80));
  }
}

test('refuses anything that is not a same-machine JSON request', async () => {
  const root = fixtureRoot('sh-guard');
  const dir = project(root, 'app');
  const marker = dir + '/pwned';
  const srv = await startServer(root);
  try {
    const url = `${srv.base}/api/shell/app/run`;
    const body = JSON.stringify({ command: `touch ${marker}` });
    // A cross-site form can only send text/plain without a preflight.
    let r = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body });
    assert.equal(r.status, 403);
    // A page on another site.
    r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body });
    assert.equal(r.status, 403);
    // DNS rebinding: loopback packets, foreign Host.
    assert.equal(await rawRequest(srv.port, 'POST', '/api/shell/app/run',
      { 'content-type': 'application/json', host: `evil.example:${srv.port}` }, body), 403);
    // Reading the log is guarded the same way.
    assert.equal(await rawRequest(srv.port, 'GET', '/api/shell/app', { host: 'evil.example' }), 403);
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(fs.existsSync(marker), false);
    // Unknown projects are not a way to pick a folder.
    r = await fetch(`${srv.base}/api/shell/..%2F..%2Ftmp/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(r.status, 404);
  } finally { srv.stop(); }
});

test('runs in the project folder, carries cd over, and reports exit codes', async () => {
  const root = fixtureRoot('sh-run');
  const dir = project(root, 'app', { files: { 'README.md': '# x\n', 'sub/f.txt': 'x' } });
  const srv = await startServer(root);
  try {
    let r = await srv.postJson('/api/shell/app/run', { command: 'cd sub && ls' });
    assert.equal(r.status, 202);
    let s = await settle(srv, 'app', (j) => j.last && !j.running);
    assert.equal(s.last.exitCode, 0);
    assert.equal(s.rel, 'sub');
    assert.ok(s.lines.some((l) => l.k === 'out' && l.t === 'f.txt'));

    await srv.postJson('/api/shell/app/run', { command: 'pwd; exit 3' });
    s = await settle(srv, 'app', (j) => j.last && j.last.command === 'pwd; exit 3' && !j.running);
    assert.equal(s.last.exitCode, 3);
    assert.ok(s.lines.some((l) => l.k === 'out' && l.t.endsWith('/app/sub')));
    assert.equal(s.rel, 'sub', 'an early exit leaves the folder where it was');

    r = await srv.postJson('/api/shell/app/home', {});
    assert.equal(r.json.shell.rel, '');
    assert.equal(fs.realpathSync(r.json.shell.cwd), fs.realpathSync(dir));
  } finally { srv.stop(); }
});

test('typed lines reach a running command, a second command waits, and Stop ends it', async () => {
  const root = fixtureRoot('sh-stdin');
  project(root, 'app');
  const srv = await startServer(root);
  try {
    await srv.postJson('/api/shell/app/run', { command: 'read x; echo "got $x"; sleep 30' });
    await settle(srv, 'app', (j) => j.running);
    let r = await srv.postJson('/api/shell/app/run', { command: 'ls' });
    assert.equal(r.status, 409);
    r = await srv.postJson('/api/shell/app/input', { text: 'hello' });
    assert.equal(r.status, 200);
    await settle(srv, 'app', (j) => j.lines.some((l) => l.t === 'got hello'));
    await srv.postJson('/api/shell/app/stop', {});
    const s = await settle(srv, 'app', (j) => !j.running && j.last);
    assert.equal(s.last.stopped, true);
    r = await srv.postJson('/api/shell/app/input', { text: 'late' });
    assert.equal(r.status, 409);
  } finally { srv.stop(); }
});
