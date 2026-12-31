-- API のストア（api/src/lib/store/types.ts の Table）を D1 に載せる。
-- 論理テーブルごとに同じ形の物理テーブルを持ち、プロパティは props に JSON で入れる。
-- 列を正規化しないのは、in-memory 実装と同じドメインのコード（api/src/lib/projects.ts・entities.ts）を
-- そのまま動かし、同じテストで両方を検査するため。

CREATE TABLE users (pk TEXT NOT NULL, rk TEXT NOT NULL, props TEXT NOT NULL, rev INTEGER, etag TEXT NOT NULL, PRIMARY KEY (pk, rk)) WITHOUT ROWID;
CREATE TABLE sessions (pk TEXT NOT NULL, rk TEXT NOT NULL, props TEXT NOT NULL, rev INTEGER, etag TEXT NOT NULL, PRIMARY KEY (pk, rk)) WITHOUT ROWID;
CREATE TABLE projects (pk TEXT NOT NULL, rk TEXT NOT NULL, props TEXT NOT NULL, rev INTEGER, etag TEXT NOT NULL, PRIMARY KEY (pk, rk)) WITHOUT ROWID;
CREATE TABLE userProjects (pk TEXT NOT NULL, rk TEXT NOT NULL, props TEXT NOT NULL, rev INTEGER, etag TEXT NOT NULL, PRIMARY KEY (pk, rk)) WITHOUT ROWID;
CREATE TABLE boards (pk TEXT NOT NULL, rk TEXT NOT NULL, props TEXT NOT NULL, rev INTEGER, etag TEXT NOT NULL, PRIMARY KEY (pk, rk)) WITHOUT ROWID;
CREATE TABLE entities (pk TEXT NOT NULL, rk TEXT NOT NULL, props TEXT NOT NULL, rev INTEGER, etag TEXT NOT NULL, PRIMARY KEY (pk, rk)) WITHOUT ROWID;

-- GET entities?since= は基板（pk）ごとに rev より新しい行を引く。
CREATE INDEX entities_pk_rev ON entities (pk, rev);

-- transaction（db.batch）の中で etag が一致しないときに batch 全体を失敗させるための表。
-- SQLite の RAISE はトリガーの中でしか使えないので、NOT NULL 違反を起こして巻き戻す。行は残らない。
CREATE TABLE tx_guard (x INTEGER NOT NULL);
