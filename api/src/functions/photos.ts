import type { PhotoUrlResponse, UploadUrlRequest, UploadUrlResponse } from '@pcb-tracer/shared';
import { isValidId } from '@pcb-tracer/shared';
import { badRequest, jsonBody, notFound, ok } from '../lib/http';
import { getBoardRow, requireRole } from '../lib/projects';
import type { RouteDef } from '../lib/router';
import { photoBlobKey } from '../lib/blobs';

/** 型と大きさは PUT のとき（lib/blobs.ts）にも検査する。ここで先に弾くのは、使えない URL を渡さないため。 */
const IMAGE_TYPES = /^image\/(jpeg|png|webp|gif|bmp|tiff|avif)$/;

export const uploadUrl: RouteDef = {
  name: 'photoUploadUrl',
  route: 'projects/{projectId}/boards/{boardId}/photos/{photoId}/upload-url',
  handlers: {
    POST: async ({ req, deps, user }) => {
      const { projectId: p, boardId: b, photoId } = req.params;
      await requireRole(deps, p, user.githubId, 'editor');
      await getBoardRow(deps, p, b);
      if (!isValidId(photoId)) throw badRequest('photoId が不正です');
      const { contentType } = jsonBody(req) as Partial<UploadUrlRequest>;
      if (typeof contentType !== 'string' || !IMAGE_TYPES.test(contentType)) throw badRequest('画像の Content-Type ではありません');
      const blobKey = photoBlobKey(p, b, photoId);
      const { url, expiresAt } = await deps.blobs.uploadUrl(blobKey, deps.now());
      return ok({ url, blobKey, expiresAt: expiresAt.toISOString() } satisfies UploadUrlResponse);
    },
  },
};

export const photoUrl: RouteDef = {
  name: 'photoUrl',
  route: 'projects/{projectId}/boards/{boardId}/photos/{photoId}/url',
  handlers: {
    GET: async ({ req, deps, user }) => {
      const { projectId: p, boardId: b, photoId } = req.params;
      await requireRole(deps, p, user.githubId, 'viewer');
      await getBoardRow(deps, p, b);
      if (!isValidId(photoId)) throw notFound('写真が見つかりません');
      const { url, expiresAt } = await deps.blobs.readUrl(photoBlobKey(p, b, photoId), deps.now());
      return ok({ url, expiresAt: expiresAt.toISOString() } satisfies PhotoUrlResponse);
    },
  },
};
