import { useEffect, useState, type ReactNode } from 'react';
import type { ProjectSummary, UserInfo } from '@pcb-tracer/shared';
import type { DataSource } from '../data/source';
import { go } from '../App';
import { importBundle } from '../data/bundle';
import { DropHint, ProgressBar, useFileDrop, type Progress } from './transfer';

const ROLE_JA = { owner: 'オーナー', editor: '編集', viewer: '閲覧' } as const;

export function ProjectList({ src, header }: { src: DataSource; user: UserInfo; header: ReactNode }) {
  const [list, setList] = useState<ProjectSummary[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState<Progress | null>(null);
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

  async function onImport(files: File[]) {
    if (!files.length || busy) return;
    setErr('');
    try {
      const pid = await importBundle(src, files, setBusy, { autoCrop });
      setBusy(null);
      go(`/p/${pid}`);
    } catch (e) { setBusy(null); setErr((e as Error).message); }
  }
  const dragging = useFileDrop((f) => void onImport(f), !busy);

  return (
    <div className="page">
      {header}
      <DropHint show={dragging} text="ここに落とすと取り込みます（bundle の JSON と写真、またはフォルダ）" />
      <div className="content">
        <div className="row-between">
          <h2>プロジェクト</h2>
          <div className="hstack">
            <label className="small" title="写真の基板以外の部分を切り落として容量を減らす（位置合わせはそのまま保たれます）"><input type="checkbox" checked={autoCrop} onChange={(e) => setAutoCrop(e.target.checked)} /> 基板部分を自動で切り抜く</label>
            <label className="btn" title="bundle.json と写真ファイルをまとめて選んでください">
              取り込み…
              <input type="file" multiple hidden accept=".json,image/*" onChange={(e) => { void onImport([...(e.target.files ?? [])]); e.target.value = ''; }} />
            </label>
            <button className="btn primary" onClick={() => void create()}>＋ 新しいプロジェクト</button>
          </div>
        </div>
        <ProgressBar p={busy} />
        {!busy && <div className="mut small">bundle の JSON と写真（またはそれらの入ったフォルダ）を、この画面にドラッグ＆ドロップしても取り込めます。</div>}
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
