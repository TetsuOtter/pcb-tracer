import type { InviteRequest, UpdateMemberRequest } from '@pcb-tracer/shared';
import { upsertUserProfile } from '../lib/auth';
import { isValidLogin } from '../lib/github';
import { badRequest, conflict, created, HttpError, jsonBody, noContent, notFound, ok } from '../lib/http';
import { memberKey, requireRole, toMember, touch } from '../lib/projects';
import type { RouteDef } from '../lib/router';
import { ConflictError } from '../lib/store/types';

function inviteRole(r: unknown): 'editor' | 'viewer' {
  if (r !== 'editor' && r !== 'viewer') throw badRequest('role は editor か viewer です');
  return r;
}

function parseGithubId(s: string): number {
  if (!/^[1-9][0-9]{0,15}$/.test(s)) throw notFound('メンバーが見つかりません');
  return Number(s);
}

export const members: RouteDef = {
  name: 'members',
  route: 'projects/{projectId}/members',
  noToken: ['POST'],
  handlers: {
    POST: async ({ req, deps, user }) => {
      const p = req.params.projectId;
      await requireRole(deps, p, user.githubId, 'owner');
      const body = jsonBody(req) as Partial<InviteRequest>;
      const login = typeof body.login === 'string' ? body.login.trim().replace(/^@/, '') : body.login;
      if (!isValidLogin(login)) throw badRequest('GitHub のアカウント名が不正です');
      const role = inviteRole(body.role);

      let gh;
      try {
        gh = await deps.github.resolveLogin(login);
      } catch (e) {
        throw new HttpError(503, `GitHub のアカウント情報を取得できません: ${(e as Error).message}`);
      }
      if (!gh) throw notFound(`GitHub アカウント ${login} が見つかりません`);

      const meta = await deps.tables.table('projects').get(p, 'meta');
      if (!meta) throw notFound('プロジェクトが見つかりません');
      await upsertUserProfile(deps, gh);
      const row = {
        partitionKey: p,
        rowKey: memberKey(gh.githubId),
        githubId: gh.githubId,
        login: gh.login,
        avatarUrl: gh.avatarUrl ?? '',
        role,
        invitedBy: user.githubId,
        createdAt: deps.now().toISOString(),
      };
      try {
        await deps.tables.table('projects').insert(row);
      } catch (e) {
        if (e instanceof ConflictError) throw conflict(`${gh.login} は既にメンバーです`);
        throw e;
      }
      await deps.tables.table('userProjects').replace({ partitionKey: String(gh.githubId), rowKey: p, role, name: meta.name as string });
      await touch(deps, p, undefined, true);
      return created(toMember({ ...row, etag: '' }));
    },
  },
};

export const member: RouteDef = {
  name: 'member',
  route: 'projects/{projectId}/members/{githubId}',
  noToken: ['PATCH', 'DELETE'],
  handlers: {
    PATCH: async ({ req, deps, user }) => {
      const p = req.params.projectId;
      await requireRole(deps, p, user.githubId, 'owner');
      const id = parseGithubId(req.params.githubId);
      const role = inviteRole((jsonBody(req) as Partial<UpdateMemberRequest>).role);
      const t = deps.tables.table('projects');
      const m = await t.get(p, memberKey(id));
      if (!m) throw notFound('メンバーが見つかりません');
      if (m.role === 'owner') throw badRequest('オーナーの権限は変更できません');
      await t.merge({ partitionKey: p, rowKey: memberKey(id), role });
      await deps.tables.table('userProjects').merge({ partitionKey: String(id), rowKey: p, role });
      const profile = await deps.tables.table('users').get(String(id), 'profile');
      return ok(toMember({ ...m, role }, profile));
    },
    DELETE: async ({ req, deps, user }) => {
      const p = req.params.projectId;
      const id = parseGithubId(req.params.githubId);
      // 本人の脱退は viewer でもできる。それ以外は owner だけ。
      await requireRole(deps, p, user.githubId, id === user.githubId ? 'viewer' : 'owner');
      const t = deps.tables.table('projects');
      const m = await t.get(p, memberKey(id));
      if (!m) throw notFound('メンバーが見つかりません');
      if (m.role === 'owner') throw badRequest('オーナーは脱退できません。プロジェクトを削除してください');
      await t.delete(p, memberKey(id));
      await deps.tables.table('userProjects').delete(String(id), p);
      await touch(deps, p, undefined, true);
      return noContent();
    },
  },
};
