import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signBlobUrl } from '../src/lib/blobs';
import { sha256Hex } from '../src/lib/deps';
import { safeRedirect } from '../src/lib/oauth';
import { handle, type Env } from '../src/worker';
import { startMiniflare } from './miniflare';

const mf = await startMiniflare();
afterAll(() => mf.mf.dispose());

const PROD = 'https://pcb.example';
const DEV = 'http://localhost:8787';
const SIGNING_KEY = 'test-signing-key-0123456789abcdef';

function makeEnv(extra: Partial<Env> = {}): Env {
  return {
    DB: mf.db,
    PHOTOS: mf.bucket,
    ASSETS: { fetch: async () => new Response('<!doctype html>index', { headers: { 'Content-Type': 'text/html' } }) } as unknown as Fetcher,
    GITHUB_CLIENT_ID: 'cid',
    GITHUB_CLIENT_SECRET: 'csecret',
    SIGNING_KEY,
    ...extra,
  };
}

/** GitHub の token 交換と /user を真似る。 */
function githubFetch(user: { id: number; login: string; name?: string; avatar_url?: string }) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === 'https://github.com/login/oauth/access_token') {
      const body = JSON.parse(String(init?.body));
      if (body.code !== 'good-code' || body.client_secret !== 'csecret') return Response.json({ error: 'bad_verification_code' });
      return Response.json({ access_token: 'gho_x', token_type: 'bearer' });
    }
    if (url === 'https://api.github.com/user') {
      if ((init?.headers as Record<string, string>).Authorization !== 'Bearer gho_x') return new Response('', { status: 401 });
      return Response.json(user);
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

const cookieOf = (res: Response, name: string) =>
  res.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${name}=`))
    ?.split(';')[0]
    .slice(name.length + 1);

async function req(env: Env, method: string, url: string, init: { cookie?: string; headers?: Record<string, string>; body?: BodyInit; fetch?: typeof fetch } = {}) {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set('cookie', init.cookie);
  return handle(new Request(url, { method, headers, body: init.body, redirect: 'manual' }) as unknown as Request, env, init.fetch);
}

/** GitHub ログインを最後まで通し、セッションの cookie を返す。 */
type GhUser = { id: number; login: string; name?: string; avatar_url?: string };
async function loginViaGithub(env: Env, user: GhUser = { id: 583231, login: 'octocat', name: 'The Octocat', avatar_url: 'https://a/1' }, redirect = '/projects/p1?tab=x') {
  const start = await req(env, 'GET', `${PROD}/auth/login?redirect=${encodeURIComponent(redirect)}`);
  const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
  const oauth = cookieOf(start, 'pt_oauth')!;
  const cb = await req(env, 'GET', `${PROD}/auth/callback?code=good-code&state=${state}`, { cookie: `pt_oauth=${encodeURIComponent(oauth)}`, fetch: githubFetch(user) });
  return { start, cb, session: cookieOf(cb, 'pt_session') };
}

beforeEach(() => mf.wipe());

describe('GitHub ログイン', () => {
  it('/auth/login はスコープなしで GitHub の認可画面へ送り、state を HttpOnly の cookie に入れる', async () => {
    const res = await req(makeEnv(), 'GET', `${PROD}/auth/login?redirect=/x`);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(loc.searchParams.get('client_id')).toBe('cid');
    expect(loc.searchParams.get('redirect_uri')).toBe(`${PROD}/auth/callback`);
    expect(loc.searchParams.has('scope')).toBe(false);
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith('pt_oauth='))!;
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    expect(setCookie).toMatch(/Path=\/auth/);
  });

  it('callback で利用者を登録し、セッションの cookie を付けて元のページへ戻す。D1 にはトークンのハッシュだけが残る', async () => {
    const env = makeEnv();
    const { cb, session } = await loginViaGithub(env);
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toBe('/projects/p1?tab=x');
    const set = cb.headers.getSetCookie().find((c) => c.startsWith('pt_session='))!;
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/Secure/);
    expect(set).toMatch(/SameSite=Lax/);
    expect(set).toMatch(/Max-Age=2592000/);

    const me = await req(env, 'GET', `${PROD}/api/me`, { cookie: `pt_session=${session}` });
    expect(await me.json()).toEqual({ githubId: 583231, login: 'octocat', name: 'The Octocat', avatarUrl: 'https://a/1' });

    const rows = await mf.db.prepare('SELECT pk FROM sessions').all<{ pk: string }>();
    expect(rows.results.map((r) => r.pk)).toEqual([await sha256Hex(session!)]);
  });

  it('再ログインで login・アイコンが GitHub の最新に置き換わる（数値 ID は同じ）', async () => {
    const env = makeEnv();
    await loginViaGithub(env);
    const { session } = await loginViaGithub(env, { id: 583231, login: 'octocat2', avatar_url: 'https://a/2' });
    const me = await (await req(env, 'GET', `${PROD}/api/me`, { cookie: `pt_session=${session}` })).json();
    expect(me).toMatchObject({ githubId: 583231, login: 'octocat2', avatarUrl: 'https://a/2' });
  });

  it('state の cookie が無い・改ざん・不一致、code が通らないときはログインさせない', async () => {
    const env = makeEnv();
    const start = await req(env, 'GET', `${PROD}/auth/login`);
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const oauth = cookieOf(start, 'pt_oauth')!;
    const f = githubFetch({ id: 1, login: 'a' });
    const noCookie = await req(env, 'GET', `${PROD}/auth/callback?code=good-code&state=${state}`, { fetch: f });
    const tampered = await req(env, 'GET', `${PROD}/auth/callback?code=good-code&state=${state}`, { cookie: `pt_oauth=${encodeURIComponent(oauth.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')))}`, fetch: f });
    const mismatch = await req(env, 'GET', `${PROD}/auth/callback?code=good-code&state=other`, { cookie: `pt_oauth=${encodeURIComponent(oauth)}`, fetch: f });
    const badCode = await req(env, 'GET', `${PROD}/auth/callback?code=bad&state=${state}`, { cookie: `pt_oauth=${encodeURIComponent(oauth)}`, fetch: f });
    for (const r of [noCookie, tampered, mismatch]) expect(r.status).toBe(400);
    expect(badCode.status).toBe(502);
    for (const r of [noCookie, tampered, mismatch, badCode]) expect(cookieOf(r, 'pt_session')).toBeUndefined();
  });

  it('外部への戻り先は / に置き換える', async () => {
    const env = makeEnv();
    const { cb } = await loginViaGithub(env, undefined, 'https://evil.example/steal');
    expect(cb.headers.get('location')).toBe('/');
    const u = new URL(PROD);
    expect(safeRedirect('//evil.example/x', u)).toBe('/');
    expect(safeRedirect('/\\evil.example', u)).toBe('/');
    expect(safeRedirect('javascript:alert(1)', u)).toBe('/');
    expect(safeRedirect(null, u)).toBe('/');
    expect(safeRedirect('/projects/a.b?x=1#h', u)).toBe('/projects/a.b?x=1#h');
  });

  it('redirect_uri は本番では X-Forwarded-Host を無視し、開発（localhost 同士）でだけ Vite 側のホストにする', async () => {
    const prod = await req(makeEnv(), 'GET', `${PROD}/auth/login`, { headers: { 'x-forwarded-host': 'evil.example' } });
    expect(new URL(prod.headers.get('location')!).searchParams.get('redirect_uri')).toBe(`${PROD}/auth/callback`);
    const spoof = await req(makeEnv(), 'GET', `${DEV}/auth/login`, { headers: { 'x-forwarded-host': 'evil.example' } });
    expect(new URL(spoof.headers.get('location')!).searchParams.get('redirect_uri')).toBe(`${DEV}/auth/callback`);
    const dev = await req(makeEnv(), 'GET', `${DEV}/auth/login`, { headers: { 'x-forwarded-host': 'localhost:5173' } });
    expect(new URL(dev.headers.get('location')!).searchParams.get('redirect_uri')).toBe('http://localhost:5173/auth/callback');
  });

  it('OAuth App の設定が無ければ 500', async () => {
    const res = await req(makeEnv({ GITHUB_CLIENT_ID: undefined }), 'GET', `${PROD}/auth/login`);
    expect(res.status).toBe(500);
  });
});

