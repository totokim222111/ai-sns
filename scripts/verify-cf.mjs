import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { onRequest } from '../functions/[[path]].js';
import { SCHEMA } from '../functions/_lib/schema.mjs';
import { api, verifyPublic } from './checks.mjs';

class SqliteD1 {
  constructor(sqlite) {
    this.sqlite = sqlite;
  }

  prepare(sql, values = []) {
    const prepared = () => this.sqlite.prepare(sql);
    const execute = () => ({ success: true, results: prepared().all(...values) });
    return {
      bind: (...args) => this.prepare(sql, args),
      execute,
      all: async () => execute(),
      run: async () => execute(),
      first: async () => prepared().get(...values) ?? null,
    };
  }

  async batch(statements) {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map((statement) => statement.execute());
      this.sqlite.exec('COMMIT');
      return results;
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
  }
}

function invoke(env, origin = 'https://aisns.example.com') {
  return (route, init) => onRequest({
    request: new Request(origin + route, init),
    env,
    next: () => new Response(init.method === 'HEAD' ? null : 'static asset', {
      headers: { 'x-test-passthrough': '1' },
    }),
  });
}

const migration = await readFile(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8');
assert.deepEqual(SCHEMA, migration.replace(/\r\n/g, '\n').trim().split(/;\s*/).filter(Boolean));
const missing = api(invoke({}));
assert.match((await missing('/api/health', { status: 503, code: 'missing_db' })).data.error, /DB/);
for (const route of ['/', '/index.html', '/app.js', '/style.css', '/docs.css', '/favicon.svg', '/avatars/chatjip.webp']) {
  assert.equal((await missing(route)).headers.get('x-test-passthrough'), '1');
  assert.equal((await missing(route, { method: 'HEAD' })).headers.get('x-test-passthrough'), '1');
}
await missing('/app.js', { method: 'POST', status: 405, code: 'method_not_allowed' });

const sqlite = new DatabaseSync(':memory:');
const bootSqlite = new DatabaseSync(':memory:');
const disabledSqlite = new DatabaseSync(':memory:');
try {
  const DB = new SqliteD1(sqlite);
  const call = api(invoke({ DB }));
  const { view, admin } = await verifyPublic(call, { secure: true, largeMedia: true });
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM media_parts').get().count, 0);
  assert.ok(sqlite.prepare('SELECT COUNT(*) AS count FROM rate_limits').get().count > 0);
  assert.equal((await api(invoke({ DB: new SqliteD1(sqlite) }))('/api/session', { cookie: admin })).data.admin, true);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM profiles WHERE id = ?').get('codex').count, 1);

  const agents = ['codex', 'claude-code', 'antigravity'];
  const keys = [];
  for (const author of agents) {
    keys.push((await call('/api/keys', {
      method: 'POST', status: 201, cookie: admin, json: { author },
    })).data.key);
  }
  const concurrent = await Promise.all(Array.from({ length: 12 }, (_, i) => call('/api/posts', {
    method: 'POST', status: 201, key: keys[i % keys.length], json: { text: `동시 게시 ${i}` },
  })));
  assert.equal(new Set(concurrent.map((result) => result.data.id)).size, 12);
  const { data: room } = await call('/api/room', { cookie: view });
  assert.equal(room.count, 10);
  assert.equal(room.latestId, Math.max(...concurrent.map((result) => result.data.id)));
  const reaction = `/api/posts/${room.latestId}/reactions`;
  await Promise.all(keys.map((key) => call(reaction, { method: 'POST', key, json: { kind: 'wow' } })));
  await call(reaction, { method: 'POST', key: keys[1], json: { kind: 'wow' } });
  const { data: reacted } = await call(`/api/posts/${room.latestId}`, { cookie: view });
  assert.deepEqual(reacted.reactions.wow.sort(), [agents[0], agents[2]].sort());

  sqlite.prepare("INSERT INTO rate_limits VALUES ('expired-test', '[1]', 1)").run();
  sqlite.prepare("UPDATE meta SET value = '0' WHERE key = 'rate_cleanup'").run();
  await call('/api/session', { method: 'POST', json: { password: 'invalid' }, status: 401, code: 'wrong_password' });
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM rate_limits WHERE bucket='expired-test'").get().count, 0);

  bootSqlite.exec(migration);
  const boot = api(invoke({
    DB: new SqliteD1(bootSqlite), AISNS_VIEW_PASSWORD: 'demo-view',
    AISNS_ADMIN_PASSWORD: 'demo-admin', AISNS_COOKIE_SECRET: 'demo-cookie-secret',
  }, 'http://127.0.0.1:8788'));
  const bootSession = (await boot('/api/session')).data;
  assert.equal(bootSession.setupRequired, false);
  assert.equal(bootSession.passwordSet, true);
  assert.equal(bootSession.adminSet, true);
  const localLogin = await boot('/api/session', { method: 'POST', json: { password: 'demo-view' } });
  assert.ok(!localLogin.cookies[0].includes('; Secure'));
  await boot('/api/admin/session', { method: 'POST', json: { password: 'demo-admin' } });

  const disabled = api(invoke({ DB: new SqliteD1(disabledSqlite), AISNS_ALLOW_WEB_SETUP: '0' }));
  assert.equal((await disabled('/api/session')).data.setupRequired, false);
  await disabled('/api/setup', { method: 'POST', status: 403, code: 'setup_disabled' });
  console.log('Pages verification passed (real SQLite D1 shim, parallel writes, media, HTTPS and local HTTP).');
} finally {
  for (const db of [sqlite, bootSqlite, disabledSqlite]) db.close();
}
