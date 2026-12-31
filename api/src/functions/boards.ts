import type { CreateBoardRequest, UpdateBoardRequest } from '@pcb-tracer/shared';
import { LIMITS, validateLayers } from '@pcb-tracer/shared';
import { badRequest, created, jsonBody, noContent, ok } from '../lib/http';
import { getBoardRow, requireRole, toBoard, touch } from '../lib/projects';
import type { RouteDef } from '../lib/router';
import type { Row } from '../lib/store/types';
import { deleteBoardData, validName } from './projects';

/** layer は id・name・side・color だけを保存する（余計なプロパティで Table の 64 KiB を食わないように）。 */
function cleanLayers(v: unknown) {
  const err = validateLayers(v);
  if (err) throw badRequest(err);
  return (v as Array<Record<string, unknown>>).map((l) => ({
    id: l.id as string,
    name: String(l.name).slice(0, 100),
    side: l.side as 'top' | 'bottom' | 'inner',
    color: typeof l.color === 'string' ? l.color.slice(0, 32) : '#888888',
  }));
}

export const boards: RouteDef = {
  name: 'boards',
  route: 'projects/{projectId}/boards',
  handlers: {
    POST: async ({ req, deps, user }) => {
      const p = req.params.projectId;
      await requireRole(deps, p, user.githubId, 'editor');
      const body = jsonBody(req) as Partial<CreateBoardRequest>;
      const name = validName(body.name, LIMITS.boardName, '基板名');
      const layers = cleanLayers(body.layers);
      const existing = await deps.tables.table('boards').list(p);
      const order = existing.reduce((m, r) => Math.max(m, Number(r.order ?? 0) + 1), 0);
      const id = deps.newId();
      const now = deps.now().toISOString();
      const row: Row = { partitionKey: p, rowKey: id, name, layers: JSON.stringify(layers), order, createdAt: now, updatedAt: now };
      await deps.tables.table('boards').insert(row);
      await touch(deps, p, undefined, true);
      return created(toBoard(p, { ...row, etag: '' }));
    },
  },
};

export const board: RouteDef = {
  name: 'board',
  route: 'projects/{projectId}/boards/{boardId}',
  noToken: ['DELETE'],
  handlers: {
    PATCH: async ({ req, deps, user }) => {
      const { projectId: p, boardId: b } = req.params;
      await requireRole(deps, p, user.githubId, 'editor');
      const cur = await getBoardRow(deps, p, b);
      const body = jsonBody(req) as UpdateBoardRequest;
      const patch: Row = { partitionKey: p, rowKey: b, updatedAt: deps.now().toISOString() };
      if (body.name !== undefined) patch.name = validName(body.name, LIMITS.boardName, '基板名');
      if (body.layers !== undefined) patch.layers = JSON.stringify(cleanLayers(body.layers));
      if (body.order !== undefined) {
        if (typeof body.order !== 'number' || !Number.isFinite(body.order)) throw badRequest('order は数値です');
        patch.order = body.order;
      }
      await deps.tables.table('boards').merge(patch);
      await touch(deps, p, undefined, true);
      return ok(toBoard(p, { ...cur, ...patch }));
    },
    DELETE: async ({ req, deps, user }) => {
      const { projectId: p, boardId: b } = req.params;
      await requireRole(deps, p, user.githubId, 'owner');
      await getBoardRow(deps, p, b);
      await deleteBoardData(deps, p, b);
      await touch(deps, p, undefined, true);
      return noContent();
    },
  },
};
