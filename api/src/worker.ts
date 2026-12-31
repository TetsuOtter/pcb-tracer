import type { Deps } from './lib/deps';
import { randomId } from './lib/deps';
import { R2PhotoBlobs, BLOB_PATH, handleBlobRequest } from './lib/blobs';
import { FakeGithubResolver, HttpGithubResolver } from './lib/github';
import { currentUser } from './lib/auth';
import { HttpError, INVALID_JSON, jsonResponse, type ApiRequest } from './lib/http';
import { requireRole } from './lib/projects';
import { handleAuth, isDevAuth } from './lib/oauth';
import { dispatch, matchRoute } from './lib/router';
import { D1TableStore } from './lib/store/d1';
import { routes } from './routes';
import { BoardRoom, handleLive, LIVE_PATH, liveNotifier } from './live';

export { BoardRoom };

export interface Env {
  DB: D1Database;
  PHOTOS: R2Bucket;
  ASSETS: Fetcher;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_TOKEN?: string;
  SIGNING_KEY?: string;
  DEV_AUTH?: string;
  /** 基板ごとの部屋（同時編集の知らせ）。 */
  ROOM?: DurableObjectNamespace;
}

/** 開発用の固定鍵。DEV_AUTH が効く（localhost の）ときだけ使い、本番で SIGNING_KEY が無ければ 500 にする。 */
const DEV_SIGNING_KEY = 'dev-only-signing-key-not-secret';

export function makeDeps(env: Env, url: URL, signingKey: string, fetchImpl: typeof fetch = globalFetch): Deps {
  return {
    tables: new D1TableStore(env.DB),
    blobs: new R2PhotoBlobs(env.PHOTOS, signingKey),
    // 開発時は GitHub に問い合わせない（オフラインでも招待を試せる。ID は dev-login と同じ規則で作る）。
    github: isDevAuth(env.DEV_AUTH, url) ? new FakeGithubResolver() : new HttpGithubResolver(env.GITHUB_TOKEN || undefined, fetchImpl),
    now: () => new Date(),
    newId: randomId,
    live: env.ROOM ? liveNotifier(env.ROOM) : undefined,
  };
}

async function toApiRequest(request: Request, url: URL, params: Record<string, string>): Promise<ApiRequest> {
  let body: unknown;
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'DELETE') {
    const text = await request.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = INVALID_JSON;
      }
    }
  }
  return { method: request.method, url, params, query: url.searchParams, headers: request.headers, body };
}

/**
 * 組み込みの fetch を包んだもの。workerd では fetch を別のオブジェクトのメソッドとして呼ぶ（cfg.fetch(...)、
 * this.fetchImpl(...)）と Illegal invocation になるので、渡す先ではこちらを使う。
 */
const globalFetch: typeof fetch = (input, init) => fetch(input, init);

export async function handle(request: Request, env: Env, fetchImpl: typeof fetch = globalFetch): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const isApi = path === '/api' || path.startsWith('/api/');
  const isAuth = path.startsWith('/auth/');
  if (!isApi && !isAuth) return env.ASSETS.fetch(request);

  const devAuth = isDevAuth(env.DEV_AUTH, url);
  const signingKey = env.SIGNING_KEY || (devAuth ? DEV_SIGNING_KEY : '');
  if (!signingKey) return jsonResponse(500, { error: 'SIGNING_KEY が設定されていません' });
  const deps = makeDeps(env, url, signingKey, fetchImpl);

  try {
    if (isAuth)
      return await handleAuth(request, deps, {
        clientId: env.GITHUB_CLIENT_ID,
        clientSecret: env.GITHUB_CLIENT_SECRET,
        signingKey,
        devAuth,
        fetch: fetchImpl,
      });
    if (path.startsWith(BLOB_PATH))
      return await handleBlobRequest(request, env.PHOTOS, signingKey, deps.now(), async (projectId) => {
        try {
          const user = await currentUser(deps, request.headers);
          await requireRole(deps, projectId, user.githubId, 'viewer');
          return null;
        } catch (e) {
          if (e instanceof HttpError) return jsonResponse(e.status, { error: e.message });
          throw e;
        }
      });

    const live = path.match(LIVE_PATH);
    if (live) return await handleLive(request, url, live, deps, env.ROOM);

    const m = matchRoute(routes, path);
    if (!m) return jsonResponse(404, { error: '見つかりません' });
    const res = await dispatch(m.route, await toApiRequest(request, url, m.params), deps);
    return res.body === undefined ? new Response(null, { status: res.status, headers: { 'Cache-Control': 'no-store' } }) : jsonResponse(res.status, res.body);
  } catch (e) {
    console.error(`${request.method} ${path} で予期しないエラー`, e);
    return jsonResponse(500, { error: 'サーバ内部のエラーです' });
  }
}

export default {
  fetch: (request, env) => handle(request, env),

  /** 期限切れのセッションを消す（読み出し時にも消すが、二度と来ない cookie の行が残るため）。 */
  async scheduled(_event, env) {
    await env.DB.prepare(`DELETE FROM sessions WHERE json_extract(props, '$.expiresAt') < ?1`).bind(new Date().toISOString()).run();
  },
} satisfies ExportedHandler<Env>;
