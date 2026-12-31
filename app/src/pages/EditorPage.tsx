import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { BoardMeta, Confidence, Layer, PhotoData, ProjectDetail, UserInfo, ViewSide } from '@pcb-tracer/shared';
import { CONFIDENCES, LIMITS } from '@pcb-tracer/shared';
import type { DataSource } from '../data/source';
import { BoardStore, type AnyEnt, type Ent } from '../data/board-store';
import { newId } from '../data/ids';
import { download } from '../data/bundle';
import { compressImage } from '../data/compress';
import { detectBoard, type Rect } from '../data/crop';
import { CropDialog, type CropChoice } from './CropDialog';
import { DropHint, ProgressBar, useFileDrop, type Progress } from './transfer';
import { Engine, type Tool } from '../editor/engine';
import * as G from '../editor/geom';
import { TAG_COLORS, mergeNets, netMembers, netOf, newNetEnt, pruneEmptyNets } from '../editor/model';
import { drawKnownLinks, exportNetlist, importNetlist, parseNetlist, type ImportResult } from '../editor/netlist';
import { flipSide, isTempRef, renamePin, startAt, withPins, type Shape } from '../editor/component';
import { footprintError, spanPin, type FullSpec } from '../editor/footprint';

/** 道具の説明（ボタンの title と、道具を選んだときの案内）。 */
const TOOL_HINT: Partial<Record<Tool, string>> = {
  trace: '配線（実線）：写真に見えている銅箔をなぞります',
  link: '結線（点線）：写真では見えないつながりを、ピン・ビアどうしで結びます',
  via: 'ビア：空いた所を押すと置きます。置いてあるビアは、ドラッグか矢印キーで動かせます',
  pad: 'ピン：空いた所を押すと置きます。置いてあるピンは、ドラッグか矢印キーで動かせます',
};

/** ボタンの文字の下に出しておく線の見本。title はタッチ端末では見えず、選んだあとの案内では選ぶ前に見分けられないため。 */
const TOOL_LINE: Partial<Record<Tool, string>> = { trace: 'line-solid', link: 'line-dotted' };

const TOOLS: Array<[Tool, string, string]> = [
  ['select', '選択', 'V'], ['trace', '配線', 'T'], ['via', 'ビア', 'A'], ['pad', 'ピン', 'P'], ['link', '結線', 'K'],
  ['component', '部品', 'U'], ['assign', 'ネット割当', 'N'], ['align', '位置合わせ', 'R'], ['note', 'メモ', 'M'],
];

export function EditorPage({ src, user, pid, bid }: { src: DataSource; user: UserInfo; pid: string; bid: string }) {
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [err, setErr] = useState('');
  const host = useRef<HTMLDivElement>(null);
  const [eng, setEng] = useState<Engine | null>(null);
  const [, bump] = useReducer((x: number) => x + 1, 0);

  useEffect(() => {
    let alive = true, engine: Engine | null = null, store: BoardStore | null = null;
    (async () => {
      try {
        const p = await src.getProject(pid);
        const board = p.boards.find((b) => b.id === bid);
        if (!board) throw new Error('基板が見つかりません');
        store = new BoardStore(src, pid, bid, p.role === 'viewer');
        await store.load();
        if (!alive || !host.current) return;
        setProject(p);
        engine = new Engine(host.current, store, board, src, pid);
        engine.author = user.login;
        engine.onUi(bump);
        store.subscribe(bump);
        store.startPolling();
        setEng(engine);
      } catch (e) { setErr((e as Error).message); }
    })();
    const beforeUnload = (e: BeforeUnloadEvent) => { if (store?.hasUnsaved()) { void store.flush(); e.preventDefault(); } };
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      alive = false;
      window.removeEventListener('beforeunload', beforeUnload);
      void store?.flush();
      store?.stopPolling();
      engine?.destroy();
    };
  }, [pid, bid]);

  const board = project?.boards.find((b) => b.id === bid);
  // iPad・狭い画面では、左右の欄は出さず、上のボタンで開く引き出しにする（CSS の .compact）。
  const [drawer, setDrawer] = useState<'' | 'left' | 'right'>('');
  const toggle = (d: 'left' | 'right') => setDrawer((cur) => (cur === d ? '' : d));
  return (
    <div className="editor">
      {eng && board && project ? <TopBar eng={eng} project={project} board={board} src={src} pid={pid} drawer={drawer} onDrawer={toggle} onBoard={(b) => { eng.board = b; setProject({ ...project, boards: project.boards.map((x) => (x.id === b.id ? b : x)) }); }} /> : <div className="ed-top"><a className="btn small" href={`#/p/${pid}`}>← 戻る</a>{err && <span className="error">{err}</span>}</div>}
      <div className={'ed-body' + (drawer ? ` open-${drawer}` : '')}>
        {eng && <LeftPanel eng={eng} src={src} pid={pid} bid={bid} onClose={() => setDrawer('')} />}
        <div className="ed-vp-wrap">
          <div ref={host} className="vp-host" />
          {eng && <Overlay eng={eng} />}
        </div>
        {eng && <RightPanel eng={eng} onClose={() => setDrawer('')} />}
      </div>
      {eng && <StatusBar eng={eng} />}
    </div>
  );
}

