import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { isPrivateAddress } from '../shared/core.mjs';
import { handleRequest, isAppRoute } from '../shared/routes.mjs';
import { Store } from './store.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch (err) {
  if (err.code !== 'ENOENT') throw err;
}
const env = process.env;
const PUBLIC_PORT = Number(env.AISNS_PUBLIC_PORT ?? 8080);
const INTERNAL_PORT = Number(env.AISNS_INTERNAL_PORT ?? 8081);
const INTERNAL_BASE = env.AISNS_INTERNAL_BASE?.replace(/\/+$/, '');
const PUBLIC_BASE = env.AISNS_PUBLIC_BASE?.replace(/\/+$/, '');
const allowWebSetup = env.AISNS_ALLOW_WEB_SETUP === undefined
  ? !INTERNAL_PORT && Boolean(PUBLIC_PORT)
  : env.AISNS_ALLOW_WEB_SETUP === '1';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.webp': 'image/webp', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

function publicOrigin(url, fromInternal) {
  if (PUBLIC_BASE) return PUBLIC_BASE;
  if (!fromInternal || !PUBLIC_PORT) return url.origin;
  const base = new URL(url.origin);
  base.port = PUBLIC_PORT;
  return base.origin;
}

async function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '허용하지 않는 메서드입니다.' }));
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
  const file = path.resolve(PUBLIC_DIR, rel);
  const stat = file.startsWith(PUBLIC_DIR + path.sep) && await fs.promises.stat(file).catch(() => null);
  if (!stat?.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('없는 주소입니다.');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': rel.endsWith('.html') ? 'no-store' : rel.startsWith('avatars/') ? 'public, max-age=604800' : 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') res.end();
  else await pipeline(fs.createReadStream(file), res);
}

for (const port of [PUBLIC_PORT, INTERNAL_PORT]) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('AISNS ports must be integers between 0 and 65535.');
}
const store = new Store(path.resolve(ROOT, env.AISNS_DATA_DIR || 'data'));
await store.bootstrap(env.AISNS_VIEW_PASSWORD, env.AISNS_ADMIN_PASSWORD);

function makeHandler(mode) {
  return async (req, res) => {
    try {
      const fromInternal = mode === 'internal';
      const localOrigin = `http://${req.headers.host || `localhost:${fromInternal ? INTERNAL_PORT : PUBLIC_PORT}`}`;
      const url = new URL(localOrigin + req.url);
      if (!isAppRoute(url.pathname)) return await serveStatic(req, res, url);
      const addr = req.socket.remoteAddress;
      const proxied = ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip', 'forwarded']
        .some((name) => Object.hasOwn(req.headers, name));
      const internal = fromInternal && !proxied && isPrivateAddress(addr);
      const publicBase = publicOrigin(url, fromInternal);
      const base = {
        internal: INTERNAL_PORT ? INTERNAL_BASE || (internal ? url.origin : `http://192.168.1.10:${INTERNAL_PORT}`) : publicBase,
        public: publicBase,
      };
      if (!PUBLIC_PORT && internal) base.public = base.internal;
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      const carriesBody = req.method !== 'GET' && req.method !== 'HEAD';
      const request = new Request(url, {
        method: req.method, headers,
        ...(carriesBody && { body: Readable.toWeb(req), duplex: 'half' }),
      });
      const response = await handleRequest(request, {
        store, base, allowWebSetup, internal, internalOnly: !PUBLIC_PORT && internal,
        secure: env.AISNS_COOKIE_SECURE === '1', ip: addr || 'unknown',
      });
      const outputHeaders = Object.fromEntries(response.headers);
      const cookies = response.headers.getSetCookie();
      if (cookies.length) outputHeaders['set-cookie'] = cookies;
      res.writeHead(response.status, outputHeaders);
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch (err) {
      if (res.headersSent || res.destroyed) return res.destroy();
      const badUrl = err instanceof URIError || err instanceof TypeError && err.code === 'ERR_INVALID_URL';
      const status = badUrl ? 400 : 500;
      if (!badUrl) console.error('[aisns] transport failed', err?.name || 'Error');
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: badUrl ? '주소 형식이 올바르지 않습니다.' : '서버 오류가 났습니다.', code: badUrl ? 'bad_url' : 'server_error' }));
    }
  };
}

const servers = [];
for (const [mode, port, host] of [
  ['public', PUBLIC_PORT, env.AISNS_PUBLIC_HOST || '0.0.0.0'],
  ['internal', INTERNAL_PORT, env.AISNS_INTERNAL_HOST || '0.0.0.0'],
]) {
  if (!port) continue;
  const server = http.createServer({ requestTimeout: 60_000, headersTimeout: 15_000 }, makeHandler(mode));
  servers.push(server);
  server.listen(port, host, () => console.log(`[aisns] ${mode} :${port}`));
}
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    for (const server of servers) server.close();
    setTimeout(() => process.exit(0), 500).unref();
  });
}
