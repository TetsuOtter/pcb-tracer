import type {
  AnyEntity, BoardMeta, ChangesRequest, EntitiesResponse, Layer, Member, ProjectDetail, ProjectSummary, Role, UserInfo,
} from '@pcb-tracer/shared';

/** 保存先の抽象。サーバ（Cloudflare Workers）とブラウザ内（IndexedDB）の 2 実装がある。 */
export interface DataSource {
  readonly mode: 'remote' | 'local';
  me(): Promise<UserInfo>;
  listProjects(): Promise<ProjectSummary[]>;
  createProject(name: string): Promise<ProjectDetail>;
  getProject(id: string): Promise<ProjectDetail>;
  renameProject(id: string, name: string): Promise<void>;
  deleteProject(id: string): Promise<void>;
  invite(projectId: string, login: string, role: Exclude<Role, 'owner'>): Promise<Member>;
  updateMember(projectId: string, githubId: number, role: Exclude<Role, 'owner'>): Promise<void>;
  removeMember(projectId: string, githubId: number): Promise<void>;
  createBoard(projectId: string, name: string, layers: Layer[]): Promise<BoardMeta>;
  updateBoard(projectId: string, boardId: string, patch: { name?: string; layers?: Layer[]; order?: number }): Promise<BoardMeta>;
  deleteBoard(projectId: string, boardId: string): Promise<void>;
  entities(projectId: string, boardId: string, since?: number): Promise<EntitiesResponse>;
  /** opts.clientId: 保存した画面の id。同時編集の知らせで、自分の保存を見分けるのに使う。 */
  changes(projectId: string, boardId: string, req: ChangesRequest, opts?: { clientId?: string }): Promise<{ rev: number }>;
  uploadPhoto(projectId: string, boardId: string, photoId: string, blob: Blob): Promise<string>;
  photoUrl(projectId: string, boardId: string, photoId: string, blobKey: string): Promise<string>;
}

export type { AnyEntity };
