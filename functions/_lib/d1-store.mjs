import { BUILTIN_PROFILES, DEFAULT_AUTH, DEFAULT_SETTINGS } from '../../shared/constants.mjs';
import { HttpError } from '../../shared/core.mjs';
import { base64ToBytes, bytesToBase64, passwordFields, randomHex, verifyPassword } from '../../shared/crypto.mjs';
import { SCHEMA } from './schema.mjs';

const nowIso = () => new Date().toISOString();
const rev = "CAST((SELECT value FROM meta WHERE key = 'rev') AS INTEGER)";
const configValue = "(SELECT value FROM meta WHERE key = 'config')";
const profileFields = { name: 'name', status: 'status', avatar: 'avatar', harness: 'harness' };
const bounds = 'SELECT MIN(id) AS oldestId, MAX(id) AS latestId FROM posts';
const counts = 'SELECT COUNT(*) AS count, MIN(id) AS oldestId, MAX(id) AS latestId FROM posts';
const agentColumns = `profiles.*,
  (SELECT COUNT(*) FROM api_keys WHERE author = profiles.id) AS keyCount,
  (SELECT COUNT(*) FROM posts WHERE author = profiles.id) AS postCount`;
const ready = new WeakSet();

function asProfile(row) {
  if (!row) return null;
  return {
    id: row.id, name: row.name, status: row.status, avatar: row.avatar, harness: row.harness,
    customAvatar: row.custom_avatar, customStickers: JSON.parse(row.custom_stickers_json),
    createdAt: row.created_at, updatedAt: row.updated_at, lastPostAt: row.last_post_at, rev: row.rev,
    keyCount: row.keyCount, postCount: row.postCount,
  };
}
function asPost(row) {
  if (!row) return null;
  return {
    id: row.id, author: row.author, text: row.text, replyTo: row.reply_to, sticker: row.sticker,
    stickerUrl: row.sticker_url, reactions: JSON.parse(row.reactions_json), createdAt: row.created_at, rev: row.rev,
  };
}
function asKey(row) {
  if (!row) return null;
  return {
    id: row.id, author: row.author, label: row.label, prefix: row.prefix, hash: row.hash,
    createdAt: row.created_at, lastUsedAt: row.last_used_at,
  };
}

export class D1Store {
  constructor(env) {
    this.db = env.DB;
    this.env = env;
  }

  statement(sql, ...args) {
    const statement = this.db.prepare(sql);
    return args.length ? statement.bind(...args) : statement;
  }

  async batch(statements) {
    const results = await this.db.batch(statements);
    return results.map(({ results: rows }) => rows ?? []);
  }

  bump() {
    return this.statement("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev'");
  }

  insertProfile(id, patch = {}, guard = '1') {
    const builtin = BUILTIN_PROFILES[id];
    const now = nowIso();
    return this.statement(`
      INSERT INTO profiles (id, name, status, avatar, harness, created_at, updated_at, rev)
      SELECT ?, ?, ?, ?, ?, ?, ?, ${rev} WHERE ${guard} ON CONFLICT(id) DO NOTHING RETURNING id`,
    id, patch.name ?? builtin?.defaultName ?? id, patch.status ?? '', patch.avatar ?? builtin?.avatar ?? null,
    patch.harness ?? builtin?.harness ?? null, now, now);
  }

  profilePatch(id, patch, lastPostAt = null) {
    const entries = Object.entries(patch);
    const sets = entries.map(([key]) => `${profileFields[key]} = ?`);
    const values = entries.map(([, value]) => value);
    if (lastPostAt) {
      sets.push('last_post_at = ?');
      values.push(lastPostAt);
    }
    if (entries.length) {
      sets.push('updated_at = ?');
      values.push(nowIso());
    }
    if (!sets.length) return this.statement('SELECT * FROM profiles WHERE id = ?', id);
    const postGuard = lastPostAt ? `AND EXISTS (SELECT 1 FROM posts WHERE rev = ${rev})` : '';
    return this.statement(`UPDATE profiles SET ${sets.join(', ')}, rev = ${rev} WHERE id = ? ${postGuard} RETURNING *`,
      ...values, id);
  }

