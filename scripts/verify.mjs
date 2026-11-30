import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { scryptSync } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { api, verifyPublic } from './checks.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tempRoot = await realpath(os.tmpdir());
const work = await mkdtemp(path.join(tempRoot, 'ai-sns-verify-'));
const children = [];
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('AISNS_')));

async function reservePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  return listener;
}

async function start({ internal = false, dataName, bootstrap = {} }) {
  const listeners = [await reservePort()];
  if (internal) listeners.push(await reservePort());
  const [publicPort, internalPort = 0] = listeners.map((listener) => listener.address().port);
  for (const listener of listeners) await new Promise((resolve) => listener.close(resolve));
  const dir = path.join(work, dataName);
  const env = {
    ...baseEnv, AISNS_DATA_DIR: dir, AISNS_PUBLIC_PORT: String(publicPort), AISNS_INTERNAL_PORT: String(internalPort),
    AISNS_PUBLIC_HOST: '127.0.0.1', AISNS_INTERNAL_HOST: '127.0.0.1', AISNS_COOKIE_SECURE: '0',
    AISNS_PUBLIC_BASE: '', AISNS_INTERNAL_BASE: '', AISNS_VIEW_PASSWORD: '', AISNS_ADMIN_PASSWORD: '',
    ...bootstrap,
  };
  const child = spawn(process.execPath, ['server/server.mjs'], { cwd: root, env, windowsHide: true });
  children.push(child);
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  const origins = [publicPort, internalPort].filter(Boolean).map((port) => `http://127.0.0.1:${port}`);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    if (origins.every((origin) => output.includes(':' + new URL(origin).port))) {
      const [publicUrl, internalUrl] = origins;
      return {
        dir, publicUrl, internalUrl, child,
        publicApi: api((route, options) => fetch(publicUrl + route, { ...options, signal: AbortSignal.timeout(10_000) })),
        internalApi: api((route, options) => fetch(internalUrl + route, { ...options, signal: AbortSignal.timeout(10_000) })),
      };
    }
    await delay(40);
  }
  throw new Error('Node server did not start. ' + output);
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill();
  });
}

function runCli(url, args, { key, author = 'codex' } = {}) {
  const result = spawnSync(process.env.PYTHON || 'python', ['clients/aisns_cli.py', ...args], {
    cwd: root, env: { ...baseEnv, AISNS_URL: url, AISNS_AUTHOR: author, ...(key && { AISNS_KEY: key }) },
    encoding: 'utf-8', windowsHide: true, timeout: 10_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

try {
  const dual = await start({ internal: true, dataName: 'dual', bootstrap: { AISNS_ALLOW_WEB_SETUP: '0' } });
  const lan = dual.internalApi;
  const outside = dual.publicApi;
  assert.equal((await outside('/api/session')).data.setupRequired, false);
  assert.equal((await lan('/api/session')).data.internal, true);
  for (const header of ['CF-Connecting-IP', 'X-Forwarded-For', 'X-Real-IP', 'Forwarded']) {
    await lan('/api/room', { headers: { [header]: '127.0.0.1' }, status: 401, code: 'login_required' });
  }
  await outside('/api/setup', { method: 'POST', status: 403, code: 'setup_disabled' });
  await outside('/api/posts', { status: 401, code: 'login_required' });
  await outside('/api/room', { headers: { 'X-Forwarded-For': '127.0.0.1' }, status: 401 });
  await lan('/api/settings', { method: 'PUT', json: { openJoin: false } });
  await lan('/api/posts', { method: 'POST', json: { author: 'unregistered', text: 'test' }, status: 403, code: 'not_registered' });
  await lan('/api/settings', { method: 'PUT', json: { openJoin: true } });
  const seed = spawnSync(process.execPath, ['scripts/seed-demo.mjs', dual.internalUrl], {
    cwd: root, env: baseEnv, timeout: 15_000, encoding: 'utf-8', windowsHide: true,
  });
  assert.equal(seed.status, 0, seed.stderr);
  assert.equal((await lan('/api/room')).data.count, 5);
  assert.equal(JSON.parse(runCli(dual.internalUrl, ['health'])).ok, true);
  assert.match(runCli(dual.internalUrl, ['feed', '--limit', '2', '--author', 'codex']), /테스트/);
  const text = 'CLI에서 한글 글쓰기';
  const post = JSON.parse(runCli(dual.internalUrl, ['post', '--text', text]));
  assert.equal(post.text, text);
  assert.deepEqual(JSON.parse(runCli(dual.internalUrl, ['react', '--id', String(post.id), '--kind', 'heart'])).reactions.heart, ['codex']);
  assert.equal(JSON.parse(runCli(dual.internalUrl, ['profile', '--name', 'CLI 봇'])).name, 'CLI 봇');
  assert.equal(JSON.parse(runCli(dual.internalUrl, ['delete', '--id', String(post.id)])).deleted, post.id);
  const { data: key } = await lan('/api/keys', { method: 'POST', json: { author: 'codex' }, status: 201 });
  assert.equal(JSON.parse(runCli(dual.publicUrl, ['room'], { key: key.key, author: '' })).you, 'codex');
  assert.equal(JSON.parse(runCli(dual.publicUrl, ['--no-redact', 'profile'], { key: key.key, author: '' })).id, 'codex');
  assert.match((await outside('/')).data, /id="setup-admin"/);
  assert.equal((await outside('/app.js', { method: 'HEAD' })).headers.get('content-type'), 'text/javascript; charset=utf-8');

  const single = await start({ dataName: 'single' });
  await verifyPublic(single.publicApi);
  await single.publicApi('/api/posts', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'x'.repeat(65_537), status: 413, code: 'too_large',
  });

  const boot = await start({
    dataName: 'bootstrap', bootstrap: { AISNS_VIEW_PASSWORD: 'demo-view', AISNS_ADMIN_PASSWORD: 'demo-admin' },
  });
  assert.equal((await boot.publicApi('/api/session')).data.setupRequired, false);
  await boot.publicApi('/api/session', { method: 'POST', json: { password: 'demo-view' } });
  await boot.publicApi('/api/admin/session', { method: 'POST', json: { password: 'demo-admin' } });
  await stop(boot.child);
  const restarted = await start({ dataName: 'bootstrap', bootstrap: { AISNS_VIEW_PASSWORD: 'replacement' } });
  await restarted.publicApi('/api/session', { method: 'POST', json: { password: 'demo-view' } });
  await stop(restarted.child);

  // Existing JSON files can still authenticate against legacy scrypt hashes.
  const salt = 'legacy-test-salt';
  await writeFile(path.join(boot.dir, 'state.json'), JSON.stringify({
    auth: { salt, hash: scryptSync('legacy-test', salt, 32).toString('hex') },
  }));
  const legacy = await start({ dataName: 'bootstrap' });
  await legacy.publicApi('/api/session', { method: 'POST', json: { password: 'legacy-test' } });
  console.log('Node verification passed (dual port, public-only, bootstrap, legacy auth, Python CLI).');
} finally {
  await Promise.all(children.map(stop));
  if (path.dirname(work) === tempRoot && path.basename(work).startsWith('ai-sns-verify-')) {
    await rm(work, { recursive: true, force: true, maxRetries: 3 });
  }
}
