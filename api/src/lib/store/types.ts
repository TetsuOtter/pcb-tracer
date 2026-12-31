/**
 * 行ストアの最小限の抽象（partitionKey + rowKey + プロパティ）。D1 と in-memory の 2 実装を持ち、
 * ドメインのロジック（projects.ts・entities.ts）は両方で同じものを動かす。
 */

export type Scalar = string | number | boolean | null;

export interface Row {
  partitionKey: string;
  rowKey: string;
  [prop: string]: Scalar | undefined;
}

export interface StoredRow extends Row {
  etag: string;
}

export type TableName = 'users' | 'sessions' | 'projects' | 'userProjects' | 'boards' | 'entities';
export const TABLE_NAMES: TableName[] = ['users', 'sessions', 'projects', 'userProjects', 'boards', 'entities'];

export interface ListOptions {
  /** RowKey の前方一致。 */
  rowKeyPrefix?: string;
  /** 数値プロパティ rev がこの値より大きい行だけ。 */
  revGreaterThan?: number;
}

/**
 * transaction の 1 操作。すべて同じ partitionKey に対して行う。
 * - replace: 行を丸ごと置き換える（無ければ作る）
 * - merge: 指定したプロパティだけ書き換える（無ければ作る）
 * - insert: 新規作成。既にあれば ConflictError
 * - replaceIfMatch: etag が一致するときだけ置き換える。違えば ConflictError
 * - delete: 削除（無くてもよい）
 */
export type TxOp =
  | { op: 'replace'; row: Row }
  | { op: 'merge'; row: Row }
  | { op: 'insert'; row: Row }
  | { op: 'replaceIfMatch'; row: Row; etag: string }
  | { op: 'delete'; rowKey: string };

export interface Table {
  get(partitionKey: string, rowKey: string): Promise<StoredRow | null>;
  list(partitionKey: string, options?: ListOptions): Promise<StoredRow[]>;
  replace(row: Row): Promise<void>;
  merge(row: Row): Promise<void>;
  /** 既にあれば ConflictError。 */
  insert(row: Row): Promise<void>;
  delete(partitionKey: string, rowKey: string): Promise<void>;
  /** 最大 100 操作。全部成功するか全部失敗するか。 */
  transact(partitionKey: string, ops: TxOp[]): Promise<void>;
}

export interface TableStore {
  table(name: TableName): Table;
}

/** insert の重複、etag 不一致、transaction 内の競合。 */
export class ConflictError extends Error {
  constructor(message = 'conflict') {
    super(message);
    this.name = 'ConflictError';
  }
}

export const MAX_TX_OPS = 100;
