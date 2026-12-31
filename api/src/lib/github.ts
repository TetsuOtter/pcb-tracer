/** GitHub のアカウント名 → 数値 ID の解決。 */

export interface GithubUser {
  githubId: number;
  login: string;
  name?: string;
  avatarUrl?: string;
}

export interface GithubResolver {
  /** 存在しないアカウントは null。 */
  resolveLogin(login: string): Promise<GithubUser | null>;
}

/** GitHub のアカウント名の規則（英数とハイフン、先頭はハイフン不可、39 文字まで）。 */
export function isValidLogin(login: unknown): login is string {
  return typeof login === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login);
}

/** 開発用の偽 ID（login の FNV-1a 32bit）。同じ login なら常に同じ ID になる。 */
export function fakeGithubId(login: string): number {
  let h = 0x811c9dc5;
  for (const c of login.toLowerCase()) {
    h ^= c.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // 0 は「未設定」と紛れるので避ける。
  return h || 1;
}

export class FakeGithubResolver implements GithubResolver {
  async resolveLogin(login: string): Promise<GithubUser | null> {
    return { githubId: fakeGithubId(login), login };
  }
}

export class HttpGithubResolver implements GithubResolver {
  constructor(
    private token: string | undefined,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async resolveLogin(login: string): Promise<GithubUser | null> {
    const headers: Record<string, string> = {
      'User-Agent': 'pcb-tracer',
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await this.fetchImpl(`https://api.github.com/users/${encodeURIComponent(login)}`, { headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub API がエラーを返しました (${res.status})`);
    const u = (await res.json()) as { id: number; login: string; name?: string | null; avatar_url?: string; type?: string };
    if (typeof u.id !== 'number') throw new Error('GitHub API の応答に id がありません');
    return { githubId: u.id, login: u.login, name: u.name ?? undefined, avatarUrl: u.avatar_url };
  }
}
