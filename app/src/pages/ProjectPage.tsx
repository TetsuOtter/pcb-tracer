import { useEffect, useState, type ReactNode } from 'react';
import type { BoardPreset, ProjectDetail, Role, UserInfo } from '@pcb-tracer/shared';
import { presetLayers } from '@pcb-tracer/shared';
import type { DataSource } from '../data/source';
import { go } from '../App';
import { download, exportBundle, updateFromBundle, type UpdateReport } from '../data/bundle';
import { DropHint, ProgressBar, useFileDrop, type Progress } from './transfer';

const ROLE_JA: Record<Role, string> = { owner: 'オーナー', editor: '編集', viewer: '閲覧' };
const PRESETS: Array<[BoardPreset, string]> = [
  ['double', '両面（2 層）'],
  ['single-bottom', '片面（銅箔が裏）'],
  ['single-top', '片面（銅箔が表）'],
  ['four', '4 層'],
  ['six', '6 層'],
];

export function ProjectPage({ src, user, pid, header }: { src: DataSource; user: UserInfo; pid: string; header: ReactNode }) {
  const [p, setP] = useState<ProjectDetail | null>(null);
  const [err, setErr] = useState('');
  const [boardName, setBoardName] = useState('');
  const [preset, setPreset] = useState<BoardPreset>('double');
  const [inviteLogin, setInviteLogin] = useState('');
  const [inviteRole, setInviteRole] = useState<Exclude<Role, 'owner'>>('editor');

  const [busy, setBusy] = useState<Progress | null>(null);
  const [report, setReport] = useState<UpdateReport | null>(null);
  const [alignPhotos, setAlignPhotos] = useState(false);
  const load = () => src.getProject(pid).then(setP, (e) => setErr((e as Error).message));
  async function onUpdate(files: File[]) {
    if (!files.length || busy) return;
    if (!files.some((f) => f.name.toLowerCase().endsWith('.json'))) { setErr('bundle の JSON ファイルがありません'); return; }
    setErr(''); setReport(null);
    try { setReport(await updateFromBundle(src, pid, files, setBusy, { alignPhotos })); await load(); }
    catch (e) { setErr((e as Error).message); }
    finally { setBusy(null); }
  }
  const canDrop = !!p && p.role !== 'viewer' && !busy;
  const dragging = useFileDrop((f) => void onUpdate(f), canDrop);
  useEffect(() => { void load(); }, [pid]);
  const run = async (f: () => Promise<unknown>) => { setErr(''); try { await f(); await load(); } catch (e) { setErr((e as Error).message); } };

  if (!p) return <div className="page">{header}<div className="content">{err ? <div className="error">{err}</div> : <div className="mut">読み込み中…</div>}</div></div>;
  const canEdit = p.role !== 'viewer', isOwner = p.role === 'owner';

  return (
    <div className="page">
      {header}
      <DropHint show={dragging} text="ここに落とすと bundle で更新します（JSON だけでよい。新しい写真があれば一緒に）" />
      <div className="content">
        <div className="row-between">
          <h2>
            <a href="#/" className="mut">プロジェクト</a> / {p.name}{' '}
            {canEdit && <button className="btn small" onClick={() => { const n = prompt('プロジェクト名', p.name); if (n?.trim()) void run(() => src.renameProject(pid, n.trim())); }}>名前を変更</button>}
          </h2>
          <div className="hstack">
            {canEdit && (
              <label className="small" title="写真の位置合わせも bundle のものにします（画面で合わせ直した分は上書きされます）"><input type="checkbox" checked={alignPhotos} onChange={(e) => setAlignPhotos(e.target.checked)} /> 写真の位置合わせも更新</label>
            )}
            {canEdit && (
              <label className="btn" title="bundle の JSON で中身を更新します（写真は送り直しません。新しい写真だけ、一緒に選べば追加します）">
                bundle で更新…
                <input type="file" multiple hidden accept=".json,image/*" onChange={(e) => { void onUpdate([...(e.target.files ?? [])]); e.target.value = ''; }} />
              </label>
            )}
            <button className="btn" onClick={() => void exportBundle(src, pid).then((b) => download(`${p.name}.bundle.json`, JSON.stringify(b, null, 1), 'application/json'))}>書き出し（JSON）</button>
            {isOwner && <button className="btn danger" onClick={() => { if (prompt(`削除するにはプロジェクト名「${p.name}」を入力してください`) === p.name) void src.deleteProject(pid).then(() => go('/'), (e) => setErr((e as Error).message)); }}>削除</button>}
          </div>
        </div>
        {err && <div className="error">{err}</div>}
        <ProgressBar p={busy} />
        {report && (
          <div className="note">
            <b>bundle で更新しました</b>
            <ul className="small">
              {report.boards.map((r) => (
                <li key={r.name}>
                  {r.name}{r.created ? '（新しい基板）' : ''}：追加 {r.added}・更新 {r.updated}・削除 {r.deleted}（自動のもの）・写真 そのまま {r.photosKept}／追加 {r.photosAdded}
                  {r.photosRealigned > 0 && <>・位置合わせを更新 {r.photosRealigned}</>}
                  {r.photosSkipped.length > 0 && <span className="error">　ファイルが無く追加しなかった写真: {r.photosSkipped.join(', ')}</span>}
                  {r.photosAlignSkipped.length > 0 && <span className="error">　切り抜きの記録が無く位置合わせを更新できなかった写真（取り込み直しが要る）: {r.photosAlignSkipped.join(', ')}</span>}
                </li>
              ))}
            </ul>
            <button className="btn small" onClick={() => setReport(null)}>閉じる</button>
          </div>
        )}

        <h3>基板</h3>
        <div className="cards">
          {p.boards.map((b) => (
            <div key={b.id} className="card">
              <a href={`#/p/${pid}/b/${b.id}`}><b>{b.name}</b></a>
              <span className="mut">{b.layers.map((l) => l.name).join(' / ')}</span>
              {canEdit && (
                <div className="hstack">
                  <button className="btn small" onClick={() => { const n = prompt('基板名', b.name); if (n?.trim()) void run(() => src.updateBoard(pid, b.id, { name: n.trim() })); }}>名前</button>
                  {isOwner && <button className="btn small danger" onClick={() => { if (confirm(`基板「${b.name}」を写真ごと削除します`)) void run(() => src.deleteBoard(pid, b.id)); }}>削除</button>}
                </div>
              )}
            </div>
          ))}
        </div>
        {canEdit && (
          <form className="hstack form" onSubmit={(e) => { e.preventDefault(); if (boardName.trim()) void run(() => src.createBoard(pid, boardName.trim(), presetLayers(preset)).then(() => setBoardName(''))); }}>
            <input placeholder="基板名（例: CONT）" value={boardName} onChange={(e) => setBoardName(e.target.value)} />
            <select value={preset} onChange={(e) => setPreset(e.target.value as BoardPreset)}>
              {PRESETS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
            <button className="btn primary" type="submit">基板を追加</button>
          </form>
        )}

        <h3>メンバー</h3>
        {src.mode === 'local' ? (
          <div className="mut">このブラウザだけに保存しているプロジェクトは共有できません。サーバに保存すると、GitHub のアカウント名で招待できます。</div>
        ) : (
          <>
            <table className="table">
              <tbody>
                {p.members.map((m) => (
                  <tr key={m.githubId}>
                    <td>{m.avatarUrl && <img className="avatar" src={m.avatarUrl} alt="" />} {m.login}</td>
                    <td className="mut">GitHub ID {m.githubId}</td>
                    <td>
                      {isOwner && m.role !== 'owner' ? (
                        <select value={m.role} onChange={(e) => void run(() => src.updateMember(pid, m.githubId, e.target.value as Exclude<Role, 'owner'>))}>
                          <option value="editor">編集</option><option value="viewer">閲覧</option>
                        </select>
                      ) : ROLE_JA[m.role]}
                    </td>
                    <td>
                      {m.role !== 'owner' && (isOwner || m.githubId === user.githubId) && (
                        <button className="btn small" onClick={() => { if (confirm(m.githubId === user.githubId ? 'このプロジェクトから抜けます' : `${m.login} を外します`)) void run(() => src.removeMember(pid, m.githubId)).then(() => { if (m.githubId === user.githubId) go('/'); }); }}>
                          {m.githubId === user.githubId ? '抜ける' : '外す'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {isOwner && (
              <form className="hstack form" onSubmit={(e) => { e.preventDefault(); if (inviteLogin.trim()) void run(() => src.invite(pid, inviteLogin.trim().replace(/^@/, ''), inviteRole).then(() => setInviteLogin(''))); }}>
                <input placeholder="GitHub のアカウント名" value={inviteLogin} onChange={(e) => setInviteLogin(e.target.value)} autoCapitalize="off" autoCorrect="off" />
                <select value={inviteRole} onChange={(e) => setInviteRole(e.target.value as Exclude<Role, 'owner'>)}>
                  <option value="editor">編集</option><option value="viewer">閲覧</option>
                </select>
                <button className="btn primary" type="submit">招待</button>
              </form>
            )}
            <div className="mut small">招待はアカウント名から GitHub の数値 ID を調べて登録します。相手がアカウント名を変えても招待は有効です。</div>
          </>
        )}
      </div>
    </div>
  );
}
