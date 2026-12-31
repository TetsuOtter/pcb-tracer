import type { ApiTokenInfo, CreateTokenRequest, TokenRole, UserInfo } from '@pcb-tracer/shared';
import { LIMITS, TOKEN_PREFIX, isValidId } from '@pcb-tracer/shared';
import { randomToken, sha256Hex, type Deps } from './deps';
import { badRequest, HttpError, notFound } from './http';

/*
 * AI・CLI 用の API トークン。
 * sessions: PK sha256(token) / RK 'api'          githubId, tokenId, role, projects(JSON), expiresAt, lastUsedAt
 * users:    PK githubId      / RK 'tok_{id}'    name, role, projects(JSON), createdAt, expiresAt, hash
 *
 * 照合はセッションと同じ表で 1 回引くだけにし、一覧・取り消しは users 側の行から辿る。
 * トークンの文字列そのものは返した後どこにも残らない。
 */

export interface TokenScope {
  tokenId: string;
  role: TokenRole;
  projects: string[] | null;
}

const LAST_USED_INTERVAL_MS = 60 * 60 * 1000;
const rowKey = (id: string) => `tok_${id}`;

function parseProjects(v: unknown): string[] | null {
  if (typeof v !== 'string' || !v) return null;
  const a = JSON.parse(v) as unknown;
  return Array.isArray(a) ? a.filter(isValidId) : null;
}

export function validateCreateToken(body: Partial<CreateTokenRequest>): CreateTokenRequest {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > LIMITS.tokenName) throw badRequest(`名前は 1〜${LIMITS.tokenName} 文字です`);
  if (body.role !== 'viewer' && body.role !== 'editor') throw badRequest('role は viewer か editor です');
  let projects: string[] | null = null;
  if (body.projects !== null && body.projects !== undefined) {
    if (!Array.isArray(body.projects) || body.projects.length < 1 || body.projects.length > 100 || !body.projects.every(isValidId))
      throw badRequest('projects はプロジェクト id の配列（1 件以上）か null です');
    projects = [...new Set(body.projects)];
  }
  const days = body.days;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > LIMITS.maxTokenDays)
    throw badRequest(`有効な日数は 1〜${LIMITS.maxTokenDays} です`);
  return { name, role: body.role, projects, days };
}

export async function createToken(deps: Deps, githubId: number, req: CreateTokenRequest): Promise<{ token: string; info: ApiTokenInfo }> {
  const users = deps.tables.table('users');
  const existing = await users.list(String(githubId), { rowKeyPrefix: 'tok_' });
  const now = deps.now();
  const live = existing.filter((r) => String(r.expiresAt) > now.toISOString());
  if (live.length >= LIMITS.maxTokensPerUser) throw badRequest(`トークンは 1 人 ${LIMITS.maxTokensPerUser} 個までです。使っていないものを取り消してください`);
  const id = deps.newId();
  const token = TOKEN_PREFIX + randomToken();
  const hash = await sha256Hex(token);
  const expiresAt = new Date(now.getTime() + req.days * 24 * 60 * 60 * 1000).toISOString();
  const projects = req.projects ? JSON.stringify(req.projects) : '';
  await deps.tables.table('sessions').insert({ partitionKey: hash, rowKey: 'api', githubId, tokenId: id, role: req.role, projects, expiresAt, lastUsedAt: '' });
  await users.insert({ partitionKey: String(githubId), rowKey: rowKey(id), name: req.name, role: req.role, projects, createdAt: now.toISOString(), expiresAt, hash });
  return { token, info: { id, name: req.name, role: req.role, projects: req.projects, createdAt: now.toISOString(), expiresAt, lastUsedAt: null } };
}

export async function listTokens(deps: Deps, githubId: number): Promise<ApiTokenInfo[]> {
  const rows = await deps.tables.table('users').list(String(githubId), { rowKeyPrefix: 'tok_' });
  const sessions = deps.tables.table('sessions');
  const out: ApiTokenInfo[] = [];
  for (const r of rows) {
    const s = await sessions.get(String(r.hash), 'api');
    out.push({
      id: r.rowKey.slice(4),
      name: String(r.name),
      role: r.role as TokenRole,
      projects: parseProjects(r.projects),
      createdAt: String(r.createdAt),
      expiresAt: String(r.expiresAt),
      lastUsedAt: (s?.lastUsedAt as string) || null,
    });
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function revokeToken(deps: Deps, githubId: number, id: string) {
  if (!isValidId(id)) throw notFound('トークンが見つかりません');
  const users = deps.tables.table('users');
  const r = await users.get(String(githubId), rowKey(id));
  if (!r) throw notFound('トークンが見つかりません');
  await deps.tables.table('sessions').delete(String(r.hash), 'api');
  await users.delete(String(githubId), rowKey(id));
}

/** Authorization: Bearer pct_… を照合する。 */
export async function tokenUser(deps: Deps, token: string): Promise<{ user: UserInfo; scope: TokenScope }> {
  const bad = () => new HttpError(401, 'API トークンが無効です（取り消し・期限切れ・打ち間違い）');
  if (!token.startsWith(TOKEN_PREFIX) || token.length > 200) throw bad();
  const sessions = deps.tables.table('sessions');
  const hash = await sha256Hex(token);
  const s = await sessions.get(hash, 'api');
  if (!s || typeof s.githubId !== 'number') throw bad();
  const now = deps.now();
  if (String(s.expiresAt) <= now.toISOString()) throw new HttpError(401, 'API トークンの期限が切れました。作り直してください');
  const u = await deps.tables.table('users').get(String(s.githubId), 'profile');
  if (!u) throw bad();
  // 最後に使った日時は一覧で見せるだけなので、書き込みは 1 時間に 1 回に抑える。
  const last = Date.parse(String(s.lastUsedAt || '')) || 0;
  if (now.getTime() - last > LAST_USED_INTERVAL_MS) await sessions.merge({ partitionKey: hash, rowKey: 'api', lastUsedAt: now.toISOString() });
  return {
    user: { githubId: s.githubId, login: u.login as string, name: (u.name as string | undefined) || undefined, avatarUrl: (u.avatarUrl as string | undefined) || undefined },
    scope: { tokenId: String(s.tokenId), role: s.role === 'editor' ? 'editor' : 'viewer', projects: parseProjects(s.projects) },
  };
}

export function bearerToken(headers: Headers): string | null {
  const h = headers.get('authorization');
  if (!h) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  if (!m) throw new HttpError(401, 'Authorization は "Bearer <トークン>" の形です');
  return m[1];
}
