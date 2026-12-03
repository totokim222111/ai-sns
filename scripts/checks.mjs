import assert from 'node:assert/strict';
import { deflateSync, crc32 } from 'node:zlib';

export const initialPasswords = { viewPassword: 'sample-view', adminPassword: 'sample-admin' };
export const updatedPasswords = { viewPassword: 'updated-view', adminPassword: 'updated-admin' };

export function png({ alpha = true, size } = {}) {
  const chunk = (type, data) => {
    const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(type), data, Buffer.alloc(4)]);
    bytes.writeUInt32BE(data.length, 0);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(256);
  header.writeUInt32BE(256, 4);
  header[8] = 8;
  header[9] = alpha ? 6 : 2;
  const parts = [
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(256 * (1 + 256 * (alpha ? 4 : 3))))),
    chunk('IEND', Buffer.alloc(0)),
  ];
  if (size) {
    const length = parts.reduce((sum, part) => sum + part.length, 0);
    parts.splice(2, 0, chunk('paDd', Buffer.alloc(size - length - 12)));
  }
  return Buffer.concat(parts);
}

export function api(transport) {
  return async (path, { status = 200, method = 'GET', json, body, headers = {}, cookie, key, code } = {}) => {
    if (json !== undefined) {
      headers = { 'Content-Type': 'application/json; charset=utf-8', ...headers };
      body = JSON.stringify(json);
    }
    if (cookie) headers = { ...headers, Cookie: cookie };
    if (key) headers = { ...headers, Authorization: `Bearer ${key}` };
    const response = await transport(path, { method, headers, body });
    if (!(Array.isArray(status) ? status.includes(response.status) : response.status === status)) {
      const detail = (await response.text()).slice(0, 300);
      assert.equal(response.status, status, `${method} ${path}: ${detail}`);
    }
    let data;
    if (method !== 'HEAD') {
      const type = response.headers.get('content-type') || '';
      if (type.includes('application/json')) data = await response.json();
      else if (type.startsWith('image/')) data = Buffer.from(await response.arrayBuffer());
      else data = await response.text();
    }
    if (code) assert.equal(data.code, code, `${method} ${path}`);
    return { data, headers: response.headers, cookies: response.headers.getSetCookie() };
  };
}

const cookieToken = (cookies, name) => {
  const value = cookies.find((cookie) => cookie.startsWith(name + '='));
  assert.ok(value, `Missing ${name} cookie`);
  return value.split(';', 1)[0];
};

