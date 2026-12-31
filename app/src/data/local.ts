import type {
  AnyEntity, BoardMeta, ChangesRequest, EntitiesResponse, Layer, Member, ProjectDetail, ProjectSummary, UserInfo,
} from '@pcb-tracer/shared';
import type { DataSource } from './source';
import { newId } from './ids';

/**
 * ブラウザ内（IndexedDB）だけで動く保存先。ログインなし・共有なし。
 * サーバと同じ rev 方式にしておき、エディタ側は保存先の違いを意識しない。
 */
const DB_NAME = 'pcb-tracer-local';
const LOCAL_USER: UserInfo = { githubId: 0, login: 'local', name: 'このブラウザ' };

type Stores = 'projects' | 'boards' | 'entities' | 'blobs' | 'meta';

let dbp: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  if (!dbp)
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('projects', { keyPath: 'id' });
        d.createObjectStore('boards', { keyPath: 'id' }).createIndex('project', 'projectId');
        d.createObjectStore('entities', { keyPath: ['boardId', 'id'] }).createIndex('board', 'boardId');
        d.createObjectStore('blobs');
        d.createObjectStore('meta');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  return dbp;
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}

async function tx<T>(stores: Stores[], mode: IDBTransactionMode, fn: (t: IDBTransaction) => Promise<T>): Promise<T> {
  const t = (await db()).transaction(stores, mode);
  const done = new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); });
  const out = await fn(t);
  await done;
  return out;
}

interface StoredProject { id: string; name: string; createdAt: string; updatedAt: string }
interface StoredEntity { boardId: string; id: string; kind: string; data: unknown; rev: number; deleted: boolean; updatedAt: string }

const now = () => new Date().toISOString();