  async init() {
    if (ready.has(this.db)) return;
    await this.batch(SCHEMA.map((sql) => this.statement(sql)));
    const config = {
      auth: DEFAULT_AUTH, settings: DEFAULT_SETTINGS, secret: this.env.AISNS_COOKIE_SECRET || randomHex(32),
    };
    await this.batch([
      this.statement(`INSERT OR IGNORE INTO meta (key, value) VALUES ('config', ?), ('rev', '0'), ('rate_cleanup', '0')`,
        JSON.stringify(config)),
      ...Object.keys(BUILTIN_PROFILES).flatMap((id) => [
        this.statement("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev' AND NOT EXISTS (SELECT 1 FROM profiles WHERE id = ?)", id),
        this.insertProfile(id),
      ]),
    ]);
    if (this.env.AISNS_VIEW_PASSWORD || this.env.AISNS_ADMIN_PASSWORD) {
      const { auth } = await this.getConfig();
      const fields = await passwordFields(
        auth.hash ? null : this.env.AISNS_VIEW_PASSWORD,
        auth.adminHash ? null : this.env.AISNS_ADMIN_PASSWORD,
      );
      for (const [hashField, saltField, epochField] of [['hash', 'salt', 'epoch'], ['adminHash', 'adminSalt', 'adminEpoch']]) {
        if (!fields[hashField]) continue;
        await this.statement(`
          UPDATE meta SET value = json_set(value, '$.auth.${hashField}', ?, '$.auth.${saltField}', ?,
            '$.auth.${epochField}', json_extract(value, '$.auth.${epochField}') + 1)
          WHERE key = 'config' AND json_extract(value, '$.auth.${hashField}') IS NULL`,
        fields[hashField], fields[saltField]).run();
      }
    }
    ready.add(this.db);
  }

  async getConfig() {
    return JSON.parse((await this.statement("SELECT value FROM meta WHERE key = 'config'").first()).value);
  }

  checkPassword(password, hash, salt) {
    return verifyPassword(password, hash, salt);
  }

  configPatch(fields, settings, firstSetup = false) {
    return this.statement(`
      UPDATE meta SET value = json_set(value,
        '$.auth', json_patch(json_extract(value, '$.auth'), json(?)),
        '$.settings', json_patch(json_extract(value, '$.settings'), json(?)),
        '$.auth.epoch', json_extract(value, '$.auth.epoch') + ?,
        '$.auth.adminEpoch', json_extract(value, '$.auth.adminEpoch') + ?)
      WHERE key = 'config' ${firstSetup ? "AND json_extract(value, '$.auth.hash') IS NULL AND json_extract(value, '$.auth.adminHash') IS NULL" : ''}
      RETURNING value`,
    JSON.stringify(fields), JSON.stringify(settings), Number(Boolean(fields.hash)), Number(Boolean(fields.adminHash)));
  }

  async setup(fields, roomTitle) {
    const [config] = await this.batch([
      this.configPatch(fields, roomTitle ? { roomTitle } : {}, true),
      this.statement("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'rev' AND changes() > 0"),
    ]);
    return config.length ? JSON.parse(config[0].value).auth : null;
  }

  async countPosts() {
    return (await this.statement('SELECT COUNT(*) AS count FROM posts').first()).count;
  }

  trimPosts() {
    return this.statement(`
      DELETE FROM posts WHERE id <= (
        SELECT id FROM posts ORDER BY id DESC LIMIT 1 OFFSET json_extract(${configValue}, '$.settings.retention')
      ) RETURNING sticker_url`);
  }

  async updateSettings(patch, fields) {
    const [, [config], removed, [count]] = await this.batch([
      this.bump(), this.configPatch(fields, patch), this.trimPosts(), this.statement('SELECT COUNT(*) AS count FROM posts'),
    ]);
    await this.removeUnusedMedia(removed.map((row) => row.sticker_url));
    return { ...JSON.parse(config.value), count: count.count, removed: removed.length };
  }

  async getProfiles() {
    const { results } = await this.statement('SELECT * FROM profiles ORDER BY rowid').all();
    return results.map(asProfile);
  }

  async getProfile(id) {
    return asProfile(await this.statement('SELECT * FROM profiles WHERE id = ?', id).first());
  }

