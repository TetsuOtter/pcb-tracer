import { useEffect, useState, type ReactNode } from 'react';
import type { ApiTokenInfo, CliRequestInfo, CreateTokenResponse, ProjectSummary, TokenRole } from '@pcb-tracer/shared';
import type { DataSource } from '../data/source';
import { cliLoginApi, tokensApi } from '../data/remote';

/** ローカルの AI（Claude Code など）・CLI から使う API トークンの発行と取り消し。 */
export function TokensPage({ src, header }: { src: DataSource; header: ReactNode }) {
  const [list, setList] = useState<ApiTokenInfo[] | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [err, setErr] = useState('');
  const [made, setMade] = useState<CreateTokenResponse | null>(null);
  const [name, setName] = useState('Claude Code');
  const [grant, setGrant] = useState<Grant>(defaultGrant);

  const load = async () => {
    try { setList(await tokensApi.list()); setProjects(await src.listProjects()); } catch (e) { setErr((e as Error).message); }
  };
  useEffect(() => { void load(); }, []);

  async function create() {
    setErr('');
    const g = grantRequest(grant);
    if (typeof g === 'string') { setErr(g); return; }
    try {
      setMade(await tokensApi.create({ name: name.trim(), ...g }));
      await load();
    } catch (e) { setErr((e as Error).message); }
  }
  async function revoke(t: ApiTokenInfo) {
    if (!confirm(`「${t.name}」を取り消します。これを使っている AI・CLI は使えなくなります`)) return;
    try { await tokensApi.revoke(t.id); await load(); } catch (e) { setErr((e as Error).message); }
  }

  const origin = location.origin;
  const pname = (id: string) => projects.find((p) => p.id === id)?.name ?? id;
  const setup = `curl -fsSO ${origin}/pcbt.mjs\npbpaste | node pcbt.mjs login --token --url ${origin}\nnode pcbt.mjs help`;

  return (
    <div className="page">
      {header}
      <div className="content narrow">
        <h2>AI 連携（API トークン）</h2>
        <p className="mut small">
          手元の AI（Claude Code など）や CLI（<code>pcbt</code>）から、基板の中身を読み、配線・結線・吹き出しメモを書けるようにします。
          トークンでは、トークンの発行・メンバーの招待・プロジェクトや基板の削除はできません。
          書いたものは、あなたの名前で保存され、開いている画面にすぐ出ます。
        </p>
        <div className="card">
          <h3>CLI からログインする（おすすめ）</h3>
          <p className="small">手元のターミナルで次を実行すると、ブラウザに承認の画面が開きます。権限とプロジェクトはそこで選びます。</p>
          <pre className="code">{`curl -fsSO ${origin}/pcbt.mjs\nnode pcbt.mjs login --url ${origin}\nnode pcbt.mjs help`}</pre>
          <p className="mut small">ブラウザを開けない環境（SSH 先など）では <code>--no-browser</code> を付け、出てきた URL をこの端末で開いてください。下の「新しいトークン」は、承認の画面を使えないときのためのものです。</p>
        </div>

        {made ? (
          <div className="card">
            <h3>トークンを作りました</h3>
            <p className="error small">このトークンはこの画面でしか表示しません。今コピーしてください。</p>
            <div className="hstack"><code className="token">{made.token}</code><button className="btn small" onClick={() => void navigator.clipboard.writeText(made.token)}>コピー</button></div>
            <p className="small">トークンをコピーしてから、手元のターミナルで（macOS）:</p>
            <pre className="code">{setup}</pre>
            <p className="mut small">トークンは <code>~/.config/pcb-tracer/config.json</code>（本人だけが読める権限）に保存されます。AI に渡すときは、トークンそのものではなく「<code>node pcbt.mjs help</code> を読んで使って」と伝えてください。</p>
            <button className="btn" onClick={() => setMade(null)}>閉じる</button>
          </div>
        ) : (
          <div className="card">
            <h3>新しいトークン</h3>
            <div className="field"><label>名前</label><input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="例: Claude Code（MacBook）" /></div>
            <GrantFields g={grant} set={setGrant} projects={projects} />
            <button className="btn primary" disabled={!name.trim()} onClick={() => void create()}>作る</button>
          </div>
        )}
        {err && <div className="error">{err}</div>}

        <h3>発行済み</h3>
        {!list ? <div className="mut">読み込み中…</div> : !list.length ? <div className="mut small">ありません</div> : (
          <table className="tokens">
            <thead><tr><th>名前</th><th>権限</th><th>プロジェクト</th><th>期限</th><th>最後に使った</th><th /></tr></thead>
            <tbody>
              {list.map((t) => {
                const expired = t.expiresAt <= new Date().toISOString();
                return (
                  <tr key={t.id} className={expired ? 'mut' : ''}>
                    <td>{t.name}</td>
                    <td>{t.role === 'editor' ? '読み書き' : '読み取り'}</td>
                    <td className="small">{t.projects ? t.projects.map(pname).join(', ') : '全部'}</td>
                    <td className="small">{expired ? '期限切れ' : new Date(t.expiresAt).toLocaleDateString()}</td>
                    <td className="small">{t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : '—'}</td>
                    <td><button className="btn small danger" onClick={() => void revoke(t)}>取り消す</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

/* ---------- 権限の選び方（トークンの作成と CLI の承認で共通） ---------- */

interface Grant { role: TokenRole; scope: 'all' | 'some'; picked: Set<string>; days: number }
const defaultGrant: Grant = { role: 'editor', scope: 'some', picked: new Set(), days: 30 };

function grantRequest(g: Grant): { role: TokenRole; projects: string[] | null; days: number } | string {
  if (g.scope === 'some' && !g.picked.size) return '使うプロジェクトを選んでください';
  return { role: g.role, projects: g.scope === 'all' ? null : [...g.picked], days: g.days };
}

function GrantFields({ g, set, projects }: { g: Grant; set: (g: Grant) => void; projects: ProjectSummary[] }) {
  return (
    <>
      <div className="field"><label>権限</label>
        <select value={g.role} onChange={(e) => set({ ...g, role: e.target.value as TokenRole })}>
          <option value="editor">読み書き（配線・メモを書ける）</option>
          <option value="viewer">読み取りだけ</option>
        </select>
      </div>
      <div className="field"><label>プロジェクト</label>
        <select value={g.scope} onChange={(e) => set({ ...g, scope: e.target.value as 'all' | 'some' })}>
          <option value="some">選んだものだけ</option>
          <option value="all">自分の全プロジェクト（今後のものも）</option>
        </select>
      </div>
      {g.scope === 'some' && (
        <div className="picks">
          {projects.map((p) => (
            <label key={p.id} className="small"><input type="checkbox" checked={g.picked.has(p.id)} onChange={(e) => { const s = new Set(g.picked); if (e.target.checked) s.add(p.id); else s.delete(p.id); set({ ...g, picked: s }); }} /> {p.name}</label>
          ))}
        </div>
      )}
      <div className="field"><label>有効期間</label>
        <select value={g.days} onChange={(e) => set({ ...g, days: +e.target.value })}>
          {[1, 7, 30, 90, 365].map((d) => <option key={d} value={d}>{d} 日</option>)}
        </select>
      </div>
    </>
  );
}

/** CLI の pcbt login が開く承認の画面。 */
export function ApprovePage({ src, header, code }: { src: DataSource; header: ReactNode; code: string }) {
  const [info, setInfo] = useState<CliRequestInfo | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [grant, setGrant] = useState<Grant>(defaultGrant);
  const [err, setErr] = useState('');
  const [done, setDone] = useState<'' | 'approved' | 'denied'>('');

  useEffect(() => {
    (async () => {
      try { setInfo(await cliLoginApi.request(code)); setProjects(await src.listProjects()); } catch (e) { setErr((e as Error).message); }
    })();
  }, [code]);

  async function decide(ok: boolean) {
    setErr('');
    try {
      if (ok) {
        const g = grantRequest(grant);
        if (typeof g === 'string') { setErr(g); return; }
        await cliLoginApi.approve({ userCode: info!.userCode, ...g });
      } else await cliLoginApi.deny(info!.userCode);
      setDone(ok ? 'approved' : 'denied');
    } catch (e) { setErr((e as Error).message); }
  }

  return (
    <div className="page">
      {header}
      <div className="content narrow">
        <h2>CLI のログインを承認</h2>
        {done === 'approved' ? <div className="card"><p>許可しました。ターミナルに戻ってください（数秒で使えるようになります）。</p><a className="btn" href="#/ai">発行済みのトークンを見る</a></div>
          : done === 'denied' ? <div className="card"><p>拒否しました。</p></div>
          : !info ? <div className={err ? 'error' : 'mut'}>{err || '読み込み中…'}</div>
          : (
            <div className="card">
              <p>次の CLI が、あなたとして PCB Tracer を使うことを求めています。</p>
              <div className="field"><label>名前</label><b>{info.name}</b></div>
              <div className="field"><label>確認コード</label><code className="token big">{info.userCode}</code></div>
              <p className="error small">ターミナルに出ている確認コードと同じか確かめてください。自分で <code>pcbt login</code> を実行していないなら、拒否してください（誰かが送ってきたリンクかもしれません）。</p>
              <GrantFields g={grant} set={setGrant} projects={projects} />
              {err && <div className="error">{err}</div>}
              <div className="hstack">
                <button className="btn primary" onClick={() => void decide(true)}>許可</button>
                <button className="btn danger" onClick={() => void decide(false)}>拒否</button>
              </div>
            </div>
          )}
      </div>
    </div>
  );
}
