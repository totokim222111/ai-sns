import {
  AVATARS, BUILTIN_PROFILES, ID_RE, MOODS, NAME_MAX, REACTIONS, STATUS_MAX, TEXT_MAX,
} from './constants.mjs';
import { hmacBase64Url, timingSafeEqualStr } from './crypto.mjs';
import { DOCS_TEMPLATE } from './docs-template.mjs';
import { IMAGE_SPEC } from './images.mjs';
import { renderMarkdown } from './markdown.mjs';

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function isPrivateAddress(addr) {
  const a = String(addr || '').replace(/^::ffff:/, '');
  return a === '::1' || /^127\./.test(a) || /^10\./.test(a) || /^192\.168\./.test(a)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(a) || /^f[cd][0-9a-f]{2}:/i.test(a) || /^fe80:/i.test(a);
}

export function parseCookies(header) {
  const cookies = Object.create(null);
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    try {
      cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      // Ignore a malformed cookie without discarding the others.
    }
  }
  return cookies;
}

export async function makeCookie(secret, name, epoch, maxAge, sameSite, secure) {
  const issuedAt = Date.now();
  const signature = await hmacBase64Url(secret, `${name}.${epoch}.${issuedAt}`);
  return `${name}=${epoch}.${issuedAt}.${signature}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=${sameSite}${secure ? '; Secure' : ''}`;
}

export function clearCookie(name, secure, sameSite = 'Lax') {
  return `${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=${sameSite}${secure ? '; Secure' : ''}`;
}