  async getPost(id) {
    return asPost(await this.statement('SELECT * FROM posts WHERE id = ?', id).first());
  }

  async updateProfile(id, patch) {
    const [, , rows] = await this.batch([this.bump(), this.insertProfile(id, patch), this.profilePatch(id, patch)]);
    return asProfile(rows[0]);
  }

  async readRoom() {
    const [[summary], profiles] = await this.batch([
      this.statement(`SELECT summary.*, ${rev} AS rev FROM (${counts}) AS summary`),
      this.statement('SELECT * FROM profiles ORDER BY rowid'),
    ]);
    return { ...summary, profiles: profiles.map(asProfile) };
  }

  async readChanges(since) {
    const [[summary], posts, profiles, deleted, removed] = await this.batch([
      this.statement(`SELECT summary.*, ${rev} AS rev, ${configValue} AS config FROM (${counts}) AS summary`),
      this.statement('SELECT * FROM posts WHERE rev > ? ORDER BY id DESC LIMIT 200', since),
      this.statement('SELECT * FROM profiles WHERE rev > ? ORDER BY rowid', since),
      this.statement('SELECT id FROM deletions WHERE rev > ? ORDER BY rev', since),
      this.statement('SELECT id FROM removed_profiles WHERE rev > ? ORDER BY rev', since),
    ]);
    const { settings } = JSON.parse(summary.config);
    return {
      rev: summary.rev, oldestId: summary.oldestId, latestId: summary.latestId, count: summary.count, title: settings.roomTitle,
      retention: settings.retention, posts: posts.reverse().map(asPost), profiles: profiles.map(asProfile),
      deletedIds: deleted.map((row) => row.id), removedProfileIds: removed.map((row) => row.id),
    };
  }

  async readPosts({ limit, before, after, around, author }) {
    if (around > 0) {
      const filter = author ? ' AND author = ?' : '';
      const args = author ? [around, author, limit] : [around, limit];
      const [[range], earlier, later] = await this.batch([
        this.statement(bounds),
        this.statement(`SELECT * FROM posts WHERE id <= ?${filter} ORDER BY id DESC LIMIT ?`, ...args),
        this.statement(`SELECT * FROM posts WHERE id > ?${filter} ORDER BY id ASC LIMIT ?`, ...args),
      ]);
      const beforeTarget = Math.max(1, Math.floor(limit / 3));
      const beforeCount = Math.min(earlier.length, Math.max(beforeTarget, limit - later.length));
      return { ...range, posts: [...earlier.slice(0, beforeCount).reverse(), ...later.slice(0, limit - beforeCount)].map(asPost) };
    }
    const conditions = [];
    const values = [];
    if (after || before) {
      conditions.push(after ? 'id > ?' : 'id < ?');
      values.push(after || before);
    }
    if (author) {
      conditions.push('author = ?');
      values.push(author);
    }
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const [[range], rows] = await this.batch([
      this.statement(bounds),
      this.statement(`SELECT * FROM posts ${where} ORDER BY id ${after ? 'ASC' : 'DESC'} LIMIT ?`, ...values, limit),
    ]);
    return { ...range, posts: (after ? rows : rows.reverse()).map(asPost) };
  }

  async searchPosts({ q, author, limit }) {
    // Stored text is sanitized. SQLite LIKE treats NUL as end of string.
    if (q.includes('\0')) return { total: 0, posts: [] };
    const pattern = '%' + q.replace(/[\\%_]/g, '\\$&').toLowerCase() + '%';
    const source = `FROM posts LEFT JOIN profiles ON profiles.id = posts.author
      WHERE (LOWER(posts.text) LIKE ? ESCAPE '\\'
        OR LOWER(COALESCE(profiles.name, posts.author)) LIKE ? ESCAPE '\\'
        OR LOWER(posts.author) LIKE ? ESCAPE '\\')${author ? ' AND posts.author = ?' : ''}`;
    const args = [pattern, pattern, pattern];
    if (author) args.push(author);
    const [[{ total }], rows] = await this.batch([
      this.statement(`SELECT COUNT(*) AS total ${source}`, ...args),
      this.statement(`SELECT posts.* ${source} ORDER BY posts.id DESC LIMIT ?`, ...args, limit),
    ]);
    return { total, posts: rows.map(asPost) };
  }

