import { useEffect, useState, type ReactNode } from 'react';
import type { ProjectSummary, UserInfo } from '@pcb-tracer/shared';
import type { DataSource } from '../data/source';
import { go } from '../App';
import { importBundle } from '../data/bundle';

const ROLE_JA = { owner: 'オーナー', editor: '編集', viewer: '閲覧' } as const;

export function ProjectList({ src, header }: { src: DataSource; user: UserInfo; header: ReactNode }) {
  const [list, setList] = useState<ProjectSummary[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [autoCrop, setAutoCrop] = useState(true);

  const load = () => src.listProjects().then(setList, (e) => setErr((e as Error).message));
  useEffect(() => { void load(); }, []);

  async function create() {
    const name = prompt('プロジェクト名');
    if (!name?.trim()) return;
    try {
      const p = await src.createProject(name.trim());
      go(`/p/${p.id}`);
    } catch (e) { setErr((e as Error).message); }
  }

  async function onImport(files: FileList | null) {
    if (!files?.length) return;
    try {
      const pid = await importBundle(src, [...files], setBusy, { autoCrop });
      setBusy('');
      go(`/p/${pid}`);
    } catch (e) { setBusy(''); setErr((e as Error).message); }
  }

  return (
    <div className="page">
      {header}
      <div className="content">
        <div className="row-between">
          <h2>プロジェクト</h2>
          <div className="hstack">
            <label className="small" title="写真の基板以外の部分を切り落として容量を減らす（位置合わせはそのまま保たれます）"><input type="checkbox" checked={autoCrop} onChange={(e) => setAutoCrop(e.target.checked)} /> 基板部分を自動で切り抜く</label>
            <label className="btn" title="bundle.json と写真ファイルをまとめて選んでください">
              取り込み…
              <input type="file" multiple hidden accept=".json,image/*" onChange={(e) => void onImport(e.target.files)} />
            </label>
            <button className="btn primary" onClick={() => void create()}>＋ 新しいプロジェクト</button>
          </div>
        </div>
        {busy && <div className="note">{busy}</div>}
        {err && <div className="error">{err}</div>}
        {!list ? <div className="mut">読み込み中…</div> : !list.length ? (
          <div className="mut">まだありません。「新しいプロジェクト」から作ってください。</div>
        ) : (
          <div className="cards">
            {list.map((p) => (
              <a key={p.id} className="card link" href={`#/p/${p.id}`}>
                <b>{p.name}</b>
                <span className="mut">{ROLE_JA[p.role]} ・ 更新 {new Date(p.updatedAt).toLocaleString('ja-JP')}</span>
              </a>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
