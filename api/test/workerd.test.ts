// 本番と同じ workerd の上で、本番と同じ組み立て（api/src/worker.ts を 1 つにまとめたもの）を動かす。
// ほかのテストは Node の上で偽の fetch を渡すので、workerd だけで起きる失敗（組み込みの fetch を
// メソッドとして呼ぶと Illegal invocation になる、など）はここでしか見つからない。
// 外への通信（GitHub）だけを outboundService で偽物に向ける。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '../..');
const ORIGIN = 'https://app.example.test';

let mf: Miniflare;
const outbound: string[] = [];

beforeAll(async () => {
  const out = await build({
    entryPoints: [join(ROOT, 'api/src/worker.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    write: false,
    conditions: ['workerd', 'worker', 'browser'],
  });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: out.outputFiles[0].text,
      compatibilityDate: '2026-12-01',
      d1Databases: ['DB'],
      r2Buckets: ['PHOTOS'],
      bindings: { GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'csecret', SIGNING_KEY: 'k'.repeat(44), GITHUB_TOKEN: 'invite-token' },
      outboundService: async (req: Request) => {
        const url = new URL(req.url);
        outbound.push(`${req.method} ${url.origin}${url.pathname}`);
        if (url.href === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gho_test', token_type: 'bearer' });
        if (url.href === 'https://api.github.com/user') return Response.json({ id: 4242, login: 'tester', name: 'Tester' });
        if (url.pathname.startsWith('/users/')) return Response.json({ id: 777, login: decodeURIComponent(url.pathname.slice(7)) });
        return new Response('not found', { status: 404 });
      },
    }),
  );
  const db = (await mf.getD1Database('DB')) as unknown as D1Database;
  for (const f of readdirSync(join(ROOT, 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(join(ROOT, 'migrations', f), 'utf8').split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    await db.batch(sql.split(';').map((s) => s.trim()).filter(Boolean).map((s) => db.prepare(s)));
  }
}, 60_000);

afterAll(async () => {
  await mf?.dispose();
});

function cookieFrom(res: { headers: { getSetCookie(): string[] } }, name: string): string {
  const c = res.headers.getSetCookie().find((s) => s.startsWith(`${name}=`));
  if (!c) throw new Error(`${name} の Cookie が無い`);
  return c.split(';')[0];
}

describe('workerd 上の本番と同じ組み立て', () => {
  it('GitHub でログインし、続けて招待で GitHub のユーザーを引ける（組み込みの fetch で外へ出る）', async () => {
    const login = await mf.dispatchFetch(`${ORIGIN}/auth/login?redirect=/`, { redirect: 'manual' });
    expect(login.status).toBe(302);
    const authorize = new URL(login.headers.get('location')!);
    const state = authorize.searchParams.get('state')!;
    const stateCookie = cookieFrom(login, 'pt_oauth');

    const cb = await mf.dispatchFetch(`${ORIGIN}/auth/callback?code=abc&state=${state}`, { redirect: 'manual', headers: { cookie: stateCookie } });
    expect(cb.status, await cb.clone().text()).toBe(302);
    expect(cb.headers.get('location')).toBe('/');
    const session = cookieFrom(cb, 'pt_session');

    const me = await mf.dispatchFetch(`${ORIGIN}/api/me`, { headers: { cookie: session } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ login: 'tester' });

    // 招待（HttpGithubResolver）も組み込みの fetch で GitHub に出る。
    const hdr = { cookie: session, 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin' };
    const p = await mf.dispatchFetch(`${ORIGIN}/api/projects`, { method: 'POST', headers: hdr, body: JSON.stringify({ name: 'P' }) });
    expect(p.status, await p.clone().text()).toBe(201);
    const { id } = (await p.json()) as { id: string };
    const inv = await mf.dispatchFetch(`${ORIGIN}/api/projects/${id}/members`, { method: 'POST', headers: hdr, body: JSON.stringify({ login: 'friend', role: 'editor' }) });
    expect(inv.status, await inv.clone().text()).toBeLessThan(300);

    expect(outbound).toEqual(['POST https://github.com/login/oauth/access_token', 'GET https://api.github.com/user', 'GET https://api.github.com/users/friend']);
  });
});
