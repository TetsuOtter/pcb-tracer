/** Workers の Request に依存しない request / response。ハンドラはこれだけを見るので、テストは Worker 抜きで呼べる。 */

export interface ApiRequest {
  method: string;
  url: URL;
  params: Record<string, string>;
  query: URLSearchParams;
  headers: Headers;
  /** JSON を読めなかったときは undefined ではなく INVALID_JSON。 */
  body: unknown;
}

export const INVALID_JSON = Symbol('invalid-json');

export interface ApiResponse {
  status: number;
  body?: unknown;
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string) => new HttpError(400, msg);
export const notFound = (msg = '見つかりません') => new HttpError(404, msg);
export const forbidden = (msg = '権限がありません') => new HttpError(403, msg);
export const conflict = (msg: string) => new HttpError(409, msg);

export const ok = (body: unknown): ApiResponse => ({ status: 200, body });
export const created = (body: unknown): ApiResponse => ({ status: 201, body });
export const noContent = (): ApiResponse => ({ status: 204 });

/** body を object として取り出す。JSON でない・object でないときは 400。 */
export function jsonBody(req: ApiRequest): Record<string, unknown> {
  const b = req.body;
  if (b === INVALID_JSON || b === undefined || b === null || typeof b !== 'object' || Array.isArray(b))
    throw badRequest('リクエスト本文が JSON のオブジェクトではありません');
  return b as Record<string, unknown>;
}

export function jsonResponse(status: number, body: unknown, headers: HeadersInit = {}): Response {
  const h = new Headers(headers);
  h.set('Content-Type', 'application/json; charset=utf-8');
  h.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(body), { status, headers: h });
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export interface CookieOptions {
  maxAge: number;
  path: string;
  /** http://localhost の開発環境では Secure を付けない（Safari が Secure の cookie を http で受け取らないため）。 */
  secure: boolean;
}

export function setCookie(name: string, value: string, o: CookieOptions): string {
  return `${name}=${encodeURIComponent(value)}; Path=${o.path}; Max-Age=${o.maxAge}; HttpOnly; SameSite=Lax${o.secure ? '; Secure' : ''}`;
}

/**
 * cookie で認証するので、状態を変える要求は同一オリジンからだけ受ける。
 * Sec-Fetch-Site を先に見るのは、開発時の Vite の proxy 越しでは Origin（:5173）と Worker の URL（:8787）が
 * 食い違うが、ブラウザから見れば同一オリジンだから。どちらのヘッダーも無い要求（古いブラウザ以外の
 * クライアント）は拒む。
 */
export function isSameOriginRequest(method: string, url: URL, headers: Headers): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const site = headers.get('sec-fetch-site');
  if (site) return site === 'same-origin';
  const origin = headers.get('origin');
  return origin !== null && origin === url.origin;
}
