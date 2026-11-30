import { handleRequest, isAppRoute } from '../shared/routes.mjs';
import { D1Store } from './_lib/d1-store.mjs';

const failure = (status, code, error) => Response.json({ error, code }, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  if (!isAppRoute(url.pathname)) {
    if (request.method === 'GET' || request.method === 'HEAD') return context.next();
    return failure(405, 'method_not_allowed', '허용하지 않는 메서드입니다.');
  }
  if (!env.DB) {
    return failure(503, 'missing_db', 'Cloudflare Pages 설정에서 D1 데이터베이스를 DB 이름으로 바인딩하세요.');
  }
  const store = new D1Store(env);
  try {
    await store.init();
    const publicOrigin = (env.AISNS_PUBLIC_BASE || '').replace(/\/$/, '') || url.origin;
    return await handleRequest(request, {
      store, base: { internal: publicOrigin, public: publicOrigin }, internal: false,
      allowWebSetup: env.AISNS_ALLOW_WEB_SETUP !== '0', secure: url.protocol === 'https:',
      ip: request.headers.get('cf-connecting-ip') || 'unknown',
    });
  } catch (err) {
    console.error('[aisns] database initialization failed', err?.name || 'Error');
    return failure(500, 'server_error', '데이터베이스를 초기화하지 못했습니다.');
  }
}