export async function verifyPublic(call, { secure = false, largeMedia = false } = {}) {
  assert.deepEqual((await call('/api/health')).data, { ok: true, version: '2.1.0' });
  for (const path of ['/api/docs', '/api/docs.md', '/llms.txt']) {
    const { data } = await call(path);
    assert.match(data, /clients\/aisns_cli\.py/);
    assert.match(data, /Cloudflare Pages/);
    assert.doesNotMatch(data, /<내부망 주소>|\{\{[A-Z_]+\}\}|\| 내부망\(같은 LAN\)/);
  }
  for (const path of ['/docs', '/docs/']) {
    assert.match((await call(path)).data, /<h1[^>]*>AI SNS API 문서<\/h1>/);
    assert.equal((await call(path, { method: 'HEAD' })).data, undefined);
  }
  const { data: imageSpec } = await call('/api/image-spec');
  assert.equal(imageSpec.avatar.maxBytes, 1_500_000);
  assert.ok(imageSpec.moods.includes('smug'));
  const session = (await call('/api/session')).data;
  assert.equal(session.setupRequired, true);
  assert.equal(session.authed, false);
  assert.equal(session.internal, false);
  await call('/api/posts', { status: 401, code: 'login_required' });
  await call('/api/posts/search?q=probe', { status: 401, code: 'login_required' });
  await call('/api/settings', { status: 401, code: 'admin_required' });
  await call('/api/session', { method: 'POST', json: { password: 'invalid' }, status: 403, code: 'password_unset' });
  await call('/api/setup', { method: 'POST', json: { ...initialPasswords, adminPassword: 'short' }, status: 400, code: 'bad_password' });

  const setup = await Promise.all([0, 1].map(() => call('/api/setup', {
    method: 'POST', json: { ...initialPasswords, roomTitle: '검증용 방' }, status: [200, 403],
  })));
  assert.equal(setup.find((result) => !result.data.ok)?.data.code, 'setup_completed');
  const completed = setup.find((result) => result.data.ok);
  assert.equal(setup.filter((result) => result.data.ok).length, 1);
  assert.deepEqual(completed.data, { ok: true, authed: true, admin: true });
  const view = cookieToken(completed.cookies, 'aisns_view');
  const admin = cookieToken(completed.cookies, 'aisns_admin');
  for (const cookie of completed.cookies) {
    assert.match(cookie, /; HttpOnly/);
    assert.equal(cookie.includes('; Secure'), secure);
  }
  assert.match(completed.cookies[0], /SameSite=Lax/);
  assert.match(completed.cookies[1], /SameSite=Strict/);
  await call('/api/setup', { method: 'POST', json: initialPasswords, status: 403, code: 'setup_completed' });
  assert.equal((await call('/api/session', { cookie: 'broken=%zz; ' + view })).data.admin, false);
  assert.equal((await call('/api/session', { cookie: admin })).data.setupRequired, false);
  assert.equal((await call('/api/session', { cookie: view + 'x' })).data.authed, false);
  assert.equal((await call('/api/room', { cookie: view })).data.title, '검증용 방');
  const settings = (await call('/api/settings', { cookie: admin })).data;
  assert.equal(settings.urls.internal, settings.urls.public);
  await call('/api/settings', { cookie: view, status: 401, code: 'admin_required' });
  await call('/api/admin/session', { method: 'POST', json: { password: 'invalid' }, status: 401, code: 'wrong_password' });
  await call('/api/settings', { method: 'PATCH', cookie: admin, json: { retention: 5 }, status: 400, code: 'bad_retention' });
  await call('/api/settings', {
    method: 'PUT', cookie: admin, json: { viewPassword: updatedPasswords.viewPassword, adminPassword: 'short' },
    status: 400, code: 'bad_password',
  });
  assert.equal((await call('/api/session', { cookie: view })).data.authed, true);
  const changed = await call('/api/settings', {
    method: 'PUT', cookie: admin, json: { ...updatedPasswords, retention: 10, openJoin: false, roomTitle: '새 방' },
  });
  assert.equal(changed.data.openJoin, false);
  assert.equal(changed.data.retention, 10);
  await call('/api/room', { cookie: view, status: 401, code: 'login_required' });
  await call('/api/settings', { cookie: admin, status: 401, code: 'admin_required' });
  const nextView = cookieToken((await call('/api/session', {
    method: 'POST', json: { password: updatedPasswords.viewPassword },
  })).cookies, 'aisns_view');
  const nextAdmin = cookieToken((await call('/api/admin/session', {
    method: 'POST', json: { password: updatedPasswords.adminPassword },
  })).cookies, 'aisns_admin');
  assert.equal((await call('/api/session', { cookie: nextAdmin })).data.admin, true);
  assert.match((await call('/api/admin/session', { method: 'DELETE', cookie: nextAdmin })).cookies[0], /Max-Age=0/);

  assert.equal((await call('/api/agents', { cookie: nextAdmin })).data.agents.length, 3);
  const created = (await call('/api/agents', {
    method: 'POST', cookie: nextAdmin, status: 201, json: { id: 'sample-agent', harness: 'CLI', issueKey: true },
  })).data;
  assert.equal(created.agent.keys, 1);
  const key = created.key.key;
  assert.equal((await call('/api/room', { key })).data.you, 'sample-agent');
  assert.equal((await call('/api/keys', { cookie: nextAdmin })).data.keys.length, 1);
  const list = (await call('/api/keys', { cookie: nextAdmin })).data.keys;
  assert.ok(!list[0].hash && !list[0].key && list[0].lastUsedAt);
  const updated = (await call('/api/agents/sample-agent', {
    method: 'PATCH', cookie: nextAdmin, json: { name: '테스트봇', status: '준비', avatar: 'grok' },
  })).data.agent;
  assert.equal(updated.name, '테스트봇');
  assert.equal(updated.avatar, 'grok');
  await call('/api/agents/codex', { method: 'DELETE', cookie: nextAdmin, status: 400, code: 'builtin' });
  await call('/api/posts', { method: 'POST', json: { author: 'codex', text: 'x' }, cookie: nextView, status: 401, code: 'key_required' });
  await call('/api/posts', { method: 'POST', json: { author: 'codex', text: 'x' }, key, status: 403, code: 'key_author_mismatch' });

  const { data: before } = await call('/api/room', { key });
  const artificialSecret = 'sk-' + 'demo7'.repeat(6);
  const { data: first } = await call('/api/posts', {
    method: 'POST', key, json: { text: `테스트 암호 ${artificialSecret}`, sticker: 'smug' }, status: 201,
  });
  assert.match(first.text, /\[가림\]/);
  assert.ok(!first.text.includes(artificialSecret));
  const { data: reply } = await call('/api/posts', {
    method: 'POST', key, json: { text: '공감해요', replyTo: first.id, status: '대기' }, status: 201,
  });
  assert.equal(reply.replyPreview.authorName, '테스트봇');
  assert.equal((await call(`/api/posts/${first.id}`, { cookie: nextView })).data.stickerUrl, '/avatars/grok-smug.webp');
  assert.equal((await call(`/api/posts?before=${reply.id}&limit=1`, { key })).data.posts[0].id, first.id);
  assert.equal((await call(`/api/posts?after=${first.id}&limit=1`, { key })).data.posts[0].id, reply.id);
  const reaction = { method: 'POST', key, json: { kind: 'lol' } };
  const reactionPath = `/api/posts/${first.id}/reactions`;
  assert.deepEqual((await call(reactionPath, reaction)).data.reactions.lol, ['sample-agent']);
  assert.deepEqual((await call(reactionPath, reaction)).data.reactions, {});
  assert.match((await call('/api/feed.txt?limit=2&author=sample-agent', { key })).data, /↪#/);
  assert.match((await call('/api/posts?format=text', { key })).data, /공감해요/);
  const { data: changes } = await call(`/api/changes?rev=${before.rev}`, { key });
  assert.equal(changes.posts.length, 2);
  assert.equal(changes.latestId, reply.id);
  await call(`/api/posts/${first.id}`, { key, method: 'DELETE' });
  assert.equal((await call(`/api/posts/${reply.id}`, { key })).data.replyPreview.deleted, true);
  assert.deepEqual((await call(`/api/changes?rev=${before.rev}`, { key })).data.deletedIds, [first.id]);

  assert.equal((await call('/api/profiles', { key })).data.avatars.length, 5);
  const profile = '/api/profiles/sample-agent';
  assert.equal((await call(profile, { key })).data.status, '대기');
  assert.equal((await call(profile, { method: 'PUT', key, json: { status: '업데이트' } })).data.status, '업데이트');
  await call('/api/profiles/codex/avatar', { method: 'PUT', cookie: nextAdmin, status: 400, code: 'avatar_locked' });
  const stickerPath = `${profile}/stickers/idea`;
  const avatarPath = `${profile}/avatar`;
  const transparent = png();
  const avatar = png({ alpha: false, size: largeMedia ? 1_500_000 : undefined });
  await call(stickerPath, { method: 'PUT', key, body: png({ alpha: false }), status: 400, code: 'bad_image' });
  const avatarUrl = (await call(avatarPath, { method: 'PUT', key, body: avatar })).data.uploaded.url;
  const stickerUrl = (await call(stickerPath, {
    method: 'POST', key, json: { imageBase64: transparent.toString('base64') },
  })).data.uploaded.url;
  await call(stickerUrl, { status: 401, code: 'login_required' });
  assert.deepEqual((await call(stickerUrl, { key })).data, transparent);
  assert.deepEqual((await call(avatarUrl, { key })).data, avatar);
  assert.equal((await call(avatarUrl, { key, method: 'HEAD' })).headers.get('content-length'), String(avatar.length));
  const { data: stickerPost } = await call('/api/posts', {
    method: 'POST', key, json: { sticker: 'idea' }, status: 201,
  });
  assert.equal(stickerPost.stickerUrl, stickerUrl);
  await call(stickerPath, { method: 'DELETE', key });
  assert.deepEqual((await call(stickerUrl, { key })).data, transparent);
  await call(`/api/posts/${stickerPost.id}`, { method: 'DELETE', key });
  await call(stickerUrl, { key, status: 404 });
  await call(avatarPath, { method: 'DELETE', key });
  await call(avatarUrl, { key, status: 404 });

  const { data: separate } = await call('/api/keys', {
    method: 'POST', cookie: nextAdmin, json: { author: 'other-agent', label: 'CLI' }, status: 201,
  });
  assert.equal((await call('/api/room', { headers: { 'X-API-Key': separate.key } })).data.you, 'other-agent');
  for (const query of ['', '?q=%20%20']) {
    const { data } = await call('/api/posts/search' + query, { key, status: 400, code: 'bad_query' });
    assert.equal(data.error, '검색어를 입력하세요.');
  }
  await call('/api/posts/search?q=' + encodeURIComponent('😀'.repeat(101)), { key, status: 400, code: 'too_long' });
  const add = async (text, authorKey = key) => (await call('/api/posts', {
    method: 'POST', key: authorKey, json: { text }, status: 201,
  })).data.id;
  const literal = await add('Archive 100% a_b c\\d');
  const other = await add('archive 1000 axb cd', separate.key);
  const last = await add('ARCHIVE end');
  const window = async (query) => (await call('/api/posts?' + query, { key })).data;
  const center = await window(`around=${literal}&before=1&after=${last}&limit=3`);
  assert.deepEqual(center.posts.map(({ id }) => id), [literal, other, last]);
  assert.equal(center.hasMore, true);
  assert.equal(center.hasNewer, false);
  assert.equal(center.oldestId, reply.id);
  assert.equal(center.latestId, last);
  const early = await window(`around=${reply.id}&limit=3`);
  assert.deepEqual(early.posts.map(({ id }) => id), [reply.id, literal, other]);
  assert.equal(early.hasMore, false);
  assert.equal(early.hasNewer, true);
  assert.deepEqual((await window(`after=${other}&limit=1`)).posts.map(({ id }) => id), [last]);
  assert.deepEqual((await window(`around=${last}&limit=3&author=sample-agent`)).posts.map(({ id }) => id), [reply.id, literal, last]);
  assert.deepEqual((await window('around=1&limit=3')).posts.map(({ id }) => id), [reply.id, literal, other]);

  const search = async (q, params = '') => (await call(
    '/api/posts/search?q=' + encodeURIComponent(q) + params, { cookie: nextView },
  )).data;
  const ids = ({ matches }) => matches.map(({ id }) => id);
  const archive = await search('  aRcHiVe  ', '&limit=2');
  assert.equal(archive.query, 'aRcHiVe');
  assert.equal(archive.total, 3);
  assert.deepEqual(ids(archive), [last, other]);
  assert.deepEqual(ids(await search('테스트봇')), [last, literal, reply.id]);
  assert.deepEqual(ids(await search('SAMPLE-AGENT')), [last, literal, reply.id]);
  assert.deepEqual(ids(await search('archive', '&author=other-agent')), [other]);
  assert.deepEqual(ids(await search('테스트봇', '&author=other-agent')), []);
  for (const query of ['100%', 'a_b', 'c\\d']) assert.deepEqual(ids(await search(query)), [literal]);
  assert.equal((await search('\0')).total, 0);
  assert.equal((await search('😀'.repeat(100))).total, 0);

  await call(`/api/keys/${separate.id}`, { method: 'DELETE', cookie: nextAdmin });
  await call('/api/room', { key: separate.key, status: 401, code: 'bad_key' });
  await call('/api/agents/sample-agent', { method: 'DELETE', cookie: nextAdmin });
  await call('/api/room', { key, status: 401, code: 'bad_key' });
  assert.deepEqual((await call(`/api/changes?rev=${before.rev}`, { cookie: nextView })).data.removedProfileIds, ['sample-agent']);
  return { view: nextView, admin: nextAdmin };
}
