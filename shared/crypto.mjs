const encoder = new TextEncoder();
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const randomBytes = (size) => globalThis.crypto.getRandomValues(new Uint8Array(size));

export function bytesToBase64(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export function base64ToBytes(value) {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

const base64Url = (bytes) => bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

export async function sha256HexBytes(bytes) {
  return hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)));
}

export const sha256Hex = (value) => sha256HexBytes(encoder.encode(value));
export const randomHex = (size) => hex(randomBytes(size));
export const randomBase64Url = (size) => base64Url(randomBytes(size));

export async function hmacBase64Url(secret, value) {
  const key = await globalThis.crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return base64Url(new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', key, encoder.encode(value))));
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

export async function hashPassword(password, salt) {
  const key = await globalThis.crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await globalThis.crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: 100_000,
  }, key, 256);
  return 'pbkdf2$' + hex(new Uint8Array(bits));
}

export async function verifyPassword(password, hash, salt) {
  return typeof password === 'string' && password.length <= 128
    && typeof salt === 'string' && /^pbkdf2\$[a-f0-9]{64}$/.test(hash)
    && timingSafeEqualStr(await hashPassword(password, salt), hash);
}

export async function passwordFields(viewPassword, adminPassword) {
  const fields = {};
  if (viewPassword) {
    fields.salt = randomHex(16);
    fields.hash = await hashPassword(viewPassword, fields.salt);
  }
  if (adminPassword) {
    fields.adminSalt = randomHex(16);
    fields.adminHash = await hashPassword(adminPassword, fields.adminSalt);
  }
  return fields;
}
