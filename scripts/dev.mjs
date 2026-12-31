// ローカル開発: wrangler dev（Worker・D1・R2、:8787）と Vite（:5173）を起動する。http://localhost:5173 を開く。
// Ctrl+C で両方止まる。--no-app で Vite を起動しない（別の端末で動かすとき）。
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const withApp = !process.argv.includes('--no-app');

if (!existsSync(join(root, '.dev.vars'))) {
  copyFileSync(join(root, '.dev.vars.example'), join(root, '.dev.vars'));
  console.log('.dev.vars を .dev.vars.example から作りました');
}
// wrangler は assets の directory が無いと起動しない。開発中の画面は Vite が配るので空でよい。
mkdirSync(join(root, 'app/dist'), { recursive: true });
// ローカルの D1（.wrangler/state）に未適用の migration を流す。
const mig = spawnSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'DB', '--local'], { cwd: root, stdio: 'inherit', shell: true, env: { ...process.env, CI: '1' } });
if (mig.status !== 0) process.exit(mig.status ?? 1);

const procs = [];
function run(name, cmd, args) {
  // detached で別のプロセスグループにし、止めるときはグループごと送る（shell 経由だと孫プロセスが残るため）。
  const p = spawn(cmd, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], shell: true, detached: true });
  const prefix = `[${name}] `;
  for (const s of [p.stdout, p.stderr]) {
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) if (l.trim()) process.stdout.write(prefix + l + '\n');
    });
  }
  p.on('exit', (code) => {
    console.log(`${prefix}終了 (${code})`);
    shutdown(code ?? 1);
  });
  procs.push(p);
}

let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  for (const p of procs)
    if (p.exitCode === null)
      try {
        process.kill(-p.pid, 'SIGTERM');
      } catch {}
  setTimeout(() => process.exit(code), 500);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

run('wrangler', 'npx', ['wrangler', 'dev', '--port', '8787', '--ip', '127.0.0.1']);
if (withApp) run('vite', 'npm', ['run', 'dev', '-w', 'app', '--', '--port', '5173', '--strictPort']);
