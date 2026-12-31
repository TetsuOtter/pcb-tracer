import type { UserInfo } from '@pcb-tracer/shared';
import { currentUser } from './auth';
import type { Deps } from './deps';
import { HttpError, isSameOriginRequest, type ApiRequest, type ApiResponse } from './http';
import { bearerToken, tokenUser, type TokenScope } from './tokens';

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
/** scope: API トークンで呼ばれたときだけ入る。 */
export type Handler = (ctx: { req: ApiRequest; deps: Deps; user: UserInfo; scope?: TokenScope }) => Promise<ApiResponse>;

export interface RouteDef {
  /** ログに出す名前。 */
  name: string;
  /** route テンプレート（/api は付けない）。 */
  route: string;
  handlers: Partial<Record<Method, Handler>>;
  /**
   * API トークンでは呼べないメソッド（true なら全部）。トークンが漏れても、トークンの発行・メンバーの招待で
   * 権限を広げたり、プロジェクトや基板をまとめて消したりはできないようにする。
   */
  noToken?: true | Method[];
  /** ログイン無しで呼べる（CLI のログインの開始・待ち合わせ）。CSRF の検査もしない（cookie を使わないので）。 */
  public?: true;
}

/** CSRF・認証・エラーの共通処理。Worker とテストの両方がここを通る。 */
export async function dispatch(route: RouteDef, req: ApiRequest, deps: Deps, log: (msg: string, e?: unknown) => void = console.error): Promise<ApiResponse> {
  const h = route.handlers[req.method.toUpperCase() as keyof RouteDef['handlers']];
  if (!h) return { status: 405, body: { error: 'このメソッドは使えません' } };
  const method = req.method.toUpperCase() as Method;
  try {
    if (route.public) return await h({ req, deps, user: { githubId: 0, login: '' } });
    const bearer = bearerToken(req.headers);
    if (bearer === null) {
      if (!isSameOriginRequest(method, req.url, req.headers)) throw new HttpError(403, '別のサイトからの要求は受け付けません');
      const user = await currentUser(deps, req.headers);
      return await h({ req, deps, user });
    }
    // Authorization ヘッダはブラウザが勝手に付けないので、CSRF の検査は要らない。
    const { user, scope } = await tokenUser(deps, bearer);
    if (route.noToken === true || route.noToken?.includes(method)) throw new HttpError(403, 'この操作は API トークンではできません（画面から行ってください）');
    if (method !== 'GET' && scope.role === 'viewer') throw new HttpError(403, 'このトークンは読み取り専用です');
    const p = req.params.projectId;
    if (scope.projects) {
      if (p !== undefined && !scope.projects.includes(p)) throw new HttpError(404, 'プロジェクトが見つかりません');
      if (p === undefined && method !== 'GET') throw new HttpError(403, 'このトークンは決まったプロジェクトにしか使えません');
    }
    return await h({ req, deps, user, scope });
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