/* ================= 上のバー ================= */
function TopBar({ eng, project, board, src, pid, onBoard, drawer, onDrawer }: { eng: Engine; project: ProjectDetail; board: BoardMeta; src: DataSource; pid: string; onBoard: (b: BoardMeta) => void; drawer: '' | 'left' | 'right'; onDrawer: (d: 'left' | 'right') => void }) {
  const [dlg, setDlg] = useState<'' | 'netlist' | 'layers' | 'help'>('');
  const ro = eng.readonly;
  return (
    <div className="ed-top">
      <a className="btn small" href={`#/p/${pid}`} title="プロジェクトへ">←</a>
      <button className={'btn small drawer-toggle' + (drawer === 'left' ? ' on' : '')} onClick={() => onDrawer('left')} title="写真・層">写真・層</button>
      <select className="board-sel" value={board.id} onChange={(e) => { location.hash = `/p/${pid}/b/${e.target.value}`; }}>
        {project.boards.map((b) => <option key={b.id} value={b.id}>{project.name} / {b.name}</option>)}
      </select>
      <div className="tools">
        {TOOLS.filter(([t]) => !ro || t === 'select').map(([t, label, key]) => (
          <button key={t} className={'btn tool' + (eng.tool === t ? ' on' : '')} title={`${TOOL_HINT[t] ?? label} (${key})`}
            onClick={() => eng.setTool(t)}><span className={TOOL_LINE[t]}>{label}</span></button>
        ))}
      </div>
      <select className="layer-sel" value={eng.activeLayer} title="描く層 (L)" onChange={(e) => { eng.activeLayer = e.target.value; eng.request(); eng.emitUi(); }}>
        {board.layers.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
      </select>
      {!ro && <><button className="btn small" disabled={!eng.store.canUndo()} onClick={() => eng.store.undo()} title="元に戻す (⌘Z)">↶</button>
        <button className="btn small" disabled={!eng.store.canRedo()} onClick={() => eng.store.redo()} title="やり直し (⇧⌘Z)">↷</button></>}
      <span className="grow" />
      <button className={'btn small drawer-toggle' + (drawer === 'right' ? ' on' : '')} onClick={() => onDrawer('right')} title="選択中のもの・メモ・ネット">
        {eng.sel || eng.selNet ? '● ' : ''}詳細・ネット
      </button>
      <button className="btn small" onClick={() => setDlg('netlist')}>ネットリスト</button>
      {!ro && <button className="btn small" onClick={() => setDlg('layers')}>層の構成</button>}
      <button className="btn small" onClick={() => setDlg('help')}>？</button>
      {dlg === 'netlist' && <NetlistDialog eng={eng} board={board} onClose={() => setDlg('')} />}
      {dlg === 'layers' && <LayersDialog board={board} onClose={() => setDlg('')} onSave={async (layers) => { const b = await src.updateBoard(pid, board.id, { layers }); onBoard(b); setDlg(''); }} />}
      {dlg === 'help' && <HelpDialog onClose={() => setDlg('')} />}
    </div>
  );
}

/* ================= 左：写真・層 ================= */
function LeftPanel({ eng, src, pid, bid, onClose }: { eng: Engine; src: DataSource; pid: string; bid: string; onClose: () => void }) {
  const [busy, setBusy] = useState<Progress | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [pendingFiles, setPendingFiles] = useState<File[] | null>(null);
  const [cropReq, setCropReq] = useState<null | { url: string; imgW: number; imgH: number; auto: Rect; name: string; index: number; count: number; resolve: (c: CropChoice) => void }>(null);
  const photos = eng.photos();
  const ro = eng.readonly;
  const active = eng.activePhoto ? eng.store.get(eng.activePhoto, 'photo') : undefined;

  async function addPhotos(files: File[], side: ViewSide) {
    setPendingFiles(null);
    const r = eng.root.getBoundingClientRect();
    let order = photos.length ? Math.max(...photos.map((p) => p.data.order)) + 1 : 0;
    let restAuto = false;
    // 1 枚 = 探す・圧縮・アップロードの 3 段階
    const total = files.length * 3;
    let done = 0;
    const step = (label: string) => setBusy({ label, done: done++, total });
    for (const [fi, f] of files.entries()) {
      const base = fi * 3;
      let bmp: ImageBitmap | null = null;
      try {
        if (!/^image\/(jpeg|png|webp|gif|bmp|tiff|avif)$/.test(f.type)) throw new Error('JPEG・PNG・WebP などの画像にしてください（HEIC は不可）');
        done = base; step(`基板を探しています: ${f.name}`);
        bmp = await createImageBitmap(f, { imageOrientation: 'from-image' });
        const auto = await detectBoard(bmp);
        let rect: Rect | undefined = auto;
        if (!restAuto) {
          const url = URL.createObjectURL(f);
          const choice = await new Promise<CropChoice>((resolve) => setCropReq({ url, imgW: bmp!.width, imgH: bmp!.height, auto, name: f.name, index: fi, count: files.length, resolve }));
          setCropReq(null);
          URL.revokeObjectURL(url);
          if (choice.kind === 'cancel') { bmp.close(); continue; }
          if (choice.kind === 'full') rect = undefined;
          else { rect = choice.rect; restAuto = choice.restAuto; }
        }
        step(`圧縮中: ${f.name}`);
        const c = await compressImage(f, rect, bmp);
        bmp.close(); bmp = null;
        if (c.blob.size > LIMITS.maxPhotoBytes) throw new Error(`大きすぎます（${(LIMITS.maxPhotoBytes / 1048576).toFixed(0)} MB まで）`);
        const { w, h } = c;
        step(`アップロード中: ${f.name}（${mb(c.before)} → ${mb(c.after)}）`);
        const id = newId('ph');
        const blobKey = await src.uploadPhoto(pid, bid, id, c.blob);
        // 画面中央に、幅が画面の 6 割になる大きさで置く。裏は表から透かした向き（左右反転）。
        const s = (r.width * 0.6) / eng.view.s / w;
        const ctr = eng.s2w(r.width / 2, r.height / 2);
        let H = G.mul(G.translate(ctr[0] - (w * s) / 2, ctr[1] - (h * s) / 2), G.scale(s));
        if (side === 'bottom') H = G.mul(H, G.mul(G.translate(w, 0), G.MIRROR_X));
        const data: PhotoData = { name: f.name, blobKey, side, w, h, H: G.normalize(H), pairs: [], alignMode: 'auto', mirrored: side === 'bottom', opacity: 1, visible: true, order: order++, crop: { x: c.offset[0], y: c.offset[1], scale: c.scale } };
        eng.store.transact((wr) => wr.put({ id, kind: 'photo', data }));
        eng.activePhoto = id;
      } catch (e) { bmp?.close(); eng.toast(`${f.name}: ${(e as Error).message}`); }
    }
    setBusy(null);
    if (photos.length) eng.setTool('align');
    else eng.fit();
  }

  const upd = (ph: Ent<'photo'>, patch: Partial<PhotoData>, refit = false) => eng.updatePhoto(ph, patch, refit);
  // 画像を落とすと、表か裏かを聞いてから追加する。
  const dragging = useFileDrop((f) => { const imgs = f.filter((x) => x.type.startsWith('image/')); if (imgs.length) setPendingFiles(imgs); else eng.toast('画像ファイルではありません'); }, !ro && !busy && !cropReq);

  return (
    <div className="ed-left panel">
      <button className="btn small drawer-close" onClick={onClose}>✕ 閉じる</button>
      <h4>写真 <span className="mut">（上ほど手前）</span></h4>
      {photos.map((ph, i) => (
        <div key={ph.id} className={'row' + (ph.id === eng.activePhoto ? ' sel' : '')} onClick={() => { eng.activePhoto = ph.id; eng.emitUi(); eng.request(); }}>
          <input type="checkbox" checked={ph.data.visible} disabled={ro} onClick={(e) => e.stopPropagation()} onChange={(e) => upd(ph, { visible: e.target.checked })} title="表示" />
          <span className="grow ell" title={ph.data.name}>{eng.solo === ph.id ? '▶ ' : ''}{ph.data.name}</span>
          <span className="chip" title="どちら側から撮った写真か" onClick={(e) => { e.stopPropagation(); if (!ro) upd(ph, { side: ph.data.side === 'top' ? 'bottom' : 'top' }); }}>{ph.data.side === 'top' ? '表' : '裏'}</span>
          <input type="range" min={0} max={1} step={0.05} value={ph.data.opacity} disabled={ro} onClick={(e) => e.stopPropagation()} onChange={(e) => upd(ph, { opacity: +e.target.value })} title="不透明度" />
          <button className="icon" title="1 枚だけ表示" onClick={(e) => { e.stopPropagation(); eng.setSolo(eng.solo === ph.id ? null : ph.id); }}>◉</button>
          {!ro && i > 0 && <button className="icon" title="手前へ" onClick={(e) => { e.stopPropagation(); const prev = photos[i - 1]; eng.store.transact((w) => { w.put({ ...ph, data: { ...ph.data, order: prev.data.order } }); w.put({ ...prev, data: { ...prev.data, order: ph.data.order } }); }); }}>▲</button>}
        </div>
      ))}
      {!photos.length && <div className="mut small">まだ写真がありません。</div>}
      <div className="hstack wrap">
        {!ro && <button className="btn small" onClick={() => fileRef.current?.click()}>写真を追加</button>}
        <button className="btn small" onClick={() => eng.setSolo(null)}>全部表示</button>
        <button className="btn small" onClick={() => eng.cycleSolo(-1)}>◀</button>
        <button className="btn small" onClick={() => eng.cycleSolo(1)}>▶</button>
      </div>
      <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={(e) => { if (e.target.files?.length) setPendingFiles([...e.target.files]); e.target.value = ''; }} />
      {pendingFiles && (
        <div className="note">
          {pendingFiles.length} 枚をどちら側の写真として追加しますか？
          <div className="hstack"><button className="btn small primary" onClick={() => void addPhotos(pendingFiles, 'top')}>表（部品面）</button>
            <button className="btn small primary" onClick={() => void addPhotos(pendingFiles, 'bottom')}>裏（はんだ面）</button>
            <button className="btn small" onClick={() => setPendingFiles(null)}>やめる</button></div>
        </div>
      )}
      <ProgressBar p={busy} />
      <DropHint show={dragging} text="ここに落とすと写真を追加します" />
      {cropReq && <CropDialog {...cropReq} onDone={cropReq.resolve} />}
      {active && !ro && (
        <details className="photo-detail" open={eng.tool === 'align'}>
          <summary>位置合わせ：{active.data.name}</summary>
          <div className="mut small">「位置合わせ」ツールで、① 位置の分かっている点（ビア・ピン、または他の写真で見えている点）を押し、② この写真の上で同じ点を押します。2〜3 組で回転・拡大、4 組以上で斜め写真の歪みまで合わせます。キーボードでは矢印・[ ]・- = で微調整できます。</div>
          <div className="field"><label>方式</label>
            <select value={active.data.alignMode} onChange={(e) => upd(active, { alignMode: e.target.value as PhotoData['alignMode'] }, true)}>
              <option value="auto">自動</option><option value="sim">相似</option><option value="affine">アフィン</option><option value="homo">射影</option>
            </select></div>
          {active.data.pairs.map((p, i) => {
            const e = G.dist(p.world, G.apply(active.data.H, p.px[0], p.px[1]));
            return <div key={i} className="row"><span className="grow">#{i + 1} 誤差 {e.toFixed(1)}</span><button className="icon" onClick={() => upd(active, { pairs: active.data.pairs.filter((_, j) => j !== i) }, true)}>✕</button></div>;
          })}
          <div className="hstack wrap">
            <button className="btn small" onClick={() => eng.setTool('align')}>位置合わせを始める</button>
            <button className="btn small" onClick={() => { const r = eng.root.getBoundingClientRect(); const c = eng.s2w(r.width / 2, r.height / 2); upd(active, { mirrored: !active.data.mirrored, H: G.normalize(G.mul(G.about(c, G.MIRROR_X), active.data.H)) }); }}>左右反転</button>
            <button className="btn small" onClick={() => eng.nudgePhoto(G.rotate(Math.PI / 2))}>90° 回転</button>
            <button className="btn small" onClick={() => { if (confirm('対応点を全部消します（位置はそのまま）')) upd(active, { pairs: [] }); }}>対応点を消す</button>
            <button className="btn small danger" onClick={() => { if (confirm(`写真「${active.data.name}」を削除します`)) { eng.store.transact((w) => w.remove(active.id)); eng.activePhoto = null; } }}>削除</button>
          </div>
        </details>
      )}
      <h4>層</h4>
      {eng.board.layers.map((l) => (
        <div key={l.id} className={'row' + (eng.activeLayer === l.id ? ' sel' : '')} onClick={() => { eng.activeLayer = l.id; eng.request(); eng.emitUi(); }}>
          <input type="checkbox" checked={!eng.hiddenLayers.has(l.id)} onClick={(e) => e.stopPropagation()} onChange={(e) => { eng.viewLayer = null; if (e.target.checked) eng.hiddenLayers.delete(l.id); else eng.hiddenLayers.add(l.id); eng.request(); eng.emitUi(); }} />
          <span className="sw" style={{ background: l.color }} />
          <span className="grow">{l.name}</span>
          <span className="mut small">{l.side === 'top' ? '表' : l.side === 'bottom' ? '裏' : '内層'}</span>
        </div>
      ))}
      <label className="small"><input type="checkbox" checked={eng.dimOtherLayers} onChange={(e) => { eng.dimOtherLayers = e.target.checked; eng.request(); eng.emitUi(); }} /> 描く層以外を薄く</label>
    </div>
  );
}

const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

/* ================= 右：選択中・ネット ================= */
function RightPanel({ eng, onClose }: { eng: Engine; onClose: () => void }) {
  const [filter, setFilter] = useState('');
  const st = eng.store, ro = eng.readonly;
  const sel = eng.sel ? st.get(eng.sel) : undefined;
  const nets = st.all('net');
  const memberInfo = useMemo(() => {
    const m = new Map<string, { count: number; labels: string[] }>();
    for (const e of st.values()) {
      const n = netOf(e);
      if (!n) continue;
      const x = m.get(n) ?? m.set(n, { count: 0, labels: [] }).get(n)!;
      x.count++;
      const l = eng.displayLabel(e);
      if (l) x.labels.push(l);
    }
    return m;
  }, [st.version]);
  const f = filter.toLowerCase();
  const shown = nets.filter((n) => !f || n.data.name.toLowerCase().includes(f) || memberInfo.get(n.id)?.labels.some((l) => l.toLowerCase().includes(f)))
    .sort((a, b) => a.data.name.localeCompare(b.data.name, 'ja', { numeric: true }));

  return (
    <div className="ed-right panel">
      <button className="btn small drawer-close" onClick={onClose}>✕ 閉じる</button>
      <h4>選択中</h4>
      {sel ? <Props eng={eng} e={sel} /> : eng.selNet && st.get(eng.selNet, 'net') ? <NetProps eng={eng} n={st.get(eng.selNet, 'net')!} labels={memberInfo.get(eng.selNet)?.labels ?? []} /> : <div className="mut small">なし（部品・配線を押すと、つながっているもの全体が光ります）</div>}
      <NotesSection eng={eng} />
      <h4 className="row-between">ネット {!ro && <button className="btn small" onClick={() => { const name = prompt('ネット名', '') ?? undefined; if (name === undefined) return; st.transact((w) => { const n = newNetEnt(st, name || undefined); w.put(n); eng.selNet = n.id; eng.sel = null; }); }}>＋</button>}</h4>
      <input className="filter" placeholder="名前・ピンで絞り込み" value={filter} onChange={(e) => setFilter(e.target.value)} />
      <div className="nets">
        {shown.map((n) => {
          const info = memberInfo.get(n.id);
          return (
            <div key={n.id} className={'row' + (eng.selNet === n.id ? ' sel' : '')}
              onClick={() => { eng.selNet = eng.selNet === n.id ? null : n.id; eng.sel = null; eng.request(); eng.emitUi(); }}
              onDoubleClick={() => eng.zoomToNet(n.id)}
              onMouseEnter={() => { eng.hover = { net: n.id, id: null }; eng.request(); }}
              onMouseLeave={() => { eng.hover = { net: null, id: null }; eng.request(); }}>
              <span className="sw" style={{ background: eng.netColor(n.id) }} />
              <span className="grow ell"><b>{n.data.name}</b> <span className="mut small">{n.data.conf}</span><br /><span className="mut small">{info?.labels.slice(0, 6).join(', ') || `${info?.count ?? 0} 個`}</span></span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function NotesSection({ eng }: { eng: Engine }) {
  const notes = eng.store.all('note');
  // id の先頭は作った時刻（newId）なので、id の逆順で新しいものが上に来る。
  const open = notes.filter((n) => !n.data.resolved).sort((a, b) => b.id.localeCompare(a.id));
  if (!notes.length) return null;
  const set = (m: Engine['notesMode']) => { eng.notesMode = m; eng.request(); eng.emitUi(); };
  return (
    <>
      <h4 className="row-between">メモ {open.length > 0 && <span className="badge">{open.length}</span>}
        <select className="small" value={eng.notesMode} onChange={(e) => set(e.target.value as Engine['notesMode'])}>
          <option value="open">未解決を表示</option><option value="all">全部表示</option><option value="none">隠す</option>
        </select>
      </h4>
      <div className="notes">
        {open.slice(0, 50).map((n) => (
          <div key={n.id} className={'row' + (eng.sel === n.id ? ' sel' : '')} onClick={() => eng.showNote(n.id)}>
            <span className="sw" style={{ background: n.data.color ?? '#ffb020' }} />
            <span className="grow ell"><b className="small">{n.data.author}</b> <span className="small">{n.data.text.split('\n')[0]}</span></span>
          </div>
        ))}
        {!open.length && <div className="mut small">未解決のメモはありません</div>}
      </div>
    </>
  );
}

function NetProps({ eng, n, labels }: { eng: Engine; n: Ent<'net'>; labels: string[] }) {
  const st = eng.store, ro = eng.readonly;
  const set = (patch: Partial<Ent<'net'>['data']>) => st.transact((w) => w.put({ ...n, data: { ...n.data, ...patch } }));
  return (
    <div>
      <div className="field"><label>名前</label><input defaultValue={n.data.name} key={n.id + n.data.name} disabled={ro} onBlur={(e) => e.target.value !== n.data.name && set({ name: e.target.value })} /></div>
      <div className="field"><label>色</label>
        <label className="small"><input type="checkbox" checked={!n.data.color} disabled={ro} onChange={(e) => set({ color: e.target.checked ? '' : eng.netColor(n.id) })} /> 自動</label>
        <input type="color" value={eng.netColor(n.id)} disabled={ro} onChange={(e) => set({ color: e.target.value })} />
      </div>
      <div className="field"><label>確度</label><select value={n.data.conf} disabled={ro} onChange={(e) => set({ conf: e.target.value as Confidence })}>{CONFIDENCES.map((c) => <option key={c} value={c}>{c || '（未設定）'}</option>)}</select></div>
      <div className="field"><label>メモ</label><textarea defaultValue={n.data.note} key={n.id + 'note'} rows={3} disabled={ro} onBlur={(e) => e.target.value !== n.data.note && set({ note: e.target.value })} /></div>
      <div className="mut small">部品: {labels.join(', ') || '（名前付きのピンなし）'}</div>
      <div className="hstack wrap">
        <button className="btn small" onClick={() => eng.zoomToNet(n.id)}>表示</button>
        {!ro && <button className="btn small" title="このネットの配線を水平・垂直・45° にそろえる" onClick={() => { const r = eng.straighten(st.all('trace').filter((t) => t.data.net === n.id).map((t) => t.id)); eng.toast(`${r.changed} 本の角度を整えました（${r.skipped} 本はそのまま）`); }}>角度を整える</button>}
        {!ro && <button className="btn small" onClick={() => { const k = drawKnownLinks(st, n.id); eng.toast(k ? `結線を ${k} 本引きました` : 'つながっていない部分はありません'); }}>未接続を結線</button>}
        {!ro && <button className="btn small" onClick={() => { const t = prompt('統合先のネット名'); const k = st.all('net').find((x) => x.data.name === t); if (!k) { if (t) alert('見つかりません'); return; } st.transact((w) => mergeNets(st, w, k.id, n.id)); eng.selNet = k.id; }}>別ネットに統合</button>}
        {!ro && <button className="btn small danger" onClick={() => { if (!confirm(`ネット「${n.data.name}」を削除します（配線などは残り、ネット未割当になります）`)) return; st.transact((w) => { for (const e of netMembers(st, n.id)) w.put({ ...e, data: { ...e.data, net: null } } as AnyEnt); w.remove(n.id); }); eng.selNet = null; }}>削除</button>}
      </div>
    </div>
  );
}

function Props({ eng, e }: { eng: Engine; e: AnyEnt }) {
  const st = eng.store, ro = eng.readonly;
  const put = (data: object) => st.transact((w) => w.put({ ...e, data: { ...e.data, ...data } } as AnyEnt));
  const netSel = (e.kind === 'trace' || e.kind === 'via' || e.kind === 'pad' || e.kind === 'link') && (
    <div className="field"><label>ネット</label>
      <select value={e.data.net ?? ''} disabled={ro} onChange={(ev) => {
        const v = ev.target.value;
        st.transact((w) => {
          let id: string | null = v || null;
          if (v === '__new') { const n = newNetEnt(st, prompt('ネット名', '') || undefined); w.put(n); id = n.id; }
          w.put({ ...e, data: { ...e.data, net: id } } as AnyEnt);
          pruneEmptyNets(st, w);
        });
      }}>
        <option value="">（なし）</option>
        {st.all('net').sort((a, b) => a.data.name.localeCompare(b.data.name, 'ja', { numeric: true })).map((n) => <option key={n.id} value={n.id}>{n.data.name}</option>)}
        <option value="__new">＋ 新しいネット</option>
      </select></div>
  );
  const name = { trace: '配線（写真に見える銅箔）', via: 'ビア', pad: 'ピン', link: '結線（見えない区間）', component: '部品', net: 'ネット', photo: '写真', note: '吹き出しメモ' }[e.kind];
  return (
    <div>
      <div className="mut small">{name}</div>
      {(e.kind === 'via' || e.kind === 'pad') && !(e.kind === 'pad' && e.data.comp) && (
        <div className="field"><label>名前</label><input key={e.id} defaultValue={e.data.label} placeholder="例: IC1-50 /CS0" disabled={ro} onBlur={(ev) => ev.target.value.trim() !== e.data.label && put({ label: ev.target.value.trim() })} /></div>
      )}
      {e.kind === 'pad' && e.data.comp && <PinNumber eng={eng} p={e} />}
      {netSel}
      {e.kind === 'trace' && (
        <div className="field"><label>層</label><select value={e.data.layer} disabled={ro} onChange={(ev) => put({ layer: ev.target.value })}>{eng.board.layers.map((l: Layer) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>
      )}
      {e.kind === 'via' && eng.board.layers.length > 2 && (
        <div className="field"><label>層</label>
          <select value={e.data.fromLayer ?? ''} disabled={ro} onChange={(ev) => put({ fromLayer: ev.target.value || null })}><option value="">貫通</option>{eng.board.layers.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select>
          〜<select value={e.data.toLayer ?? ''} disabled={ro} onChange={(ev) => put({ toLayer: ev.target.value || null })}><option value="">貫通</option>{eng.board.layers.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></div>
      )}
      {e.kind === 'pad' && (
        <div className="field"><label>種類</label><select value={e.data.layer ?? ''} disabled={ro} onChange={(ev) => put({ layer: ev.target.value || null })}><option value="">スルーホール</option>{eng.board.layers.filter((l) => l.side !== 'inner').map((l) => <option key={l.id} value={l.id}>表面実装（{l.name}）</option>)}</select></div>
      )}
      {e.kind === 'trace' && !ro && (
        <div className="hstack wrap">
          <button className="btn small" title="線分を水平・垂直・45° にそろえる（両端は動かさない。大きく動くときは変えない）" onClick={() => { const r = eng.straighten([e.id]); eng.toast(r.changed ? '角度を整えました' : '整えられませんでした（すでにそろっているか、動きが大きすぎます）'); }}>角度を整える</button>
        </div>
      )}
      {(e.kind === 'trace' || e.kind === 'note' || ((e.kind === 'via' || e.kind === 'pad') && eng.canMove(e))) && !ro && <Nudge eng={eng} what={e.kind === 'trace' && eng.selVtx !== null ? `折れ点 ${eng.selVtx + 1}` : '全体'} />}
      {(e.kind === 'via' || (e.kind === 'pad' && !e.data.comp)) && !ro && !eng.canMove(e) && (
        <div className="field"><label>位置</label><button className="btn small" title={`${name}は「${name}」の道具のときだけ動かせます`} onClick={() => eng.setTool(e.kind === 'via' ? 'via' : 'pad')}>{name}の道具にして動かす</button></div>
      )}
      {(e.kind === 'trace' || e.kind === 'link') && (
        <div className="field"><label>太さ</label>
          <input type="range" min={0.5} max={6} step={0.25} value={e.data.weight ?? 1} disabled={ro} onChange={(ev) => put({ weight: +ev.target.value === 1 ? null : +ev.target.value })} />
          <span className="mut small">×{(e.data.weight ?? 1).toFixed(2).replace(/\.?0+$/, '')}</span>
        </div>
      )}
      {e.kind === 'link' && (
        <div className="field"><label>根拠</label><select value={e.data.conf} disabled={ro} onChange={(ev) => put({ conf: ev.target.value })}>{CONFIDENCES.map((c) => <option key={c} value={c}>{c || '（未設定）'}</option>)}</select></div>
      )}
      {(e.kind === 'via' || e.kind === 'pad') && (
        <>
          <div className="field"><label>大きさ</label><input type="range" min={2} max={60} step={0.5} value={e.data.r ?? eng.defaultR(e)} disabled={ro} onChange={(ev) => put({ r: +ev.target.value })} /></div>
          <div className="field"><label>色</label><div className="pal">
            <span className={'sw none' + (!e.data.tag ? ' on' : '')} onClick={() => !ro && put({ tag: null })}>×</span>
            {TAG_COLORS.map((c) => <span key={c} className={'sw' + (e.data.tag === c ? ' on' : '')} style={{ background: c }} onClick={() => !ro && put({ tag: c })} />)}
          </div></div>
        </>
      )}
      {e.kind === 'note' && (
        <>
          <div className="mut small">{e.data.author}{e.data.ref && st.get(e.data.ref) ? ` ・ ${eng.displayLabel(st.get(e.data.ref)!) || st.get(e.data.ref)!.kind} について` : ''}</div>
          <div className="field"><label>本文</label><textarea key={e.id + e.data.text} defaultValue={e.data.text} rows={6} disabled={ro} onBlur={(ev) => ev.target.value.trim() && ev.target.value !== e.data.text && put({ text: ev.target.value })} /></div>
          {!ro && <div className="hstack wrap">
            <button className="btn small" onClick={() => put({ resolved: !e.data.resolved })}>{e.data.resolved ? '未解決に戻す' : '✓ 解決'}</button>
            <button className="btn small" onClick={() => { const t = prompt('返信'); if (t?.trim()) put({ text: `${e.data.text}\n— ${eng.author}: ${t.trim()}`, resolved: false }); }}>返信</button>
          </div>}
          <div className="mut small">吹き出しをドラッグで移動、Delete で削除。</div>
        </>
      )}
      {e.kind === 'component' && (
        <>
          <div className="field"><label>部品番号</label><input key={e.id + e.data.ref} defaultValue={isTempRef(e.data.ref) ? '' : e.data.ref} placeholder={isTempRef(e.data.ref) ? `未入力（仮に ${e.data.ref}）。例: IC1` : ''} disabled={ro} onBlur={(ev) => { if (!eng.renameComponent(e.id, ev.target.value.trim())) ev.target.value = isTempRef(e.data.ref) ? '' : e.data.ref; }} /></div>
          <div className="field"><label>型番</label><input key={e.id + 'v'} defaultValue={e.data.value} disabled={ro} onBlur={(ev) => ev.target.value !== e.data.value && put({ value: ev.target.value })} /></div>
          <div className="mut small">{e.data.footprint.kind.toUpperCase()} {e.data.footprint.pins} ピン{e.data.place.mirror ? '・裏面実装' : ''}</div>
          {!ro && <PartShape eng={eng} e={e} />}
        </>
      )}
      {'note' in e.data && <div className="field"><label>メモ</label><textarea key={e.id + 'n'} rows={2} defaultValue={(e.data as { note: string }).note} disabled={ro} onBlur={(ev) => put({ note: ev.target.value })} /></div>}
      <div className="hstack wrap">
        {netOf(e) && <button className="btn small" onClick={() => { eng.selNet = netOf(e); eng.sel = null; eng.emitUi(); eng.request(); }}>ネットを表示</button>}
        {e.kind === 'pad' && e.data.comp && <button className="btn small" onClick={() => { eng.sel = e.data.comp; eng.emitUi(); eng.request(); }}>部品を選択</button>}
        {!ro && !(e.kind === 'pad' && e.data.comp) && <button className="btn small danger" onClick={() => eng.deleteSelected()}>削除</button>}
      </div>
    </div>
  );
}

/* ================= 画面上の操作ボタン（タッチ・Pencil 用） ================= */
function Overlay({ eng }: { eng: Engine }) {
  const cands = eng.linkCandidates();
  const busy = eng.trace || eng.linkStart || eng.linkPick || eng.comp?.clicks.length || eng.alignPend;
  const prompt = eng.comp ? `部品を置く：${eng.compPrompt()}` : eng.alignPend ? 'この写真の上で、同じ点を押してください' : cands.length ? 'この配線の先の、どれと結びますか？（画面の番号の印を押しても選べます）' : eng.linkStart ? 'もう一方の端のピン・ビアを押してください（配線を押すと、その先のピン・ビアから選べます）' : eng.bendInNode ? 'ビア・ピンの丸の中の、曲げたい位置を押してください（確定せずに続けて描けます）' : eng.trace ? 'ビア・ピン・配線に着くと自動で確定します' : TOOL_HINT[eng.tool] ?? '';
  return (
    <>
      <div className="vp-top">
        {prompt && <div className="hint-bubble">{prompt}</div>}
        {eng.tool === 'link' && !eng.readonly && (
          <div className="linkbar">
            {cands.map((n, i) => <button key={n.id} className="btn small" onClick={() => eng.linkTo(n.id)}><b>{i + 1}</b> {eng.displayLabel(n) || (n.kind === 'via' ? 'ビア' : 'ピン')}</button>)}
            <label title="これから引く結線に付ける根拠。引いたあとも、結線を選べば右の欄で変えられます">根拠 <select value={eng.linkConf} onChange={(ev) => eng.setLinkConf(ev.target.value as Confidence)}>{CONFIDENCES.map((c) => <option key={c} value={c}>{c || '（未設定）'}</option>)}</select></label>
          </div>
        )}
        {eng.comp && !eng.readonly && <PartBar eng={eng} spec={eng.comp.spec} />}
        {eng.message && <div className="toast">{eng.message}</div>}
      </div>
      <div className="actionbar">
        {busy && <button className="btn" onClick={() => (eng.trace ? eng.finishTrace(null) : eng.cancel())}>{eng.trace ? '確定' : '完了'}</button>}
        {eng.tool === 'trace' && !eng.readonly && <button className={'btn' + (eng.bendInNode ? ' on' : '')} onClick={() => eng.toggleBend()} title="次に押すビア・ピンの丸の中に、確定せずに曲がり角を置く（B）">丸の中で曲げる</button>}
        {(eng.trace || eng.comp?.clicks.length) && <button className="btn" onClick={() => eng.backstep()}>1 点戻す</button>}
        {busy && <button className="btn" onClick={() => eng.cancel()}>取消</button>}
        {!eng.readonly && <button className="btn" onClick={() => eng.store.undo()} disabled={!eng.store.canUndo()}>↶</button>}
        <button className="btn" onClick={() => eng.cycleViewLayer()} title="表示する配線の層を切り替え（S）：全層 → 1 層ずつ">{eng.viewLayerLabel()}</button>
        <button className="btn" onClick={() => eng.cycleLayer()} title="描く層を切り替え">{eng.layerOf(eng.activeLayer)?.name ?? '層'}</button>
        <button className="btn" onClick={() => eng.cycleSolo(-1)}>◀写真</button>
        <button className="btn" onClick={() => eng.cycleSolo(1)}>写真▶</button>
        <button className="btn" onPointerDown={() => eng.setPeek(true)} onPointerUp={() => eng.setPeek(false)} onPointerLeave={() => eng.setPeek(false)} disabled={!eng.prevSolo || !eng.solo}>見比べ</button>
        <button className="btn" onClick={() => eng.fit()}>全体</button>
        {eng.sel && !eng.readonly && <button className="btn danger" onClick={() => eng.deleteSelected()}>削除</button>}
      </div>
    </>
  );
}

function StatusBar({ eng }: { eng: Engine }) {
  const st = eng.store;
  const sync = { idle: '保存済み', saving: '保存中…', error: '保存に失敗（再試行します）', offline: '接続できません' }[st.syncState];
  return (
    <div className="ed-status">
      <span>倍率 {(eng.view.s * 100).toFixed(0)}%</span>
      <span title="線の濃さ（描く層以外を薄くしている線も含めて。このブラウザに覚えます）">濃さ <input type="range" className="mini-range" min={0.4} max={2.5} step={0.1} value={eng.lineAlpha} onChange={(ev) => eng.setLineAlpha(+ev.target.value)} /> ×{eng.lineAlpha.toFixed(1)}</span>
      <span title="配線・結線の太さ（画面全体・一時的。保存しない）">線 <input type="range" className="mini-range" min={0.5} max={6} step={0.25} value={eng.lineScale} onChange={(ev) => { eng.lineScale = +ev.target.value; eng.emitUi(); eng.request(); }} /> ×{eng.lineScale}</span>
      <span>x {eng.cursorWorld[0].toFixed(0)} y {eng.cursorWorld[1].toFixed(0)}</span>
      {eng.penMode && <span title="Pencil を使ったので、指は画面移動と選択だけにしています">✏️ Pencil モード <button className="link" onClick={() => { eng.penMode = false; eng.emitUi(); }}>解除</button></span>}
      {eng.readonly && <span className="badge">閲覧のみ</span>}
      <span className="grow" />
      {st.liveConnected && (
        <span className="peers" title={'この基板を開いている端末\n' + st.peers.map((x) => `${x.login}（${x.device}）${x.cid === st.clientId ? ' ← この画面' : ''}`).join('\n')}>
          ● 同時編集 {st.peers.length} 台{st.peers.length > 1 ? `：${st.peers.filter((x) => x.cid !== st.clientId).map((x) => x.device).join('・')}` : ''}
        </span>
      )}
      <span className={st.syncState === 'error' || st.syncState === 'offline' ? 'error' : 'mut'} title={st.syncError}>{sync}</span>
    </div>
  );
}

/* ================= ダイアログ ================= */
function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="modal-bg" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal"><div className="row-between"><h3>{title}</h3><button className="icon" onClick={onClose}>✕</button></div>{children}</div>
    </div>
  );
}

const PKG: Array<[FullSpec['kind'], string]> = [['qfp', 'QFP（4 辺）'], ['sop', 'SOP / SOIC / TSSOP（2 辺・表面実装）'], ['dip', 'DIP（2 列・挿入）'], ['sip', 'SIP / 抵抗アレイ（1 列）'], ['header', 'ピンヘッダ・コネクタ（格子）'], ['two', '2 端子（抵抗・コンデンサなど）']];

/** これから置く部品の形。名前などは置いたあとに入れるので、置くのに要るものだけを聞く。 */
function PartBar({ eng, spec }: { eng: Engine; spec: FullSpec }) {
  const num = (v: number | undefined, set: (n: number) => void) => <input type="number" min={1} value={v || ''} onChange={(ev) => set(+ev.target.value)} />;
  return (
    <div className="linkbar">
      <label>形 <select value={spec.kind} onChange={(ev) => eng.setCompSpec({ kind: ev.target.value as FullSpec['kind'] })}>{PKG.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
      {spec.kind !== 'two' && <label>ピン数 {num(spec.pins, (pins) => eng.setCompSpec({ pins }))}</label>}
      {spec.kind === 'header' && <label>1 列の本数 {num(spec.cols, (cols) => eng.setCompSpec({ cols }))}</label>}
    </div>
  );
}

/** 部品の端子の番号。 */
function PinNumber({ eng, p }: { eng: Engine; p: Ent<'pad'> }) {
  const comp = eng.store.get(p.data.comp!, 'component');
  const pin = p.data.pin ?? '';
  return (
    <div className="field"><label>ピン番号</label>
      <div className="nudge">
        <span className="mut">{comp?.data.ref}-</span>
        <input className="pin-no" key={p.id + pin} defaultValue={pin} disabled={eng.readonly || !comp} onKeyDown={(ev) => { if (ev.key === 'Enter') ev.currentTarget.blur(); }} onBlur={(ev) => {
          const to = ev.target.value.trim();
          if (!to || /\s/.test(to)) { ev.target.value = pin; return; }
          if (to === pin) return;
          const swap = eng.store.all('pad').some((q) => q.data.comp === p.data.comp && q.data.pin === to);
          eng.relabelComponent(p.data.comp!, (s) => ({ ...s, spec: renamePin(s.spec, pin, to) }));
          if (swap) eng.toast(`${to} 番だった端子と、番号を入れ替えました`);
        }} />
        {!eng.readonly && comp && comp.data.footprint.kind !== 'custom' && <button className="btn small" title="この端子を 1 番にして、ほかの番号も並びに沿って振り直す" onClick={() => eng.relabelComponent(p.data.comp!, (s) => { const spec = startAt(s.spec, pin); return spec && { ...s, spec }; })}>1 番にする</button>}
      </div>
    </div>
  );
}

function NetlistDialog({ eng, board, onClose }: { eng: Engine; board: BoardMeta; onClose: () => void }) {
  const [res, setRes] = useState<ImportResult | null>(null);
  const [err, setErr] = useState('');
  const ro = eng.readonly;
  return (
    <Modal title="ネットリスト（CSV）" onClose={onClose}>
      <p className="small">列：net, board, ref, pin, pin_name, confidence（docs/wiring/pf-netlist.csv と同じ形）。board 列が「{board.name}」の行と空欄の行を使い、「部品番号-ピン番号」が一致するピンにネットを割り当てます。部品は先に「部品」ツールで置いてください。</p>
      {!ro && <label className="btn">CSV を取り込む<input type="file" accept=".csv,text/csv" hidden onChange={async (e) => {
        const f = e.target.files?.[0]; e.target.value = '';
        if (!f) return;
        try { setRes(importNetlist(eng.store, board.name, parseNetlist(await f.text()))); setErr(''); } catch (x) { setErr((x as Error).message); }
      }} /></label>}
      {err && <div className="error">{err}</div>}
      {res && (
        <div className="note small">
          割り当て {res.matched} 本、新しいネット {res.netsCreated} 個。
          {res.conflicts.length > 0 && <div>別のネットから付け替え: {res.conflicts.map((c) => `${c.label}（${c.was}→${c.now}）`).join(', ')}</div>}
          {res.unmatched.length > 0 && <div>見つからないピン {res.unmatched.length} 本: {[...new Set(res.unmatched.map((r) => r.ref))].join(', ')}（部品を置くと割り当てられます）</div>}
        </div>
      )}
      {!ro && <div className="hstack wrap">
        <button className="btn primary" onClick={() => { const k = drawKnownLinks(eng.store); eng.toast(k ? `既知のつながりを結線で ${k} 本引きました` : '結線が必要なところはありません'); }}>既知のつながりを結線で引く</button>
        <button className="btn" onClick={() => { const auto = eng.store.all('link').filter((l) => l.data.auto); if (confirm(`自動で引いた結線 ${auto.length} 本を消します`)) eng.store.transact((w) => auto.forEach((l) => w.remove(l.id))); }}>自動の結線を消す</button>
      </div>}
      <div className="hstack"><button className="btn" onClick={() => download(`${board.name}-netlist.csv`, exportNetlist(eng.store, board.name), 'text/csv')}>CSV に書き出す</button></div>
    </Modal>
  );
}

function LayersDialog({ board, onClose, onSave }: { board: BoardMeta; onClose: () => void; onSave: (l: Layer[]) => Promise<void> }) {
  const [layers, setLayers] = useState<Layer[]>(board.layers);
  const [err, setErr] = useState('');
  const set = (i: number, p: Partial<Layer>) => setLayers(layers.map((l, j) => (i === j ? { ...l, ...p } : l)));
  return (
    <Modal title="層の構成" onClose={onClose}>
      <p className="small mut">上から順に、表（部品面）→ 裏。層を消しても、その層の配線は消えません（層の選び直しが必要です）。</p>
      {layers.map((l, i) => (
        <div key={l.id} className="hstack">
          <input type="color" value={l.color} onChange={(e) => set(i, { color: e.target.value })} />
          <input value={l.name} onChange={(e) => set(i, { name: e.target.value })} />
          <select value={l.side} onChange={(e) => set(i, { side: e.target.value as Layer['side'] })}><option value="top">表</option><option value="inner">内層</option><option value="bottom">裏</option></select>
          <button className="icon" onClick={() => setLayers(layers.filter((_, j) => j !== i))} disabled={layers.length <= 1}>✕</button>
        </div>
      ))}
      <div className="hstack">
        <button className="btn small" onClick={() => setLayers([...layers.slice(0, -1), { id: newId('L'), name: `内層 ${layers.length}`, side: 'inner', color: '#e0c040' }, ...layers.slice(-1)])}>内層を追加</button>
        <button className="btn primary" onClick={() => void onSave(layers).catch((e) => setErr((e as Error).message))}>保存</button>
      </div>
      {err && <div className="error">{err}</div>}
    </Modal>
  );
}

function HelpDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal title="使い方" onClose={onClose}>
      <div className="help small">
        <p><b>表示</b>：ホイール・ピンチで拡大縮小。空き場所のドラッグ、右ドラッグ、Space＋ドラッグ、指 1 本で画面移動。<kbd>F</kbd> で全体。</p>
        <p><b>写真</b>：<kbd>Tab</kbd>／<kbd>⇧Tab</kbd>（画面下の ◀▶）で 1 枚ずつ表示、<kbd>`</kbd> で全部。1 枚表示中に <kbd>Space</kbd>（画面下の「見比べ」）を押している間は直前の写真。表と裏の見比べに使います。1 枚表示にすると、描く層もその写真の面に切り替わります。</p>
        <p><b>配線 T</b>：押した点をつなぎます。ビア・ピン・配線に着くと自動で確定（ダブルクリック・ダブルタップ・Enter・「確定」でも）。<kbd>⇧</kbd> で 45° 固定（折れ点のドラッグでも）。選んだ配線は矢印キーで 1 ずつ動かせます（折れ点を押すとその点だけ。<kbd>⇧</kbd> で 5）。端がビア・ピンの丸の中にあるときは、先に線を押して配線を選ぶと、白い四角の端をつかめます。ビア・ピンの丸の中で曲げて先へ続けるときは、画面下の「丸の中で曲げる」（<kbd>B</kbd>）を押してから、曲げたい位置を押します（1 回ごと）。配線は写真で見える銅箔をなぞる線なので、どの層も実線（縁取りの色が層の色）。</p>
        <p><b>結線 K</b>：写真では線が見えないが、つながりが分かっている区間（導通確認・推定）。つなぐと、その先につながっている線にも同じネットが付きます（別のネットに当たったら統合するか聞きます）。点線の直線で描きます（実測は点が細かい）。端は 2 つとも、ピンかビアです。配線を押すと、その先につながっているピン・ビアから選べます（1 つだけなら自動で決まります）。根拠は画面上のプルダウンで選んでおくと、次に変えるまで同じものが付きます。部品やビアを動かすと追従します。</p>
        <p><b>ビア・ピンの移動</b>：ビアはビアの道具（<kbd>A</kbd>）、ピンはピンの道具（<kbd>P</kbd>）のときだけ、ドラッグや矢印キーで動かせます（指では、押して選んでからドラッグ）。つながっている配線は、向きを保ったまま追従します。動かす向きと同じ向きの線は伸び縮みし、それ以外の線は端点が一緒に動きます（その先に斜めの線などがあれば、端点はその線の上を滑ります）。別のビア・ピンに直接つながっている線は、相手を動かさず、手前に 45° の折れ点を足します。</p>
        <p><b>部品 U</b>：画面の上で形とピン数を選び、写真の上で端の端子を 2〜3 点押すと、箱と全部の端子が並びます。部品番号・型番は、置いたあとに右の欄で入れます。ピン番号は、端子を選んで直すか、1 番の端子で「1 番にする」を押すとまとめて振り直せます（番号の回る向きは、描く層が表か裏かで決まります）。ネットリスト（CSV）を取り込むと、ピンにネットが付き、「既知のつながりを結線で引く」で一覧表の配線が全部画面に出ます。置いたあとに部品の内側を押して選ぶと、黄色い四角のドラッグで大きさ・向き・列の間隔を、右の欄でピン数や面を直せます。</p>
        <p><b>ビア A・ピン P</b>：置くだけ。ピンには「IC1-50 /CS0」のように名前を付けられます。ビア・ピンの印の色（表と裏の対応を示す用）は、選んだあと右の「色」で付けます。<b>ネット割当 N</b>：右でネットを選んでから押す。つながっている先の線にも同じネットが付きます。</p>
        <p><b>層ごとの表示</b>：画面下のボタン（<kbd>S</kbd>）で、表示する配線を 全層 → 1 層目 → 2 層目 → … と切り替えます（2 層なら 両面／表だけ／裏だけ。多層基板では内層も 1 つずつ）。1 層だけにすると、描く層もその層になります。左の層の一覧でも、層ごとに表示を切り替えられます。</p>
        <p><b>位置合わせ R</b>：左で写真を選び、① 位置の分かっている点 → ② この写真の上の同じ点、を押します。</p>
        <p><b>Apple Pencil</b>：Pencil で描き、指で画面移動・ピンチ・選択します（Pencil を一度使うと自動でこの使い分けになります）。Pencil のホバーでもネットが光ります。</p>
        <p><b>保存</b>：自動。他の人の変更は数秒ごとに取り込みます（同じものを同時に直したときは後の変更が残ります）。</p>
      </div>
    </Modal>
  );
}

/** 置いたあとの部品の形を直す。大まかには画面のつまみで、細かくはここのボタンで。 */
function PartShape({ eng, e }: { eng: Engine; e: Ent<'component'> }) {
  const fp = e.data.footprint as FullSpec;
  const b = (label: string, make: (s: Shape) => Shape) => <button className="btn small" onClick={() => eng.reshapeComponent(e.id, make)}>{label}</button>;
  const scale = (k: number) => (s: Shape) => ({ ...s, place: { ...s.place, scale: s.place.scale * k } });
  const turn = (deg: number) => (s: Shape) => ({ ...s, place: { ...s.place, angle: s.place.angle + (deg * Math.PI) / 180 } });
  const span = (k: number) => (s: Shape) => ({ ...s, spec: { ...s.spec, span: s.spec.span * k } });
  const setPins = (input: HTMLInputElement, pins: number, cols?: number) => {
    const err = footprintError({ ...fp, pins, cols }) ?? (cols !== undefined && !(Number.isInteger(cols) && cols > 0) ? '1 列のピン数が不正です' : null);
    if (err) eng.toast(err);
    else if (pins !== fp.pins || cols !== fp.cols) eng.reshapeComponent(e.id, (s) => withPins(s, pins, cols));
    // やめた・受け付けなかったときは、入力欄を今の値に戻す
    const now = eng.store.get(e.id, 'component')?.data.footprint;
    if (now) input.value = String(input.name === 'cols' ? now.cols : now.pins);
  };
  const enter = (ev: React.KeyboardEvent<HTMLInputElement>) => { if (ev.key === 'Enter') ev.currentTarget.blur(); };
  const number = (patch: Partial<FullSpec>) => eng.relabelComponent(e.id, (s) => ({ ...s, spec: { ...s.spec, ...patch, names: undefined } }));
  const rows = fp.kind === 'header' ? Math.round(fp.pins / (fp.cols || fp.pins)) : 1;
  return (
    <>
      <div className="mut small">画面の黄色い四角をドラッグすると、大きさ・向き{spanPin(fp) && '・列の間隔'}を直せます（出ないときは拡大してください）。付いている配線も動きます。</div>
      <div className="field"><label>大きさ</label><div className="nudge">{b('−1%', scale(1 / 1.01))}{b('＋1%', scale(1.01))}{b('−10%', scale(1 / 1.1))}{b('＋10%', scale(1.1))}</div></div>
      {spanPin(fp) && <div className="field"><label>列の間隔</label><div className="nudge">{b('−1%', span(1 / 1.01))}{b('＋1%', span(1.01))}</div></div>}
      <div className="field"><label>向き</label><div className="nudge">{b('−1°', turn(-1))}{b('＋1°', turn(1))}{b('90° 回す', turn(90))}</div></div>
      {fp.kind !== 'custom' && <div className="field"><label>面</label><button className="btn small" title="端子の位置はそのままで、番号の回る向きが逆になります" onClick={() => eng.relabelComponent(e.id, flipSide)}>{e.data.place.mirror ? '表面実装にする' : '裏面実装にする'}</button></div>}
      <div className="mut small">番号は、端子を選ぶと直せます（「1 番にする」でまとめて振り直し）。</div>
      {fp.kind === 'header' ? <>
        <div className="field"><label>1 列の本数</label><input name="cols" key={`${e.id}c${fp.cols}`} type="number" min={1} defaultValue={fp.cols || fp.pins} onKeyDown={enter} onBlur={(ev) => setPins(ev.target, +ev.target.value * rows, +ev.target.value)} /></div>
        {rows > 1 && <>
          <div className="field"><label>番号の順</label><select value={fp.numbering ?? 'zigzag'} onChange={(ev) => number({ numbering: ev.target.value as FullSpec['numbering'], rowNames: undefined })}><option value="zigzag">列をまたぐ（1,2 が向かい合う）</option><option value="rows">列ごとに続ける</option></select></div>
          <div className="field"><label>列の名前</label><input key={`${e.id}r${fp.rowNames}`} defaultValue={fp.rowNames?.join(',') ?? ''} placeholder="例: A,B（A1, B1 … と付く）" onKeyDown={enter} onBlur={(ev) => {
            const names = ev.target.value.split(/[,\s]+/).filter(Boolean);
            if (names.join() === (fp.rowNames ?? []).join()) return;
            if (names.length && (names.length !== rows || new Set(names).size !== rows)) { eng.toast(`列の名前は、違うものを ${rows} 個入れてください`); ev.target.value = fp.rowNames?.join(',') ?? ''; return; }
            number({ rowNames: names.length ? names : undefined, numbering: names.length ? 'rows' : 'zigzag' });
          }} /></div>
        </>}
      </> : fp.kind !== 'two' && fp.kind !== 'custom' && (
        <div className="field"><label>ピン数</label><input name="pins" key={`${e.id}n${fp.pins}`} type="number" min={1} defaultValue={fp.pins} onKeyDown={enter} onBlur={(ev) => setPins(ev.target, +ev.target.value, fp.cols)} /></div>
      )}
    </>
  );
}

/** 位置の微調整（iPad など矢印キーの無いとき用）。1 押しで 1（長押しの代わりに ×5 も）。 */
function Nudge({ eng, what }: { eng: Engine; what: string }) {
  const b = (label: string, d: [number, number]) => <button className="btn small" onClick={() => eng.nudgeSelected(d)}>{label}</button>;
  return (
    <div className="field"><label>位置</label>
      <div className="nudge">
        {b('←', [-1, 0])}{b('↑', [0, -1])}{b('↓', [0, 1])}{b('→', [1, 0])}
        <span className="mut small">{what}を 1 ずつ（矢印キーでも。Shift: 5、Alt: 0.5。配線は選んだあと線をドラッグしても動きます）</span>
      </div>
    </div>
  );
}
