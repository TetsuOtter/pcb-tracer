import type { UserInfo } from '@pcb-tracer/shared';
import { sha256Hex, randomToken, type Deps } from './deps';
import { HttpError, parseCookies } from './http';

/*
 * sessions: PK sha256(token) / RK 's'         githubId, createdAt, expiresAt
 * users:    PK githubId      / RK 'profile'   githubId, login, name, avatarUrl, updatedAt
 *
 * cookie に入れるのは乱数のトークンだけで、D1 にはそのハッシュを置く。D1 の中身が漏れても
 * そこからセッションを乗っ取れない。
 */

export const SESSION_COOKIE = 'pt_session';
export const SESSION_TTL_S = 30 * 24 * 60 * 60;

export async function createSession(deps: Deps, githubId: number): Promise<string> {
  const token = randomToken();
  const now = deps.now();
  await deps.tables.table('sessions').replace({
    partitionKey: await sha256Hex(token),
    rowKey: 's',
    githubId,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SESSION_TTL_S * 1000).toISOString(),
  });
  return token;
}

export async function deleteSession(deps: Deps, headers: Headers) {
  const token = parseCookies(headers.get('cookie'))[SESSION_COOKIE];
  if (token) await deps.tables.table('sessions').delete(await sha256Hex(token), 's');
}

/** cookie のセッションから利用者を引く。無い・期限切れは 401。 */
export async function currentUser(deps: Deps, headers: Headers): Promise<UserInfo> {
  const token = parseCookies(headers.get('cookie'))[SESSION_COOKIE];
  if (!token) throw new HttpError(401, 'ログインしていません');
  const sessions = deps.tables.table('sessions');
  const key = await sha256Hex(token);
  const s = await sessions.get(key, 's');
  if (!s || typeof s.githubId !== 'number') throw new HttpError(401, 'ログインしていません');
  if (String(s.expiresAt) <= deps.now().toISOString()) {
    await sessions.delete(key, 's');
    throw new HttpError(401, 'セッションの期限が切れました。もう一度ログインしてください');
  }
  const u = await deps.tables.table('users').get(String(s.githubId), 'profile');
  if (!u) throw new HttpError(401, 'ログインしていません');
  return {
    githubId: s.githubId,
    login: u.login as string,
    name: (u.name as string | undefined) || undefined,
    avatarUrl: (u.avatarUrl as string | undefined) || undefined,
  };
}

/** ログインのたび・招待のたびに、GitHub の最新の login・名前・アイコンで上書きする（改名に追従する）。 */
export async function upsertUserProfile(deps: Deps, user: UserInfo) {
  await deps.tables.table('users').merge({
    partitionKey: String(user.githubId),
    rowKey: 'profile',
    githubId: user.githubId,
    login: user.login,
    name: user.name ?? '',
    avatarUrl: user.avatarUrl ?? '',
    updatedAt: deps.now().toISOString(),
  });
}
