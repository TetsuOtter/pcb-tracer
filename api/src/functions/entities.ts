import type { ChangesResponse, EntitiesResponse } from '@pcb-tracer/shared';
import { applyChanges, readEntities, validateChanges } from '../lib/entities';
import { badRequest, jsonBody, ok } from '../lib/http';
import { getBoardRow, requireRole, touch } from '../lib/projects';
import type { RouteDef } from '../lib/router';

export const entities: RouteDef = {
  name: 'entities',
  route: 'projects/{projectId}/boards/{boardId}/entities',
  handlers: {
    GET: async ({ req, deps, user }) => {
      const { projectId: p, boardId: b } = req.params;
      await requireRole(deps, p, user.githubId, 'viewer');
      await getBoardRow(deps, p, b);
      const s = req.query.get('since');
      let since: number | undefined;
      if (s !== null && s !== '') {
        if (!/^\d{1,15}$/.test(s)) throw badRequest('since は 0 以上の整数です');
        since = Number(s);
      }
      return ok((await readEntities(deps, b, since)) satisfies EntitiesResponse);
    },
  },
};

export const changes: RouteDef = {
  name: 'changes',
  route: 'projects/{projectId}/boards/{boardId}/changes',
  handlers: {
    POST: async ({ req, deps, user }) => {
      const { projectId: p, boardId: b } = req.params;
      await requireRole(deps, p, user.githubId, 'editor');
      await getBoardRow(deps, p, b);
      const body = validateChanges(jsonBody(req));
      const rev = await applyChanges(deps, b, user.githubId, body);
      await touch(deps, p, b);
      // 開いている端末に知らせる。届かなくても保存は済んでいる（端末は定期的にも取りに来る）。
      const cid = req.headers.get('x-client-id') ?? '';
      try { await deps.live?.notify(p, b, rev, cid); } catch (e) { console.warn('同時編集の知らせを送れませんでした', e); }
      return ok({ rev } satisfies ChangesResponse);
    },
  },
};