export class LocalSource implements DataSource {
  readonly mode = 'local' as const;
  async me() { return LOCAL_USER; }
  async listProjects(): Promise<ProjectSummary[]> {
    const all = await tx(['projects'], 'readonly', (t) => req(t.objectStore('projects').getAll() as IDBRequest<StoredProject[]>));
    return all.map((p) => ({ id: p.id, name: p.name, role: 'owner' as const, updatedAt: p.updatedAt })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async createProject(name: string) {
    const p: StoredProject = { id: newId('p'), name, createdAt: now(), updatedAt: now() };
    await tx(['projects'], 'readwrite', (t) => req(t.objectStore('projects').put(p)));
    return this.getProject(p.id);
  }
  async getProject(id: string): Promise<ProjectDetail> {
    return tx(['projects', 'boards'], 'readonly', async (t) => {
      const p = (await req(t.objectStore('projects').get(id))) as StoredProject | undefined;
      if (!p) throw new Error('プロジェクトが見つかりません');
      const boards = ((await req(t.objectStore('boards').index('project').getAll(id))) as BoardMeta[]).sort((a, b) => a.order - b.order);
      const members: Member[] = [{ githubId: 0, login: 'local', role: 'owner', createdAt: p.createdAt }];
      return { id: p.id, name: p.name, ownerId: 0, role: 'owner', members, boards, createdAt: p.createdAt, updatedAt: p.updatedAt };
    });
  }
  async renameProject(id: string, name: string) {
    await tx(['projects'], 'readwrite', async (t) => {
      const s = t.objectStore('projects');
      const p = (await req(s.get(id))) as StoredProject;
      await req(s.put({ ...p, name, updatedAt: now() }));
    });
  }
  async deleteProject(id: string) {
    const p = await this.getProject(id);
    for (const b of p.boards) await this.deleteBoard(id, b.id);
    await tx(['projects'], 'readwrite', (t) => req(t.objectStore('projects').delete(id)));
  }
  async invite(): Promise<Member> { throw new Error('ローカルモードでは招待できません（サーバに保存したプロジェクトで使えます）'); }
  async updateMember() { throw new Error('ローカルモードでは使えません'); }
  async removeMember() { throw new Error('ローカルモードでは使えません'); }
  async createBoard(projectId: string, name: string, layers: Layer[]) {
    const existing = (await this.getProject(projectId)).boards;
    const b: BoardMeta = { id: newId('b'), projectId, name, layers, order: existing.length, createdAt: now(), updatedAt: now() };
    await tx(['boards'], 'readwrite', (t) => req(t.objectStore('boards').put(b)));
    return b;
  }
  async updateBoard(_pid: string, boardId: string, patch: { name?: string; layers?: Layer[]; order?: number }) {
    return tx(['boards'], 'readwrite', async (t) => {
      const s = t.objectStore('boards');
      const b = { ...((await req(s.get(boardId))) as BoardMeta), ...patch, updatedAt: now() };
      await req(s.put(b));
      return b;
    });
  }
  async deleteBoard(_pid: string, boardId: string) {
    await tx(['boards', 'entities', 'blobs', 'meta'], 'readwrite', async (t) => {
      const ents = (await req(t.objectStore('entities').index('board').getAll(boardId))) as StoredEntity[];
      for (const e of ents) {
        if (e.kind === 'photo') await req(t.objectStore('blobs').delete((e.data as { blobKey: string }).blobKey));
        await req(t.objectStore('entities').delete([boardId, e.id]));
      }
      await req(t.objectStore('meta').delete('rev:' + boardId));
      await req(t.objectStore('boards').delete(boardId));
    });
  }
  async entities(_pid: string, boardId: string, since?: number): Promise<EntitiesResponse> {
    return tx(['entities', 'meta'], 'readonly', async (t) => {
      const rev = ((await req(t.objectStore('meta').get('rev:' + boardId))) as number | undefined) ?? 0;
      const all = (await req(t.objectStore('entities').index('board').getAll(boardId))) as StoredEntity[];
      const list = since === undefined ? all.filter((e) => !e.deleted) : all.filter((e) => e.rev > since);
      return {
        rev,
        entities: list.map((e) => ({ id: e.id, kind: e.kind, data: e.data, rev: e.rev, deleted: e.deleted, updatedBy: 0, updatedAt: e.updatedAt })) as AnyEntity[],
      };
    });
  }
  async changes(projectId: string, boardId: string, r: ChangesRequest) {
    const rev = await tx(['entities', 'meta'], 'readwrite', async (t) => {
      const meta = t.objectStore('meta'), ents = t.objectStore('entities');
      const rev = (((await req(meta.get('rev:' + boardId))) as number | undefined) ?? 0) + 1;
      for (const u of r.upserts) await req(ents.put({ boardId, id: u.id, kind: u.kind, data: u.data, rev, deleted: false, updatedAt: now() }));
      for (const id of r.deletes) {
        const old = (await req(ents.get([boardId, id]))) as StoredEntity | undefined;
        if (old) await req(ents.put({ ...old, rev, deleted: true, updatedAt: now() }));
      }
      await req(meta.put(rev, 'rev:' + boardId));
      return rev;
    });
    await tx(['projects'], 'readwrite', async (t) => {
      const s = t.objectStore('projects');
      const p = (await req(s.get(projectId))) as StoredProject | undefined;
      if (p) await req(s.put({ ...p, updatedAt: now() }));
    });
    return { rev };
  }
  async uploadPhoto(_pid: string, _bid: string, photoId: string, blob: Blob) {
    const key = 'photo:' + photoId;
    await tx(['blobs'], 'readwrite', (t) => req(t.objectStore('blobs').put(blob, key)));
    return key;
  }
  private urls = new Map<string, string>();
  async photoUrl(_pid: string, _bid: string, _photoId: string, blobKey: string) {
    const hit = this.urls.get(blobKey);
    if (hit) return hit;
    const blob = (await tx(['blobs'], 'readonly', (t) => req(t.objectStore('blobs').get(blobKey)))) as Blob | undefined;
    if (!blob) throw new Error('写真のデータがこのブラウザにありません');
    const url = URL.createObjectURL(blob);
    this.urls.set(blobKey, url);
    return url;
  }
}
