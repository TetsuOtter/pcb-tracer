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

// AI・CLI からの利用。本物の CLI（cli/pcbt.mjs）を別のプロセスで動かし、workerd の Worker に HTTP でつなぐ。
describe('CLI（API トークン）', () => {
  const run = async (base: string, token: string, args: string[], stdin?: string) => {
    const { spawn } = await import('node:child_process');
    return new Promise<{ code: number; out: string; err: string }>((resolve) => {
      const p = spawn(process.execPath, [join(ROOT, 'cli/pcbt.mjs'), ...args], { env: { ...process.env, PCBT_URL: base, PCBT_TOKEN: token, PCBT_CONFIG: join(ROOT, 'node_modules/.pcbt-test.json'), PCBT_AUTHOR: 'claude' } });
      let out = '', err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (code) => resolve({ code: code ?? -1, out, err }));
      p.stdin.end(stdin ?? '');
    });
  };
  const json = (r: { code: number; out: string; err: string }) => {
    if (r.code !== 0) throw new Error(`pcbt が失敗: ${r.err}`);
    return JSON.parse(r.out);
  };

  it('画面で作ったトークンで、名前で基板を指して、ピン間の配線・結線・吹き出しメモを書き、読み返せる', async () => {
    const base = String(await mf.ready).replace(/\/$/, '');
    const session = await login();
    const hdr = { cookie: session, origin: ORIGIN, 'content-type': 'application/json' };
    const post = async (path: string, body: unknown) => (await mf.dispatchFetch(`${ORIGIN}/api${path}`, { method: 'POST', headers: hdr, body: JSON.stringify(body) })).json() as Promise<any>;
    const p = await post('/projects', { name: 'CLI 基板' });
    const b = await post(`/projects/${p.id}/boards`, { name: 'CONT', layers: [{ id: 'L1', name: '表', side: 'top', color: '#f00' }, { id: 'L2', name: '裏', side: 'bottom', color: '#00f' }] });
    const pad = (id: string, x: number, label: string) => ({ id, kind: 'pad', data: { x, y: 0, r: 5, shape: 'round', layer: null, label, comp: null, pin: null, net: null, tag: null, note: '' } });
    await post(`/projects/${p.id}/boards/${b.id}/changes`, { upserts: [pad('pA', 0, 'TP1'), pad('pB', 100, 'TP2'), pad('pC', 200, 'TP3')], deletes: [] });
    const t = await post('/tokens', { name: 'claude', role: 'editor', projects: [p.id], days: 1 });

    expect(json(await run(base, t.token, ['whoami']))).toMatchObject({ login: 'tester' });
    expect(json(await run(base, t.token, ['boards', 'CLI 基板']))).toEqual([expect.objectContaining({ id: b.id, name: 'CONT' })]);

    const tr = json(await run(base, t.token, ['trace', 'CLI 基板', 'CONT', '--layer', 'L1', '--pts', '0,0 50,20 100,0', '--net', 'SIG']));
    const lk = json(await run(base, t.token, ['link', 'CLI 基板', 'CONT', '--a', 'TP2', '--b', 'TP3']));
    expect(lk.net).toBe(null);
    json(await run(base, t.token, ['assign', 'CLI 基板', 'CONT', 'TP1', 'TP2', 'TP3', lk.id, '--net', 'SIG']));
    const nt = json(await run(base, t.token, ['note', 'CLI 基板', 'CONT', '--ref', 'TP3', '--text', 'TP3 と IC5-12 の導通を測ってください']));

    const nl = json(await run(base, t.token, ['netlist', 'CLI 基板', 'CONT']));
    expect(nl).toEqual([{ id: tr.net, net: 'SIG', pins: ['TP1', 'TP2', 'TP3'], vias: 0, traces: 1, links: 1 }]);
    const notes = json(await run(base, t.token, ['notes', 'CLI 基板', 'CONT']));
    expect(notes).toEqual([expect.objectContaining({ id: nt.id, at: [200, 0], ref: 'pC', author: 'claude', resolved: false, text: 'TP3 と IC5-12 の導通を測ってください' })]);
    json(await run(base, t.token, ['resolve', 'CLI 基板', 'CONT', nt.id]));
    expect(json(await run(base, t.token, ['notes', 'CLI 基板', 'CONT']))).toEqual([]);

    // 画面（cookie）からも同じものが見える
    const ents = (await (await mf.dispatchFetch(`${ORIGIN}/api/projects/${p.id}/boards/${b.id}/entities`, { headers: { cookie: session } })).json() as any).entities;
    expect(ents.find((e: any) => e.id === lk.id).data).toMatchObject({ a: { ref: 'pB', pt: [100, 0] }, b: { ref: 'pC', pt: [200, 0] }, net: tr.net, conf: '推定' });
  });

  it('トークンが無効・読み取り専用・範囲外なら、理由を出して 0 以外で終わる', async () => {
    const base = String(await mf.ready).replace(/\/$/, '');
    const session = await login();
    const hdr = { cookie: session, origin: ORIGIN, 'content-type': 'application/json' };
    const post = async (path: string, body: unknown) => (await mf.dispatchFetch(`${ORIGIN}/api${path}`, { method: 'POST', headers: hdr, body: JSON.stringify(body) })).json() as Promise<any>;
    const p = await post('/projects', { name: 'RO' });
    await post(`/projects/${p.id}/boards`, { name: 'B', layers: [{ id: 'L1', name: '表', side: 'top', color: '#f00' }] });
    const ro = await post('/tokens', { name: 'ro', role: 'viewer', projects: null, days: 1 });

    const bad = await run(base, 'pct_nope', ['projects']);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('401');
    const w = await run(base, ro.token, ['note', 'RO', 'B', '--at', '1,2', '--text', 'x']);
    expect(w.code).toBe(1);
    expect(w.err).toContain('読み取り専用');
    const u = await run(base, ro.token, ['trace', 'RO', 'B', '--layer', 'L9', '--pts', '0,0 1,1']);
    expect(u.code).toBe(2);
    expect(u.err).toContain('層が見つかりません');
  });
});
