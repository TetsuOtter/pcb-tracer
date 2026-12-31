import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../cli/pcbt.mjs', import.meta.url));

/** CLI（cli/pcbt.mjs）を /pcbt.mjs で配る。リポジトリを持っていない手元の AI からも curl で取れるように。 */
const serveCli = {
  name: 'serve-cli',
  generateBundle(this: { emitFile(f: object): void }) {
    this.emitFile({ type: 'asset', fileName: 'pcbt.mjs', source: readFileSync(CLI, 'utf8') });
  },
  configureServer(server: { middlewares: { use(path: string, f: (req: unknown, res: { setHeader(k: string, v: string): void; end(s: string): void }) => void): void } }) {
    server.middlewares.use('/pcbt.mjs', (_req, res) => { res.setHeader('content-type', 'text/javascript; charset=utf-8'); res.end(readFileSync(CLI, 'utf8')); });
  },
};

export default defineConfig({
  plugins: [react(), serveCli],
  server: {
    port: 5173,
    // API と GitHub ログインは wrangler dev（npm run dev が :8787 で起動）へ中継する。
    // 画面とは同一オリジンのまま見せるので、cookie と CSRF の検査が本番と同じに動く。
    // xfwd で X-Forwarded-Host を付け、GitHub ログインの戻り先（redirect_uri）を :5173 にする。
    proxy: {
      // ws: 同時編集の知らせ（/api/…/live の WebSocket）も中継する。
      '/api': { target: 'http://localhost:8787', xfwd: true, ws: true },
      '/auth': { target: 'http://localhost:8787', xfwd: true },
    },
  },
  test: { environment: 'node' },
} as never);