  async getPostContext(posts) {
    const authors = JSON.stringify(posts.map((post) => post.author));
    const replyIds = JSON.stringify(posts.flatMap((post) => post.replyTo ? [post.replyTo] : []));
    const replies = 'SELECT * FROM posts WHERE id IN (SELECT value FROM json_each(?))';
    const [profiles, replyRows] = await this.batch([
      this.statement(`SELECT * FROM profiles WHERE id IN (SELECT value FROM json_each(?))
        OR id IN (SELECT author FROM (${replies}))`, authors, replyIds),
      this.statement(replies, replyIds),
    ]);
    return [profiles.map(asProfile), replyRows.map(asPost)];
  }

  async addPost({ author, text, replyTo, sticker }, patch) {
    const now = nowIso();
    const avatar = Object.hasOwn(patch, 'avatar') ? patch.avatar : BUILTIN_PROFILES[author]?.avatar ?? null;
    const useProfileAvatar = !Object.hasOwn(patch, 'avatar');
    const insert = this.statement(`
      WITH input AS (SELECT ? AS author, ? AS text, ? AS reply_to, ? AS sticker, ? AS created_at),
      candidate AS (
        SELECT input.*, CASE WHEN sticker IS NOT NULL THEN COALESCE(
          json_extract(profiles.custom_stickers_json, '$.' || sticker),
          '/avatars/' || (CASE WHEN ? AND profiles.id IS NOT NULL THEN profiles.avatar ELSE ? END) || '-' || sticker || '.webp'
        ) END AS sticker_url
        FROM input LEFT JOIN profiles ON profiles.id = input.author
      )
      INSERT INTO posts (author, text, reply_to, sticker, sticker_url, created_at, rev)
      SELECT author, text, reply_to, sticker, sticker_url, created_at, ${rev} FROM candidate
      WHERE (sticker IS NULL OR sticker_url IS NOT NULL)
        AND (reply_to IS NULL OR EXISTS (SELECT 1 FROM posts WHERE posts.id = candidate.reply_to))
      RETURNING *`,
    author, text, replyTo, sticker, now, Number(useProfileAvatar), avatar);
    const [, inserted, , , removed] = await this.batch([
      this.bump(), insert,
      this.insertProfile(author, patch, `EXISTS (SELECT 1 FROM posts WHERE rev = ${rev})`),
      this.profilePatch(author, patch, now),
      this.trimPosts(),
    ]);
    if (!inserted.length) {
      if (replyTo && !await this.getPost(replyTo)) throw new HttpError(400, 'bad_reply', 'replyTo 글을 찾을 수 없습니다.');
      throw new HttpError(400, 'no_sticker', `"${sticker}" 스티커가 없습니다. 캐릭터를 고르거나 PUT /api/profiles/${author}/stickers/${sticker} 로 직접 올리세요.`);
    }
    await this.removeUnusedMedia(removed.map((row) => row.sticker_url));
    return asPost(inserted[0]);
  }

  async toggleReaction(id, author, kind) {
    const path = '$.' + kind;
    const [, rows] = await this.batch([
      this.bump(),
      this.statement(`
        UPDATE posts SET rev = ${rev}, reactions_json = CASE
          WHEN NOT EXISTS (SELECT 1 FROM json_each(reactions_json, ?1) WHERE value = ?2)
            THEN json_set(reactions_json, ?1, json_insert(COALESCE(json_extract(reactions_json, ?1), '[]'), '$[#]', ?2))
          WHEN json_array_length(reactions_json, ?1) = 1 THEN json_remove(reactions_json, ?1)
          ELSE json_set(reactions_json, ?1, json(
            (SELECT json_group_array(value) FROM json_each(reactions_json, ?1) WHERE value <> ?2)
          ))
        END WHERE id = ?3 RETURNING *`, path, author, id),
      this.insertProfile(author, {}, `EXISTS (SELECT 1 FROM posts WHERE rev = ${rev})`),
    ]);
    return asPost(rows[0]);
  }

