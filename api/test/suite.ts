import { describe, expect, it } from 'vitest';
import type { TableStore } from '../src/lib/store/types';
import { sha256Hex } from '../src/lib/deps';
import { alice, bob, carol, createHarness, layers2, mallory, ORIGIN, setupProject, trace, via } from './harness';

/**
 * ハンドラ単位の振る舞い。in-memory と D1（Miniflare）の両方のストアで同じものを流す。
 */
export function defineApiSuite(makeStore: () => TableStore | Promise<TableStore>) {
  const harness = async () => createHarness(await makeStore());

  describe('認証', () => {
    it('セッションの cookie が無い・知らないトークンなら 401', async () => {
      const h = await harness();
      expect((await h.call(null, 'GET', '/me')).status).toBe(401);
      const r = await h.call(null, 'GET', '/me', undefined, { headers: { cookie: 'pt_session=forged' } });
      expect(r).toMatchObject({ status: 401, body: { error: expect.any(String) } });
    });

    it('ログイン中の利用者の GitHub の数値 ID と login を返す', async () => {
      const h = await harness();
      const r = await h.call(alice, 'GET', '/me');
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ githubId: alice.githubId, login: 'alice' });
    });

    it('30 日たったセッションは 401 になり、行も消える', async () => {
      const h = await harness();
      const token = await h.login(alice);
      expect((await h.call(alice, 'GET', '/me')).status).toBe(200);
      h.advance(30 * 24 * 60 * 60 * 1000 + 1);
      expect((await h.call(alice, 'GET', '/me')).status).toBe(401);
      expect(await h.deps.tables.table('sessions').get(await sha256Hex(token), 's')).toBeNull();
    });

    it('改名して再ログインすると、同じ githubId のまま login が新しくなり、メンバー一覧にも出る', async () => {
      const h = await harness();
      const { p } = await setupProject(h);
      await h.login({ ...bob, login: 'bob-renamed' });
      expect((await h.call(bob, 'GET', '/me')).body).toMatchObject({ githubId: bob.githubId, login: 'bob-renamed' });
      const detail = await h.call(alice, 'GET', `/projects/${p}`);
      expect(detail.body.members.find((m: { githubId: number }) => m.githubId === bob.githubId).login).toBe('bob-renamed');
    });
  });

  describe('CSRF', () => {
    it('別サイトからの状態を変える要求は 403 で、何も作られない', async () => {
      const h = await harness();
      const r = await h.call(alice, 'POST', '/projects', { name: 'x' }, { headers: { 'sec-fetch-site': 'cross-site' } });
      expect(r.status).toBe(403);
      const r2 = await h.call(alice, 'POST', '/projects', { name: 'x' }, { headers: { 'sec-fetch-site': '', origin: 'https://evil.example' } });
      expect(r2.status).toBe(403);
      expect((await h.call(alice, 'GET', '/projects')).body).toEqual([]);
    });

    it('Sec-Fetch-Site も Origin も無い書き込みは 403、同じ Origin なら通る', async () => {
      const h = await harness();
      expect((await h.call(alice, 'POST', '/projects', { name: 'x' }, { headers: { 'sec-fetch-site': '' } })).status).toBe(403);
      expect((await h.call(alice, 'POST', '/projects', { name: 'x' }, { headers: { 'sec-fetch-site': '', origin: ORIGIN } })).status).toBe(201);
    });

    it('読み出し（GET）は Origin を問わない', async () => {
      const h = await harness();
      expect((await h.call(alice, 'GET', '/projects', undefined, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(200);
    });
  });

  describe('プロジェクト', () => {
    it('作成者が owner になり、一覧に出る', async () => {
      const h = await harness();
      const r = await h.call(alice, 'POST', '/projects', { name: '  基板A  ' });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ name: '基板A', ownerId: alice.githubId, role: 'owner', boards: [] });
      expect(r.body.members).toEqual([expect.objectContaining({ githubId: alice.githubId, role: 'owner' })]);
      const list = await h.call(alice, 'GET', '/projects');
      expect(list.body).toEqual([expect.objectContaining({ id: r.body.id, name: '基板A', role: 'owner' })]);
    });

    it('名前の検証に通らないと 400', async () => {
      const h = await harness();
      expect((await h.call(alice, 'POST', '/projects', { name: '' })).status).toBe(400);
      expect((await h.call(alice, 'POST', '/projects', { name: 'x'.repeat(101) })).status).toBe(400);
      expect((await h.call(alice, 'POST', '/projects', [])).status).toBe(400);
    });

    it('メンバーでない人には存在しないものと同じ 404 を返す', async () => {
      const h = await harness();
      const { p, base } = await setupProject(h);
      expect((await h.call(mallory, 'GET', `/projects/${p}`)).status).toBe(404);
      expect((await h.call(mallory, 'GET', '/projects/doesnotexist')).status).toBe(404);
      expect((await h.call(mallory, 'GET', `${base}/entities`)).status).toBe(404);
      expect((await h.call(mallory, 'POST', `${base}/changes`, { upserts: [], deletes: [] })).status).toBe(404);
      expect((await h.call(mallory, 'GET', '/projects')).body).toEqual([]);
    });

    it('editor は改名できるが削除できない。viewer は改名もできない', async () => {
      const h = await harness();
      const { p } = await setupProject(h);
      expect((await h.call(bob, 'PATCH', `/projects/${p}`, { name: '新名' })).status).toBe(200);
      expect((await h.call(carol, 'PATCH', `/projects/${p}`, { name: '別名' })).status).toBe(403);
      expect((await h.call(bob, 'DELETE', `/projects/${p}`)).status).toBe(403);
      expect((await h.call(carol, 'GET', '/projects')).body[0]).toMatchObject({ name: '新名', role: 'viewer' });
    });

    it('owner の削除で中身・写真・メンバーの一覧からも消える', async () => {
      const h = await harness();
      const { p, b, base } = await setupProject(h);
      await h.call(bob, 'POST', `${base}/changes`, { upserts: [{ id: 'v1', kind: 'via', data: via(1, 2) }], deletes: [] });
      expect((await h.call(alice, 'DELETE', `/projects/${p}`)).status).toBe(204);
      expect((await h.call(alice, 'GET', `/projects/${p}`)).status).toBe(404);
      expect((await h.call(bob, 'GET', '/projects')).body).toEqual([]);
      expect(h.blobs.deleted).toContain(`${p}/${b}/`);
      expect(await h.deps.tables.table('entities').list(b)).toEqual([]);
    });
  });

  describe('メンバー', () => {
    it('招待は login を数値 ID に解決して登録する', async () => {
      const h = await harness();
      const p = (await h.call(alice, 'POST', '/projects', { name: 'P' })).body.id;
      const r = await h.call(alice, 'POST', `/projects/${p}/members`, { login: '@Bob', role: 'editor' });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ githubId: bob.githubId, login: 'bob', role: 'editor', invitedBy: alice.githubId });
      // 招待された側はまだ一度もログインしていなくても、ログインすれば一覧に出る。
      expect((await h.call(bob, 'GET', '/projects')).body).toEqual([expect.objectContaining({ id: p, role: 'editor' })]);
    });

    it('存在しない login は 404、二重招待は 409、owner 役の招待と不正な login は 400', async () => {
      const h = await harness();
      const p = (await h.call(alice, 'POST', '/projects', { name: 'P' })).body.id;
      expect((await h.call(alice, 'POST', `/projects/${p}/members`, { login: 'nobody', role: 'viewer' })).status).toBe(404);
      expect((await h.call(alice, 'POST', `/projects/${p}/members`, { login: 'bob', role: 'viewer' })).status).toBe(201);
      expect((await h.call(alice, 'POST', `/projects/${p}/members`, { login: 'bob', role: 'editor' })).status).toBe(409);
      expect((await h.call(alice, 'POST', `/projects/${p}/members`, { login: 'carol', role: 'owner' })).status).toBe(400);
      expect((await h.call(alice, 'POST', `/projects/${p}/members`, { login: 'a/b', role: 'viewer' })).status).toBe(400);
    });

    it('メンバーの追加・変更・削除は owner だけ', async () => {
      const h = await harness();
      const { p } = await setupProject(h);
      expect((await h.call(bob, 'POST', `/projects/${p}/members`, { login: 'mallory', role: 'viewer' })).status).toBe(403);
      expect((await h.call(bob, 'PATCH', `/projects/${p}/members/${carol.githubId}`, { role: 'editor' })).status).toBe(403);
      expect((await h.call(bob, 'DELETE', `/projects/${p}/members/${carol.githubId}`)).status).toBe(403);
      const r = await h.call(alice, 'PATCH', `/projects/${p}/members/${carol.githubId}`, { role: 'editor' });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ githubId: carol.githubId, role: 'editor' });
      expect((await h.call(carol, 'GET', `/projects/${p}`)).body.role).toBe('editor');
    });

    it('owner の権限は変えられず、owner は脱退できない', async () => {
      const h = await harness();
      const { p } = await setupProject(h);
      expect((await h.call(alice, 'PATCH', `/projects/${p}/members/${alice.githubId}`, { role: 'viewer' })).status).toBe(400);
      expect((await h.call(alice, 'DELETE', `/projects/${p}/members/${alice.githubId}`)).status).toBe(400);
    });

    it('本人は脱退でき、脱退後は 404 になる', async () => {
      const h = await harness();
      const { p } = await setupProject(h);
      expect((await h.call(carol, 'DELETE', `/projects/${p}/members/${carol.githubId}`)).status).toBe(204);
      expect((await h.call(carol, 'GET', `/projects/${p}`)).status).toBe(404);
      expect((await h.call(carol, 'GET', '/projects')).body).toEqual([]);
    });
  });

  describe('基板', () => {
    it('editor は作成・改名でき、order は末尾に付く', async () => {
      const h = await harness();
      const { p } = await setupProject(h);
      const r = await h.call(bob, 'POST', `/projects/${p}/boards`, { name: '子基板', layers: layers2 });
      expect(r.status).toBe(201);
      expect(r.body).toMatchObject({ projectId: p, name: '子基板', order: 1, layers: layers2 });
      const u = await h.call(bob, 'PATCH', `/projects/${p}/boards/${r.body.id}`, { name: '子基板2', order: -1 });
      expect(u.body).toMatchObject({ name: '子基板2', order: -1 });
      const d = await h.call(alice, 'GET', `/projects/${p}`);
      expect(d.body.boards.map((b: { name: string }) => b.name)).toEqual(['子基板2', 'メイン']);
    });

    it('viewer は作れず、editor は削除できない', async () => {
      const h = await harness();
      const { p, b } = await setupProject(h);
      expect((await h.call(carol, 'POST', `/projects/${p}/boards`, { name: 'x', layers: layers2 })).status).toBe(403);
      expect((await h.call(bob, 'DELETE', `/projects/${p}/boards/${b}`)).status).toBe(403);
      expect((await h.call(alice, 'DELETE', `/projects/${p}/boards/${b}`)).status).toBe(204);
      expect((await h.call(alice, 'GET', `/projects/${p}/boards/${b}/entities`)).status).toBe(404);
    });

    it('layers の検証に通らないと 400', async () => {
      const h = await harness();
      const { p } = await setupProject(h);
      expect((await h.call(alice, 'POST', `/projects/${p}/boards`, { name: 'x', layers: [] })).status).toBe(400);
      expect((await h.call(alice, 'POST', `/projects/${p}/boards`, { name: 'x', layers: [layers2[0], layers2[0]] })).status).toBe(400);
    });

    it('他のプロジェクトの基板には届かない', async () => {
      const h = await harness();
      const one = await setupProject(h);
      const other = (await h.call(mallory, 'POST', '/projects', { name: 'M' })).body.id;
      expect((await h.call(mallory, 'GET', `/projects/${other}/boards/${one.b}/entities`)).status).toBe(404);
    });
  });

  describe('entity の同期', () => {
    it('変更ごとに rev が 1 つ進み、since より新しいものだけ返る', async () => {
      const h = await harness();
      const { base } = await setupProject(h);
      expect((await h.call(bob, 'GET', `${base}/entities`)).body).toEqual({ rev: 0, entities: [] });
      const r1 = await h.call(bob, 'POST', `${base}/changes`, {
        upserts: [
          { id: 'v1', kind: 'via', data: via(1, 1) },
          { id: 't1', kind: 'trace', data: trace() },
        ],
        deletes: [],
      });
      expect(r1.body).toEqual({ rev: 1 });
      const r2 = await h.call(alice, 'POST', `${base}/changes`, { upserts: [{ id: 'v2', kind: 'via', data: via(2, 2) }], deletes: [] });
      expect(r2.body).toEqual({ rev: 2 });

      const all = await h.call(carol, 'GET', `${base}/entities`);
      expect(all.body.rev).toBe(2);
      expect(all.body.entities.map((e: { id: string }) => e.id).sort()).toEqual(['t1', 'v1', 'v2']);
      expect(all.body.entities.find((e: { id: string }) => e.id === 'v1')).toMatchObject({
        kind: 'via',
        data: via(1, 1),
        rev: 1,
        deleted: false,
        updatedBy: bob.githubId,
      });

      const since1 = await h.call(carol, 'GET', `${base}/entities?since=1`);
      expect(since1.body).toMatchObject({ rev: 2, entities: [expect.objectContaining({ id: 'v2', rev: 2 })] });
      expect(since1.body.entities).toHaveLength(1);
    });

    it('削除は since 指定時だけ deleted として返り、全件取得には出ない', async () => {
      const h = await harness();
      const { base } = await setupProject(h);
      await h.call(bob, 'POST', `${base}/changes`, { upserts: [{ id: 'v1', kind: 'via', data: via(1, 1) }], deletes: [] });
      const r = await h.call(bob, 'POST', `${base}/changes`, { upserts: [], deletes: ['v1', 'never-existed'] });
      expect(r.body.rev).toBe(2);
      const since = await h.call(bob, 'GET', `${base}/entities?since=1`);
      expect(since.body.entities).toEqual([expect.objectContaining({ id: 'v1', kind: 'via', deleted: true, rev: 2 })]);
      expect((await h.call(bob, 'GET', `${base}/entities`)).body.entities).toEqual([]);
    });

    it('同じ entity は後から書いたほうが勝ち、削除後の upsert で復活する', async () => {
      const h = await harness();
      const { base } = await setupProject(h);
      await h.call(bob, 'POST', `${base}/changes`, { upserts: [{ id: 'v1', kind: 'via', data: via(1, 1) }], deletes: [] });
      await h.call(alice, 'POST', `${base}/changes`, { upserts: [{ id: 'v1', kind: 'via', data: via(9, 9) }], deletes: [] });
      await h.call(bob, 'POST', `${base}/changes`, { upserts: [], deletes: ['v1'] });
      await h.call(alice, 'POST', `${base}/changes`, { upserts: [{ id: 'v1', kind: 'via', data: via(5, 5) }], deletes: [] });
      const all = await h.call(bob, 'GET', `${base}/entities`);
      expect(all.body.entities).toEqual([expect.objectContaining({ id: 'v1', data: via(5, 5), rev: 4, deleted: false, updatedBy: alice.githubId })]);
    });

    it('99 件を超える変更は塊ごとに rev を振り、最後の rev を返す', async () => {
      const h = await harness();
      const { base } = await setupProject(h);
      const upserts = Array.from({ length: 250 }, (_, i) => ({ id: `v${i}`, kind: 'via', data: via(i, i) }));
      const r = await h.call(bob, 'POST', `${base}/changes`, { upserts, deletes: [] });
      expect(r.body.rev).toBe(3);
      const all = await h.call(bob, 'GET', `${base}/entities`);
      expect(all.body.rev).toBe(3);
      expect(all.body.entities).toHaveLength(250);
      expect((await h.call(bob, 'GET', `${base}/entities?since=2`)).body.entities).toHaveLength(250 - 2 * 99);
    });

    it('同時に書いても rev が重ならず、どちらの変更も残る', async () => {
      const h = await harness();
      const { base } = await setupProject(h);
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) => h.call(i % 2 ? alice : bob, 'POST', `${base}/changes`, { upserts: [{ id: `c${i}`, kind: 'via', data: via(i, 0) }], deletes: [] })),
      );
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      expect(results.map((r) => r.body.rev).sort()).toEqual([1, 2, 3, 4, 5]);
      expect((await h.call(bob, 'GET', `${base}/entities`)).body.entities).toHaveLength(5);
    });

    it('viewer は書けない', async () => {
      const h = await harness();
      const { base } = await setupProject(h);
      expect((await h.call(carol, 'POST', `${base}/changes`, { upserts: [{ id: 'v1', kind: 'via', data: via(1, 1) }], deletes: [] })).status).toBe(403);
    });

    it('形の崩れた変更は 400 で、何も書かれない', async () => {
      const h = await harness();
      const { base } = await setupProject(h);
      const bad = [
        { upserts: [{ id: 'bad id', kind: 'via', data: via(1, 1) }], deletes: [] },
        { upserts: [{ id: 'x', kind: 'resistor', data: {} }], deletes: [] },
        { upserts: [{ id: 'x', kind: 'trace', data: { pts: [[0, 0]] } }], deletes: [] },
        { upserts: [{ id: 'x', kind: 'via', data: { ...via(1, 1), note: 'あ'.repeat(20000) } }], deletes: [] },
        { upserts: [{ id: 'x', kind: 'via', data: via(1, 1) }], deletes: ['x'] },
        { upserts: [{ id: 'x', kind: 'via', data: via(1, 1) }, { id: 'x', kind: 'via', data: via(1, 1) }], deletes: [] },
        { upserts: Array.from({ length: 501 }, (_, i) => ({ id: `v${i}`, kind: 'via', data: via(i, i) })), deletes: [] },
        { upserts: 'nope', deletes: [] },
      ];
      for (const body of bad) expect((await h.call(bob, 'POST', `${base}/changes`, body)).status).toBe(400);
      expect((await h.call(bob, 'GET', `${base}/entities?since=-1`)).status).toBe(400);
      expect((await h.call(bob, 'GET', `${base}/entities`)).body).toEqual({ rev: 0, entities: [] });
    });
  });

  describe('写真', () => {
    it('editor は 15 分の書き込み用 URL、viewer は 1 時間の読み出し用 URL を得る', async () => {
      const h = await harness();
      const { p, b, base } = await setupProject(h);
      const up = await h.call(bob, 'POST', `${base}/photos/ph1/upload-url`, { contentType: 'image/jpeg' });
      expect(up.status).toBe(200);
      expect(up.body).toMatchObject({ blobKey: `${p}/${b}/ph1`, expiresAt: '2027-01-01T00:15:00.000Z' });
      expect(up.body.url).toContain(`${p}/${b}/ph1`);
      const rd = await h.call(carol, 'GET', `${base}/photos/ph1/url`);
      expect(rd.body).toMatchObject({ expiresAt: '2027-01-01T01:00:00.000Z' });
    });

    it('viewer は書き込み用 URL を得られず、画像以外の型と不正な photoId は 400', async () => {
      const h = await harness();
      const { base } = await setupProject(h);
      expect((await h.call(carol, 'POST', `${base}/photos/ph1/upload-url`, { contentType: 'image/png' })).status).toBe(403);
      expect((await h.call(bob, 'POST', `${base}/photos/ph1/upload-url`, { contentType: 'text/html' })).status).toBe(400);
      expect((await h.call(bob, 'POST', `${base}/photos/a.b/upload-url`, { contentType: 'image/png' })).status).toBe(400);
      expect((await h.call(mallory, 'GET', `${base}/photos/ph1/url`)).status).toBe(404);
    });
  });
}
