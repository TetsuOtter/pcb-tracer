import { createSession, SESSION_COOKIE, upsertUserProfile } from '../src/lib/auth';
import type { PhotoBlobs } from '../src/lib/blobs';
import type { Deps } from '../src/lib/deps';
import type { GithubResolver, GithubUser } from '../src/lib/github';
import type { ApiResponse } from '../src/lib/http';
import { dispatch, matchRoute } from '../src/lib/router';
import { MemoryTableStore } from '../src/lib/store/memory';
import type { TableStore } from '../src/lib/store/types';
import { routes } from '../src/routes';

export interface TestUser {
  login: string;
  githubId: number;
}

export const alice: TestUser = { login: 'alice', githubId: 1001 };
export const bob: TestUser = { login: 'bob', githubId: 1002 };
export const carol: TestUser = { login: 'carol', githubId: 1003 };
export const mallory: TestUser = { login: 'mallory', githubId: 1666 };

export const ORIGIN = 'https://pcb.example';

export class FakeGithub implements GithubResolver {
  calls: string[] = [];
  users = new Map<string, GithubUser>();
  constructor(list: TestUser[]) {
    for (const u of list) this.users.set(u.login.toLowerCase(), { githubId: u.githubId, login: u.login, avatarUrl: `https://avatars.example/${u.githubId}` });
  }
  async resolveLogin(login: string) {
    this.calls.push(login);
    return this.users.get(login.toLowerCase()) ?? null;
  }
}

export class FakeBlobs implements PhotoBlobs {
  deleted: string[] = [];
  async uploadUrl(key: string, now: Date) {
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000);
    return { url: `/api/blob/${key}?op=put`, expiresAt };
  }
  async readUrl(key: string, now: Date) {
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
    return { url: `/api/blob/${key}?op=get`, expiresAt };
  }
  async deletePrefix(prefix: string) {
    this.deleted.push(prefix);
    return 0;
  }
}

export interface CallOptions {
  /** 既定では状態を変える要求に Sec-Fetch-Site: same-origin を付ける（ブラウザの同一オリジンの fetch と同じ）。 */
  headers?: Record<string, string>;
}

export function createHarness(tables: TableStore = new MemoryTableStore()) {
  const github = new FakeGithub([alice, bob, carol, mallory]);
  const blobs = new FakeBlobs();
  let t = Date.parse('2027-01-01T00:00:00Z');
  let seq = 0;
  const deps: Deps = {
    tables,
    github,
    blobs,
    now: () => new Date(t),
    newId: () => `id${++seq}${Math.random().toString(36).slice(2, 8)}`,
  };
  const tokens = new Map<number, string>();

  /** GitHub でログインし直したのと同じこと（プロフィールを上書きし、新しいセッションを作る）。 */
  async function login(u: TestUser) {
    await upsertUserProfile(deps, { githubId: u.githubId, login: u.login });
    const token = await createSession(deps, u.githubId);
    tokens.set(u.githubId, token);
    return token;
  }

  async function call(user: TestUser | null, method: string, path: string, body?: unknown, opts: CallOptions = {}): Promise<ApiResponse & { body: any }> {
    const [p, qs] = path.split('?');
    const m = matchRoute(routes, p);
    if (!m) throw new Error(`no route for ${path}`);
    const headers = new Headers();
    if (method !== 'GET') headers.set('sec-fetch-site', 'same-origin');
    if (user) headers.set('cookie', `${SESSION_COOKIE}=${tokens.get(user.githubId) ?? (await login(user))}`);
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      if (v === '') headers.delete(k);
      else headers.set(k, v);
    }
    const url = new URL(`/api${path}`, ORIGIN);
    const res = await dispatch(m.route, { method, url, params: m.params, query: new URLSearchParams(qs ?? ''), headers, body }, deps, () => {});
    return res as ApiResponse & { body: any };
  }

  return { deps, github, blobs, call, login, advance: (ms: number) => (t += ms) };
}

export type Harness = ReturnType<typeof createHarness>;

export const layers2 = [
  { id: 'L1', name: '表', side: 'top', color: '#f00' },
  { id: 'L2', name: '裏', side: 'bottom', color: '#00f' },
];

export async function setupProject(h: Harness) {
  const p = (await h.call(alice, 'POST', '/projects', { name: 'テスト基板' })).body;
  const b = (await h.call(alice, 'POST', `/projects/${p.id}/boards`, { name: 'メイン', layers: layers2 })).body;
  await h.call(alice, 'POST', `/projects/${p.id}/members`, { login: 'bob', role: 'editor' });
  await h.call(alice, 'POST', `/projects/${p.id}/members`, { login: 'carol', role: 'viewer' });
  return { p: p.id as string, b: b.id as string, base: `/projects/${p.id}/boards/${b.id}` };
}

export const via = (x: number, y: number) => ({ x, y, r: null, fromLayer: null, toLayer: null, net: null, tag: null, label: '', note: '' });
export const trace = () => ({ layer: 'L1', pts: [[0, 0], [1, 1]], net: null, note: '' });
