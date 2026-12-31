import type { BoardMeta, Layer, Member, ProjectDetail, ProjectSummary, Role } from '@pcb-tracer/shared';
import { isValidId } from '@pcb-tracer/shared';
import type { Deps } from './deps';
import { forbidden, notFound } from './http';
import type { StoredRow } from './store/types';

/*
 * projects:      PK projectId / RK 'meta'            name, ownerId, createdAt, updatedAt
 *                PK projectId / RK 'm_{githubId}'    githubId, login, role, invitedBy, createdAt
 * userProjects:  PK githubId  / RK projectId         role, name（一覧用の逆引き）
 * boards:        PK projectId / RK boardId           name, layers(JSON), order, createdAt, updatedAt
 */

const RANK: Record<Role, number> = { viewer: 0, editor: 1, owner: 2 };
export const memberKey = (githubId: number) => `m_${githubId}`;

export function isRole(r: unknown): r is Role {
  return r === 'owner' || r === 'editor' || r === 'viewer';
}

/**
 * 呼び出し元の role を返す。メンバーでなければ（project の有無にかかわらず）404 にして、
 * 存在しない project と区別させない。
 */
export async function requireRole(deps: Deps, projectId: string, githubId: number, min: Role): Promise<Role> {
  if (!isValidId(projectId)) throw notFound('プロジェクトが見つかりません');
  const m = await deps.tables.table('projects').get(projectId, memberKey(githubId));
  if (!m || !isRole(m.role)) throw notFound('プロジェクトが見つかりません');
  if (RANK[m.role] < RANK[min]) throw forbidden(min === 'owner' ? 'オーナーだけが行えます' : '編集権限がありません');
  return m.role;
}

export function toMember(r: StoredRow, profile?: StoredRow | null): Member {
  return {
    githubId: Number(r.githubId),
    login: (profile?.login as string) || (r.login as string),
    role: r.role as Role,
    avatarUrl: (profile?.avatarUrl as string) || (r.avatarUrl as string) || undefined,
    invitedBy: typeof r.invitedBy === 'number' ? r.invitedBy : undefined,
    createdAt: r.createdAt as string,
  };
}

export function toBoard(projectId: string, r: StoredRow): BoardMeta {
  return {
    id: r.rowKey,
    projectId,
    name: r.name as string,
    layers: JSON.parse((r.layers as string) || '[]') as Layer[],
    order: Number(r.order ?? 0),
    createdAt: r.createdAt as string,
    updatedAt: r.updatedAt as string,
  };
}

export async function listBoards(deps: Deps, projectId: string): Promise<BoardMeta[]> {
  const rows = await deps.tables.table('boards').list(projectId);
  return rows.map((r) => toBoard(projectId, r)).sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt));
}

export async function getBoardRow(deps: Deps, projectId: string, boardId: string): Promise<StoredRow> {
  if (!isValidId(boardId)) throw notFound('基板が見つかりません');
  const r = await deps.tables.table('boards').get(projectId, boardId);
  if (!r) throw notFound('基板が見つかりません');
  return r;
}

export async function listMembers(deps: Deps, projectId: string): Promise<Member[]> {
  const rows = await deps.tables.table('projects').list(projectId, { rowKeyPrefix: 'm_' });
  // 改名後の login・アイコンを出すため、users の最新を引く（メンバーは多くて数十人）。
  const users = deps.tables.table('users');
  const profiles = await Promise.all(rows.map((r) => users.get(String(r.githubId), 'profile')));
  return rows.map((r, i) => toMember(r, profiles[i]));
}

export async function projectDetail(deps: Deps, projectId: string, role: Role): Promise<ProjectDetail> {
  const [meta, members, boards] = await Promise.all([
    deps.tables.table('projects').get(projectId, 'meta'),
    listMembers(deps, projectId),
    listBoards(deps, projectId),
  ]);
  if (!meta) throw notFound('プロジェクトが見つかりません');
  return {
    id: projectId,
    name: meta.name as string,
    ownerId: Number(meta.ownerId),
    role,
    members,
    boards,
    createdAt: meta.createdAt as string,
    updatedAt: meta.updatedAt as string,
  };
}

export async function listProjectsFor(deps: Deps, githubId: number): Promise<ProjectSummary[]> {
  const refs = await deps.tables.table('userProjects').list(String(githubId));
  const projects = deps.tables.table('projects');
  const metas = await Promise.all(refs.map((r) => projects.get(r.rowKey, 'meta')));
  const out: ProjectSummary[] = [];
  refs.forEach((r, i) => {
    const meta = metas[i];
    // 削除の途中で落ちた project の逆引きが残っていても一覧には出さない。
    if (!meta || !isRole(r.role)) return;
    out.push({ id: r.rowKey, name: meta.name as string, role: r.role, updatedAt: meta.updatedAt as string });
  });
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const TOUCH_INTERVAL_MS = 60 * 1000;

/**
 * project（と board）の updatedAt を進める。配線の編集のたびに書くと書き込みが倍になるので、
 * 前回から 1 分以上たったときだけ書く。一覧の並び順に使うだけなので、この粗さで足りる。
 */
export async function touch(deps: Deps, projectId: string, boardId?: string, force = false) {
  const now = deps.now();
  const iso = now.toISOString();
  const stale = (r: StoredRow | null) => force || !r || now.getTime() - Date.parse(String(r.updatedAt)) >= TOUCH_INTERVAL_MS;
  const projects = deps.tables.table('projects');
  const meta = await projects.get(projectId, 'meta');
  if (meta && stale(meta)) await projects.merge({ partitionKey: projectId, rowKey: 'meta', updatedAt: iso });
  if (boardId) {
    const boards = deps.tables.table('boards');
    const b = await boards.get(projectId, boardId);
    if (b && stale(b)) await boards.merge({ partitionKey: projectId, rowKey: boardId, updatedAt: iso });
  }
}
