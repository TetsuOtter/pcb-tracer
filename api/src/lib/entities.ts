import type { AnyEntity, ChangesRequest, EntityKind } from '@pcb-tracer/shared';
import { isEntityKind, isValidId, LIMITS, validateEntityData } from '@pcb-tracer/shared';
import type { Deps } from './deps';
import { badRequest, HttpError } from './http';
import { ConflictError, MAX_TX_OPS, type Row, type StoredRow, type TxOp } from './store/types';

/*
 * entities: PK boardId / RK entityId   kind, data(JSON 文字列), rev, deleted, updatedBy, updatedAt
 *           PK boardId / RK '~meta'    rev（基板ごとの版数。'~' は英数より後ろに並ぶので一覧の末尾に来る）
 */
export const META_RK = '~meta';

/** meta を含めて 1 transaction は 100 操作まで。 */
const ENTITY_OPS_PER_TX = MAX_TX_OPS - 1;
/** 1 つの batch に載せる data の合計の目安。D1 の 1 クエリの上限に近づけないよう 2 MiB で区切る。 */
const TX_BYTES = 2 * 1024 * 1024;
const MAX_RETRIES = 8;

export function toEntity(r: StoredRow): AnyEntity | null {
  // 一度も作られずに削除だけ届いた id は kind を持たない（merge で墓標だけ作るため）。誰も持っていないので返さない。
  if (!isEntityKind(r.kind)) return null;
  return {
    id: r.rowKey,
    kind: r.kind,
    data: JSON.parse((r.data as string) || '{}'),
    rev: Number(r.rev),
    deleted: r.deleted === true,
    updatedBy: typeof r.updatedBy === 'number' ? r.updatedBy : null,
    updatedAt: r.updatedAt as string,
  } as AnyEntity;
}

export async function readEntities(deps: Deps, boardId: string, since: number | undefined) {
  const t = deps.tables.table('entities');
  // meta を先に読む。後に読むと、一覧を読んだ後の書き込みの rev を返してしまい、次の since で取りこぼす。
  // 先に読めば、一覧に rev より新しい行が混ざるだけで、次の since で同じ行をもう一度受け取る（後勝ちなので無害）。
  const meta = await t.get(boardId, META_RK);
  const rev = Number(meta?.rev ?? 0);
  const rows = since === undefined ? await t.list(boardId) : await t.list(boardId, { revGreaterThan: since });
  const entities: AnyEntity[] = [];
  for (const r of rows) {
    if (r.rowKey === META_RK) continue;
    const e = toEntity(r);
    if (!e) continue;
    if (since === undefined && e.deleted) continue;
    entities.push(e);
  }
  return { rev, entities };
}

interface PendingOp {
  bytes: number;
  build(rev: number): TxOp;
}

export function validateChanges(body: Record<string, unknown>): ChangesRequest {
  const upserts = body.upserts ?? [];
  const deletes = body.deletes ?? [];
  if (!Array.isArray(upserts) || !Array.isArray(deletes)) throw badRequest('upserts と deletes は配列です');
  if (upserts.length + deletes.length > LIMITS.maxUpsertsPerRequest)
    throw badRequest(`1 回の変更は ${LIMITS.maxUpsertsPerRequest} 件までです`);
  const seen = new Set<string>();
  for (const u of upserts as Array<Record<string, unknown>>) {
    if (!u || typeof u !== 'object') throw badRequest('upserts の要素がオブジェクトではありません');
    if (!isValidId(u.id)) throw badRequest(`entity の id が不正です: ${String(u.id)}`);
    if (!isEntityKind(u.kind)) throw badRequest(`entity の kind が不正です: ${String(u.kind)}`);
    const err = validateEntityData(u.kind, u.data);
    if (err) throw badRequest(`${u.id}: ${err}`);
    if (seen.has(u.id)) throw badRequest(`同じ id が重複しています: ${u.id}`);
    seen.add(u.id);
  }
  for (const id of deletes) {
    if (!isValidId(id)) throw badRequest(`削除する id が不正です: ${String(id)}`);
    // 同じ行を 1 transaction で 2 回は触れないので、upsert と delete の両方に出る id も拒む。
    if (seen.has(id)) throw badRequest(`同じ id が重複しています: ${id}`);
    seen.add(id);
  }
  return { upserts: upserts as ChangesRequest['upserts'], deletes: deletes as string[] };
}