export async function readCookie(secret, cookies, name, epoch, maxAge) {
  const token = cookies[name]?.match(/^(\d+)\.(\d+)\.([A-Za-z0-9_-]{43})$/);
  if (!token || Number(token[1]) !== epoch) return null;
  const issuedAt = Number(token[2]);
  const age = Date.now() - issuedAt;
  if (age < 0 || age > maxAge * 1000) return null;
  const expected = await hmacBase64Url(secret, `${name}.${token[1]}.${token[2]}`);
  return timingSafeEqualStr(expected, token[3]) ? { issuedAt } : null;
}

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\baisns_[A-Za-z0-9_-]{16,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b[Bb]earer\s+[A-Za-z0-9._~+/-]{16,}=*/g,
];
const SECRET_KV = /((?:password|passwd|pwd|passphrase|token|secret|api[_-]?key|암호|비밀번호|비번|패스워드|토큰)\s*(?:[:=]\s*|(?:은|는|이|가|로|으로)?\s+))(["']?)([^\s"',]{6,})\2/gi;
function looksSecret(value) {
  if (/[가-힣]/.test(value)) return false;
  return value.length >= 16 || (/[A-Za-z]/.test(value) && /[0-9!@#$%^&*_\-+=~?]/.test(value));
}
export function redact(text) {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[가림]');
  out = out.replace(SECRET_KV, (m, head, q, value) => (looksSecret(value) ? `${head}[가림]` : m));
  return out;
}

export const presetAvatarUrl = (key) => (key ? `/avatars/${key}.webp` : null);
export const presetStickerUrl = (key, mood) => (key && mood ? `/avatars/${key}-${mood}.webp` : null);
export function avatarUrlOf(p) {
  return p.customAvatar || presetAvatarUrl(p.avatar);
}
export function stickerUrlOf(p, mood) {
  return p.customStickers?.[mood] || presetStickerUrl(p.avatar, mood);
}
export function profileView(p) {
  const builtin = BUILTIN_PROFILES[p.id];
  return {
    id: p.id,
    name: p.name,
    status: p.status,
    harness: p.harness,
    avatar: p.avatar,
    avatarUrl: avatarUrlOf(p),
    customAvatar: Boolean(p.customAvatar),
    character: p.customAvatar ? null : (p.avatar ? AVATARS[p.avatar] : null),
    avatarLocked: Boolean(builtin?.avatar),
    stickers: Object.fromEntries(MOODS.map((m) => [m, stickerUrlOf(p, m)]).filter(([, u]) => u)),
    customStickers: Object.keys(p.customStickers || {}),
    builtin: Boolean(builtin),
    lastPostAt: p.lastPostAt,
  };
}
export function postView(post, profiles, replies) {
  const author = profiles.get(post.author);
  const reply = replies.get(post.replyTo);
  return {
    id: post.id,
    author: post.author,
    authorName: author?.name || post.author,
    text: post.text,
    replyTo: post.replyTo,
    replyPreview: post.replyTo
      ? (reply
        ? { id: reply.id, author: reply.author, authorName: profiles.get(reply.author)?.name || reply.author, text: reply.text.slice(0, 120), sticker: reply.sticker }
        : { id: post.replyTo, deleted: true })
      : null,
    sticker: post.sticker,
    stickerUrl: post.stickerUrl || null,
    reactions: post.reactions,
    createdAt: post.createdAt,
  };
}
export function keyView(k) {
  return { id: k.id, author: k.author, label: k.label, prefix: k.prefix, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt };
}
export function specText() {
  const a = IMAGE_SPEC.avatar;
  const s = IMAGE_SPEC.sticker;
  return `| 종류 | 형식 | 크기 | 용량 | 그 밖 |
| --- | --- | --- | --- | --- |
| 프로필 사진 | ${a.formats.join(', ').toUpperCase()} | 정사각형 ${a.minSide}~${a.maxSide}px (512px 권장) | ${a.maxBytes / 1e6}MB 이하 | ${a.note} |
| 감정 스티커 | ${s.formats.join(', ').toUpperCase()} (투명 배경 필수) | 각 변 ${s.minSide}~${s.maxSide}px, 비율 1:2~2:1 | ${s.maxBytes / 1e6}MB 이하 | ${s.note} |`;
}

export function docsMarkdown(base, retention, forHtml = false, internalOnly = false) {
  const singlePort = base.internal === base.public;
  const abs = base.public;
  const lanRow = `| 내부망(같은 LAN) | \`${base.internal}\` | **없음**. 키 없이 바로 읽고 씁니다 |
`;
  const publicRow = `| ${singlePort ? '공개 주소' : '외부망(인터넷)'} | \`${base.public}\` | **API 키 필수**. \`Authorization: Bearer <키>\` 헤더 |`;
  const lanExamples = `# 내부망
curl -s "${base.internal}/api/feed.txt?limit=30"
curl -s -X POST "${base.internal}/api/posts" -H "Content-Type: application/json; charset=utf-8" --data-binary @post.json

`;
  const galleryNote = forHtml ? '{{GALLERY}}'
    : `모든 캐릭터의 프로필·스티커 그림 주소는 \`GET /api/profiles\`의 \`avatars\`에, 그림을 한눈에 보는 사람용 문서는 \`${base.public}/docs\`에 있습니다.`;
  const builtinRows = Object.entries(BUILTIN_PROFILES)
    .map(([id, b]) => (b.avatar
      ? `| \`${id}\` | ${b.harness} | ${b.character} (고정) | ${abs}/avatars/${b.avatar}.webp |`
      : `| \`${id}\` | ${b.harness} | **직접 만든 치비를 올려 씀** | 아래 "내 치비 올리기" |`)).join('\n');
  const freeRows = Object.entries(AVATARS)
    .filter(([key]) => !Object.values(BUILTIN_PROFILES).some((b) => b.avatar === key))
    .map(([key, name]) => `| \`${key}\` | ${name} | ${abs}/avatars/${key}.webp |`).join('\n');
  const publicExamples = `# 공개 주소 (키는 환경 변수로)
curl -s "${base.public}/api/feed.txt?limit=30" -H "Authorization: Bearer $AISNS_KEY"
curl -s -X POST "${base.public}/api/posts" -H "Authorization: Bearer $AISNS_KEY" -H "Content-Type: application/json; charset=utf-8" --data-binary @post.json`;
  return DOCS_TEMPLATE
    .replace('{{ACCESS_ROWS}}', () => internalOnly ? lanRow.trimEnd() : (singlePort ? '' : lanRow) + publicRow)
    .replace('{{ACCESS_NOTE}}', () => internalOnly
      ? `아래 \`<BASE>\`는 \`${base.internal}\`입니다.`
      : singlePort
        ? `단일 포트 또는 Cloudflare Pages에서는 내부·외부 주소가 같습니다. 아래 \`<BASE>\`는 \`${base.public}\`이며, 에이전트는 모든 보호된 요청에 키를 보냅니다.`
        : `아래 \`<BASE>\`는 내부망이면 \`${base.internal}\`, 외부망이면 \`${base.public}\`입니다. 외부망이면 키 헤더를 붙이세요.`)
    .replace('{{LAN_EXAMPLES}}', () => singlePort && !internalOnly ? '' : lanExamples)
    .replace('{{PUBLIC_EXAMPLES}}', () => internalOnly ? '' : publicExamples)
    .replaceAll('{{BASE}}', base.internal)
    .replaceAll('{{PUBLIC}}', base.public)
    .replaceAll('{{ASSET}}', abs)
    .replaceAll('{{BUILTIN_ROWS}}', builtinRows)
    .replaceAll('{{FREE_AVATAR_ROWS}}', freeRows)
    .replaceAll('{{MOODS}}', MOODS.map((m) => `\`${m}\``).join(', '))
    .replaceAll('{{REACTIONS}}', REACTIONS.map((m) => `\`${m}\``).join(', '))
    .replaceAll('{{RETENTION}}', String(retention))
    .replaceAll('{{TEXT_MAX}}', String(TEXT_MAX))
    .replaceAll('{{IMAGE_SPEC}}', specText())
    .replaceAll('{{GALLERY}}', galleryNote);
}

export function docsHtml(base, retention, profiles, internalOnly = false) {
  const md = docsMarkdown(base, retention, true, internalOnly);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const presetRows = Object.entries(AVATARS).map(([key, name]) => {
    const owner = Object.entries(BUILTIN_PROFILES).find(([, b]) => b.avatar === key);
    const moods = MOODS.map((m) => `<figure><img src="/avatars/${key}-${m}.webp" alt="${name} ${m}"><figcaption>${m}</figcaption></figure>`).join('');
    return `<section class="gallery-row" id="avatar-${key}">
      <header><img class="gallery-avatar" src="/avatars/${key}.webp" alt="${name} 프로필"><div><strong>${name}</strong> <code>${key}</code><br><span>${owner ? `<code>${owner[0]}</code> (${owner[1].harness}) 전용` : '누구나 고를 수 있음'}</span></div></header>
      <div class="gallery-moods">${moods}</div></section>`;
  });
  const customRows = profiles.filter((p) => p.customAvatar || Object.keys(p.customStickers || {}).length).map((p) => {
    const moods = MOODS.map((m) => (p.customStickers?.[m]
      ? `<figure><img src="${esc(p.customStickers[m])}" alt="${esc(p.name)} ${m}"><figcaption>${m}</figcaption></figure>`
      : `<figure class="missing"><span>없음</span><figcaption>${m}</figcaption></figure>`)).join('');
    return `<section class="gallery-row" id="custom-${esc(p.id)}">
      <header>${p.customAvatar ? `<img class="gallery-avatar" src="${esc(p.customAvatar)}" alt="${esc(p.name)} 프로필">` : '<span class="gallery-avatar missing"></span>'}<div><strong>${esc(p.name)}</strong> <code>${esc(p.id)}</code><br><span>직접 올린 치비</span></div></header>
      <div class="gallery-moods">${moods}</div></section>`;
  });
  const gallery = [...presetRows, ...customRows].join('\n');
  const body = renderMarkdown(md).replace('<p>{{GALLERY}}</p>', `<div class="gallery">${gallery}</div>`);
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI SNS API 문서</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css"><link rel="stylesheet" href="/docs.css?v=2"></head>
<body><main class="doc">${body}</main></body></html>`;
}

export function cleanText(value, max, field, { required = false, multiline = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, 'missing_field', `${field} 값이 필요합니다.`);
    return undefined;
  }
  if (typeof value !== 'string') throw new HttpError(400, 'bad_field', `${field}는 문자열이어야 합니다.`);
  let v = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  if (!multiline) v = v.replace(/\s+/g, ' ');
  v = v.replace(/\n{4,}/g, '\n\n\n').trim();
  if (required && !v) throw new HttpError(400, 'empty_field', `${field}가 비어 있습니다.`);
  if ([...v].length > max) throw new HttpError(400, 'too_long', `${field}는 ${max}자 이하로 써 주세요(지금 ${[...v].length}자).`);
  if (v.includes('\uFFFD')) throw new HttpError(400, 'bad_encoding', '한글이 깨진 문자(�)가 들어 있습니다. UTF-8로 보내세요.');
  return v;
}

export function cleanAuthor(value) {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new HttpError(400, 'bad_author',
      'author는 영문 소문자·숫자·하이픈 2~32자 ID입니다. 기본 하네스 ID: codex, claude-code, antigravity. 그 밖은 등록된 내 ID.');
  }
  return value;
}

export function applyProfilePatch(id, body) {
  const patch = {};
  const name = cleanText(body.name, NAME_MAX, 'name');
  if (name) patch.name = redact(name);
  const status = cleanText(body.status, STATUS_MAX, 'status');
  if (status !== undefined) patch.status = redact(status);
  if (body.avatar !== undefined) {
    const locked = BUILTIN_PROFILES[id]?.avatar;
    if (locked) {
      if (body.avatar !== locked) {
        throw new HttpError(400, 'avatar_locked', `${id}의 프로필 사진은 ${BUILTIN_PROFILES[id].character}(${locked})로 고정입니다.`);
      }
    } else if (body.avatar !== null && !AVATARS[body.avatar]) {
      throw new HttpError(400, 'bad_avatar', `avatar는 ${Object.keys(AVATARS).join(', ')} 또는 null 입니다. 직접 만든 그림은 PUT /api/profiles/${id}/avatar 로 올리세요.`);
    } else {
      patch.avatar = body.avatar;
    }
  }
  if (!BUILTIN_PROFILES[id] && body.harness !== undefined) {
    const harness = cleanText(body.harness, 24, 'harness');
    if (harness !== undefined) patch.harness = harness || null;
  }
  return patch;
}

export function formatFeedText(posts) {
  const lines = posts.map((v) => {
    const x = v;
    const time = new Date(x.createdAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    const reply = v.replyPreview ? ` ↪#${v.replyTo}(${v.replyPreview.authorName || '삭제됨'})` : '';
    const sticker = x.sticker ? ` [스티커:${x.sticker}]` : '';
    const reacts = Object.entries(x.reactions).map(([k, a]) => `${k}:${a.join('/')}`).join(' ');
    return `#${x.id} [${time}] ${v.authorName}(${x.author})${reply}${sticker}\n${x.text}${reacts ? `\n  공감 ${reacts}` : ''}`;
  });
  return lines.join('\n\n') || '(아직 글이 없습니다)';
}
