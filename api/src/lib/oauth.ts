import { createSession, deleteSession, SESSION_COOKIE, SESSION_TTL_S, upsertUserProfile } from './auth';
import { base64url, hmac, randomToken, timingSafeEqual, type Deps } from './deps';
import { fakeGithubId, isValidLogin } from './github';
import { isSameOriginRequest, jsonResponse, parseCookies, setCookie } from './http';

/*
 * GitHub OAuth App のログイン。スコープは要求しない（公開プロフィールの id・login だけを使う）。
 * GitHub のアクセストークンは id を引いたら捨て、保存しない。
 */

export interface AuthConfig {
  clientId?: string;
  clientSecret?: string;
  signingKey: string;
  /** DEV_AUTH=1 かつ localhost のときだけ true（isDevAuth）。 */
  devAuth: boolean;
  fetch: typeof fetch;
}

const STATE_COOKIE = 'pt_oauth';
const STATE_TTL_S = 10 * 60;
const STATE_PURPOSE = 'oauth-state';

/**
 * 開発用ログインを有効にする条件。DEV_AUTH は .dev.vars（wrangler dev だけが読む）に書くが、
 * 誤って本番の変数に入れても、Cloudflare 経由の要求の Host は localhost にならないので効かない。
 */
export function isDevAuth(devAuthVar: string | undefined, url: URL): boolean {
  return devAuthVar === '1' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}

/** ログイン後に戻る先。同じオリジンのパスだけ許す（//evil.example や /\evil.example も弾く）。 */
export function safeRedirect(raw: string | null, url: URL): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\') || /[\u0000-\u001f]/.test(raw)) return '/';
  try {
    const u = new URL(raw, url.origin);
    if (u.origin !== url.origin) return '/';
    return u.pathname + u.search + u.hash;
  } catch {
    return '/';
  }
}

function fromBase64url(s: string): string | null {
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

const LOCAL_HOST = /^(localhost|127\.0\.0\.1)(:\d+)?$/;

/**
 * GitHub に渡す redirect_uri のオリジン。開発時は Vite（:5173）の proxy 越しに届き、Worker の URL は :8787 になるので、
 * 両方が localhost のときに限って X-Forwarded-Host を信じる（本番の Host は localhost にならない）。
 */
export function publicOrigin(request: { headers: Headers }, url: URL): string {
  const fwd = request.headers.get('x-forwarded-host');
  if (fwd && LOCAL_HOST.test(url.host) && LOCAL_HOST.test(fwd)) {
    const proto = request.headers.get('x-forwarded-proto') === 'https' ? 'https' : 'http';
    return `${proto}://${fwd}`;
  }
  return url.origin;
}

const secureFor = (url: URL) => url.protocol === 'https:';

function redirect(location: string, cookies: string[] = [], status = 302): Response {
  const h = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const c of cookies) h.append('Set-Cookie', c);
  return new Response(null, { status, headers: h });
}

