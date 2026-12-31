import { useEffect, useState } from 'react';
import type { UserInfo } from '@pcb-tracer/shared';
import type { DataSource } from './data/source';
import { HttpError, RemoteSource } from './data/remote';
import { LocalSource } from './data/local';
import { ProjectList } from './pages/ProjectList';
import { ProjectPage } from './pages/ProjectPage';
import { EditorPage } from './pages/EditorPage';
import { ApprovePage, TokensPage } from './pages/TokensPage';

type Route = { page: 'home' } | { page: 'ai' } | { page: 'approve'; code: string } | { page: 'project'; pid: string } | { page: 'board'; pid: string; bid: string };

function parseRoute(): Route {
  const a = location.hash.match(/^#\/ai\/approve\?code=([A-Za-z0-9-]+)/);
  if (a) return { page: 'approve', code: a[1] };
  if (location.hash.startsWith('#/ai')) return { page: 'ai' };
  const m = location.hash.match(/^#\/p\/([^/]+)(?:\/b\/([^/?]+))?/);
  if (!m) return { page: 'home' };
  return m[2] ? { page: 'board', pid: decodeURIComponent(m[1]), bid: decodeURIComponent(m[2]) } : { page: 'project', pid: decodeURIComponent(m[1]) };
}

export function go(path: string) {
  location.hash = path;
}

const MODE_KEY = 'pcb-tracer:mode';

/** 起動時にサーバの有無とログイン状態を調べ、保存先（サーバ／このブラウザ）を決める。 */
export function App() {
  const [route, setRoute] = useState<Route>(parseRoute());
  const [src, setSrc] = useState<DataSource | null>(null);
  const [user, setUser] = useState<UserInfo | null>(null);
  const [state, setState] = useState<'checking' | 'need-login' | 'no-server' | 'ready'>('checking');

  useEffect(() => {
    const on = () => setRoute(parseRoute());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  useEffect(() => {
    (async () => {
      if (localStorage.getItem(MODE_KEY) === 'local') { await useLocal(); return; }
      const r = new RemoteSource();
      try {
        const me = await r.me();
        setSrc(r); setUser(me); setState('ready');
      } catch (e) {
        setState(e instanceof HttpError && (e.status === 401 || e.status === 403) ? 'need-login' : 'no-server');
      }
    })();
  }, []);

  async function useLocal() {
    localStorage.setItem(MODE_KEY, 'local');
    const l = new LocalSource();
    setSrc(l); setUser(await l.me()); setState('ready');
  }
  function useServer() {
    localStorage.removeItem(MODE_KEY);
    location.reload();
  }

  if (state === 'checking') return <div className="center mut">読み込み中…</div>;
  if (state !== 'ready' || !src || !user)
    return (
      <div className="center">
        <div className="card login">
          <h1>PCB Tracer</h1>
          <p>基板の写真に配線をなぞって、つながり（ネット）を記録します。</p>
          {state === 'need-login' ? (
            <a className="btn primary big" href={`/auth/login?redirect=${encodeURIComponent(location.pathname + location.hash)}`}>
              GitHub でログイン
            </a>
          ) : (
            <p className="mut">サーバに接続できません。このブラウザの中だけで使えます。</p>
          )}
          {state === 'need-login' && ['localhost', '127.0.0.1'].includes(location.hostname) && (
            <a className="btn" href={`/auth/dev-login?login=dev&redirect=${encodeURIComponent(location.pathname + location.hash)}`}>開発用ログイン（localhost のみ）</a>
          )}
          <button className="btn" onClick={() => void useLocal()}>このブラウザだけで使う（ログインなし・共有なし）</button>
        </div>
      </div>
    );

  const header = (
    <ModeBadge src={src} user={user} onServer={useServer} />
  );
  if (route.page === 'board') return <EditorPage key={route.pid + route.bid} src={src} user={user} pid={route.pid} bid={route.bid} />;
  if (route.page === 'approve' && src.mode === 'remote') return <ApprovePage src={src} header={header} code={route.code} />;
  if (route.page === 'ai' && src.mode === 'remote') return <TokensPage src={src} header={header} />;
  if (route.page === 'project') return <ProjectPage key={route.pid} src={src} user={user} pid={route.pid} header={header} />;
  return <ProjectList src={src} user={user} header={header} />;
}

function ModeBadge({ src, user, onServer }: { src: DataSource; user: UserInfo; onServer: () => void }) {
  return (
    <div className="topbar">
      <a className="brand" href="#/">PCB Tracer</a>
      <span className="grow" />
      {src.mode === 'local' ? (
        <>
          <span className="badge">このブラウザに保存</span>
          <button className="btn small" onClick={onServer}>サーバに切り替え</button>
        </>
      ) : (
        <>
          <a className="btn small" href="#/ai" title="ローカルの AI（Claude Code など）・CLI から使うための API トークン">AI 連携</a>
          {user.avatarUrl && <img className="avatar" src={user.avatarUrl} alt="" />}
          <span>{user.login}</span>
          <form method="post" action="/auth/logout" style={{ display: 'inline' }}><button className="btn small" type="submit">ログアウト</button></form>
        </>
      )}
    </div>
  );
}