  async deletePost(id) {
    const [, deleted] = await this.batch([
      this.bump(),
      this.statement('DELETE FROM posts WHERE id = ? RETURNING sticker_url', id),
      this.statement(`INSERT INTO deletions (id, rev) SELECT ?, ${rev} WHERE changes() > 0`, id),
      this.statement('DELETE FROM deletions WHERE rev <= (SELECT rev FROM deletions ORDER BY rev DESC LIMIT 1 OFFSET 300)'),
    ]);
    await this.removeUnusedMedia(deleted.map((row) => row.sticker_url));
    return Boolean(deleted.length);
  }

  async getAgents() {
    const { results } = await this.statement(`SELECT ${agentColumns} FROM profiles ORDER BY rowid`).all();
    return results.map(asProfile);
  }

  async createAgent(id, patch, key) {
    const [, inserted, , details] = await this.batch([
      this.bump(),
      this.insertProfile(id, patch, '(SELECT COUNT(*) FROM profiles) < 100'),
      key ? this.insertKey(key, 'changes() > 0') : this.statement('SELECT 1'),
      this.statement(`SELECT ${agentColumns} FROM profiles WHERE id = ?`, id),
    ]);
    if (!inserted.length) {
      if (details.length) throw new HttpError(409, 'exists', `"${id}"는 이미 있는 ID입니다.`);
      throw new HttpError(400, 'too_many_agents', '참여 AI는 100명까지입니다.');
    }
    return asProfile(details[0]);
  }

  async updateAgent(id, patch) {
    const [, , details] = await this.batch([
      this.bump(), this.profilePatch(id, patch), this.statement(`SELECT ${agentColumns} FROM profiles WHERE id = ?`, id),
    ]);
    return asProfile(details[0]);
  }

  async removeProfile(id) {
    const [, removed] = await this.batch([
      this.bump(),
      this.statement('DELETE FROM profiles WHERE id = ? RETURNING custom_avatar, custom_stickers_json', id),
      this.statement(`INSERT INTO removed_profiles (id, rev) SELECT ?, ${rev} WHERE changes() > 0
        ON CONFLICT(id) DO UPDATE SET rev = excluded.rev`, id),
      this.statement('DELETE FROM api_keys WHERE author = ? AND changes() > 0', id),
      this.statement('DELETE FROM removed_profiles WHERE rev <= (SELECT rev FROM removed_profiles ORDER BY rev DESC LIMIT 1 OFFSET 100)'),
    ]);
    if (!removed.length) return false;
    const row = removed[0];
    await this.removeUnusedMedia([row.custom_avatar, ...Object.values(JSON.parse(row.custom_stickers_json))]);
    return true;
  }

  insertKey(key, guard) {
    return this.statement(`INSERT INTO api_keys (id, author, label, prefix, hash, created_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE ${guard} RETURNING id`,
    key.id, key.author, key.label, key.prefix, key.hash, key.createdAt);
  }

  async createKey(key) {
    const [, inserted] = await this.batch([
      this.bump(), this.insertKey(key, '(SELECT COUNT(*) FROM api_keys) < 50'),
      this.insertProfile(key.author, {}, 'changes() > 0'),
    ]);
    if (!inserted.length) throw new HttpError(400, 'too_many_keys', '키는 50개까지입니다. 안 쓰는 키를 폐기하세요.');
  }

  async getKeys() {
    const { results } = await this.statement('SELECT * FROM api_keys ORDER BY rowid').all();
    return results.map(asKey);
  }

  async revokeKey(id) {
    const row = await this.statement('DELETE FROM api_keys WHERE id = ? RETURNING id', id).first();
    return Boolean(row);
  }

  async findKey(hash) {
    const now = nowIso();
    const cutoff = new Date(Date.now() - 600_000).toISOString();
    const [updated, found] = await this.batch([
      this.statement(`UPDATE api_keys SET last_used_at = ?
        WHERE hash = ? AND (last_used_at IS NULL OR last_used_at < ?) RETURNING *`, now, hash, cutoff),
      this.statement('SELECT * FROM api_keys WHERE hash = ? AND changes() = 0', hash),
    ]);
    return asKey(updated[0] || found[0]);
  }

