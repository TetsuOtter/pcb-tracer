import { ConflictError, MAX_TX_OPS, TABLE_NAMES, type ListOptions, type Row, type StoredRow, type Table, type TableName, type TableStore, type TxOp } from './types';

/** migrations/0001_init.sql の表。名前は TABLE_NAMES に限るので SQL に直接埋め込んでよい。 */

const newEtag = () => crypto.randomUUID();

/** D1 の制約違反（PK の重複・tx_guard の NOT NULL）は、呼び出し側が再試行・409 にするので ConflictError に揃える。 */
function rethrow(e: unknown): never {
  const msg = String((e as Error)?.message ?? e);
  if (/UNIQUE constraint failed|NOT NULL constraint failed: tx_guard/.test(msg)) throw new ConflictError(msg);
  throw e;
}

/** null は保存しない。json_patch は null を「キーを消す」と解釈するので、merge で意図せず消さないため（読み出し側は未定義 = null）。 */
function propsOf(row: Row): { json: string; rev: number | null } {
  const props: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === 'partitionKey' || k === 'rowKey' || k === 'etag' || v === null || v === undefined) continue;
    props[k] = v;
  }
  return { json: JSON.stringify(props), rev: typeof row.rev === 'number' ? row.rev : null };
}

interface DbRow {
  pk: string;
  rk: string;
  props: string;
  etag: string;
}

function toRow(r: DbRow): StoredRow {
  return { ...(JSON.parse(r.props) as Record<string, StoredRow[string]>), partitionKey: r.pk, rowKey: r.rk, etag: r.etag };
}

function prefixUpper(prefix: string) {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

class D1Table implements Table {
  constructor(
    private db: D1Database,
    private name: TableName,
  ) {
    if (!TABLE_NAMES.includes(name)) throw new Error(`unknown table ${name}`);
  }

  private replaceStmt(row: Row) {
    const { json, rev } = propsOf(row);
    return this.db
      .prepare(
        `INSERT INTO ${this.name} (pk, rk, props, rev, etag) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (pk, rk) DO UPDATE SET props = excluded.props, rev = excluded.rev, etag = excluded.etag`,
      )
      .bind(row.partitionKey, row.rowKey, json, rev, newEtag());
  }

  private mergeStmt(row: Row) {
    const { json, rev } = propsOf(row);
    return this.db
      .prepare(
        `INSERT INTO ${this.name} (pk, rk, props, rev, etag) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (pk, rk) DO UPDATE SET props = json_patch(props, excluded.props), rev = coalesce(excluded.rev, rev), etag = excluded.etag`,
      )
      .bind(row.partitionKey, row.rowKey, json, rev, newEtag());
  }

  private insertStmt(row: Row) {
    const { json, rev } = propsOf(row);
    return this.db.prepare(`INSERT INTO ${this.name} (pk, rk, props, rev, etag) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(row.partitionKey, row.rowKey, json, rev, newEtag());
  }

  private deleteStmt(pk: string, rk: string) {
    return this.db.prepare(`DELETE FROM ${this.name} WHERE pk = ?1 AND rk = ?2`).bind(pk, rk);
  }

  async get(pk: string, rk: string) {
    const r = await this.db.prepare(`SELECT pk, rk, props, etag FROM ${this.name} WHERE pk = ?1 AND rk = ?2`).bind(pk, rk).first<DbRow>();
    return r ? toRow(r) : null;
  }

  async list(pk: string, options: ListOptions = {}) {
    let sql = `SELECT pk, rk, props, etag FROM ${this.name} WHERE pk = ?1`;
    const args: unknown[] = [pk];
    if (options.rowKeyPrefix) {
      args.push(options.rowKeyPrefix, prefixUpper(options.rowKeyPrefix));
      sql += ` AND rk >= ?${args.length - 1} AND rk < ?${args.length}`;
    }
    if (options.revGreaterThan !== undefined) {
      args.push(options.revGreaterThan);
      sql += ` AND rev > ?${args.length}`;
    }
    // SQLite の TEXT の既定の比較は BINARY なので、in-memory 実装と同じ順になる。
    sql += ' ORDER BY rk';
    const { results } = await this.db.prepare(sql).bind(...args).all<DbRow>();
    return results.map(toRow);
  }

  async replace(row: Row) {
    await this.replaceStmt(row).run();
  }

  async merge(row: Row) {
    await this.mergeStmt(row).run();
  }

  async insert(row: Row) {
    try {
      await this.insertStmt(row).run();
    } catch (e) {
      rethrow(e);
    }
  }

  async delete(pk: string, rk: string) {
    await this.deleteStmt(pk, rk).run();
  }

  /**
   * db.batch() は 1 つの SQL transaction として動き、どれかが失敗すると全部巻き戻る。
   * etag の条件は「一致しなければ tx_guard に NULL を入れる」文で表し、batch ごと失敗させる。
   * D1 は書き込みを 1 本に直列化するので、guard の判定と後続の UPDATE の間に他の書き込みは入らない。
   */
  async transact(pk: string, ops: TxOp[]) {
    if (ops.length === 0) return;
    if (ops.length > MAX_TX_OPS) throw new Error(`transaction の操作数が上限 (${MAX_TX_OPS}) を超えています`);
    const stmts: D1PreparedStatement[] = [];
    for (const o of ops) {
      switch (o.op) {
        case 'replace':
          stmts.push(this.replaceStmt(o.row));
          break;
        case 'merge':
          stmts.push(this.mergeStmt(o.row));
          break;
        case 'insert':
          stmts.push(this.insertStmt(o.row));
          break;
        case 'delete':
          stmts.push(this.deleteStmt(pk, o.rowKey));
          break;
        case 'replaceIfMatch': {
          const { json, rev } = propsOf(o.row);
          stmts.push(
            this.db
              .prepare(`INSERT INTO tx_guard (x) SELECT NULL WHERE NOT EXISTS (SELECT 1 FROM ${this.name} WHERE pk = ?1 AND rk = ?2 AND etag = ?3)`)
              .bind(pk, o.row.rowKey, o.etag),
            this.db
              .prepare(`UPDATE ${this.name} SET props = ?3, rev = ?4, etag = ?5 WHERE pk = ?1 AND rk = ?2`)
              .bind(pk, o.row.rowKey, json, rev, newEtag()),
          );
          break;
        }
      }
    }
    try {
      await this.db.batch(stmts);
    } catch (e) {
      rethrow(e);
    }
  }
}

export class D1TableStore implements TableStore {
  private tables = new Map<TableName, D1Table>();
  constructor(private db: D1Database) {}

  table(name: TableName): Table {
    let t = this.tables.get(name);
    if (!t) this.tables.set(name, (t = new D1Table(this.db, name)));
    return t;
  }
}
