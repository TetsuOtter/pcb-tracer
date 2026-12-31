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
      durableObjects: { ROOM: 'BoardRoom' },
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

async function login(): Promise<string> {
  const res = await mf.dispatchFetch(`${ORIGIN}/auth/login?redirect=/`, { redirect: 'manual' });
  const state = new URL(res.headers.get('location')!).searchParams.get('state')!;
  const cb = await mf.dispatchFetch(`${ORIGIN}/auth/callback?code=abc&state=${state}`, { redirect: 'manual', headers: { cookie: cookieFrom(res, 'pt_oauth') } });
  return cookieFrom(cb, 'pt_session');
}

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

describe('同時編集の知らせ（基板ごとの部屋）', () => {
  type Msg = { t: string; rev?: number; cid?: string; peers?: Array<{ cid: string; login: string; device: string }> };
  async function connect(session: string, p: string, b: string, cid: string, device: string) {
    const res = await mf.dispatchFetch(`${ORIGIN}/api/projects/${p}/boards/${b}/live?cid=${cid}&device=${encodeURIComponent(device)}`, {
      headers: { Upgrade: 'websocket', cookie: session, origin: ORIGIN },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    const got: Msg[] = [];
    ws.addEventListener('message', (e) => got.push(JSON.parse(String(e.data))));
    ws.accept();
    return { ws, got };
  }
  const until = async (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 20)); expect(f()).toBe(true); };

  it('開いている端末の一覧を配り、保存すると全員に rev を知らせる', async () => {
    const session = await login();
    const hdr = { cookie: session, 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin' };
    const { id: p } = (await (await mf.dispatchFetch(`${ORIGIN}/api/projects`, { method: 'POST', headers: hdr, body: JSON.stringify({ name: 'L' }) })).json()) as { id: string };
    const layers = [{ id: 'L1', name: '表', side: 'top', color: '#f00' }];
    const { id: b } = (await (await mf.dispatchFetch(`${ORIGIN}/api/projects/${p}/boards`, { method: 'POST', headers: hdr, body: JSON.stringify({ name: 'B', layers }) })).json()) as { id: string };

    const pc = await connect(session, p, b, 'cidPC', 'Mac');
    const pad = await connect(session, p, b, 'cidPad', 'iPad');
    await until(() => pc.got.some((m) => m.t === 'presence' && m.peers!.length === 2));
    expect(pc.got.filter((m) => m.t === 'presence').at(-1)!.peers!.map((x) => x.device).sort()).toEqual(['Mac', 'iPad']);

    const ent = { id: 'tr1', kind: 'trace', data: { layer: 'L1', pts: [[0, 0], [1, 1]], net: null, note: '' } };
    const ch = await mf.dispatchFetch(`${ORIGIN}/api/projects/${p}/boards/${b}/changes`, { method: 'POST', headers: { ...hdr, 'x-client-id': 'cidPad' }, body: JSON.stringify({ upserts: [ent], deletes: [] }) });
    expect(ch.status, await ch.clone().text()).toBe(200);
    const { rev } = (await ch.json()) as { rev: number };
    await until(() => pc.got.some((m) => m.t === 'rev'));
    expect(pc.got.find((m) => m.t === 'rev')).toEqual({ t: 'rev', rev, cid: 'cidPad' });
    await until(() => pad.got.some((m) => m.t === 'rev'));

    pad.ws.close(1000, 'bye');
    await until(() => pc.got.filter((m) => m.t === 'presence').at(-1)!.peers!.length === 1);
    pc.ws.close(1000, 'bye');
  });

  it('ログインしていない・別のサイトからの接続は断る', async () => {
    const session = await login();
    const hdr = { cookie: session, 'content-type': 'application/json', origin: ORIGIN, 'sec-fetch-site': 'same-origin' };
    const { id: p } = (await (await mf.dispatchFetch(`${ORIGIN}/api/projects`, { method: 'POST', headers: hdr, body: JSON.stringify({ name: 'L2' }) })).json()) as { id: string };
    const { id: b } = (await (await mf.dispatchFetch(`${ORIGIN}/api/projects/${p}/boards`, { method: 'POST', headers: hdr, body: JSON.stringify({ name: 'B', layers: [{ id: 'L1', name: '表', side: 'top', color: '#f00' }] }) })).json()) as { id: string };
    const url = `${ORIGIN}/api/projects/${p}/boards/${b}/live?cid=x1&device=Mac`;
    expect((await mf.dispatchFetch(url, { headers: { Upgrade: 'websocket', origin: ORIGIN } })).status).toBe(401);
    expect((await mf.dispatchFetch(url, { headers: { Upgrade: 'websocket', cookie: session, origin: 'https://evil.test' } })).status).toBe(403);
  });
});
