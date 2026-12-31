import type { CreateProjectRequest, MeResponse, UpdateProjectRequest } from '@pcb-tracer/shared';
import { LIMITS } from '@pcb-tracer/shared';
import { badRequest, created, jsonBody, noContent, ok } from '../lib/http';
import { listProjectsFor, memberKey, projectDetail, requireRole } from '../lib/projects';
import { purgeEntities } from '../lib/entities';
import { MAX_TX_OPS } from '../lib/store/types';
import type { Deps } from '../lib/deps';
import type { RouteDef } from '../lib/router';

export function validName(v: unknown, max: number, what: string): string {
  if (typeof v !== 'string') throw badRequest(`${what}がありません`);
  const s = v.trim();
  if (!s || s.length > max) throw badRequest(`${what}は 1〜${max} 文字です`);
  return s;
}

export const me: RouteDef = {
  name: 'me',
  route: 'me',
  handlers: {
    GET: async ({ user }) => ok(user satisfies MeResponse),
  },
};

export const projects: RouteDef = {
  name: 'projects',
  route: 'projects',
  handlers: {
    GET: async ({ deps, user, scope }) => {
      const list = await listProjectsFor(deps, user.githubId);
      return ok(scope?.projects ? list.filter((x) => scope.projects!.includes(x.id)) : list);
    },
    POST: async ({ req, deps, user }) => {
      const body = jsonBody(req) as Partial<CreateProjectRequest>;
      const name = validName(body.name, LIMITS.projectName, 'プロジェクト名');
      const id = deps.newId();
      const now = deps.now().toISOString();
      await deps.tables.table('projects').transact(id, [
        { op: 'insert', row: { partitionKey: id, rowKey: 'meta', name, ownerId: user.githubId, createdAt: now, updatedAt: now } },
        {
          op: 'insert',
          row: { partitionKey: id, rowKey: memberKey(user.githubId), githubId: user.githubId, login: user.login, avatarUrl: user.avatarUrl ?? '', role: 'owner', createdAt: now },
        },
      ]);
      await deps.tables.table('userProjects').replace({ partitionKey: String(user.githubId), rowKey: id, role: 'owner', name });
      return created(await projectDetail(deps, id, 'owner'));
    },
  },
};

export const project: RouteDef = {
  name: 'project',
  route: 'projects/{projectId}',
  noToken: ['DELETE'],
  handlers: {
    GET: async ({ req, deps, user }) => {
      const role = await requireRole(deps, req.params.projectId, user.githubId, 'viewer');
      return ok(await projectDetail(deps, req.params.projectId, role));
    },
    PATCH: async ({ req, deps, user }) => {
      const p = req.params.projectId;
      const role = await requireRole(deps, p, user.githubId, 'editor');
      const body = jsonBody(req) as Partial<UpdateProjectRequest>;
      const name = validName(body.name, LIMITS.projectName, 'プロジェクト名');
      await deps.tables.table('projects').merge({ partitionKey: p, rowKey: 'meta', name, updatedAt: deps.now().toISOString() });
      // 逆引きの name は一覧で使わない（meta を引く）が、手で Table を見たときに分かるよう揃えておく。
      const members = await deps.tables.table('projects').list(p, { rowKeyPrefix: 'm_' });
      await Promise.all(members.map((m) => deps.tables.table('userProjects').merge({ partitionKey: String(m.githubId), rowKey: p, name })));
      return ok(await projectDetail(deps, p, role));
    },
    DELETE: async ({ req, deps, user }) => {
      const p = req.params.projectId;
      await requireRole(deps, p, user.githubId, 'owner');
      await deleteProject(deps, p, user.githubId);
      return noContent();
    },
  },
};

export async function deleteBoardData(deps: Deps, projectId: string, boardId: string) {
  await deps.blobs.deletePrefix(`${projectId}/${boardId}/`);
  await purgeEntities(deps, boardId);
  await deps.tables.table('boards').delete(projectId, boardId);
}

/**
 * 中身から消し、呼び出した owner のメンバー行を最後に消す。途中で落ちても、owner の行が残っていれば
 * もう一度 DELETE できる（meta が先に消えても requireRole はメンバー行だけを見る）。
 */
async function deleteProject(deps: Deps, projectId: string, ownerId: number) {
  const boards = await deps.tables.table('boards').list(projectId);
  for (const b of boards) await deleteBoardData(deps, projectId, b.rowKey);
  await deps.blobs.deletePrefix(`${projectId}/`);
  const t = deps.tables.table('projects');
  const rows = await t.list(projectId);
  const last = memberKey(ownerId);
  await Promise.all(
    rows.filter((r) => r.rowKey.startsWith('m_') && r.rowKey !== last).map((r) => deps.tables.table('userProjects').delete(String(r.githubId), projectId)),
  );
  const first = rows.filter((r) => r.rowKey !== last);
  for (let i = 0; i < first.length; i += MAX_TX_OPS)
    await t.transact(projectId, first.slice(i, i + MAX_TX_OPS).map((r) => ({ op: 'delete', rowKey: r.rowKey })));
  await t.delete(projectId, last);
  await deps.tables.table('userProjects').delete(String(ownerId), projectId);
}