function textError(status: number, message: string): Response {
  return new Response(`${message}\n`, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function sessionCookie(token: string, url: URL) {
  return setCookie(SESSION_COOKIE, token, { maxAge: SESSION_TTL_S, path: '/', secure: secureFor(url) });
}

const clearCookie = (name: string, path: string, url: URL) => setCookie(name, '', { maxAge: 0, path, secure: secureFor(url) });

export async function handleAuth(request: Request, deps: Deps, cfg: AuthConfig): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const callbackUrl = `${publicOrigin(request, url)}/auth/callback`;

  switch (url.pathname) {
    case '/auth/login': {
      if (!cfg.clientId || !cfg.clientSecret) return textError(500, 'GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET が設定されていません');
      const state = randomToken(16);
      const to = safeRedirect(url.searchParams.get('redirect'), url);
      const exp = Math.floor(deps.now().getTime() / 1000) + STATE_TTL_S;
      // 戻り先は '.' を含みうるので base64url にして区切り文字と衝突させない。
      const payload = `${state}.${base64url(new TextEncoder().encode(to))}.${exp}`;
      const sig = await hmac(cfg.signingKey, STATE_PURPOSE, payload);
      const authorize = new URL('https://github.com/login/oauth/authorize');
      authorize.searchParams.set('client_id', cfg.clientId);
      authorize.searchParams.set('redirect_uri', callbackUrl);
      authorize.searchParams.set('state', state);
      authorize.searchParams.set('allow_signup', 'true');
      return redirect(authorize.toString(), [setCookie(STATE_COOKIE, `${payload}.${sig}`, { maxAge: STATE_TTL_S, path: '/auth', secure: secureFor(url) })]);
    }

    case '/auth/callback': {
      if (!cfg.clientId || !cfg.clientSecret) return textError(500, 'GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET が設定されていません');
      const raw = parseCookies(request.headers.get('cookie'))[STATE_COOKIE];
      const parts = raw?.split('.') ?? [];
      if (parts.length !== 4) return textError(400, 'ログインの手続きが見つかりません。もう一度ログインしてください');
      const [state, toEnc, expStr, sig] = parts;
      const expected = await hmac(cfg.signingKey, STATE_PURPOSE, `${state}.${toEnc}.${expStr}`);
      if (!timingSafeEqual(sig, expected)) return textError(400, 'ログインの手続きが改ざんされています');
      if (Number(expStr) * 1000 < deps.now().getTime()) return textError(400, 'ログインの手続きの期限が切れました。もう一度ログインしてください');
      if (url.searchParams.get('error')) return redirect('/', [clearCookie(STATE_COOKIE, '/auth', url)]);
      const qState = url.searchParams.get('state') ?? '';
      if (!timingSafeEqual(qState, state)) return textError(400, 'state が一致しません');
      const code = url.searchParams.get('code');
      if (!code) return textError(400, 'code がありません');

      const tokenRes = await cfg.fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'pcb-tracer' },
        body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code, redirect_uri: callbackUrl }),
      });
      const tok = (await tokenRes.json().catch(() => ({}))) as { access_token?: string; error?: string };
      if (!tokenRes.ok || !tok.access_token) return textError(502, `GitHub のトークン交換に失敗しました: ${tok.error ?? tokenRes.status}`);

      const userRes = await cfg.fetch('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${tok.access_token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'pcb-tracer', 'X-GitHub-Api-Version': '2022-11-28' },
      });
      const gh = (await userRes.json().catch(() => ({}))) as { id?: number; login?: string; name?: string | null; avatar_url?: string };
      if (!userRes.ok || typeof gh.id !== 'number' || typeof gh.login !== 'string') return textError(502, 'GitHub のユーザー情報を取得できませんでした');

      await upsertUserProfile(deps, { githubId: gh.id, login: gh.login, name: gh.name ?? undefined, avatarUrl: gh.avatar_url });
      const token = await createSession(deps, gh.id);
      return redirect(safeRedirect(fromBase64url(toEnc), url), [sessionCookie(token, url), clearCookie(STATE_COOKIE, '/auth', url)]);
    }

    case '/auth/logout': {
      if (method !== 'POST' && method !== 'GET') return jsonResponse(405, { error: 'このメソッドは使えません' });
      if (!isSameOriginRequest(method, url, request.headers)) return jsonResponse(403, { error: '別のサイトからの要求は受け付けません' });
      await deleteSession(deps, request.headers);
      const cookie = clearCookie(SESSION_COOKIE, '/', url);
      // 画面の <form method="post"> から来るので、303 で GET / に戻す（302 だとブラウザによっては POST のまま送り直す）。
      return redirect('/', [cookie], method === 'POST' ? 303 : 302);
    }

    case '/auth/dev-login': {
      if (!cfg.devAuth) return jsonResponse(404, { error: '見つかりません' });
      const login = url.searchParams.get('login') ?? '';
      if (!isValidLogin(login)) return textError(400, 'login が不正です');
      const idParam = url.searchParams.get('id');
      const githubId = idParam && /^[1-9]\d{0,15}$/.test(idParam) ? Number(idParam) : fakeGithubId(login);
      await upsertUserProfile(deps, { githubId, login });
      const token = await createSession(deps, githubId);
      return redirect(safeRedirect(url.searchParams.get('redirect'), url), [sessionCookie(token, url)]);
    }
  }
  return jsonResponse(404, { error: '見つかりません' });
}