describe('ログアウト', () => {
  it('画面のフォームの POST（同一オリジン）でセッションを消し、cookie を空にして 303 で / に戻す', async () => {
    const env = makeEnv();
    const { session } = await loginViaGithub(env);
    const out = await req(env, 'POST', `${PROD}/auth/logout`, {
      cookie: `pt_session=${session}`,
      headers: { 'sec-fetch-site': 'same-origin', origin: PROD, 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(out.status).toBe(303);
    expect(out.headers.get('location')).toBe('/');
    expect(out.headers.getSetCookie()[0]).toMatch(/^pt_session=; .*Max-Age=0/);
    expect((await req(env, 'GET', `${PROD}/api/me`, { cookie: `pt_session=${session}` })).status).toBe(401);
  });

  it('Sec-Fetch-Site の無い古いブラウザでも、同じ Origin のフォームなら通る', async () => {
    const env = makeEnv();
    const { session } = await loginViaGithub(env);
    const out = await req(env, 'POST', `${PROD}/auth/logout`, { cookie: `pt_session=${session}`, headers: { origin: PROD } });
    expect(out.status).toBe(303);
    expect((await req(env, 'GET', `${PROD}/api/me`, { cookie: `pt_session=${session}` })).status).toBe(401);
  });

  it('別サイトからの POST は 403 で、セッションは残る', async () => {
    const env = makeEnv();
    const { session } = await loginViaGithub(env);
    const out = await req(env, 'POST', `${PROD}/auth/logout`, { cookie: `pt_session=${session}`, headers: { 'sec-fetch-site': 'cross-site' } });
    expect(out.status).toBe(403);
    expect((await req(env, 'GET', `${PROD}/api/me`, { cookie: `pt_session=${session}` })).status).toBe(200);
  });
});

describe('開発用ログイン', () => {
  it('DEV_AUTH が無ければ localhost でも 404', async () => {
    expect((await req(makeEnv(), 'GET', `${DEV}/auth/dev-login?login=alice`)).status).toBe(404);
  });

  it('DEV_AUTH=1 でも localhost 以外のホストでは 404', async () => {
    expect((await req(makeEnv({ DEV_AUTH: '1' }), 'GET', `${PROD}/auth/dev-login?login=alice`)).status).toBe(404);
  });

  it('DEV_AUTH=1 かつ localhost なら GitHub なしでログインでき、http では Secure を付けない', async () => {
    const env = makeEnv({ DEV_AUTH: '1', SIGNING_KEY: undefined, GITHUB_CLIENT_ID: undefined });
    const res = await req(env, 'GET', `${DEV}/auth/dev-login?login=alice&id=123&redirect=/p`);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/p');
    expect(res.headers.getSetCookie()[0]).not.toMatch(/Secure/);
    const me = await req(env, 'GET', `${DEV}/api/me`, { cookie: `pt_session=${cookieOf(res, 'pt_session')}` });
    expect(await me.json()).toEqual({ githubId: 123, login: 'alice' });
  });

  it('本番で SIGNING_KEY が無ければ API は 500', async () => {
    expect((await req(makeEnv({ SIGNING_KEY: undefined }), 'GET', `${PROD}/api/me`)).status).toBe(500);
  });
});

describe('振り分け', () => {
  it('/api の未ログインは 401 の JSON（リダイレクトしない）', async () => {
    const res = await req(makeEnv(), 'GET', `${PROD}/api/me`);
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(await res.json()).toEqual({ error: expect.any(String) });
  });

  it('知らない /api は 404 の JSON、それ以外は静的ファイルへ', async () => {
    const env = makeEnv();
    expect((await req(env, 'GET', `${PROD}/api/nope`)).status).toBe(404);
    expect(await (await req(env, 'GET', `${PROD}/projects/abc`)).text()).toContain('index');
  });
});

describe('写真（R2 と署名付き URL）', () => {
  async function setup() {
    const env = makeEnv({ DEV_AUTH: '1' });
    const login = await req(env, 'GET', `${DEV}/auth/dev-login?login=alice`);
    const cookie = `pt_session=${cookieOf(login, 'pt_session')}`;
    const write = { cookie, headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' } };
    const p = await (await req(env, 'POST', `${DEV}/api/projects`, { ...write, body: JSON.stringify({ name: 'P' }) })).json<{ id: string }>();
    const layers = [{ id: 'L1', name: 't', side: 'top', color: '#f00' }];
    const b = await (await req(env, 'POST', `${DEV}/api/projects/${p.id}/boards`, { ...write, body: JSON.stringify({ name: 'B', layers }) })).json<{ id: string }>();
    const base = `${DEV}/api/projects/${p.id}/boards/${b.id}`;
    return { env, cookie, write, p: p.id, b: b.id, base };
  }

  const put = (env: Env, url: string, body: Uint8Array | string, type = 'image/png') =>
    req(env, 'PUT', `${DEV}${url}`, { body, headers: { 'content-type': type, 'x-ms-blob-type': 'BlockBlob', 'content-length': String(typeof body === 'string' ? body.length : body.byteLength) } });

  it('upload-url の URL に PUT し、url の固定の URL で読める。読み出しは 1 年 immutable で、ETag で 304 になる', async () => {
    const { env, cookie, write, base, p, b } = await setup();
    const up = await (await req(env, 'POST', `${base}/photos/ph1/upload-url`, { ...write, body: JSON.stringify({ contentType: 'image/webp' }) })).json<{ url: string; blobKey: string }>();
    expect(up.blobKey).toBe(`${p}/${b}/ph1`);
    expect(up.url).toMatch(/^\/api\/blob\/.*\?op=put&exp=\d+&sig=/);
    expect((await put(env, up.url, new Uint8Array([1, 2, 3]), 'image/webp')).status).toBe(201);

    const rd1 = await (await req(env, 'GET', `${base}/photos/ph1/url`, { cookie })).json<{ url: string; expiresAt: string }>();
    const rd2 = await (await req(env, 'GET', `${base}/photos/ph1/url`, { cookie })).json<{ url: string }>();
    // 何度取っても同じ URL（ブラウザのキャッシュが外れない）。
    expect(rd1.url).toBe(`/api/blob/${p}/${b}/ph1`);
    expect(rd2.url).toBe(rd1.url);
    expect(Date.parse(rd1.expiresAt) - Date.now()).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);

    const get = await req(env, 'GET', `${DEV}${rd1.url}`, { cookie });
    expect(get.status).toBe(200);
    expect(get.headers.get('content-type')).toBe('image/webp');
    expect(get.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    const etag = get.headers.get('etag')!;
    expect(etag).toMatch(/^".+"$/);
    expect((await req(env, 'GET', `${DEV}${rd1.url}`, { cookie, headers: { 'if-none-match': etag } })).status).toBe(304);
  });

  it('読み出しはログインしていなければ 401、メンバーでなければ 404、メンバーから外されたら次から 404', async () => {
    const { env, cookie, write, p, b } = await setup();
    const url = await signBlobUrl(SIGNING_KEY, 'put', `${p}/${b}/ph1`, new Date(Date.now() + 60_000));
    expect((await put(env, url, 'x')).status).toBe(201);
    const path = `${DEV}/api/blob/${p}/${b}/ph1`;
    expect((await req(env, 'GET', path)).status).toBe(401);
    const bobLogin = await req(env, 'GET', `${DEV}/auth/dev-login?login=bob&id=2002`);
    const bob = `pt_session=${cookieOf(bobLogin, 'pt_session')}`;
    expect((await req(env, 'GET', path, { cookie: bob })).status).toBe(404);
    await req(env, 'POST', `${DEV}/api/projects/${p}/members`, { ...write, body: JSON.stringify({ login: 'bob', role: 'viewer' }) });
    // 開発モードの招待はアカウント名から偽 ID を作るので、bob の ID はそれに合わせてログインし直す。
    const bobLogin2 = await req(env, 'GET', `${DEV}/auth/dev-login?login=bob`);
    const bob2 = `pt_session=${cookieOf(bobLogin2, 'pt_session')}`;
    expect((await req(env, 'GET', path, { cookie: bob2 })).status).toBe(200);
    const me = await (await req(env, 'GET', `${DEV}/api/me`, { cookie: bob2 })).json<{ githubId: number }>();
    await req(env, 'DELETE', `${DEV}/api/projects/${p}/members/${me.githubId}`, { cookie, headers: { 'sec-fetch-site': 'same-origin' } });
    expect((await req(env, 'GET', path, { cookie: bob2 })).status).toBe(404);
  });

  it('書き込み用 URL の署名の改ざん・期限切れ・別の写真・別の鍵・op の書き換えは 403', async () => {
    const { env, p, b } = await setup();
    const key = `${p}/${b}/ph1`;
    const good = await signBlobUrl(SIGNING_KEY, 'put', key, new Date(Date.now() + 60_000));
    const tampered = good.replace(/sig=(.)/, (_m, c) => `sig=${c === 'A' ? 'B' : 'A'}`);
    const otherKey = good.replace('/ph1?', '/ph2?');
    const expired = await signBlobUrl(SIGNING_KEY, 'put', key, new Date(Date.now() - 1000));
    const otherSecret = await signBlobUrl('other-key', 'put', key, new Date(Date.now() + 60_000));
    const wrongOp = good.replace('op=put', 'op=get');
    for (const url of [tampered, otherKey, expired, otherSecret, wrongOp]) expect((await put(env, url, 'x')).status).toBe(403);
    expect((await put(env, good, 'x')).status).toBe(201);
  });

  it('画像以外の型は 415、上限を超える Content-Length は 413', async () => {
    const { env, p, b } = await setup();
    const url = await signBlobUrl(SIGNING_KEY, 'put', `${p}/${b}/ph1`, new Date(Date.now() + 60_000));
    expect((await put(env, url, '<script>', 'text/html')).status).toBe(415);
    const big = await req(env, 'PUT', `${DEV}${url}`, { body: 'x', headers: { 'content-type': 'image/png', 'content-length': String(50 * 1024 * 1024 + 1) } });
    expect(big.status).toBe(413);
  });

  it('基板を消すと、その基板の写真が R2 から消える（他の基板の写真は残る）', async () => {
    const { env, write, cookie, p, b } = await setup();
    const layers = [{ id: 'L1', name: 't', side: 'top', color: '#f00' }];
    const b2 = await (await req(env, 'POST', `${DEV}/api/projects/${p}/boards`, { ...write, body: JSON.stringify({ name: 'B2', layers }) })).json<{ id: string }>();
    for (const [board, photo] of [[b, 'a'], [b, 'b'], [b2.id, 'c']]) {
      const url = await signBlobUrl(SIGNING_KEY, 'put', `${p}/${board}/${photo}`, new Date(Date.now() + 60_000));
      expect((await put(env, url, 'x')).status).toBe(201);
    }
    const del = await req(env, 'DELETE', `${DEV}/api/projects/${p}/boards/${b}`, { cookie, headers: { 'sec-fetch-site': 'same-origin' } });
    expect(del.status).toBe(204);
    expect((await mf.bucket.list()).objects.map((o) => o.key)).toEqual([`${p}/${b2.id}/c`]);
  });
});