/**
 * 変更を書き込み、新しい rev を返す。
 *
 * 1 transaction（meta を含めて 100 操作・4 MiB）に収まらないときは、塊ごとに別の rev を振って順に書く。
 * 1 つの rev にまとめるには 2 段階コミット相当が要り、途中で落ちたときの後始末が複雑になる。
 * entity 単位の後勝ちなので、途中までの塊が他の人に見えても整合は崩れない。
 * 応答の rev は最後の塊の rev。
 *
 * 各塊は meta の etag を If-Match にして書くので、同時に書いた別の要求と rev が重ならない。
 * 412 / 409 なら meta を読み直して再試行する。
 */
export async function applyChanges(deps: Deps, boardId: string, githubId: number, req: ChangesRequest): Promise<number> {
  const t = deps.tables.table('entities');
  const updatedAt = deps.now().toISOString();
  const pending: PendingOp[] = [];

  for (const u of req.upserts) {
    const data = JSON.stringify(u.data);
    pending.push({
      bytes: data.length * 2 + 300,
      build: (rev) => ({
        op: 'replace',
        row: { partitionKey: boardId, rowKey: u.id, kind: u.kind as EntityKind, data, rev, deleted: false, updatedBy: githubId, updatedAt },
      }),
    });
  }
  for (const id of req.deletes) {
    pending.push({
      bytes: 300,
      // merge にするのは、既存行の kind を読まずに残すため（削除済みとして配る応答に kind が要る）。
      // 行が無ければ kind の無い墓標になり、toEntity が捨てる。
      build: (rev) => ({
        op: 'merge',
        row: { partitionKey: boardId, rowKey: id, data: '{}', rev, deleted: true, updatedBy: githubId, updatedAt },
      }),
    });
  }

  const chunks: PendingOp[][] = [];
  let cur: PendingOp[] = [];
  let curBytes = 0;
  for (const p of pending) {
    if (cur.length && (cur.length >= ENTITY_OPS_PER_TX || curBytes + p.bytes > TX_BYTES)) {
      chunks.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(p);
    curBytes += p.bytes;
  }
  if (cur.length) chunks.push(cur);

  let lastRev = Number((await t.get(boardId, META_RK))?.rev ?? 0);
  for (const chunk of chunks) lastRev = await writeChunk(deps, boardId, chunk);
  return lastRev;
}

async function writeChunk(deps: Deps, boardId: string, chunk: PendingOp[]): Promise<number> {
  const t = deps.tables.table('entities');
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const meta = await t.get(boardId, META_RK);
    const rev = Number(meta?.rev ?? 0) + 1;
    const metaRow: Row = { partitionKey: boardId, rowKey: META_RK, rev };
    const ops: TxOp[] = chunk.map((p) => p.build(rev));
    ops.push(meta ? { op: 'replaceIfMatch', row: metaRow, etag: meta.etag } : { op: 'insert', row: metaRow });
    try {
      await t.transact(boardId, ops);
      return rev;
    } catch (e) {
      if (!(e instanceof ConflictError)) throw e;
      await new Promise((r) => setTimeout(r, Math.random() * 20 * (attempt + 1)));
    }
  }
  throw new HttpError(503, '同時に書き込みが集中しています。少し待ってから再送してください');
}

/** 基板の entity を全部消す（基板の削除用）。 */
export async function purgeEntities(deps: Deps, boardId: string) {
  const t = deps.tables.table('entities');
  const rows = await t.list(boardId);
  for (let i = 0; i < rows.length; i += MAX_TX_OPS) {
    await t.transact(
      boardId,
      rows.slice(i, i + MAX_TX_OPS).map((r) => ({ op: 'delete', rowKey: r.rowKey })),
    );
  }
}
