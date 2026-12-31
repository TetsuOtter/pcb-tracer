import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // API と GitHub ログインは wrangler dev（npm run dev が :8787 で起動）へ中継する。
    // 画面とは同一オリジンのまま見せるので、cookie と CSRF の検査が本番と同じに動く。
    // xfwd で X-Forwarded-Host を付け、GitHub ログインの戻り先（redirect_uri）を :5173 にする。
    proxy: {
      '/api': { target: 'http://localhost:8787', xfwd: true },
      '/auth': { target: 'http://localhost:8787', xfwd: true },
    },
  },
  test: { environment: 'node' },
} as never);
