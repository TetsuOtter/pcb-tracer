import type { UserInfo } from '@pcb-tracer/shared';
import { currentUser } from './auth';
import type { Deps } from './deps';
import { HttpError, isSameOriginRequest, type ApiRequest, type ApiResponse } from './http';

export type Handler = (ctx: { req: ApiRequest; deps: Deps; user: UserInfo }) => Promise<ApiResponse>;

export interface RouteDef {
  /** ログに出す名前。 */
  name: string;
  /** route テンプレート（/api は付けない）。 */
  route: string;
  handlers: Partial<Record<'GET' | 'POST' | 'PATCH' | 'DELETE', Handler>>;
}

/** CSRF・認証・エラーの共通処理。Worker とテストの両方がここを通る。 */
export async function dispatch(route: RouteDef, req: ApiRequest, deps: Deps, log: (msg: string, e?: unknown) => void = console.error): Promise<ApiResponse> {
  const h = route.handlers[req.method.toUpperCase() as keyof RouteDef['handlers']];
  if (!h) return { status: 405, body: { error: 'このメソッドは使えません' } };
  try {
    if (!isSameOriginRequest(req.method.toUpperCase(), req.url, req.headers)) throw new HttpError(403, '別のサイトからの要求は受け付けません');
    const user = await currentUser(deps, req.headers);
    return await h({ req, deps, user });
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, body: { error: e.message } };
    log(`${req.method} ${route.route} で予期しないエラー`, e);
    return { status: 500, body: { error: 'サーバ内部のエラーです' } };
  }
}

/** 実際のパスから route テンプレートを探してパラメータを取り出す。 */
export function matchRoute(routes: RouteDef[], path: string): { route: RouteDef; params: Record<string, string> } | null {
  const segs = path.replace(/^\/?(api\/)?/, '').replace(/\/$/, '').split('/');
  for (const route of routes) {
    const tpl = route.route.split('/');
    if (tpl.length !== segs.length) continue;
    const params: Record<string, string> = {};
    let okMatch = true;
    for (let i = 0; i < tpl.length; i++) {
      const m = /^\{(\w+)\}$/.exec(tpl[i]);
      if (m) params[m[1]] = decodeURIComponent(segs[i]);
      else if (tpl[i] !== segs[i]) {
        okMatch = false;
        break;
      }
    }
    if (okMatch) return { route, params };
  }
  return null;
}
