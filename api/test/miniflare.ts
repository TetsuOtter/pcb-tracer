import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { TABLE_NAMES } from '../src/lib/store/types';

const MIGRATIONS = join(import.meta.dirname, '../../migrations');

/** 本番と同じ workerd の D1 / R2 をローカルに立てる（データはメモリ上）。 */
export async function startMiniflare() {
  // Miniflare 5 の設定は Wrangler 向けの細かい形なので、短く書ける v4 形式から変換する。
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default { fetch() { return new Response(null, { status: 404 }) } }',
      compatibilityDate: '2026-12-01',
      d1Databases: ['DB'],
      r2Buckets: ['PHOTOS'],
    }),
  );
  const db = (await mf.getD1Database('DB')) as unknown as D1Database;
  const bucket = (await mf.getR2Bucket('PHOTOS')) as unknown as R2Bucket;
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(join(MIGRATIONS, f), 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n');
    const stmts = sql.split(';').map((s) => s.trim()).filter(Boolean);
    await db.batch(stmts.map((s) => db.prepare(s)));
  }
  return {
    mf,
    db,
    bucket,
    async wipe() {
      await db.batch(TABLE_NAMES.map((t) => db.prepare(`DELETE FROM ${t}`)));
      let cursor: string | undefined;
      do {
        const page = await bucket.list({ cursor });
        if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    },
  };
}
