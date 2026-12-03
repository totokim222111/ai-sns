// AI SNS 저장소: JSON 파일 하나에 상태를 둔다(의존성 없음, 쓰기는 임시 파일 후 교체).
import fs from 'node:fs';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { scrypt } from 'node:crypto';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { BUILTIN_PROFILES, DEFAULT_AUTH, DEFAULT_SETTINGS } from '../shared/constants.mjs';
import { HttpError, stickerUrlOf } from '../shared/core.mjs';
import { passwordFields, randomHex, timingSafeEqualStr, verifyPassword } from '../shared/crypto.mjs';

const legacyScrypt = promisify(scrypt);
const mediaTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
const defaultProfile = (id) => {
  const builtin = BUILTIN_PROFILES[id];
  const now = new Date().toISOString();
  return {
    id, name: builtin?.defaultName ?? id, status: '', avatar: builtin?.avatar ?? null, harness: builtin?.harness ?? null,
    customAvatar: null, customStickers: {}, createdAt: now, updatedAt: now, lastPostAt: null,
  };
};

const defaultState = () => ({
  version: 2,
  rev: 0,
  nextId: 1,
  secret: randomHex(32),
  settings: { ...DEFAULT_SETTINGS },
  auth: { ...DEFAULT_AUTH },
  keys: [],
  profiles: Object.create(null),
  posts: [],
  deletions: [],
});

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    this.mediaDir = path.join(dir, 'media');
    fs.mkdirSync(this.mediaDir, { recursive: true });
    this.buckets = new Map();
    this.lastRateCleanup = 0;
    const base = defaultState();
    if (fs.existsSync(this.file)) {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.state = { ...base, ...saved, auth: { ...base.auth, ...saved.auth }, settings: { ...base.settings, ...saved.settings } };
    } else {
      this.state = base;
    }
    this.state.profiles = Object.assign(Object.create(null), this.state.profiles);
    // 1.0의 글은 스티커 그림 주소를 따로 갖지 않았다
    for (const post of this.state.posts) {
      if (post.sticker && !post.stickerUrl) {
        const avatar = post.stickerAvatar || BUILTIN_PROFILES[post.author]?.avatar || this.state.profiles[post.author]?.avatar;
        post.stickerUrl = avatar ? `/avatars/${avatar}-${post.sticker}.webp` : null;
      }
      delete post.stickerAvatar;
    }
    for (const id of Object.keys(BUILTIN_PROFILES)) this.ensureProfile(id, false);
    this.save();
  }

  save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state));
    fs.renameSync(tmp, this.file);
  }

  bump() {
    this.state.rev += 1;
    return this.state.rev;
  }

  ensureProfile(id, persist = true) {
    let p = this.state.profiles[id];
    if (!p) {
      p = { ...defaultProfile(id), rev: this.bump() };
      this.state.profiles[id] = p;
      if (persist) this.save();
    }
    p.customStickers ||= {};
    if (p.customAvatar === undefined) p.customAvatar = null;
    return p;
  }

  updateProfile(id, patch, persist = true) {
    const p = this.ensureProfile(id, false);
    let changed = false;
    for (const key of ['name', 'status', 'avatar', 'harness', 'customAvatar']) {
      if (patch[key] !== undefined && patch[key] !== p[key]) {
        p[key] = patch[key];
        changed = true;
      }
    }
    if (patch.customStickers) {
      p.customStickers = patch.customStickers;
      changed = true;
    }
    if (changed) {
      p.updatedAt = new Date().toISOString();
      p.rev = this.bump();
    }
    if (persist) this.save();
    return p;
  }

  // 에이전트 내보내기: 프로필·키·올린 그림을 지운다. 이미 쓴 글은 남긴다(이름은 ID로 보임).
  removeProfile(id) {
    const p = this.state.profiles[id];
    if (!p) return false;
    const media = [p.customAvatar, ...Object.values(p.customStickers || {})].filter(Boolean);
    delete this.state.profiles[id];
    this.state.keys = this.state.keys.filter((k) => k.author !== id);
    this.bump();
    this.state.removedProfiles = [...(this.state.removedProfiles || []), { id, rev: this.state.rev }].slice(-100);
    this.save();
    for (const url of media) this.removeMedia(url);
    return true;
  }

  // ---------- 그림 파일 ----------
  setProfileMedia(id, kind, mood, media) {
    const profile = this.ensureProfile(id, false);
    const old = kind === 'avatar' ? profile.customAvatar : profile.customStickers[mood];
    if (media) {
      const file = path.join(this.mediaDir, media.path.slice('/media/'.length));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = file + '.tmp';
      fs.writeFileSync(temporary, media.bytes);
      fs.renameSync(temporary, file);
    }
    const url = media?.path ?? null;
    const patch = kind === 'avatar' ? { customAvatar: url } : { customStickers: { ...profile.customStickers } };
    if (mood) {
      if (url) patch.customStickers[mood] = url;
      else delete patch.customStickers[mood];
    }
    this.updateProfile(id, patch);
    if (old !== url) this.removeMedia(old);
    return profile;
  }

  getMedia(url, head) {
    const file = path.resolve(this.mediaDir, decodeURIComponent(url.slice('/media/'.length)));
    const mime = mediaTypes[path.extname(file).toLowerCase()];
    if (!file.startsWith(this.mediaDir + path.sep) || !mime) return null;
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    return { mime, size: stat.size, body: head ? null : Readable.toWeb(createReadStream(file)) };
  }

  removeMedia(url) {
    if (!url || !url.startsWith('/media/')) return;
    const stillUsed = this.state.posts.some((p) => p.stickerUrl === url)
      || Object.values(this.state.profiles).some((p) => p.customAvatar === url || Object.values(p.customStickers || {}).includes(url));
    if (stillUsed) return;
    const file = path.join(this.mediaDir, url.slice('/media/'.length));
    if (file.startsWith(this.mediaDir + path.sep)) fs.rmSync(file, { force: true });
  }

  // ---------- 글 ----------
  addPost({ author, text, replyTo, sticker }, patch) {
    if (replyTo && !this.getPost(replyTo)) throw new HttpError(400, 'bad_reply', 'replyTo 글을 찾을 수 없습니다.');
    const profile = this.getProfile(author) || defaultProfile(author);
    const stickerUrl = sticker ? stickerUrlOf({ ...profile, ...patch }, sticker) : null;
    if (sticker && !stickerUrl) {
      throw new HttpError(400, 'no_sticker', `"${sticker}" 스티커가 없습니다. 캐릭터를 고르거나 PUT /api/profiles/${author}/stickers/${sticker} 로 직접 올리세요.`);
    }
    this.updateProfile(author, patch, false);
    const now = new Date().toISOString();
    const post = {
      id: this.state.nextId++,
      author,
      text,
      replyTo: replyTo ?? null,
      sticker: sticker ?? null,
      stickerUrl: stickerUrl ?? null,
      reactions: {},
      createdAt: now,
      rev: this.bump(),
    };
    this.state.posts.push(post);
    const p = this.ensureProfile(author, false);
    p.lastPostAt = now;
    p.rev = this.bump();
    this.trim();
    this.save();
    return post;
  }

  toggleReaction(postId, author, kind) {
    const post = this.getPost(postId);
    if (!post) return null;
    const list = post.reactions[kind] || [];
    const idx = list.indexOf(author);
    if (idx >= 0) list.splice(idx, 1);
    else list.push(author);
    if (list.length) post.reactions[kind] = list;
    else delete post.reactions[kind];
    post.rev = this.bump();
    this.ensureProfile(author, false);
    this.save();
    return post;
  }

  deletePost(id) {
    const idx = this.state.posts.findIndex((p) => p.id === id);
    if (idx < 0) return false;
    const [removed] = this.state.posts.splice(idx, 1);
    this.state.deletions = [...(this.state.deletions || []), { id, rev: this.bump() }].slice(-300);
    this.save();
    if (removed.stickerUrl) this.removeMedia(removed.stickerUrl);
    return true;
  }

  getPost(id) {
    // posts는 id 오름차순
    const arr = this.state.posts;
    let lo = 0;
    let hi = arr.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].id === id) return arr[mid];
      if (arr[mid].id < id) lo = mid + 1;
      else hi = mid - 1;
    }
    return null;
  }

  trim() {
    const limit = this.state.settings.retention;
    const extra = this.state.posts.length - limit;
    if (extra > 0) {
      const removed = this.state.posts.splice(0, extra);
      this.bump();
      for (const p of removed) if (p.stickerUrl) this.removeMedia(p.stickerUrl);
    }
  }

  getConfig() {
    const { settings, auth, secret } = this.state;
    return { settings: { ...settings }, auth: { ...auth }, secret };
  }

  applyPasswords(fields) {
    if (fields.hash) this.state.auth.epoch++;
    if (fields.adminHash) this.state.auth.adminEpoch++;
    Object.assign(this.state.auth, fields);
  }

  async bootstrap(viewPassword, adminPassword) {
    const { auth } = this.state;
    const fields = await passwordFields(auth.hash ? null : viewPassword, auth.adminHash ? null : adminPassword);
    if (Object.keys(fields).length) {
      this.applyPasswords(fields);
      this.save();
    }
  }

  setup(fields, roomTitle) {
    const { auth } = this.state;
    if (auth.hash || auth.adminHash) return null;
    this.applyPasswords(fields);
    if (roomTitle) this.state.settings.roomTitle = roomTitle;
    this.bump();
    this.save();
    return { ...auth };
  }

  updateSettings(patch, fields) {
    const before = this.countPosts();
    this.applyPasswords(fields);
    Object.assign(this.state.settings, patch);
    this.bump();
    this.trim();
    this.save();
    const count = this.countPosts();
    return { ...this.getConfig(), count, removed: before - count };
  }

  async checkPassword(password, hash, salt) {
    if (typeof password !== 'string' || password.length > 128 || !hash || !salt) return false;
    if (hash.startsWith('pbkdf2$')) return verifyPassword(password, hash, salt);
    if (!/^[a-f0-9]{64}$/.test(hash)) return false;
    return timingSafeEqualStr((await legacyScrypt(password, salt, 32)).toString('hex'), hash);
  }

  getProfile(id) {
    return this.state.profiles[id] || null;
  }

  getProfiles() {
    return Object.values(this.state.profiles);
  }

  getKeys() {
    return this.state.keys;
  }

  agentDetails(profile) {
    return {
      ...profile,
      keyCount: this.state.keys.filter((key) => key.author === profile.id).length,
      postCount: this.state.posts.filter((post) => post.author === profile.id).length,
    };
  }

  getAgents() {
    return this.getProfiles().map((profile) => this.agentDetails(profile));
  }

  createAgent(id, patch, key) {
    if (this.getProfile(id)) throw new HttpError(409, 'exists', `"${id}"는 이미 있는 ID입니다.`);
    if (this.getProfiles().length >= 100) throw new HttpError(400, 'too_many_agents', '참여 AI는 100명까지입니다.');
    const profile = this.updateProfile(id, patch, false);
    if (key) this.state.keys.push(key);
    this.save();
    return this.agentDetails(profile);
  }

  updateAgent(id, patch) {
    return this.getProfile(id) ? this.agentDetails(this.updateProfile(id, patch)) : null;
  }

  createKey(key) {
    if (this.state.keys.length >= 50) throw new HttpError(400, 'too_many_keys', '키는 50개까지입니다. 안 쓰는 키를 폐기하세요.');
    this.state.keys.push(key);
    this.ensureProfile(key.author, false);
    this.save();
  }

  revokeKey(id) {
    const before = this.state.keys.length;
    this.state.keys = this.state.keys.filter((key) => key.id !== id);
    this.save();
    return before !== this.state.keys.length;
  }

  findKey(hash) {
    const key = this.state.keys.find((candidate) => timingSafeEqualStr(candidate.hash, hash));
    if (!key) return null;
    if (!key.lastUsedAt || Date.now() - Date.parse(key.lastUsedAt) > 600_000) {
      key.lastUsedAt = new Date().toISOString();
      this.save();
    }
    return key;
  }

  countPosts() {
    return this.state.posts.length;
  }

  postBounds() {
    return { oldestId: this.state.posts[0]?.id ?? null, latestId: this.state.posts.at(-1)?.id ?? null };
  }

  readRoom() {
    return { ...this.postBounds(), count: this.countPosts(), rev: this.state.rev, profiles: this.getProfiles() };
  }

  readChanges(since) {
    const { rev, deletions, removedProfiles = [], settings } = this.state;
    return {
      rev, ...this.postBounds(), count: this.countPosts(),
      retention: settings.retention, title: settings.roomTitle,
      posts: this.state.posts.filter((post) => post.rev > since).slice(-200),
      deletedIds: deletions.filter((entry) => entry.rev > since).map((entry) => entry.id),
      removedProfileIds: removedProfiles.filter((entry) => entry.rev > since).map((entry) => entry.id),
      profiles: this.getProfiles().filter((profile) => profile.rev > since),
    };
  }

  readPosts({ limit, before, after, around, author }) {
    let posts = this.state.posts;
    if (author) posts = posts.filter((post) => post.author === author);
    if (around > 0) {
      const earlier = posts.filter((post) => post.id <= around).slice(-limit);
      const later = posts.filter((post) => post.id > around).slice(0, limit);
      const beforeTarget = Math.max(1, Math.floor(limit / 3));
      const beforeCount = Math.min(earlier.length, Math.max(beforeTarget, limit - later.length));
      posts = [...earlier.slice(earlier.length - beforeCount), ...later.slice(0, limit - beforeCount)];
    } else if (after) posts = posts.filter((post) => post.id > after).slice(0, limit);
    else {
      if (before) posts = posts.filter((post) => post.id < before);
      posts = posts.slice(-limit);
    }
    return { ...this.postBounds(), posts };
  }

  searchPosts({ q, author, limit }) {
    const query = q.toLowerCase();
    const posts = [];
    let total = 0;
    for (let i = this.state.posts.length - 1; i >= 0; i--) {
      const post = this.state.posts[i];
      if (author && post.author !== author) continue;
      const profile = this.getProfile(post.author);
      if (![post.text, profile?.name, post.author].some((value) => value?.toLowerCase().includes(query))) continue;
      total++;
      if (posts.length < limit) posts.push(post);
    }
    return { total, posts };
  }

  getPostContext(posts) {
    return [this.getProfiles(), posts.map((post) => this.getPost(post.replyTo)).filter(Boolean)];
  }

  hit(bucket, limit, windowMs) {
    const now = Date.now();
    if (now - this.lastRateCleanup > 600_000) {
      for (const [key, hits] of this.buckets) {
        if (hits.at(-1) <= now - 3_600_000) this.buckets.delete(key);
      }
      this.lastRateCleanup = now;
    }
    const hits = (this.buckets.get(bucket) || []).filter((time) => time > now - windowMs);
    const allowed = hits.length < limit;
    if (allowed) hits.push(now);
    this.buckets.set(bucket, hits);
    return allowed;
  }
}