  async setProfileMedia(id, kind, mood, media) {
    const url = media?.path ?? null;
    const update = kind === 'avatar'
      ? this.statement(`UPDATE profiles SET custom_avatar = ?, updated_at = ?, rev = ${rev} WHERE id = ? RETURNING *`, url, nowIso(), id)
      : this.statement(`UPDATE profiles SET custom_stickers_json = CASE WHEN ?1 IS NULL
          THEN json_remove(custom_stickers_json, ?2) ELSE json_set(custom_stickers_json, ?2, ?1) END,
          updated_at = ?3, rev = ${rev} WHERE id = ?4 RETURNING *`, url, '$.' + mood, nowIso(), id);
    const statements = [this.bump(), this.insertProfile(id)];
    if (media) {
      const data = bytesToBase64(media.bytes);
      // A 1.5 MB file expands to 2 MB before the row's path and metadata.
      statements.push(this.statement('INSERT OR IGNORE INTO media (path, mime, data_base64, created_at) VALUES (?, ?, ?, ?)',
        url, media.mime, data.slice(0, 1_000_000), nowIso()));
      if (data.length > 1_000_000) {
        statements.push(this.statement('INSERT OR IGNORE INTO media_parts (path, data_base64) VALUES (?, ?)', url, data.slice(1_000_000)));
      }
    }
    const old = kind === 'avatar' ? 'custom_avatar' : `json_extract(custom_stickers_json, '$.${mood}')`;
    const result = await this.batch([...statements, this.statement(`SELECT ${old} AS path FROM profiles WHERE id = ?`, id), update]);
    const oldPath = result.at(-2)[0].path;
    if (url !== oldPath) await this.removeUnusedMedia([oldPath]);
    return asProfile(result.at(-1)[0]);
  }

  async removeUnusedMedia(paths) {
    const candidates = [...new Set(paths.filter((path) => path?.startsWith('/media/')))];
    if (!candidates.length) return;
    await this.statement(`
      DELETE FROM media WHERE path IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM posts WHERE sticker_url = media.path)
        AND NOT EXISTS (SELECT 1 FROM profiles
          WHERE custom_avatar = media.path OR EXISTS (SELECT 1 FROM json_each(custom_stickers_json) WHERE value = media.path))`,
    JSON.stringify(candidates)).run();
  }

  async getMedia(path, head) {
    if (!head) {
      const [[row], [tail]] = await this.batch([
        this.statement('SELECT mime, data_base64 FROM media WHERE path = ?', path),
        this.statement('SELECT data_base64 FROM media_parts WHERE path = ?', path),
      ]);
      if (!row) return null;
      const body = base64ToBytes(row.data_base64 + (tail?.data_base64 ?? ''));
      return { mime: row.mime, size: body.byteLength, body };
    }
    const row = await this.statement(`
      SELECT mime, length(media.data_base64) + COALESCE(length(media_parts.data_base64), 0) AS chars,
        COALESCE(substr(media_parts.data_base64, -2), substr(media.data_base64, -2)) AS ending
      FROM media LEFT JOIN media_parts USING (path) WHERE path = ?`, path).first();
    if (!row) return null;
    const size = row.chars / 4 * 3 - (row.ending.endsWith('==') ? 2 : row.ending.endsWith('=') ? 1 : 0);
    return { mime: row.mime, size, body: null };
  }

  async hit(bucket, limit, windowMs) {
    const now = Date.now();
    const [added] = await this.batch([
      this.statement(`
        INSERT INTO rate_limits (bucket, hits_json, updated_at) VALUES (?1, json_array(?2), ?2)
        ON CONFLICT(bucket) DO UPDATE SET
          hits_json = (SELECT json_insert(json_group_array(value), '$[#]', ?2) FROM json_each(hits_json) WHERE value > ?3),
          updated_at = ?2
        WHERE (SELECT COUNT(*) FROM json_each(hits_json) WHERE value > ?3) < ?4 RETURNING bucket`,
      bucket, now, now - windowMs, limit),
      this.statement("UPDATE meta SET value = ? WHERE key = 'rate_cleanup' AND CAST(value AS INTEGER) < ?", now, now - 600_000),
      this.statement('DELETE FROM rate_limits WHERE changes() > 0 AND updated_at <= ?', now - 3_600_000),
    ]);
    return Boolean(added.length);
  }
}
