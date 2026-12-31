import { ConflictError, MAX_TX_OPS, type ListOptions, type Row, type StoredRow, type Table, type TableName, type TableStore, type TxOp } from './types';

let etagSeq = 0;
const nextEtag = () => `W/"mem-${++etagSeq}"`;

class MemoryTable implements Table {
  private partitions = new Map<string, Map<string, StoredRow>>();

  private part(pk: string) {
    let p = this.partitions.get(pk);
    if (!p) this.partitions.set(pk, (p = new Map()));
    return p;
  }

  async get(pk: string, rk: string) {
    const r = this.partitions.get(pk)?.get(rk);
    return r ? { ...r } : null;
  }

  async list(pk: string, options: ListOptions = {}) {
    const rows = [...(this.partitions.get(pk)?.values() ?? [])]
      .filter((r) => (options.rowKeyPrefix === undefined ? true : r.rowKey.startsWith(options.rowKeyPrefix)))
      .filter((r) => (options.revGreaterThan === undefined ? true : typeof r.rev === 'number' && r.rev > options.revGreaterThan))
      .map((r) => ({ ...r }));
    // D1 実装と同じく RowKey の昇順で返す。
    return rows.sort((a, b) => (a.rowKey < b.rowKey ? -1 : a.rowKey > b.rowKey ? 1 : 0));
  }

  async replace(row: Row) {
    this.part(row.partitionKey).set(row.rowKey, { ...row, etag: nextEtag() });
  }

  async merge(row: Row) {
    const p = this.part(row.partitionKey);
    p.set(row.rowKey, { ...(p.get(row.rowKey) ?? {}), ...row, etag: nextEtag() });
  }

  async insert(row: Row) {
    const p = this.part(row.partitionKey);
    if (p.has(row.rowKey)) throw new ConflictError('entity already exists');
    p.set(row.rowKey, { ...row, etag: nextEtag() });
  }

  async delete(pk: string, rk: string) {
    this.partitions.get(pk)?.delete(rk);
  }

  async transact(pk: string, ops: TxOp[]) {
    if (ops.length === 0) return;
    if (ops.length > MAX_TX_OPS) throw new Error(`transaction の操作数が上限 (${MAX_TX_OPS}) を超えています`);
    const p = this.part(pk);
    const seen = new Set<string>();
    // 先に全部検査してから書く（途中で失敗したときに半端な状態を残さない）。
    for (const o of ops) {
      const rk = o.op === 'delete' ? o.rowKey : o.row.rowKey;
      if (o.op !== 'delete' && o.row.partitionKey !== pk) throw new Error('transaction 内で partitionKey が異なります');
      if (seen.has(rk)) throw new Error('transaction 内で同じ行を 2 回操作しています');
      seen.add(rk);
      if (o.op === 'insert' && p.has(rk)) throw new ConflictError('entity already exists');
      if (o.op === 'replaceIfMatch' && p.get(rk)?.etag !== o.etag) throw new ConflictError('etag mismatch');
    }
    for (const o of ops) {
      switch (o.op) {
        case 'delete':
          p.delete(o.rowKey);
          break;
        case 'merge':
          p.set(o.row.rowKey, { ...(p.get(o.row.rowKey) ?? {}), ...o.row, etag: nextEtag() });
          break;
        default:
          p.set(o.row.rowKey, { ...o.row, etag: nextEtag() });
      }
    }
  }
}

export class MemoryTableStore implements TableStore {
  private tables = new Map<TableName, MemoryTable>();
  table(name: TableName): Table {
    let t = this.tables.get(name);
    if (!t) this.tables.set(name, (t = new MemoryTable()));
    return t;
  }
}
