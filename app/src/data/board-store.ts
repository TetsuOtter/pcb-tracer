import type { AnyEntity, EntityDataMap, EntityKind } from '@pcb-tracer/shared';
import type { DataSource } from './source';
import { newId } from './ids';
import { LiveChannel, type Peer } from './live';

export interface Ent<K extends EntityKind = EntityKind> {
  id: string;
  kind: K;
  data: EntityDataMap[K];
}
export type AnyEnt = { [K in EntityKind]: Ent<K> }[EntityKind];

/** 1 回の操作でまとめて変わった entity（undo の単位）。null は「存在しない」。 */
type Patch = Map<string, AnyEnt | null>;

export type SyncState = 'idle' | 'saving' | 'error' | 'offline';

/**
 * 1 枚の基板の中身。画面はここを読み、変更は transact() で入れる。
 * 変更はすぐ画面に反映し、裏でまとめて保存する。他の端末・人の変更は、同時編集の知らせ（WebSocket）を受けたらすぐ、
 * それとは別に定期的にも取り込む（entity 単位の後勝ち）。
 */
export class BoardStore {
  private ents = new Map<string, AnyEnt>();
  private listeners = new Set<() => void>();
  private undoStack: Array<{ before: Patch; after: Patch }> = [];
  private redoStack: Array<{ before: Patch; after: Patch }> = [];
  /** まだ保存していない entity id。保存中の取り込みで自分の変更を上書きしないために使う。 */
  private dirty = new Set<string>();
  private inflight = new Set<string>();
  private rev = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  syncState: SyncState = 'idle';
  syncError = '';
  /** この画面（タブ）の id。自分の保存の知らせを見分ける。 */
  readonly clientId = newId('cl');
  /** 同じ基板を開いている端末（自分を含む）。知らせにつながっていなければ空。 */
  peers: Peer[] = [];
  liveConnected = false;
  private live: LiveChannel | null = null;
  private pulling: Promise<void> | null = null;
  private pullAgain = false;
  private lastPull = 0;
  readonly: boolean;
  version = 0;

  constructor(private src: DataSource, private projectId: string, private boardId: string, readonly = false) {
    this.readonly = readonly;
  }

  async load(): Promise<void> {
    const r = await this.src.entities(this.projectId, this.boardId);
    this.ents.clear();
    for (const e of r.entities) if (!e.deleted) this.ents.set(e.id, { id: e.id, kind: e.kind, data: e.data } as AnyEnt);
    this.rev = r.rev;
    this.emit();
  }

