/**
 * HTTP API の契約。パスはすべて /api 以下。認証は GitHub OAuth（セッションは HttpOnly の Cookie）。未ログインは 401。
 * 失敗時は { error: string } と 4xx/5xx。
 */
import type { AnyEntity, BoardMeta, Layer, Member, ProjectDetail, ProjectSummary, Role, UserInfo } from './model';

export interface ApiError {
  error: string;
}

/** GET /api/me */
export type MeResponse = UserInfo;
/** GET /api/projects */
export type ListProjectsResponse = ProjectSummary[];
/** POST /api/projects */
export interface CreateProjectRequest {
  name: string;
}
/** GET /api/projects/{p}、POST /api/projects の応答 */
export type ProjectResponse = ProjectDetail;
/** PATCH /api/projects/{p}（owner/editor） */
export interface UpdateProjectRequest {
  name: string;
}
/** DELETE /api/projects/{p}（owner のみ）→ 204 */

/** POST /api/projects/{p}/members（owner のみ）。login は GitHub のアカウント名。サーバが数値 ID に解決する。 */
export interface InviteRequest {
  login: string;
  role: Exclude<Role, 'owner'>;
}
export type InviteResponse = Member;
/** PATCH /api/projects/{p}/members/{githubId}（owner のみ） */
export interface UpdateMemberRequest {
  role: Exclude<Role, 'owner'>;
}
/** DELETE /api/projects/{p}/members/{githubId}（owner、または本人の脱退）→ 204 */

/** POST /api/projects/{p}/boards（owner/editor） */
export interface CreateBoardRequest {
  name: string;
  layers: Layer[];
}
export type BoardResponse = BoardMeta;
/** PATCH /api/projects/{p}/boards/{b}（owner/editor） */
export interface UpdateBoardRequest {
  name?: string;
  layers?: Layer[];
  order?: number;
}
/** DELETE /api/projects/{p}/boards/{b}（owner）→ 204。写真の Blob も消す。 */

/** GET /api/projects/{p}/boards/{b}/entities?since={rev}（since 省略で全件、削除済みは since 指定時のみ返す） */
export interface EntitiesResponse {
  rev: number;
  entities: AnyEntity[];
}

/** POST /api/projects/{p}/boards/{b}/changes（owner/editor）。entity 単位の後勝ち。 */
export interface ChangesRequest {
  upserts: Array<Pick<AnyEntity, 'id' | 'kind' | 'data'>>;
  deletes: string[];
}
export interface ChangesResponse {
  rev: number;
}

/** POST /api/projects/{p}/boards/{b}/photos/{photoId}/upload-url（owner/editor）→ PUT 先の SAS URL（15 分） */
export interface UploadUrlRequest {
  contentType: string;
}
export interface UploadUrlResponse {
  url: string;
  blobKey: string;
  expiresAt: string;
}
/** GET /api/projects/{p}/boards/{b}/photos/{photoId}/url → 読み出し用 SAS URL（1 時間） */
export interface PhotoUrlResponse {
  url: string;
  expiresAt: string;
}

export const LIMITS = {
  projectName: 100,
  boardName: 100,
  maxLayers: 32,
  maxUpsertsPerRequest: 500,
  maxEntityJsonBytes: 30000,
  maxPhotoBytes: 50 * 1024 * 1024,
} as const;
