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

/* ---------- AI・CLI 用の API トークン ---------- */

/**
 * トークンでできること。
 * - role: そのトークンで使える最大の権限（実際はプロジェクトでの自分の権限と小さい方）
 * - projects: 使えるプロジェクトの id（null = 自分の全プロジェクト）
 * トークンではトークン自体・メンバーの管理と、プロジェクト・基板の削除はできない。
 */
export type TokenRole = 'viewer' | 'editor';
export interface ApiTokenInfo {
  id: string;
  name: string;
  role: TokenRole;
  projects: string[] | null;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
}
/** POST /api/tokens（cookie のログインからだけ） */
export interface CreateTokenRequest {
  name: string;
  role: TokenRole;
  projects: string[] | null;
  /** 有効な日数（1〜365）。 */
  days: number;
}
/** token はこのときだけ返す（サーバにはハッシュしか残らない）。 */
export interface CreateTokenResponse extends ApiTokenInfo {
  token: string;
}
export const TOKEN_PREFIX = 'pct_';

/*
 * ブラウザで承認する CLI のログイン（デバイスコード方式）。
 * 1. CLI が POST /api/cli/start → deviceCode（CLI だけが持つ秘密）と userCode（人が見比べる短い符号）
 * 2. 人がブラウザで #/ai/approve?code=userCode を開き、内容を確かめて承認（cookie のログインで）
 * 3. CLI が POST /api/cli/poll で待ち、承認されたらそのときトークンを受け取る（サーバに平文を残さない）
 */
export interface CliStartRequest { name: string }
export interface CliStartResponse { deviceCode: string; userCode: string; verifyUrl: string; interval: number; expiresAt: string }
export interface CliRequestInfo { userCode: string; name: string; expiresAt: string }
export interface CliApproveRequest { userCode: string; role: TokenRole; projects: string[] | null; days: number }
export type CliPollResponse = { status: 'pending' } | { status: 'denied' } | ({ status: 'ok' } & CreateTokenResponse);

export const LIMITS = {
  projectName: 100,
  boardName: 100,
  maxLayers: 32,
  maxUpsertsPerRequest: 500,
  maxEntityJsonBytes: 30000,
  maxPhotoBytes: 50 * 1024 * 1024,
  tokenName: 60,
  maxTokensPerUser: 20,
  maxTokenDays: 365,
  noteText: 4000,
} as const;