  /**
   * 他の端末の変更の取り込みを始める。知らせ（WebSocket）につながっている間は、定期の取り込みを 30 秒に 1 回に減らす。
   */
  startPolling(ms = 5000) {
    this.stopPolling();
    if (this.src.mode === 'local') return;
    this.live = new LiveChannel(this.projectId, this.boardId, this.clientId, {
      onRev: (rev, cid) => { if (cid !== this.clientId && rev > this.rev) void this.pull(); },
      onPresence: (peers) => { this.peers = peers; this.emit(); },
      onState: (c) => { this.liveConnected = c; if (c) void this.pull(); this.emit(); },
    });
    this.live.start();
    this.pollTimer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (this.liveConnected && Date.now() - this.lastPull < 30_000) return;
      void this.pull();
    }, ms);
  }
  stopPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.live?.stop();
    this.live = null;
  }

  /** 取り込み中にまた呼ばれたら、終わってからもう一度だけ取りに行く。 */
  pull(): Promise<void> {
    if (this.pulling) { this.pullAgain = true; return this.pulling; }
    this.pulling = this.pullOnce().finally(() => {
      this.pulling = null;
      if (this.pullAgain) { this.pullAgain = false; void this.pull(); }
    });
    return this.pulling;
  }

  private async pullOnce(): Promise<void> {
    this.lastPull = Date.now();
    try {
      const r = await this.src.entities(this.projectId, this.boardId, this.rev);
      let changed = false;
      for (const e of r.entities as AnyEntity[]) {
        if (this.dirty.has(e.id) || this.inflight.has(e.id)) continue;
        if (e.deleted) changed = this.ents.delete(e.id) || changed;
        else { this.ents.set(e.id, { id: e.id, kind: e.kind, data: e.data } as AnyEnt); changed = true; }
      }
      this.rev = Math.max(this.rev, r.rev);
      if (this.syncState === 'offline') this.setSync('idle');
      if (changed) this.emit();
    } catch {
      this.setSync('offline');
    }
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    this.version++;
    for (const l of this.listeners) l();
  }
  private setSync(s: SyncState, err = '') {
    this.syncState = s;
    this.syncError = err;
    this.emit();
  }

  get(id: string | null | undefined): AnyEnt | undefined;
  get<K extends EntityKind>(id: string | null | undefined, kind: K): Ent<K> | undefined;
  get(id: string | null | undefined, kind?: EntityKind): AnyEnt | undefined {
    if (!id) return undefined;
    const e = this.ents.get(id);
    if (!e || (kind && e.kind !== kind)) return undefined;
    return e;
  }
  all<K extends EntityKind>(kind: K): Ent<K>[] {
    const out: Ent<K>[] = [];
    for (const e of this.ents.values()) if (e.kind === kind) out.push(e as unknown as Ent<K>);
    return out;
  }
  values(): IterableIterator<AnyEnt> {
    return this.ents.values();
  }

  /**
   * 変更をまとめて入れる。fn の中で put/remove を呼ぶ。data は差し替え（中身を直接書き換えない）。
   * 戻り値は fn の戻り値。
   */
  transact<T>(fn: (w: Writer) => T): T {
    if (this.readonly) throw new Error('閲覧のみの権限です');
    const before: Patch = new Map(), after: Patch = new Map();
    const w: Writer = {
      put: (e) => {
        if (!before.has(e.id)) before.set(e.id, this.ents.get(e.id) ?? null);
        const copy = { id: e.id, kind: e.kind, data: structuredClone(e.data) } as AnyEnt;
        this.ents.set(e.id, copy);
        after.set(e.id, copy);
      },
      remove: (id) => {
        if (!this.ents.has(id)) return;
        if (!before.has(id)) before.set(id, this.ents.get(id)!);
        this.ents.delete(id);
        after.set(id, null);
      },
      get: (id) => this.ents.get(id),
    };
    const out = fn(w);
    if (after.size) {
      this.undoStack.push({ before, after });
      if (this.undoStack.length > 300) this.undoStack.shift();
      this.redoStack.length = 0;
      this.markDirty(after.keys());
      this.emit();
    }
    return out;
  }

  /** ドラッグ中の見た目だけを変える（保存も履歴もしない。確定は transact で入れ直す）。 */
  preview(e: AnyEnt) {
    this.ents.set(e.id, e);
  }

  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }
  undo() { this.step(this.undoStack, this.redoStack, 'before'); }
  redo() { this.step(this.redoStack, this.undoStack, 'after'); }
  private step(from: Array<{ before: Patch; after: Patch }>, to: typeof from, which: 'before' | 'after') {
    if (this.readonly) return;
    const s = from.pop();
    if (!s) return;
    for (const [id, e] of s[which]) {
      if (e) this.ents.set(id, structuredClone(e));
      else this.ents.delete(id);
    }
    to.push(s);
    this.markDirty(s[which].keys());
    this.emit();
  }

  private markDirty(ids: Iterable<string>) {
    for (const id of ids) this.dirty.add(id);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => void this.flush(), 400);
  }

  /** 未保存の変更を送る。失敗したら少し待って再送する。 */
  async flush(): Promise<void> {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (!this.dirty.size || this.inflight.size) return;
    const ids = [...this.dirty];
    this.dirty.clear();
    ids.forEach((id) => this.inflight.add(id));
    const upserts: AnyEnt[] = [], deletes: string[] = [];
    for (const id of ids) {
      const e = this.ents.get(id);
      if (e) upserts.push(e);
      else deletes.push(id);
    }
    this.setSync('saving');
    try {
      // 無料プランの Worker は 1 リクエスト 10 ms の CPU 制限があるので、小分けに送る。
      const max = 100;
      for (let i = 0; i < Math.max(upserts.length, deletes.length); i += max) {
        const r = await this.src.changes(this.projectId, this.boardId, {
          upserts: upserts.slice(i, i + max) as never,
          deletes: deletes.slice(i, i + max),
        }, { clientId: this.clientId });
        // 自分の書き込みより前の他人の変更を取りこぼさないよう、rev はここでは進めない（pull に任せる）。
        void r;
      }
      ids.forEach((id) => this.inflight.delete(id));
      this.setSync('idle');
      if (this.dirty.size) await this.flush();
    } catch (e) {
      ids.forEach((id) => { this.inflight.delete(id); this.dirty.add(id); });
      this.setSync('error', (e as Error).message);
      this.flushTimer = setTimeout(() => void this.flush(), 5000);
    }
  }

  hasUnsaved() { return this.dirty.size > 0 || this.inflight.size > 0; }
}

export interface Writer {
  put(e: AnyEnt): void;
  remove(id: string): void;
  get(id: string): AnyEnt | undefined;
}
