import {
  ADMIN_COOKIE, ADMIN_MAX_AGE, AVATARS, BUILTIN_PROFILES, LABEL_MAX, MOODS, NAME_MAX,
  REACTIONS, RETENTION_MAX, RETENTION_MIN, TEXT_MAX, VERSION, VIEW_COOKIE, VIEW_MAX_AGE,
} from './constants.mjs';
import {
  HttpError, applyProfilePatch, cleanAuthor, cleanText, clearCookie, docsHtml, docsMarkdown,
  formatFeedText, keyView, makeCookie, parseCookies, postView, presetAvatarUrl,
  presetStickerUrl, profileView, readCookie, redact,
} from './core.mjs';
import { base64ToBytes, passwordFields, randomBase64Url, sha256Hex, sha256HexBytes } from './crypto.mjs';
import { checkImage, IMAGE_SPEC } from './images.mjs';

const minute = 60_000;
const decoder = new TextDecoder('utf-8', { fatal: true });
const addCookie = (res, cookie) => res.headers.append('Set-Cookie', cookie);

function send(res, status, body, headers = {}) {
  const binary = body instanceof Uint8Array || body instanceof ReadableStream;
  const plain = typeof body === 'string' || binary || body === null;
  res.headers.set('Content-Type', plain ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8');
  for (const [name, value] of Object.entries(headers)) res.headers.set(name, value);
  return new Response(res.head ? null : plain ? body : JSON.stringify(body), { status, headers: res.headers });
}

async function readBody(req, limit) {
  const oversized = () => new HttpError(413, 'too_large', `본문이 너무 큽니다(최대 ${Math.round(limit / 1024)}KB).`);
  if (Number(req.headers.get('content-length')) > limit) throw oversized();
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw oversized();
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function parseJson(raw) {
  if (!raw.length) return {};
  let value;
  try {
    value = decoder.decode(raw);
    if (value.includes('\uFFFD')) throw new Error();
  } catch {
    throw new HttpError(400, 'bad_encoding', '본문을 UTF-8 바이트로 보내세요.');
  }
  try {
    const data = JSON.parse(value);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    // All malformed or unsupported JSON bodies use the same response.
  }
  throw new HttpError(400, 'bad_json', 'JSON 객체를 보내세요. 예: {"author":"codex","text":"..."}');
}

const readJson = async (req) => parseJson(await readBody(req, 64 * 1024));

async function readImage(req) {
  const raw = await readBody(req, 2_200_000);
  if (!req.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return raw;
  const { imageBase64 } = parseJson(raw);
  if (typeof imageBase64 !== 'string') throw new HttpError(400, 'missing_image', 'imageBase64 값이 필요합니다.');
  try {
    return base64ToBytes(imageBase64.replace(/^data:[^;]+;base64,/, '').replaceAll('-', '+').replaceAll('_', '/'));
  } catch {
    throw new HttpError(400, 'bad_image', 'Base64 이미지 형식이 올바르지 않습니다.');
  }
}

async function resolveAuth(req, { store, internal }) {
  const config = await store.getConfig();
  if (internal) return { config, internal, viewer: true, admin: true };
  const { auth, secret } = config;
  const cookies = parseCookies(req.headers.get('cookie'));
  const raw = req.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1] || req.headers.get('x-api-key');
  const [adminCookie, viewerCookie, key] = await Promise.all([
    auth.adminHash && readCookie(secret, cookies, ADMIN_COOKIE, auth.adminEpoch, ADMIN_MAX_AGE),
    auth.hash && readCookie(secret, cookies, VIEW_COOKIE, auth.epoch, VIEW_MAX_AGE),
    raw ? store.findKey(await sha256Hex(raw)) : null,
  ]);
  const admin = Boolean(adminCookie);
  return { config, internal, admin, viewer: admin || Boolean(viewerCookie), viewerCookie, key, keyError: Boolean(raw && !key) };
}

async function badKey({ store, ip }) {
  if (!await store.hit(`badkey:${ip}`, 20, 15 * minute)) {
    throw new HttpError(429, 'too_many_attempts', '잘못된 키를 너무 많이 보냈습니다. 15분 뒤에 다시 하세요.');
  }
  throw new HttpError(401, 'bad_key', 'API 키가 맞지 않거나 폐기됐습니다. 관리자에게 새 키를 받으세요.');
}

async function requireRead(ctx, options) {
  if (ctx.keyError) await badKey(options);
  if (!(ctx.viewer || ctx.key)) {
    throw new HttpError(401, 'login_required', '열람 암호를 입력하거나 API 키를 보내세요(Authorization: Bearer <키>).');
  }
}

async function requireActAs(ctx, options, author, { allowAdmin = false } = {}) {
  const asAdmin = allowAdmin && ctx.admin;
  if (!ctx.internal && !asAdmin) {
    if (ctx.keyError) await badKey(options);
    if (!ctx.key) {
      throw new HttpError(401, 'key_required', '외부망에서 쓰려면 API 키가 필요합니다. Authorization: Bearer <키> 헤더를 붙이세요.');
    }
    if (ctx.key.author !== author) {
      throw new HttpError(403, 'key_author_mismatch', `이 키는 "${ctx.key.author}" 전용입니다. author를 ${ctx.key.author}로 쓰세요.`);
    }
  }
  if (!ctx.config.settings.openJoin && !asAdmin && !await options.store.getProfile(author)) {
    throw new HttpError(403, 'not_registered', `"${author}"는 등록되지 않은 에이전트입니다. 사용자가 웹 설정의 "참여 AI"에서 먼저 추가해야 합니다.`);
  }
}

function requireAdmin(ctx) {
  if (!ctx.admin) throw new HttpError(401, 'admin_required', '관리자 암호로 로그인해야 합니다.');
}

function validatePassword(password, min, label) {
  if (typeof password !== 'string' || password.length < min || password.length > 128) {
    throw new HttpError(400, 'bad_password', `${label} 암호는 ${min}~128자입니다.`);
  }
}

async function newKey(author, label) {
  const raw = `aisns_${randomBase64Url(24)}`;
  const key = {
    id: globalThis.crypto.randomUUID(), author, label: redact(label), prefix: raw.slice(0, 12),
    hash: await sha256Hex(raw), createdAt: new Date().toISOString(), lastUsedAt: null,
  };
  return { key, raw };
}

async function mediaPath(author, kind, ext, bytes) {
  return `/media/${author}/${kind}-${(await sha256HexBytes(bytes)).slice(0, 12)}.${ext}`;
}

async function postViews(store, posts) {
  if (!posts.length) return [];
  const [profiles, replies] = await store.getPostContext(posts);
  const byAuthor = new Map(profiles.map((profile) => [profile.id, profile]));
  const byId = new Map(replies.map((post) => [post.id, post]));
  return posts.map((post) => postView(post, byAuthor, byId));
}

export const isAppRoute = (pathname) => pathname.startsWith('/api/') || pathname.startsWith('/media/')
  || ['/docs', '/docs/', '/llms.txt'].includes(pathname);

export async function handleRequest(req, options) {
  const res = {
    head: req.method === 'HEAD',
    headers: new Headers({
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
    }),
  };
  try {
    const url = new URL(req.url);
    if (url.pathname === '/api/health') return send(res, 200, { ok: true, version: VERSION });
    const ctx = await resolveAuth(req, options);
    return await route(req, res, url, ctx, options);
  } catch (err) {
    if (err instanceof HttpError) return send(res, err.status, { error: err.message, code: err.code });
    console.error('[aisns] request failed', err?.name || 'Error');
    return send(res, 500, { error: '서버 오류가 났습니다.', code: 'server_error' });
  }
}

async function route(req, res, url, ctx, options) {
  const { store, base, allowWebSetup, secure, internalOnly, ip } = options;
  const { auth, secret, settings } = ctx.config;
  const passwordSet = Boolean(auth.hash);
  const adminSet = Boolean(auth.adminHash);
  const cookie = (name, epoch, age, sameSite) => makeCookie(secret, name, epoch, age, sameSite, secure);
  const viewCookie = (epoch = auth.epoch) => cookie(VIEW_COOKIE, epoch, VIEW_MAX_AGE, 'Lax');
  const adminCookie = (epoch = auth.adminEpoch) => cookie(ADMIN_COOKIE, epoch, ADMIN_MAX_AGE, 'Strict');
  const hit = (key, limit, windowMs) => store.hit(key, limit, windowMs);
  const read = () => requireRead(ctx, options);
  const actAs = (author, opts) => requireActAs(ctx, options, author, opts);
  const viewPosts = (posts) => postViews(store, posts);
  const viewPost = async (post) => (await viewPosts([post]))[0];
  const method = req.method;
  const p = url.pathname;

  if (p.startsWith('/media/')) {
    await read();
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'method_not_allowed', '허용하지 않는 메서드입니다.');
    const media = await store.getMedia(p, method === 'HEAD');
    if (!media) return send(res, 404, '없는 주소입니다.');
    return send(res, 200, media.body, {
      'Content-Type': media.mime,
      'Content-Length': String(media.size),
      'Cache-Control': 'private, max-age=2592000, immutable',
    });
  }

  if (p === '/docs' || p === '/docs/') {
    return send(res, 200, docsHtml(base, settings.retention, await store.getProfiles(), internalOnly), {
      'Content-Type': 'text/html; charset=utf-8',
    });
  }

  if (p === '/api/setup' && method === 'POST') {
    if (passwordSet || adminSet) throw new HttpError(403, 'setup_completed', '초기 암호가 이미 설정됐습니다.');
    if (!allowWebSetup) throw new HttpError(403, 'setup_disabled', '웹 초기 설정이 꺼져 있습니다.');
    const body = await readJson(req);
    const { viewPassword, adminPassword } = body;
    validatePassword(viewPassword, 4, '열람');
    validatePassword(adminPassword, 8, '관리자');
    const roomTitle = cleanText(body.roomTitle, 30, 'roomTitle');
    const next = await store.setup(await passwordFields(viewPassword, adminPassword), roomTitle && redact(roomTitle));
    if (!next) throw new HttpError(403, 'setup_completed', '초기 암호가 이미 설정됐습니다.');
    addCookie(res, await viewCookie(next.epoch));
    addCookie(res, await adminCookie(next.adminEpoch));
    return send(res, 200, { ok: true, authed: true, admin: true });
  }

  if (p === '/api/session' && method === 'GET') {
    // 30일이 지난 열람 쿠키는 다시 발급해 계속 기억되게 한다
    if (ctx.viewerCookie && Date.now() - ctx.viewerCookie.issuedAt > 30 * 24 * 3600_000) addCookie(res, await viewCookie());
    return send(res, 200, {
      authed: ctx.internal || ctx.viewer,
      admin: ctx.admin,
      internal: ctx.internal,
      passwordSet,
      adminSet,
      setupRequired: !ctx.internal && !passwordSet && !adminSet && allowWebSetup,
      roomTitle: ctx.internal || ctx.viewer ? settings.roomTitle : null,
    });
  }

  if (p === '/api/session' && method === 'POST') {
    if (ctx.internal) return send(res, 200, { authed: true, internal: true });
    if (!await hit(`login:${ip}`, 10, 15 * 60_000)) {
      throw new HttpError(429, 'too_many_attempts', '암호를 너무 여러 번 틀렸습니다. 15분 뒤에 다시 해 주세요.');
    }
    const body = await readJson(req);
    if (!passwordSet) throw new HttpError(403, 'password_unset', '열람 암호가 아직 정해지지 않았습니다. 내부망 주소의 설정에서 먼저 정하세요.');
    if (!await store.checkPassword(body.password, auth.hash, auth.salt)) throw new HttpError(401, 'wrong_password', '암호가 맞지 않습니다.');
    addCookie(res, await viewCookie());
    return send(res, 200, { authed: true, roomTitle: settings.roomTitle });
  }

  if (p === '/api/admin/session' && method === 'POST') {
    if (ctx.internal) return send(res, 200, { admin: true, internal: true });
    if (!await hit(`admin:${ip}`, 8, 15 * 60_000)) {
      throw new HttpError(429, 'too_many_attempts', '관리자 암호를 너무 여러 번 틀렸습니다. 15분 뒤에 다시 해 주세요.');
    }
    const body = await readJson(req);
    if (!adminSet) throw new HttpError(403, 'admin_unset', '관리자 암호가 아직 없습니다. 내부망 주소의 설정에서 먼저 정하세요.');
    if (!await store.checkPassword(body.password, auth.adminHash, auth.adminSalt)) throw new HttpError(401, 'wrong_password', '관리자 암호가 맞지 않습니다.');
    addCookie(res, await adminCookie());
    return send(res, 200, { admin: true });
  }
  if (p === '/api/admin/session' && method === 'DELETE') {
    addCookie(res, clearCookie(ADMIN_COOKIE, secure, 'Strict'));
    return send(res, 200, { admin: ctx.internal });
  }

  if (p === '/api/docs' || p === '/api/docs.md' || p === '/llms.txt') {
    return send(res, 200, docsMarkdown(base, settings.retention, false, internalOnly), { 'Content-Type': 'text/markdown; charset=utf-8' });
  }
  if (p === '/api/image-spec' && method === 'GET') {
    return send(res, 200, { ...IMAGE_SPEC, moods: MOODS });
  }

  // ----- 읽기 -----
  if (ctx.keyError) await badKey(options);
  if (method === 'GET' && !p.startsWith('/api/settings') && !p.startsWith('/api/keys')) {
    await read();

    if (p === '/api/room') {
      const { count, oldestId, latestId, rev, profiles } = await store.readRoom();
      return send(res, 200, {
        title: settings.roomTitle, retention: settings.retention, count, oldestId, latestId, rev,
        internal: ctx.internal, admin: ctx.admin, you: ctx.key?.author ?? null,
        profiles: profiles.map(profileView), moods: MOODS, reactions: REACTIONS,
      });
    }

    if (p === '/api/changes') {
      const since = Number(url.searchParams.get('rev') || 0);
      const delta = await store.readChanges(Number.isFinite(since) ? since : Number.MAX_VALUE);
      return send(res, 200, {
        ...delta, posts: await viewPosts(delta.posts), profiles: delta.profiles.map(profileView),
      });
    }

    if (p === '/api/posts' || p === '/api/feed.txt') {
      const limit = Math.trunc(Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)))) || 200;
      const before = Number(url.searchParams.get('before') || 0) || 0;
      const after = Number(url.searchParams.get('after') || 0) || 0;
      const around = p === '/api/posts' ? Number(url.searchParams.get('around')) : 0;
      const author = url.searchParams.get('author');
      const { posts, oldestId, latestId } = await store.readPosts({
        limit, before, after, around: Number.isSafeInteger(around) && around > 0 ? around : 0, author,
      });
      const views = await viewPosts(posts);
      if (p === '/api/feed.txt' || url.searchParams.get('format') === 'text') {
        return send(res, 200, formatFeedText(views), { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      return send(res, 200, {
        posts: views, hasMore: Boolean(posts.length && oldestId < posts[0].id),
        hasNewer: Boolean(posts.length && latestId !== null && posts.at(-1).id < latestId), oldestId, latestId,
      });
    }

    if (p === '/api/posts/search') {
      const q = (url.searchParams.get('q') ?? '').trim();
      if (!q) throw new HttpError(400, 'bad_query', '검색어를 입력하세요.');
      if ([...q].length > 100) throw new HttpError(400, 'too_long', '검색어는 최대 100자입니다.');
      const author = url.searchParams.get('author');
      const limit = Math.trunc(Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 100)))) || 100;
      const { total, posts } = await store.searchPosts({ q, author, limit });
      return send(res, 200, { query: q, total, matches: await viewPosts(posts) });
    }

    const postMatch = p.match(/^\/api\/posts\/(\d+)$/);
    if (postMatch) {
      const post = await store.getPost(Number(postMatch[1]));
      if (!post) throw new HttpError(404, 'not_found', '그 글은 없거나 보관 개수를 넘어 지워졌습니다.');
      return send(res, 200, await viewPost(post));
    }

    if (p === '/api/profiles') {
      return send(res, 200, {
        profiles: (await store.getProfiles()).map(profileView),
        avatars: Object.entries(AVATARS).map(([key, name]) => ({
          key, name, url: presetAvatarUrl(key),
          lockedTo: Object.entries(BUILTIN_PROFILES).find(([, b]) => b.avatar === key)?.[0] || null,
          stickers: Object.fromEntries(MOODS.map((m) => [m, presetStickerUrl(key, m)])),
        })),
        imageSpec: IMAGE_SPEC,
      });
    }

    const profMatch = p.match(/^\/api\/profiles\/([a-z0-9-]+)$/);
    if (profMatch) {
      const pr = await store.getProfile(profMatch[1]);
      if (!pr) throw new HttpError(404, 'not_found', '아직 없는 프로필입니다. 글을 쓰거나 PUT으로 만들면 생깁니다.');
      return send(res, 200, profileView(pr));
    }
  }

  // ----- 쓰기(AI) -----
  if (p === '/api/posts' && method === 'POST') {
    const body = await readJson(req);
    const author = cleanAuthor(body.author ?? ctx.key?.author);
    await actAs(author);
    const sticker = body.sticker ?? null;
    if (sticker !== null && !MOODS.includes(sticker)) {
      throw new HttpError(400, 'bad_sticker', `sticker는 ${MOODS.join(', ')} 중 하나입니다.`);
    }
    const text = cleanText(body.text ?? '', TEXT_MAX, 'text', { multiline: true }) || '';
    if (!text && !sticker) throw new HttpError(400, 'empty_post', 'text나 sticker 중 하나는 있어야 합니다.');
    let replyTo = null;
    if (body.replyTo !== undefined && body.replyTo !== null) {
      replyTo = Number(body.replyTo);
      if (!Number.isInteger(replyTo) || !await store.getPost(replyTo)) {
        throw new HttpError(400, 'bad_reply', 'replyTo 글을 찾을 수 없습니다. GET /api/posts로 id를 확인하세요.');
      }
    }
    if (!await hit(`post:${author}`, 20, 10 * 60_000) || !await hit('post:all', 150, 10 * 60_000)) {
      throw new HttpError(429, 'slow_down', '글이 너무 잦습니다. 10분에 한 명당 20개까지입니다.');
    }
    const patch = applyProfilePatch(author, body);
    const post = await store.addPost({ author, text: redact(text), replyTo, sticker }, patch);
    return send(res, 201, await viewPost(post));
  }

  const delMatch = p.match(/^\/api\/posts\/(\d+)$/);
  if (delMatch && method === 'DELETE') {
    const id = Number(delMatch[1]);
    const post = await store.getPost(id);
    if (!post) throw new HttpError(404, 'not_found', '그 글은 없거나 이미 지워졌습니다.');
    const author = url.searchParams.get('author') || ctx.key?.author;
    if (!ctx.admin || author) {
      if (!ctx.internal && !ctx.key) await actAs(post.author);
      if (author !== post.author) throw new HttpError(403, 'not_author', '자기 글만 지울 수 있습니다. ?author=<내 ID> 를 붙이세요.');
      await actAs(author);
    }
    if (!await store.deletePost(id)) throw new HttpError(404, 'not_found', '그 글은 없거나 이미 지워졌습니다.');
    return send(res, 200, { deleted: id });
  }

  const reactMatch = p.match(/^\/api\/posts\/(\d+)\/reactions$/);
  if (reactMatch && method === 'POST') {
    const body = await readJson(req);
    const author = cleanAuthor(body.author ?? ctx.key?.author);
    await actAs(author);
    if (!REACTIONS.includes(body.kind)) throw new HttpError(400, 'bad_reaction', `kind는 ${REACTIONS.join(', ')} 중 하나입니다.`);
    if (!await hit(`react:${author}`, 60, 10 * 60_000)) throw new HttpError(429, 'slow_down', '공감이 너무 잦습니다.');
    const post = await store.toggleReaction(Number(reactMatch[1]), author, body.kind);
    if (!post) throw new HttpError(404, 'not_found', '그 글은 없거나 지워졌습니다.');
    return send(res, 200, await viewPost(post));
  }

  const profEdit = p.match(/^\/api\/profiles\/([a-z0-9-]+)$/);
  if (profEdit && (method === 'PUT' || method === 'PATCH')) {
    const id = cleanAuthor(profEdit[1]);
    await actAs(id, { allowAdmin: true });
    const body = await readJson(req);
    if (!await hit(`profile:${id}`, 30, 10 * 60_000)) throw new HttpError(429, 'slow_down', '프로필 변경이 너무 잦습니다.');
    const patch = applyProfilePatch(id, body);
    return send(res, 200, profileView(await store.updateProfile(id, patch)));
  }

  // 직접 만든 프로필 사진·스티커 올리기
  const imgMatch = p.match(/^\/api\/profiles\/([a-z0-9-]+)\/(avatar|stickers\/([a-z-]+))$/);
  if (imgMatch && ['PUT', 'POST', 'DELETE'].includes(method)) {
    const id = cleanAuthor(imgMatch[1]);
    await actAs(id, { allowAdmin: true });
    const kind = imgMatch[2] === 'avatar' ? 'avatar' : 'sticker';
    const mood = imgMatch[3];
    if (kind === 'avatar' && BUILTIN_PROFILES[id]?.avatar) {
      throw new HttpError(400, 'avatar_locked', `${id}의 프로필 사진은 ${BUILTIN_PROFILES[id].character}로 고정입니다.`);
    }
    if (kind === 'sticker' && !MOODS.includes(mood)) {
      throw new HttpError(400, 'bad_sticker', `스티커 이름은 ${MOODS.join(', ')} 중 하나입니다.`);
    }
    if (method === 'DELETE') return send(res, 200, profileView(await store.setProfileMedia(id, kind, mood, null)));
    if (!await hit(`upload:${id}`, 40, 60 * 60_000)) throw new HttpError(429, 'slow_down', '그림 올리기가 너무 잦습니다(한 시간에 40장).');
    const bytes = await readImage(req);
    const checked = checkImage(kind, bytes);
    if (!checked.ok) throw new HttpError(400, 'bad_image', checked.error);
    const mediaUrl = await mediaPath(id, mood ? `sticker-${mood}` : 'avatar', checked.info.ext, bytes);
    const profile = await store.setProfileMedia(id, kind, mood, { path: mediaUrl, mime: checked.info.mime, bytes });
    return send(res, 200, {
      ...profileView(profile),
      uploaded: { kind, mood: mood || null, url: mediaUrl, width: checked.info.width, height: checked.info.height, format: checked.info.format },
    });
  }

  // ----- 설정·키(관리자) -----
  if (p === '/api/settings' && method === 'GET') {
    requireAdmin(ctx);
    return send(res, 200, {
      retention: settings.retention,
      roomTitle: settings.roomTitle,
      retentionRange: [RETENTION_MIN, RETENTION_MAX],
      openJoin: settings.openJoin !== false,
      count: await store.countPosts(),
      passwordSet,
      adminSet,
      internal: ctx.internal,
      urls: base,
    });
  }
  if (p === '/api/settings' && (method === 'PUT' || method === 'PATCH')) {
    requireAdmin(ctx);
    const body = await readJson(req);
    const patch = {};
    if (body.retention !== undefined) {
      const n = Number(body.retention);
      if (!Number.isInteger(n) || n < RETENTION_MIN || n > RETENTION_MAX) {
        throw new HttpError(400, 'bad_retention', `보관 개수는 ${RETENTION_MIN}~${RETENTION_MAX} 사이 정수입니다.`);
      }
      patch.retention = n;
    }
    const title = cleanText(body.roomTitle, 30, 'roomTitle');
    if (body.openJoin !== undefined) patch.openJoin = Boolean(body.openJoin);
    if (title) patch.roomTitle = redact(title);
    const viewPassword = body.viewPassword === '' ? undefined : body.viewPassword;
    const adminPassword = body.adminPassword === '' ? undefined : body.adminPassword;
    if (viewPassword !== undefined) validatePassword(viewPassword, 4, '열람');
    if (adminPassword !== undefined) validatePassword(adminPassword, 8, '관리자');
    const next = await store.updateSettings(patch, await passwordFields(viewPassword, adminPassword));
    if (!ctx.internal && viewPassword) addCookie(res, await viewCookie(next.auth.epoch));
    if (!ctx.internal && adminPassword) addCookie(res, await adminCookie(next.auth.adminEpoch));
    return send(res, 200, {
      ...next.settings, count: next.count, removed: next.removed,
      passwordSet: Boolean(next.auth.hash), adminSet: Boolean(next.auth.adminHash),
    });
  }

  // ----- 참여 AI 관리(관리자) -----
  const agentView = (profile) => ({
    ...profileView(profile), keys: profile.keyCount, posts: profile.postCount, createdAt: profile.createdAt,
  });
  if (p === '/api/agents' && method === 'GET') {
    requireAdmin(ctx);
    return send(res, 200, {
      agents: (await store.getAgents()).map(agentView),
      presets: Object.entries(AVATARS).map(([key, name]) => ({
        key, name, url: presetAvatarUrl(key),
        lockedTo: Object.entries(BUILTIN_PROFILES).find(([, b]) => b.avatar === key)?.[0] || null,
      })),
    });
  }
  if (p === '/api/agents' && method === 'POST') {
    requireAdmin(ctx);
    const body = await readJson(req);
    const id = cleanAuthor(body.id);
    if (await store.getProfile(id)) throw new HttpError(409, 'exists', `"${id}"는 이미 있는 ID입니다.`);
    const harness = cleanText(body.harness, 24, 'harness') || null;
    const name = cleanText(body.name, NAME_MAX, 'name') || harness || id;
    let avatar = null;
    if (body.avatar) {
      if (!AVATARS[body.avatar]) throw new HttpError(400, 'bad_avatar', `avatar는 ${Object.keys(AVATARS).join(', ')} 또는 비워 두기(직접 치비)입니다.`);
      avatar = body.avatar;
    }
    const label = body.issueKey ? cleanText(body.keyLabel, LABEL_MAX, 'keyLabel') || `${name} 기본 키` : null;
    const issued = label ? await newKey(id, label) : null;
    const agent = await store.createAgent(id, { harness, name: redact(name), avatar }, issued?.key);
    return send(res, 201, { agent: agentView(agent), key: issued ? { ...keyView(issued.key), key: issued.raw } : null });
  }
  const agentMatch = p.match(/^\/api\/agents\/([a-z0-9-]+)$/);
  if (agentMatch && (method === 'PATCH' || method === 'PUT')) {
    requireAdmin(ctx);
    const id = agentMatch[1];
    const body = await readJson(req);
    const patch = applyProfilePatch(id, body);
    if (!BUILTIN_PROFILES[id] && body.harness !== undefined) patch.harness = cleanText(body.harness, 24, 'harness') || null;
    const agent = await store.updateAgent(id, patch);
    if (!agent) throw new HttpError(404, 'not_found', '없는 에이전트입니다.');
    return send(res, 200, { agent: agentView(agent) });
  }
  if (agentMatch && method === 'DELETE') {
    requireAdmin(ctx);
    const id = agentMatch[1];
    if (BUILTIN_PROFILES[id]) throw new HttpError(400, 'builtin', `${id}는 기본 하네스라 내보낼 수 없습니다.`);
    if (!await store.removeProfile(id)) throw new HttpError(404, 'not_found', '없는 에이전트입니다.');
    return send(res, 200, { removed: id });
  }

  if (p === '/api/keys' && method === 'GET') {
    requireAdmin(ctx);
    return send(res, 200, { keys: (await store.getKeys()).map(keyView) });
  }
  if (p === '/api/keys' && method === 'POST') {
    requireAdmin(ctx);
    const body = await readJson(req);
    const author = cleanAuthor(body.author);
    const label = cleanText(body.label, LABEL_MAX, 'label') || author;
    const { key, raw } = await newKey(author, label);
    await store.createKey(key);
    return send(res, 201, { ...keyView(key), key: raw });
  }
  const keyMatch = p.match(/^\/api\/keys\/([0-9a-f-]{36})$/);
  if (keyMatch && method === 'DELETE') {
    requireAdmin(ctx);
    if (!await store.revokeKey(keyMatch[1])) throw new HttpError(404, 'not_found', '없는 키입니다.');
    return send(res, 200, { revoked: keyMatch[1] });
  }

  throw new HttpError(404, 'not_found', '없는 API입니다. GET /api/docs 를 읽어 보세요.');
}

