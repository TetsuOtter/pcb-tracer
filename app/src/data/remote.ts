import type {
  ApiTokenInfo, CliApproveRequest, CliRequestInfo, CreateTokenRequest, CreateTokenResponse, BoardMeta, ChangesRequest, EntitiesResponse, Layer, Member, PhotoUrlResponse, ProjectDetail, ProjectSummary, Role,
  UploadUrlResponse, UserInfo,
} from '@pcb-tracer/shared';
import type { DataSource } from './source';

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
  const res = await fetch('/api' + path, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extra },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  if (res.status === 204) return undefined as T;
  // API が無い環境（静的配信だけ）では index.html が返るので、JSON でなければ「サーバなし」とみなす。
  if (res.ok && !(res.headers.get('content-type') ?? '').includes('json')) throw new HttpError(404, 'API がありません');
  const text = await res.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* HTML のエラーページなど */ }
  if (!res.ok) throw new HttpError(res.status, (json as { error?: string })?.error || `${res.status} ${res.statusText}`);
  return json as T;
}

const p = (id: string) => `/projects/${encodeURIComponent(id)}`;
const b = (pid: string, bid: string) => `${p(pid)}/boards/${encodeURIComponent(bid)}`;

/** 読み出し用 SAS URL は 1 時間で切れるので、少し手前で取り直す。 */
const urlCache = new Map<string, { url: string; until: number }>();

/** AI・CLI 用の API トークン（サーバのときだけ）。 */
export const tokensApi = {
  list: () => call<ApiTokenInfo[]>('GET', '/tokens'),
  create: (req: CreateTokenRequest) => call<CreateTokenResponse>('POST', '/tokens', req),
  revoke: (id: string) => call<void>('DELETE', `/tokens/${encodeURIComponent(id)}`),
};

/** CLI のブラウザ承認ログイン。 */
export const cliLoginApi = {
  request: (code: string) => call<CliRequestInfo>('GET', `/cli/requests/${encodeURIComponent(code)}`),
  approve: (req: CliApproveRequest) => call<void>('POST', '/cli/approve', req),
  deny: (userCode: string) => call<void>('POST', '/cli/deny', { userCode }),
};

export class RemoteSource implements DataSource {
  readonly mode = 'remote' as const;
  me() { return call<UserInfo>('GET', '/me'); }
  listProjects() { return call<ProjectSummary[]>('GET', '/projects'); }
  createProject(name: string) { return call<ProjectDetail>('POST', '/projects', { name }); }
  getProject(id: string) { return call<ProjectDetail>('GET', p(id)); }
  async renameProject(id: string, name: string) { await call('PATCH', p(id), { name }); }
  async deleteProject(id: string) { await call('DELETE', p(id)); }
  invite(pid: string, login: string, role: Exclude<Role, 'owner'>) { return call<Member>('POST', `${p(pid)}/members`, { login, role }); }
  async updateMember(pid: string, gid: number, role: Exclude<Role, 'owner'>) { await call('PATCH', `${p(pid)}/members/${gid}`, { role }); }
  async removeMember(pid: string, gid: number) { await call('DELETE', `${p(pid)}/members/${gid}`); }
  createBoard(pid: string, name: string, layers: Layer[]) { return call<BoardMeta>('POST', `${p(pid)}/boards`, { name, layers }); }
  updateBoard(pid: string, bid: string, patch: { name?: string; layers?: Layer[]; order?: number }) {
    return call<BoardMeta>('PATCH', b(pid, bid), patch);
  }
  async deleteBoard(pid: string, bid: string) { await call('DELETE', b(pid, bid)); }
  entities(pid: string, bid: string, since?: number) {
    return call<EntitiesResponse>('GET', `${b(pid, bid)}/entities${since !== undefined ? `?since=${since}` : ''}`);
  }
  changes(pid: string, bid: string, req: ChangesRequest, opts?: { clientId?: string }) { return call<{ rev: number }>('POST', `${b(pid, bid)}/changes`, req, opts?.clientId ? { 'X-Client-Id': opts.clientId } : {}); }
  async uploadPhoto(pid: string, bid: string, photoId: string, blob: Blob) {
    const up = await call<UploadUrlResponse>('POST', `${b(pid, bid)}/photos/${encodeURIComponent(photoId)}/upload-url`, {
      contentType: blob.type || 'image/jpeg',
    });
    const res = await fetch(up.url, {
      method: 'PUT',
      headers: { 'Content-Type': blob.type || 'image/jpeg' },
      body: blob,
    });
    if (!res.ok) throw new HttpError(res.status, `写真のアップロードに失敗しました (${res.status})`);
    return up.blobKey;
  }
  async photoUrl(pid: string, bid: string, photoId: string) {
    const key = `${pid}/${bid}/${photoId}`;
    const c = urlCache.get(key);
    if (c && c.until > Date.now()) return c.url;
    const r = await call<PhotoUrlResponse>('GET', `${b(pid, bid)}/photos/${encodeURIComponent(photoId)}/url`);
    urlCache.set(key, { url: r.url, until: Math.min(Date.parse(r.expiresAt) - 5 * 60_000, Date.now() + 50 * 60_000) });
    return r.url;
  }
}
