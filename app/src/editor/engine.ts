import { CONFIDENCES, netDisplayColor, octilinear, type BoardMeta, type Confidence, type LinkData, type LinkEnd, type Pt, type TraceData } from '@pcb-tracer/shared';
import type { AnyEnt, BoardStore, Ent, Writer } from '../data/board-store';
import type { DataSource } from '../data/source';
import { newId } from '../data/ids';
import * as G from './geom';
import { spreadNet, traceEndNodes } from './connect';
import { follower, type Followed } from './follow';
import { dragHandle, layoutPart, partHandles, placePart, relabelPart, tempRef, type PartHandle, type Shape } from './component';
import { type FullSpec, footprintError, localPins, pinWorld, spanPin } from './footprint';
import {
  TAG_COLORS, defaultPad, defaultVia, endPos, isNode, mergeNets, netOf, newNetEnt, nodeRadius, pruneEmptyNets, withNet, type NodeEnt,
} from './model';

export type Tool = 'select' | 'trace' | 'via' | 'pad' | 'link' | 'component' | 'paint' | 'assign' | 'align' | 'note';

export interface View { s: number; tx: number; ty: number }

/** 吸着・選択の対象。vtx は配線の頂点、seg は配線の線分上の点。 */
export interface Hit {
  ent: AnyEnt;
  kind: 'node' | 'vertex' | 'seg' | 'link' | 'comp' | 'note';
  pt: Pt;
  vtx?: number;
  segIndex?: number;
}

interface TraceDraft { pts: Pt[]; start: Hit | null; cursor: Pt | null }
interface CompDraft { spec: FullSpec; clicks: Pt[] }

const SPEC_KEY = 'pcb-tracer:partSpec';
/** 前に置いた部品の形（同じ形を続けて置くことが多いので、このブラウザに覚える）。 */
function lastSpec(): FullSpec {
  try {
    const s = JSON.parse(localStorage.getItem(SPEC_KEY) ?? '') as FullSpec;
    if (['qfp', 'sop', 'dip', 'sip', 'header', 'two'].includes(s.kind) && !footprintError(s)) return { kind: s.kind, pins: s.pins, cols: s.cols, pitch: 1, span: 1 };
  } catch { /* 初めて・壊れている */ }
  return { kind: 'sop', pins: 8, pitch: 1, span: 1 };
}

const TOUCH_SLOP = 8;
const DOUBLE_TAP_MS = 350;

/**
 * エディタ本体（React の外で動く）。写真は DOM の <img> に CSS の射影変換を掛けて重ね、
 * 配線などはその上の canvas に描く（要素数が多くても再描画が軽いように）。
 */
export class Engine {
  view: View = { s: 0.25, tx: 20, ty: 20 };
  tool: Tool = 'select';
  activeLayer = '';
  hiddenLayers = new Set<string>();
  /**
   * 配線を表示する層（null = 全層、層 id = その層だけ）。表裏を同時に見ることは少ないので、ボタン 1 つで
   * 全層 → 1 層目 → 2 層目 → … → 全層 と切り替える（多層基板では内層も 1 つずつ）。
   */
  viewLayer: string | null = null;
  dimOtherLayers = true;
  /** 配線・結線の太さの倍率（画面全体・一時的。保存しない）。 */
  lineScale = 1;
  /** 線の濃さの倍率（薄く描いているもの＝描く層以外・強調の外も含めて濃くする）。このブラウザに覚える。 */
  lineAlpha = Number(localStorage.getItem('pcb-tracer:lineAlpha')) || 1;
  setLineAlpha(v: number) { this.lineAlpha = v; localStorage.setItem('pcb-tracer:lineAlpha', String(v)); this.request(); this.emitUi(); }
  /** 吹き出しメモの表示: 未解決だけ・全部・出さない。 */
  notesMode: 'open' | 'all' | 'none' = 'open';
  /** 新しく書くメモの書き手（ログイン中の login）。 */
  author = '';
  /** 最後に描いた吹き出しの範囲（基板の座標）。当たり判定に使う。 */
  private noteRects = new Map<string, [number, number, number, number]>();
  sel: string | null = null;
  /** 選んだ配線の中で、矢印キーで動かす折れ点（折れ点を押すと選ばれる）。 */
  selVtx: number | null = null;
  selNet: string | null = null;
  hover: { net: string | null; id: string | null } = { net: null, id: null };
  paintColor = TAG_COLORS[0];
  solo: string | null = null;
  prevSolo: string | null = null;
  peek = false;
  activePhoto: string | null = null;
  alignPend: Pt | null = null;
  /** Pencil を使ったら、指は画面移動だけにする（手のひらや指で誤って描かないように）。 */
  penMode = false;
  trace: TraceDraft | null = null;
  /**
   * 次に押すビア・ピンの丸の中に、着くのではなく折れ点を置く（1 回だけ）。
   * 丸の中の押した位置で見分けないのは、中心から少しずれて押しただけの「着いた」を取りこぼすため。
   */
  bendInNode = false;
  toggleBend() { this.bendInNode = !this.bendInNode; this.snap = null; this.request(); this.emitUi(); }
  linkStart: { end: LinkEnd } | null = null;
  /** 結線の端として配線を押したとき、その配線の先にあるピン・ビア（どれと結ぶかを選んでもらう）。 */
  linkPick: string[] | null = null;
  /** これから引く結線の根拠。1 本ごとに聞くと手が止まるので、選んだものを使い続ける。このブラウザに覚える。 */
  linkConf: Confidence = CONFIDENCES.find((c) => c === localStorage.getItem('pcb-tracer:linkConf')) ?? '実測';
  setLinkConf(v: Confidence) { this.linkConf = v; localStorage.setItem('pcb-tracer:linkConf', v); this.emitUi(); }
  comp: CompDraft | null = null;
  snap: Pt | null = null;
  cursorWorld: Pt = [0, 0];
  message = '';

  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private imgLayer: HTMLDivElement;
  private imgs = new Map<string, HTMLImageElement>();
  private loadedUrls = new Map<string, string>();
  private raf = 0;
  private uiListeners = new Set<() => void>();
  private unsub: () => void;
  private pointers = new Map<number, { x: number; y: number; type: string; sx: number; sy: number; moved: boolean }>();
  private gesture: null | { kind: 'pan'; tx: number; ty: number; sx: number; sy: number }
    | { kind: 'pinch'; d0: number; c0: Pt; view: View }
    | { kind: 'move'; ids: string[]; start: Pt; orig: Map<string, AnyEnt>; moved: boolean; follow?: (d: Pt) => Followed }
    | { kind: 'vertex'; id: string; vtx: number; orig: AnyEnt }
    | { kind: 'resize'; comp: Ent<'component'>; handle: PartHandle; at: Pt; start: Pt; sx: number; sy: number; orig: Map<string, AnyEnt>; moved: boolean } = null;
  private lastTap = { t: 0, x: 0, y: 0 };
  private resizeObs: ResizeObserver;

  constructor(
    readonly root: HTMLDivElement,
    readonly store: BoardStore,
    public board: BoardMeta,
    private src: DataSource,
    private projectId: string,
  ) {
    root.innerHTML = '';
    root.classList.add('vp');
    this.imgLayer = document.createElement('div');
    this.imgLayer.className = 'vp-imgs';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'vp-canvas';
    root.append(this.imgLayer, this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
    this.activeLayer = board.layers[0]?.id ?? '';
    this.unsub = store.subscribe(() => { this.syncImgs(); this.request(); this.emitUi(); });
    // 大きさが決まる前に全体表示を計算すると位置がずれるので、最初の大きさが分かってから合わせる。
    let fitted = false;
    this.resizeObs = new ResizeObserver(() => {
      const r = root.getBoundingClientRect();
      if (!fitted && r.width > 0 && r.height > 0) { fitted = true; this.fit(); }
      this.request();
    });
    this.resizeObs.observe(root);
    this.bindInput();
    this.syncImgs();
  }

  destroy() {
    this.unsub();
    this.resizeObs.disconnect();
    cancelAnimationFrame(this.raf);
    window.removeEventListener('keydown', this.onKey);
    window.removeEventListener('keyup', this.onKeyUp);
    this.root.innerHTML = '';
  }

  onUi(fn: () => void) { this.uiListeners.add(fn); return () => { this.uiListeners.delete(fn); }; }
  emitUi() { for (const f of this.uiListeners) f(); }

  get readonly() { return this.store.readonly; }

  /* ================= 座標 ================= */
  s2w(x: number, y: number): Pt { return [(x - this.view.tx) / this.view.s, (y - this.view.ty) / this.view.s]; }
  w2s(x: number, y: number): Pt { return [x * this.view.s + this.view.tx, y * this.view.s + this.view.ty]; }
  private evPt(e: { clientX: number; clientY: number }): Pt {
    const r = this.root.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  fit() {
    const r = this.root.getBoundingClientRect();
    const pts: Pt[] = [];
    for (const ph of this.photos()) if (ph.data.visible && ph.data.w)
      for (const c of [[0, 0], [ph.data.w, 0], [0, ph.data.h], [ph.data.w, ph.data.h]] as Pt[]) pts.push(G.apply(ph.data.H, c[0], c[1]));
    for (const e of this.store.values()) if (isNode(e)) pts.push([e.data.x, e.data.y]);
    const [x0, y0, x1, y1] = pts.length ? G.bbox(pts) : [0, 0, 4000, 3000];
    const s = Math.min((r.width || 1000) / Math.max(x1 - x0, 50), (r.height || 700) / Math.max(y1 - y0, 50)) * 0.92;
    this.view = { s, tx: (r.width - (x1 - x0) * s) / 2 - x0 * s, ty: (r.height - (y1 - y0) * s) / 2 - y0 * s };
    this.request();
  }

  zoomTo(pts: Pt[]) {
    if (!pts.length) return;
    const r = this.root.getBoundingClientRect();
    const [x0, y0, x1, y1] = G.bbox(pts);
    const w = Math.max(x1 - x0, 150), h = Math.max(y1 - y0, 150);
    const s = Math.min(r.width / w, r.height / h) * 0.7;
    this.view = { s, tx: r.width / 2 - ((x0 + x1) / 2) * s, ty: r.height / 2 - ((y0 + y1) / 2) * s };
    this.request();
  }

  /* ================= 写真 ================= */
  photos(): Ent<'photo'>[] {
    return this.store.all('photo').sort((a, b) => a.data.order - b.data.order);
  }
  photoVisible(id: string): boolean {
    if (this.peek && this.prevSolo) return id === this.prevSolo;
    if (this.solo) return id === this.solo;
    return !!this.store.get(id, 'photo')?.data.visible;
  }

  /** 表示中の写真だけ読み込む（iPad はメモリが少なく、全部を展開すると落ちる）。 */
  private syncImgs() {
    const list = this.photos();
    const keep = new Set(list.map((p) => p.id));
    for (const [id, im] of this.imgs) if (!keep.has(id)) { im.remove(); this.imgs.delete(id); this.loadedUrls.delete(id); }
    list.forEach((ph, i) => {
      let im = this.imgs.get(ph.id);
      if (!im) {
        im = document.createElement('img');
        im.draggable = false;
        im.decoding = 'async';
        im.onload = () => {
          const cur = this.store.get(ph.id, 'photo');
          if (cur && (!cur.data.w || cur.data.w !== im!.naturalWidth) && !this.readonly)
            this.store.transact((w) => w.put({ ...cur, data: { ...cur.data, w: im!.naturalWidth, h: im!.naturalHeight } }));
        };
        this.imgs.set(ph.id, im);
      }
      im.style.zIndex = String(list.length - i);
      if (im.parentNode !== this.imgLayer) this.imgLayer.appendChild(im);
    });
    this.layoutImgs();
  }

  private layoutImgs() {
    const V: number[] = [this.view.s, 0, this.view.tx, 0, this.view.s, this.view.ty, 0, 0, 1];
    const recent = [this.solo, this.prevSolo].filter(Boolean);
    for (const ph of this.photos()) {
      const im = this.imgs.get(ph.id)!;
      const vis = this.photoVisible(ph.id);
      im.style.transform = G.toCssMatrix3d(G.mul(V, ph.data.H));
      im.style.opacity = String(ph.data.opacity ?? 1);
      im.style.display = vis ? '' : 'none';
      const want = vis || recent.includes(ph.id);
      if (want && !this.loadedUrls.has(ph.id)) {
        this.loadedUrls.set(ph.id, 'loading');
        this.src.photoUrl(this.projectId, this.board.id, ph.id, ph.data.blobKey)
          .then((u) => { this.loadedUrls.set(ph.id, u); im.src = u; })
          .catch((e) => { this.loadedUrls.delete(ph.id); this.toast('写真を読めません: ' + (e as Error).message); });
      } else if (!want && this.loadedUrls.has(ph.id) && this.imgs.size > 3) {
        this.loadedUrls.delete(ph.id);
        im.removeAttribute('src');
      }
    }
  }

  setSolo(id: string | null) {
    if (id !== this.solo) { if (this.solo) this.prevSolo = this.solo; this.solo = id; }
    if (id) {
      this.activePhoto = id;
      const ph = this.store.get(id, 'photo');
      if (ph) {
        const cand = this.board.layers.filter((l) => l.side === ph.data.side);
        if (cand.length && !cand.some((l) => l.id === this.activeLayer))
          this.activeLayer = (ph.data.side === 'top' ? cand[0] : cand[cand.length - 1]).id;
      }
    }
    this.request();
    this.emitUi();
  }
  cycleSolo(dir: 1 | -1) {
    const vis = this.photos().filter((p) => p.data.visible);
    if (!vis.length) return;
    let i = vis.findIndex((p) => p.id === this.solo);
    i = this.solo === null ? (dir > 0 ? 0 : vis.length - 1) : (i + dir + vis.length) % vis.length;
    this.setSolo(vis[i].id);
  }
  setPeek(on: boolean) { if (this.peek !== on) { this.peek = on; this.request(); this.emitUi(); } }

  /* ================= 描画 ================= */
  request() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.draw(); });
  }

  private hlActive(): { net: string | null; id: string | null } | null {
    if (this.hover.net || this.hover.id) return this.hover;
    if (this.selNet) return { net: this.selNet, id: null };
    if (this.sel) return { net: netOf(this.store.get(this.sel)), id: this.sel };
    return null;
  }
  private isHl(e: AnyEnt, hl: { net: string | null; id: string | null } | null) {
    if (!hl) return false;
    if (hl.net) return netOf(e) === hl.net || (e.kind === 'component' && false);
    return e.id === hl.id;
  }
  netColor(id: string | null) { return netDisplayColor(id ? this.store.get(id, 'net') : undefined); }
  layerOf(id: string | null) { return this.board.layers.find((l) => l.id === id); }
  displayLabel(e: AnyEnt): string {
    if (e.kind === 'pad') {
      if (e.data.label) return e.data.label;
      if (e.data.comp) return `${this.store.get(e.data.comp, 'component')?.data.ref ?? '?'}-${e.data.pin}`;
    }
    if (e.kind === 'via') return e.data.label;
    return '';
  }

  private draw() {
    const r = this.root.getBoundingClientRect();
    // 描く面の画素数を抑える（iPad の Web App はメモリが少ない。線と文字は 2 倍で十分きれい）
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    const MAX_PX = 6e6;
    if (r.width * r.height * dpr * dpr > MAX_PX) dpr = Math.sqrt(MAX_PX / Math.max(1, r.width * r.height));
    if (this.canvas.width !== Math.round(r.width * dpr) || this.canvas.height !== Math.round(r.height * dpr)) {
      this.canvas.width = Math.round(r.width * dpr);
      this.canvas.height = Math.round(r.height * dpr);
    }
    this.layoutImgs();
    const c = this.ctx, k = 1 / this.view.s;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    c.setTransform(dpr * this.view.s, 0, 0, dpr * this.view.s, dpr * this.view.tx, dpr * this.view.ty);
    c.lineCap = 'round';
    c.lineJoin = 'round';
    const hl = this.hlActive();
    const A = this.lineAlpha;
    const alphaFor = (e: AnyEnt, layer: string | null) => {
      if (hl) return this.isHl(e, hl) ? 1 : Math.min(1, 0.15 * A);
      if (layer && this.dimOtherLayers && this.activeLayer && layer !== this.activeLayer) return Math.min(1, 0.6 * A);
      return Math.min(1, A);
    };
    const all = [...this.store.values()];
    // 部品の外形
    for (const e of all) if (e.kind === 'component') {
      const pads = all.filter((p) => p.kind === 'pad' && p.data.comp === e.id) as Ent<'pad'>[];
      if (!pads.length) continue;
      const [x0, y0, x1, y1] = G.bbox(pads.map((p) => [p.data.x, p.data.y]));
      const m = e.data.place.scale * 0.6;
      c.globalAlpha = hl ? 0.3 : 0.7;
      c.strokeStyle = this.sel === e.id ? '#ffffff' : '#9aa3b5';
      c.lineWidth = (this.sel === e.id ? 2 : 1) * k;
      c.setLineDash([4 * k, 3 * k]);
      c.strokeRect(x0 - m, y0 - m, x1 - x0 + 2 * m, y1 - y0 + 2 * m);
      c.setLineDash([]);
      if (this.view.s > 0.12) {
        this.text(e.data.ref + (e.data.value ? ` ${e.data.value}` : ''), x0 - m, y0 - m - 4 * k, k, '#cfd6e4', 12);
      }
    }
    // 配線（内層 → 裏 → 表の順。表を手前に）
    const order = { inner: 0, bottom: 1, top: 2 } as const;
    const traces = all.filter((e): e is Ent<'trace'> => e.kind === 'trace')
      .filter((t) => !this.hiddenLayers.has(t.data.layer))
      .sort((a, b) => order[this.layerOf(a.data.layer)?.side ?? 'top'] - order[this.layerOf(b.data.layer)?.side ?? 'top']);
    // 配線は見えている銅箔をなぞったものなので、層に関わらず実線。層は細い縁取り（層の色）で見分ける。
    for (const t of traces) {
      const on = this.isHl(t, hl);
      const w = (on ? 4 : 2.6) * k * this.lineScale * (t.data.weight ?? 1);
      const path = () => { c.beginPath(); t.data.pts.forEach((p, i) => (i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1]))); };
      c.globalAlpha = alphaFor(t, t.data.layer);
      c.setLineDash([]);
      c.lineJoin = 'round'; c.lineCap = 'round';
      c.strokeStyle = this.layerOf(t.data.layer)?.color ?? '#888';
      c.lineWidth = w + 2.4 * k;
      path(); c.stroke();
      c.strokeStyle = this.netColor(t.data.net);
      c.lineWidth = w;
      path(); c.stroke();
    }
    c.setLineDash([]);
    c.lineJoin = 'miter'; c.lineCap = 'butt';
    // 結線（見えない区間）
    for (const e of all) if (e.kind === 'link') {
      const a = endPos(this.store, e.data.a), b = endPos(this.store, e.data.b);
      const on = this.isHl(e, hl);
      c.globalAlpha = alphaFor(e, null);
      c.strokeStyle = this.netColor(e.data.net);
      // 結線は写真で見えない区間なので、点線の直線。導通を測ったもの（実測）は点を詰めるが、実線（配線）に見えない間隔は空ける。
      const lw = (on ? 2.6 : 1.6) * k * this.lineScale * (e.data.weight ?? 1);
      c.lineWidth = lw;
      c.lineCap = 'round';
      c.setLineDash(e.data.conf === '実測' ? [0.01, lw * 3] : [0.01, lw * 5]);
      c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke();
      c.setLineDash([]);
      c.lineCap = 'butt';
      if (this.sel === e.id) { c.strokeStyle = '#fff'; c.lineWidth = 1 * k; c.strokeRect(Math.min(a[0], b[0]) - 3 * k, Math.min(a[1], b[1]) - 3 * k, Math.abs(a[0] - b[0]) + 6 * k, Math.abs(a[1] - b[1]) + 6 * k); }
    }
    // ビア・ピン
    for (const e of all) {
      if (e.kind !== 'via' && e.kind !== 'pad') continue;
      if (e.kind === 'pad' && e.data.layer && this.hiddenLayers.has(e.data.layer)) continue;
      if (e.kind === 'via' && !this.viaShown(e)) continue;
      const rr = Math.max(e.data.r ?? this.defaultR(e), 4 * k);
      c.globalAlpha = alphaFor(e, e.kind === 'pad' ? e.data.layer : null);
      c.lineWidth = Math.max(2 * k, rr * 0.22);
      c.strokeStyle = e.data.net ? this.netColor(e.data.net) : '#d0d0d0';
      c.fillStyle = e.data.tag ?? 'transparent';
      c.beginPath();
      if (e.kind === 'pad' && e.data.shape === 'square') c.rect(e.data.x - rr, e.data.y - rr, 2 * rr, 2 * rr);
      else c.arc(e.data.x, e.data.y, rr, 0, Math.PI * 2);
      if (e.data.tag) { c.globalAlpha *= 0.85; c.fill(); c.globalAlpha = alphaFor(e, null); }
      c.stroke();
      if (e.kind === 'via') { c.beginPath(); c.arc(e.data.x, e.data.y, rr * 0.35, 0, Math.PI * 2); c.stroke(); }
      if (this.sel === e.id) {
        c.globalAlpha = 1; c.strokeStyle = '#fff'; c.lineWidth = 2 * k; c.setLineDash([3 * k, 3 * k]);
        c.beginPath(); c.arc(e.data.x, e.data.y, rr + 5 * k, 0, Math.PI * 2); c.stroke(); c.setLineDash([]);
      }
      const lab = this.displayLabel(e);
      const on = this.isHl(e, hl);
      if (lab && (on || this.view.s * rr > 7 || this.sel === e.id)) {
        c.globalAlpha = on || !hl ? 1 : 0.25;
        this.text(lab, e.data.x + rr + 3 * k, e.data.y - rr, k, '#ffffff', 11);
      }
    }
    c.globalAlpha = 1;
    // 選んだ配線の折れ点。ビア・ピンの丸の中にあっても見えて押せるよう、丸より後に描く
    const selTrace = traces.find((t) => t.id === this.sel);
    selTrace?.data.pts.forEach((p, i) => {
      c.fillStyle = i === this.selVtx ? '#ffeb3b' : '#fff';
      const s = i === this.selVtx ? 6 : 4;
      c.fillRect(p[0] - s * k, p[1] - s * k, 2 * s * k, 2 * s * k);
    });
    for (const h of this.handles()) {
      c.fillStyle = '#ffeb3b'; c.strokeStyle = '#000'; c.lineWidth = 1.5 * k;
      c.beginPath(); c.rect(h.pt[0] - 6 * k, h.pt[1] - 6 * k, 12 * k, 12 * k); c.fill(); c.stroke();
    }
    this.drawNotes(k);
    // 下書き
    if (this.trace?.pts.length) {
      const pts = [...this.trace.pts, this.trace.cursor ?? this.trace.pts[this.trace.pts.length - 1]];
      c.strokeStyle = '#ffffff'; c.lineWidth = 2 * k; c.setLineDash([6 * k, 4 * k]);
      c.beginPath(); pts.forEach((p, i) => (i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1]))); c.stroke(); c.setLineDash([]);
    }
    if (this.linkStart) {
      const a = endPos(this.store, this.linkStart.end), b = this.snap ?? this.cursorWorld;
      c.strokeStyle = '#ffffff'; c.lineWidth = 1.6 * k; c.setLineDash([7 * k, 4 * k, 1.5 * k, 4 * k]);
      c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke(); c.setLineDash([]);
    }
    this.linkCandidates().forEach((n, i) => {
      const rr = Math.max(n.data.r ?? this.defaultR(n), 4 * k) + 6 * k;
      c.strokeStyle = '#ffeb3b'; c.lineWidth = 2.5 * k;
      c.beginPath(); c.arc(n.data.x, n.data.y, rr, 0, Math.PI * 2); c.stroke();
      this.text(String(i + 1), n.data.x - rr - 12 * k, n.data.y + rr, k, '#ffeb3b', 15);
    });
    if (this.comp) this.drawCompPreview(k);
    if (this.snap) { c.strokeStyle = '#ffeb3b'; c.lineWidth = 2 * k; c.beginPath(); c.arc(this.snap[0], this.snap[1], 9 * k, 0, Math.PI * 2); c.stroke(); }
    if (this.tool === 'align') this.drawAlign(k);
  }

  /** 吹き出しメモ。拡大縮小しても画面上で同じ大きさに見えるよう、寸法は画面の画素 × k で決める。 */
  private drawNotes(k: number) {
    const c = this.ctx;
    this.noteRects.clear();
    if (this.notesMode === 'none') return;
    const FS = 12, LH = 16, PAD = 7;
    for (const e of this.store.all('note')) {
      const d = e.data, sel = this.sel === e.id;
      if (d.resolved && this.notesMode !== 'all' && !sel) continue;
      if (d.layer && this.hiddenLayers.has(d.layer)) continue;
      const color = d.color ?? (d.resolved ? '#8a93a6' : '#ffb020');
      const [ax, ay] = d.at;
      const off = d.offset ?? [18, -14];
      c.font = `500 ${FS * k}px -apple-system, "Hiragino Sans", sans-serif`;
      const maxW = (sel ? 340 : 230) * k;
      const head = `${d.resolved ? '✓ ' : ''}${d.author || '?'}`;
      const lines: string[] = [];
      for (const para of d.text.split('\n')) {
        let cur = '';
        for (const ch of para) {
          if (c.measureText(cur + ch).width > maxW && cur) { lines.push(cur); cur = ch; } else cur += ch;
        }
        lines.push(cur);
      }
      const maxLines = sel ? 40 : 4;
      if (lines.length > maxLines) { lines.length = maxLines; lines[maxLines - 1] += ' …'; }
      const w = Math.max(c.measureText(head).width, ...lines.map((l) => c.measureText(l).width)) + 2 * PAD * k;
      const h = ((lines.length + 1) * LH + 2 * PAD - 4) * k;
      // 位置を決めていない吹き出しは、画面の右端からはみ出すなら点の左に出す。
      const right = (this.root.clientWidth - this.view.tx) / this.view.s;
      const flip = !d.offset && ax + off[0] * k + w > right;
      const bx = flip ? ax - off[0] * k - w : ax + off[0] * k, by = ay + off[1] * k - h;
      c.globalAlpha = d.resolved ? 0.55 : 1;
      // しっぽ（指している点から吹き出しの角へ）
      c.fillStyle = '#161a22';
      c.strokeStyle = color;
      c.lineWidth = (sel ? 2.4 : 1.4) * k;
      c.beginPath();
      c.moveTo(ax, ay);
      const tx0 = flip ? bx + w - 18 * k : bx + 6 * k;
      c.lineTo(tx0, by + h);
      c.lineTo(tx0 + 12 * k, by + h);
      c.closePath();
      c.fill(); c.stroke();
      c.beginPath();
      c.roundRect(bx, by, w, h, 6 * k);
      c.globalAlpha = (d.resolved ? 0.55 : 1) * 0.94;
      c.fill();
      c.globalAlpha = d.resolved ? 0.55 : 1;
      c.stroke();
      c.textBaseline = 'top';
      c.fillStyle = color;
      c.font = `700 ${(FS - 1) * k}px -apple-system, "Hiragino Sans", sans-serif`;
      c.fillText(head, bx + PAD * k, by + PAD * k);
      c.fillStyle = '#eef1f6';
      c.font = `500 ${FS * k}px -apple-system, "Hiragino Sans", sans-serif`;
      lines.forEach((l, i) => c.fillText(l, bx + PAD * k, by + (PAD + LH * (i + 1)) * k));
      c.textBaseline = 'alphabetic';
      c.beginPath(); c.arc(ax, ay, 3.5 * k, 0, Math.PI * 2); c.fillStyle = color; c.fill();
      c.globalAlpha = 1;
      this.noteRects.set(e.id, [bx, by, bx + w, by + h]);
    }
  }

  defaultR(e: AnyEnt): number {
    return isNode(e) ? nodeRadius(this.store, { ...e, data: { ...e.data, r: null } } as NodeEnt) : 8;
  }

  private text(s: string, x: number, y: number, k: number, color: string, px: number) {
    const c = this.ctx;
    c.font = `600 ${px * k}px -apple-system, "Hiragino Sans", sans-serif`;
    c.lineWidth = 3 * k;
    c.strokeStyle = '#000';
    c.strokeText(s, x, y);
    c.fillStyle = color;
    c.fillText(s, x, y);
  }

  private drawCompPreview(k: number) {
    const d = this.comp!, c = this.ctx;
    const pts = [...d.clicks, this.snap ?? this.cursorWorld];
    c.fillStyle = '#ffeb3b';
    for (const p of d.clicks) { c.beginPath(); c.arc(p[0], p[1], 5 * k, 0, Math.PI * 2); c.fill(); }
    if (pts.length >= 2 && !footprintError(d.spec)) {
      const { place, spec } = placePart(d.spec, pts[0], pts[1], pts[2] ?? null, null);
      c.strokeStyle = '#ffeb3b'; c.lineWidth = 1.5 * k;
      for (const lp of localPins(spec)) {
        const p = pinWorld(place, lp.u, lp.v);
        c.beginPath(); c.arc(p[0], p[1], place.scale * 0.3, 0, Math.PI * 2); c.stroke();
      }
    }
  }

  private drawAlign(k: number) {
    const ph = this.activePhoto ? this.store.get(this.activePhoto, 'photo') : undefined;
    if (!ph) return;
    const c = this.ctx;
    c.strokeStyle = '#ff40ff'; c.lineWidth = 2 * k;
    ph.data.pairs.forEach((pr, i) => {
      const b = G.apply(ph.data.H, pr.px[0], pr.px[1]);
      c.beginPath(); c.moveTo(pr.world[0], pr.world[1]); c.lineTo(b[0], b[1]); c.stroke();
      c.beginPath(); c.arc(pr.world[0], pr.world[1], 6 * k, 0, Math.PI * 2); c.stroke();
      this.text('#' + (i + 1), pr.world[0] + 8 * k, pr.world[1] + 4 * k, k, '#ff80ff', 11);
    });
    if (this.alignPend) { c.lineWidth = 3 * k; c.beginPath(); c.arc(this.alignPend[0], this.alignPend[1], 12 * k, 0, Math.PI * 2); c.stroke(); }
  }

  /* ================= 当たり判定 ================= */
  pick(p: Pt, tolPx = 10, opts: { exclude?: string; nodesOnly?: boolean } = {}): Hit | null {
    const tol = tolPx / this.view.s;
    let best: Hit | null = null, bd = Infinity;
    // 吹き出しは一番手前に描くので先に見る。描く道具のときは吸着の邪魔になるので見ない。
    if ((this.tool === 'select' || this.tool === 'note') && !opts.nodesOnly) {
      for (const [id, [x0, y0, x1, y1]] of this.noteRects) {
        const e = this.store.get(id, 'note');
        if (!e) continue;
        if ((p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1) || G.dist(p, e.data.at) < tol) return { ent: e, kind: 'note', pt: e.data.at };
      }
    }
    // 選んである配線の折れ点は、ビア・ピンの丸の中にあってもつかめるように先に見る。
    const selTrace = this.tool === 'select' && !this.readonly && !opts.nodesOnly && this.sel && this.sel !== opts.exclude ? this.store.get(this.sel, 'trace') : undefined;
    if (selTrace && !this.hiddenLayers.has(selTrace.data.layer)) {
      selTrace.data.pts.forEach((q, i) => {
        const d = G.dist(p, q);
        if (d < tol && d < bd) { bd = d; best = { ent: selTrace, kind: 'vertex', pt: [...q] as Pt, vtx: i }; }
      });
      if (best) return best;
    }
    for (const e of this.store.values()) {
      if (e.id === opts.exclude || !isNode(e)) continue;
      if (e.kind === 'pad' && e.data.layer && this.hiddenLayers.has(e.data.layer)) continue;
      const d = G.dist(p, [e.data.x, e.data.y]);
      const rr = Math.max(e.data.r ?? this.defaultR(e), tol);
      if (d <= rr && d < bd) { bd = d; best = { ent: e, kind: 'node', pt: [e.data.x, e.data.y] }; }
    }
    if (best || opts.nodesOnly) return best;
    for (const e of this.store.values()) {
      if (e.id === opts.exclude || e.kind !== 'trace' || this.hiddenLayers.has(e.data.layer)) continue;
      e.data.pts.forEach((q, i) => {
        const d = G.dist(p, q);
        if (d < tol && d < bd) { bd = d; best = { ent: e, kind: 'vertex', pt: [...q] as Pt, vtx: i }; }
      });
    }
    if (best) return best;
    for (const e of this.store.values()) {
      if (e.id === opts.exclude) continue;
      if (e.kind === 'trace' && !this.hiddenLayers.has(e.data.layer)) {
        for (let i = 1; i < e.data.pts.length; i++) {
          const q = G.projectOnSegment(p, e.data.pts[i - 1], e.data.pts[i]);
          const d = G.dist(p, q.pt);
          if (d < tol && d < bd) { bd = d; best = { ent: e, kind: 'seg', pt: q.pt, segIndex: i }; }
        }
      } else if (e.kind === 'link') {
        const q = G.projectOnSegment(p, endPos(this.store, e.data.a), endPos(this.store, e.data.b));
        const d = G.dist(p, q.pt);
        if (d < tol && d < bd) { bd = d; best = { ent: e, kind: 'link', pt: q.pt }; }
      }
    }
    if (best) return best;
    for (const e of this.store.values()) {
      if (e.kind !== 'component') continue;
      const pads = this.store.all('pad').filter((q) => q.data.comp === e.id);
      if (!pads.length) continue;
      const [x0, y0, x1, y1] = G.bbox(pads.map((q) => [q.data.x, q.data.y]));
      const m = e.data.place.scale * 0.6;
      if (p[0] > x0 - m && p[0] < x1 + m && p[1] > y0 - m && p[1] < y1 + m) return { ent: e, kind: 'comp', pt: p };
    }
    return null;
  }

  /* ================= 入力 ================= */
  private bindInput() {
    const el = this.root;
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      const [mx, my] = this.evPt(e);
      if (e.shiftKey) { this.view.tx -= e.deltaX || e.deltaY; this.view.ty -= e.deltaX ? e.deltaY : 0; }
      else {
        const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
        this.zoomAt(mx, my, f);
      }
      this.request(); this.emitUi();
    }, { passive: false });
    el.addEventListener('pointerdown', (e) => this.onDown(e));
    el.addEventListener('pointermove', (e) => this.onMove(e));
    el.addEventListener('pointerup', (e) => this.onUp(e));
    el.addEventListener('pointercancel', (e) => { this.pointers.delete(e.pointerId); this.gesture = null; });
    el.addEventListener('pointerleave', (e) => { if (e.pointerType !== 'touch' && !this.pointers.size) { this.hover = { net: null, id: null }; this.snap = null; this.request(); } });
    window.addEventListener('keydown', this.onKey);
    window.addEventListener('keyup', this.onKeyUp);
  }

  zoomAt(mx: number, my: number, f: number) {
    const ns = Math.min(Math.max(this.view.s * f, 0.02), 30);
    const [wx, wy] = this.s2w(mx, my);
    this.view = { s: ns, tx: mx - wx * ns, ty: my - wy * ns };
  }

  private spaceDown = false;

  private onDown(e: PointerEvent) {
    const sp = this.evPt(e);
    // Pencil で描いている間に画面に触れた手のひらは無視する。
    if (e.pointerType === 'touch' && [...this.pointers.values()].some((p) => p.type === 'pen')) return;
    this.root.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: sp[0], y: sp[1], type: e.pointerType, sx: sp[0], sy: sp[1], moved: false });
    if (e.pointerType === 'pen') this.penMode = true;
    if (e.pointerType === 'touch') {
      const touches = [...this.pointers.values()].filter((p) => p.type === 'touch');
      if (touches.length === 2) {
        const [a, b] = touches;
        this.gesture = { kind: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y), c0: [(a.x + b.x) / 2, (a.y + b.y) / 2], view: { ...this.view } };
      } else if (touches.length === 1) {
        // 指 1 本は離すまで決めない（2 本目が来たらピンチ、動いたら画面移動、そのまま離したらタップ）。
        this.gesture = { kind: 'pan', tx: this.view.tx, ty: this.view.ty, sx: sp[0], sy: sp[1] };
        // ただし、選んであるもの（その折れ点）の上から指でドラッグしたら、それを動かす（iPad での位置の調整）。
        if ((this.tool === 'select' || this.tool === 'via' || this.tool === 'pad') && !this.readonly && this.sel) {
          const w = this.s2w(sp[0], sp[1]);
          const hit = this.startResize(w, sp, 20) ? null : this.pick(w, 14);
          if (hit && hit.ent.id === this.sel) {
            if (hit.kind === 'vertex' && hit.ent.kind === 'trace' && this.tool === 'select') {
              this.gesture = { kind: 'vertex', id: hit.ent.id, vtx: hit.vtx!, orig: hit.ent };
              this.selVtx = hit.vtx!;
              this.request(); this.emitUi();
            } else if (hit.kind !== 'link' && this.canMove(hit.ent)) this.startMove(hit.ent, w);
          }
        }
      }
      return;
    }
    if (e.button === 1 || e.button === 2 || (e.button === 0 && (e.altKey || this.spaceDown))) {
      this.gesture = { kind: 'pan', tx: this.view.tx, ty: this.view.ty, sx: sp[0], sy: sp[1] };
      return;
    }
    if (e.button !== 0) return;
    // ペンのダブルタップ（ダブルクリックの代わり）
    const now = performance.now();
    const dbl = now - this.lastTap.t < DOUBLE_TAP_MS && Math.hypot(sp[0] - this.lastTap.x, sp[1] - this.lastTap.y) < 14;
    this.lastTap = { t: now, x: sp[0], y: sp[1] };
    this.primary(sp, e.shiftKey, dbl, e.pointerType);
  }

  private onMove(e: PointerEvent) {
    const sp = this.evPt(e);
    const ptr = this.pointers.get(e.pointerId);
    if (ptr) {
      ptr.x = sp[0]; ptr.y = sp[1];
      if (Math.hypot(sp[0] - ptr.sx, sp[1] - ptr.sy) > TOUCH_SLOP) ptr.moved = true;
    }
    const w = this.s2w(sp[0], sp[1]);
    this.cursorWorld = w;
    const g = this.gesture;
    if (g?.kind === 'pinch') {
      const touches = [...this.pointers.values()].filter((p) => p.type === 'touch');
      if (touches.length >= 2) {
        const [a, b] = touches;
        const d = Math.hypot(a.x - b.x, a.y - b.y), c: Pt = [(a.x + b.x) / 2, (a.y + b.y) / 2];
        const s = Math.min(Math.max(g.view.s * (d / g.d0), 0.02), 30);
        const wc = [(g.c0[0] - g.view.tx) / g.view.s, (g.c0[1] - g.view.ty) / g.view.s];
        this.view = { s, tx: c[0] - wc[0] * s, ty: c[1] - wc[1] * s };
        this.request();
      }
      return;
    }
    if (g?.kind === 'pan' && ptr) {
      if (ptr.type === 'touch' && !ptr.moved) return;
      this.view.tx = g.tx + sp[0] - g.sx; this.view.ty = g.ty + sp[1] - g.sy;
      this.request();
      return;
    }
    if (g?.kind === 'move') {
      // 選ぶつもりで押したときの手ぶれで動かさない（つながっている配線まで変わってしまう）
      if (!g.moved && G.dist(w, g.start) * this.view.s < 3) return;
      this.dragMove(g, w);
      return;
    }
    if (g?.kind === 'resize') {
      if (!g.moved && Math.hypot(sp[0] - g.sx, sp[1] - g.sy) < 3) return;
      g.moved = true;
      const to: Pt = [g.at[0] + w[0] - g.start[0], g.at[1] + w[1] - g.start[1]];
      const pads = [...g.orig.values()].filter((e): e is Ent<'pad'> => e.kind === 'pad');
      const traces = [...g.orig.values()].filter((e): e is Ent<'trace'> => e.kind === 'trace');
      for (const e of layoutPart(g.comp, pads, traces, dragHandle({ place: g.comp.data.place, spec: g.comp.data.footprint }, g.handle, to)).put) this.liveSet(e, e.data);
      return;
    }
    if (g?.kind === 'vertex') {
      let hit = this.pick(w, 10, { exclude: g.id });
      // 丸の中でも中心から離れていれば吸着しない（ビアの中の曲がり角の位置を直せるように）
      if (hit && isNode(hit.ent) && G.dist(w, hit.pt) > Math.max(nodeRadius(this.store, hit.ent) * 0.5, 6 / this.view.s)) hit = null;
      let p = hit && hit.kind !== 'comp' ? hit.pt : w;
      const cur = this.store.get(g.id, 'trace');
      // Shift: 隣の折れ点に対して水平・垂直・45° に吸着
      if (e.shiftKey && !hit && cur) {
        const o = (g.orig as Ent<'trace'>).data.pts;
        const nb = o[g.vtx - 1] ?? o[g.vtx + 1];
        if (nb) p = G.constrain45(nb, p);
      }
      if (cur) this.liveSet(cur, { ...cur.data, pts: cur.data.pts.map((q, i) => (i === g.vtx ? p : q)) });
      this.snap = hit ? hit.pt : null;
      return;
    }
    if (e.pointerType === 'touch') return;
    // ホバー（マウス・Pencil のホバー）
    const drawing = this.tool === 'trace' || this.tool === 'via' || this.tool === 'pad' || this.tool === 'link' || this.tool === 'align' || this.tool === 'component';
    const hit = this.pick(w, 10);
    const bending = this.tool === 'trace' && this.bendInNode && hit?.kind === 'node';
    const snappable = !!hit && !bending && (this.tool === 'link' ? hit.kind === 'node' : hit.kind !== 'comp');
    let snap: Pt | null = drawing && snappable ? hit!.pt : null;
    if (this.trace && !hit && e.shiftKey) snap = G.constrain45(this.trace.pts[this.trace.pts.length - 1], w);
    if (this.trace) this.trace.cursor = snap ?? w;
    this.snap = snap;
    const hov = hit ? { net: netOf(hit.ent), id: netOf(hit.ent) ? null : hit.ent.id } : { net: null, id: null };
    if (hov.net !== this.hover.net || hov.id !== this.hover.id) { this.hover = hov; this.emitUi(); }
    this.request();
  }

  /** ドラッグ中の見た目だけを更新する（保存と履歴は離したときに 1 回）。 */
  private live = new Map<string, AnyEnt>();
  private liveSet(e: AnyEnt, data: AnyEnt['data']) {
    const n = { ...e, data } as AnyEnt;
    this.live.set(e.id, n);
    this.store.preview(n);
    this.request();
  }

  private onUp(e: PointerEvent) {
    const ptr = this.pointers.get(e.pointerId);
    this.pointers.delete(e.pointerId);
    const g = this.gesture;
    if (ptr?.type === 'touch') {
      const remaining = [...this.pointers.values()].filter((p) => p.type === 'touch');
      if (g?.kind === 'pinch') { if (!remaining.length) this.gesture = null; else this.gesture = { kind: 'pan', tx: this.view.tx, ty: this.view.ty, sx: remaining[0].x, sy: remaining[0].y }; this.emitUi(); return; }
      if (g?.kind === 'move' || g?.kind === 'vertex' || g?.kind === 'resize') {
        const orig = g.kind !== 'vertex' ? g.orig : new Map([[g.id, g.orig]]);
        this.gesture = null;
        if (ptr.moved) { this.commitLive(orig); this.emitUi(); this.request(); return; }
        // 動かさずに離した＝タップ。途中の見た目を戻して、ふつうのタップとして扱う
        for (const o of orig.values()) this.store.preview(o);
        this.live.clear();
      }
      this.gesture = null;
      if (!ptr.moved) {
        // タップ。Pencil を使っているときは指で描かない（選択・強調だけ）。
        const now = performance.now();
        const dbl = now - this.lastTap.t < DOUBLE_TAP_MS && Math.hypot(ptr.x - this.lastTap.x, ptr.y - this.lastTap.y) < 20;
        this.lastTap = { t: now, x: ptr.x, y: ptr.y };
        if (this.penMode) this.selectAt([ptr.x, ptr.y]);
        else this.primary([ptr.x, ptr.y], false, dbl, 'touch');
        // タップで始まったドラッグ（折れ点・移動）は、指が離れているので残さない（Pencil のホバーで動いてしまう）
        const g2 = this.gesture as Engine['gesture'];
        if (g2?.kind === 'move' || g2?.kind === 'vertex') this.gesture = null;
      }
      this.emitUi();
      return;
    }
    if (g?.kind === 'resize') {
      // 動かさずに離したら、つまみの下のピンを選ぶ
      if (g.moved) this.commitLive(g.orig); else this.selectAt([g.sx, g.sy]);
    }
    if (g?.kind === 'move' || g?.kind === 'vertex') this.commitLive(g.kind === 'move' ? g.orig : new Map([[g.id, g.orig]]));
    this.gesture = null;
    this.snap = this.tool === 'select' ? null : this.snap;
    this.emitUi();
    this.request();
  }

  /** ドラッグ前の状態から 1 回の変更として記録し直す。 */
  private commitLive(orig: Map<string, AnyEnt>) {
    if (!this.live.size) return;
    const finals = [...this.live.values()];
    for (const o of orig.values()) this.store.preview(o);
    this.live.clear();
    this.store.transact((w) => finals.forEach((f) => w.put(f)));
  }

  private selectAt(sp: Pt) {
    const hit = this.pick(this.s2w(sp[0], sp[1]), 14);
    // 選んである配線の折れ点をタップしたら、その点を選ぶ（矢印・ボタンでその点だけ動かす）
    if (hit && hit.kind === 'vertex' && hit.ent.id === this.sel) { this.selVtx = hit.vtx!; this.request(); this.emitUi(); return; }
    if ((hit?.ent.id ?? null) !== this.sel) this.selVtx = null;
    this.sel = hit?.ent.id ?? null;
    this.selNet = hit ? netOf(hit.ent) : null;
    this.request(); this.emitUi();
  }

  /** 主ボタン・ペン・（Pencil 未使用時の）指タップの動作。sp は画面座標。 */
  private primary(sp: Pt, shift: boolean, dbl: boolean, ptype: string) {
    const w = this.s2w(sp[0], sp[1]);
    const tol = ptype === 'mouse' ? 10 : 16;
    const hit = this.pick(w, tol);
    if (this.readonly && this.tool !== 'select') this.setTool('select');
    switch (this.tool) {
      case 'select': {
        // 指のタップは離したあとに来るので、つまみは見ない（指のドラッグは onDown で始めてある）
        if (ptype !== 'touch' && this.startResize(w, sp, tol)) return;
        if (hit && hit.kind === 'vertex' && this.sel === hit.ent.id && !this.readonly) {
          this.gesture = { kind: 'vertex', id: hit.ent.id, vtx: hit.vtx!, orig: hit.ent };
          this.selVtx = hit.vtx!;
          this.request(); this.emitUi();
          return;
        }
        const wasSel = this.sel;
        if ((hit?.ent.id ?? null) !== this.sel) this.selVtx = null;
        this.sel = hit?.ent.id ?? null;
        this.selNet = hit ? netOf(hit.ent) : null;
        if (hit && !this.readonly && (hit.kind === 'comp' || hit.kind === 'note')) this.startMove(hit.ent, w);
        // 選んである配線の線の上を押したら、配線全体をドラッグで動かす（写真からの微妙なずれの調整）
        else if (hit && !this.readonly && hit.kind === 'seg' && wasSel === hit.ent.id) this.startMove(hit.ent, w);
        else if ((!hit || hit.kind === 'node') && ptype === 'mouse') this.gesture = { kind: 'pan', tx: this.view.tx, ty: this.view.ty, sx: sp[0], sy: sp[1] };
        if (dbl && hit) { const n = netOf(hit.ent); if (n) this.zoomToNet(n); }
        this.request(); this.emitUi();
        return;
      }
      case 'trace': return this.traceClick(w, hit && hit.kind !== 'comp' && hit.kind !== 'link' ? hit : null, shift, dbl);
      case 'via':
      case 'pad': return this.placeNode(w, hit);
      case 'link': return this.linkClick(w, hit);
      case 'component': return this.compClick(hit && hit.kind === 'node' ? hit.pt : w);
      case 'paint':
        if (hit && isNode(hit.ent)) {
          const e = hit.ent;
          this.store.transact((wr) => wr.put({ ...e, data: { ...e.data, tag: e.data.tag === this.paintColor ? null : this.paintColor } } as AnyEnt));
        }
        return;
      case 'assign': return this.assignClick(hit);
      case 'align': return this.alignClick(w, hit);
      case 'note': return this.noteClick(w, hit);
    }
  }

  /** 押したところにメモを置く。既存のメモを押したら選ぶ。ピン・ビア・部品の上なら、それについてのメモにする。 */
  private noteClick(w: Pt, hit: Hit | null) {
    if (hit?.kind === 'note') { this.sel = hit.ent.id; this.request(); this.emitUi(); return; }
    const text = prompt('メモ（ここへの指示・質問・気づき）', '');
    if (!text?.trim()) return;
    const ref = hit && (hit.kind === 'node' || hit.kind === 'comp') ? hit.ent.id : null;
    const at: Pt = hit?.kind === 'node' ? hit.pt : w;
    const id = newId('m');
    this.store.transact((wr) => wr.put({ id, kind: 'note', data: { at, text: text.trim(), author: this.author || '?', offset: null, ref, layer: null, resolved: false, color: null } } as AnyEnt));
    this.sel = id;
    this.request(); this.emitUi();
  }

  /** メモを選んで画面の中央に出す。 */
  showNote(id: string) {
    const n = this.store.get(id, 'note');
    if (!n) return;
    this.sel = id;
    const r = this.root.getBoundingClientRect();
    if (this.view.s < 0.5) this.view.s = 0.5;
    this.view.tx = r.width / 2 - n.data.at[0] * this.view.s - 120;
    this.view.ty = r.height / 2 - n.data.at[1] * this.view.s + 60;
    this.request(); this.emitUi();
  }

  /**
   * 今の道具で動かせるか。ビア・ピンはめったに動かさず、選ぶだけのつもりでずらすと配線まで変わるので、
   * それぞれの道具のときだけにする。部品のピンは部品ごと動かす。
   */
  canMove(e: AnyEnt): boolean {
    if (this.readonly) return false;
    if (e.kind === 'via') return this.tool === 'via';
    if (e.kind === 'pad') return this.tool === 'pad' && !e.data.comp;
    return this.tool === 'select';
  }

  private startMove(ent: AnyEnt, w: Pt) {
    // 動かすもの: ビア・ピン本体、部品ならその全ピン。重なっている配線の頂点も一緒に動かす。
    const ids: string[] = [ent.id];
    if (ent.kind === 'component') for (const p of this.store.all('pad')) if (p.data.comp === ent.id) ids.push(p.id);
    if (ent.kind === 'pad' && ent.data.comp) { this.gesture = null; return; } // 部品のピンは部品ごと動かす
    const orig = new Map<string, AnyEnt>();
    for (const id of ids) orig.set(id, this.store.get(id)!);
    if (isNode(ent)) {
      this.gesture = { kind: 'move', ids, start: w, orig, moved: false, follow: follower(this.store.values(), [ent]) };
      return;
    }
    const nodePts = ids.map((id) => this.store.get(id)).filter(isNode).map((n) => [n.data.x, n.data.y] as Pt);
    for (const t of this.store.all('trace'))
      if (t.data.pts.some((q) => nodePts.some((np) => G.dist(q, np) < 0.6))) { ids.push(t.id); orig.set(t.id, t); }
    this.gesture = { kind: 'move', ids, start: w, orig, moved: false };
  }

  private dragMove(g: { ids: string[]; start: Pt; orig: Map<string, AnyEnt>; moved: boolean; follow?: (d: Pt) => Followed }, w: Pt) {
    const dx = w[0] - g.start[0], dy = w[1] - g.start[1];
    g.moved = true;
    if (g.follow) {
      const f = g.follow([dx, dy]);
      const next = new Map<string, AnyEnt>([...f.traces, ...f.links].map((e) => [e.id, e]));
      // 追従するものは動かす量で変わる。前の位置では動いていて、今は動かないものを元に戻す
      for (const id of [...this.live.keys()]) if (!next.has(id) && !g.ids.includes(id)) { this.store.preview(g.orig.get(id)!); this.live.delete(id); }
      for (const [id, e] of next) {
        if (!g.orig.has(id)) g.orig.set(id, this.store.get(id)!);
        this.liveSet(e, e.data);
      }
    }
    const moved = new Map<string, Pt>(); // 旧位置 → 新位置（配線の頂点を追従させる）
    for (const id of g.ids) {
      const o = g.orig.get(id)!;
      if (o.kind === 'via' || o.kind === 'pad') {
        moved.set(`${o.data.x},${o.data.y}`, [o.data.x + dx, o.data.y + dy]);
        this.liveSet(o, { ...o.data, x: o.data.x + dx, y: o.data.y + dy });
      } else if (o.kind === 'component') {
        this.liveSet(o, { ...o.data, place: { ...o.data.place, origin: [o.data.place.origin[0] + dx, o.data.place.origin[1] + dy] } });
      } else if (o.kind === 'note') {
        this.liveSet(o, { ...o.data, at: [o.data.at[0] + dx, o.data.at[1] + dy] });
      } else if (o.kind === 'trace' && id === g.ids[0]) {
        this.liveSet(o, { ...o.data, pts: o.data.pts.map((q) => [q[0] + dx, q[1] + dy] as Pt) });
      }
    }
    for (const id of g.ids) {
      const o = g.orig.get(id)!;
      if (o.kind !== 'trace' || id === g.ids[0]) continue;
      const pts = o.data.pts.map((q) => {
        for (const [k, np] of moved) { const [x, y] = k.split(',').map(Number); if (G.dist(q, [x, y]) < 0.6) return np; }
        return q;
      });
      this.liveSet(o, { ...o.data, pts });
    }
  }

  /* ----- 配線 ----- */
  private traceClick(w: Pt, hit: Hit | null, shift: boolean, dbl: boolean) {
    const bend = this.bendInNode && hit?.kind === 'node';
    if (bend) this.bendInNode = false;
    let p = hit && !bend ? hit.pt : w;
    if (!this.trace) {
      this.trace = { pts: [p], start: hit, cursor: null };
      this.request(); this.emitUi();
      return;
    }
    const last = this.trace.pts[this.trace.pts.length - 1];
    if (shift && !hit) p = G.constrain45(last, p);
    if (dbl || G.dist(last, p) < 0.5) { this.finishTrace(null); return; }
    this.trace.pts.push(p);
    // ビア・ピン、または別の配線に着いたら確定する。
    if (hit && !bend && (hit.kind === 'node' || hit.kind === 'vertex' || hit.kind === 'seg') && hit.ent.id !== this.trace.start?.ent.id) {
      this.finishTrace(hit);
      return;
    }
    this.request(); this.emitUi();
  }

  finishTrace(endHit: Hit | null) {
    const d = this.trace;
    this.trace = null;
    this.bendInNode = false;
    if (!d || d.pts.length < 2) { this.request(); this.emitUi(); return; }
    const pts = d.pts.map((p) => [+p[0].toFixed(1), +p[1].toFixed(1)] as Pt);
    this.store.transact((w) => {
      const refs = [d.start, endHit].filter(Boolean) as Hit[];
      for (const h of refs) if (h.kind === 'seg') this.splitTraceAt(w, h);
      const net = this.resolveNet(w, refs.map((h) => w.get(h.ent.id)!));
      for (const h of refs) {
        const cur = w.get(h.ent.id)!;
        if (!netOf(cur)) w.put(withNet(cur, net));
      }
      const data: TraceData = { layer: this.activeLayer, pts, net, note: '' };
      const id = newId('t');
      w.put({ id, kind: 'trace', data });
      pruneEmptyNets(this.store, w);
      this.spread(w, id);
    });
    this.request(); this.emitUi();
  }

  /** つながる相手のネットを決める。2 つのネットがつながるなら統合を確認する。 */
  private resolveNet(w: { put(e: AnyEnt): void; remove(id: string): void; get(id: string): AnyEnt | undefined }, ents: AnyEnt[]): string {
    const nets = [...new Set(ents.map(netOf).filter(Boolean))] as string[];
    if (nets.length > 1) {
      const a = this.store.get(nets[0], 'net'), b = this.store.get(nets[1], 'net');
      if (confirm(`ネット「${a?.data.name}」と「${b?.data.name}」がつながります。統合しますか？`)) mergeNets(this.store, w as never, nets[0], nets[1]);
    }
    if (nets[0]) return nets[0];
    if (this.selNet && this.store.get(this.selNet, 'net')) return this.selNet;
    const n = newNetEnt(this.store);
    w.put(n);
    return n.id;
  }

  private splitTraceAt(w: { put(e: AnyEnt): void; get(id: string): AnyEnt | undefined }, h: Hit) {
    const t = w.get(h.ent.id);
    if (!t || t.kind !== 'trace' || h.segIndex === undefined) return;
    const pts = [...t.data.pts];
    pts.splice(h.segIndex, 0, [+h.pt[0].toFixed(1), +h.pt[1].toFixed(1)]);
    w.put({ ...t, data: { ...t.data, pts } });
  }

  /* ----- ビア・ピン ----- */
  private placeNode(w: Pt, hit: Hit | null) {
    if (hit && hit.kind === 'node') {
      this.sel = hit.ent.id;
      this.selNet = netOf(hit.ent);
      if (this.canMove(hit.ent)) { this.snap = null; this.startMove(hit.ent, w); }
      this.request(); this.emitUi();
      return;
    }
    let label = '';
    if (this.tool === 'pad') {
      const l = prompt('ピン名（例: IC1-50 /CS0）。空欄のままでも置けます', '');
      if (l === null) return;
      label = l.trim();
    }
    const pt = hit && (hit.kind === 'seg' || hit.kind === 'vertex') ? hit.pt : w;
    const id = newId(this.tool === 'via' ? 'v' : 'p');
    this.store.transact((wr) => {
      let net: string | null = null;
      if (hit && (hit.kind === 'seg' || hit.kind === 'vertex')) { net = netOf(hit.ent); if (hit.kind === 'seg') this.splitTraceAt(wr, hit); }
      const x = +pt[0].toFixed(1), y = +pt[1].toFixed(1);
      if (this.tool === 'via') wr.put({ id, kind: 'via', data: { ...defaultVia(x, y), net } });
      else {
        wr.put({ id, kind: 'pad', data: { ...defaultPad(x, y, null), label, net } });
      }
    });
    this.sel = id;
    this.request(); this.emitUi();
  }

  /* ----- 結線（見えない区間） ----- */
  private linkClick(w: Pt, hit: Hit | null) {
    if (hit && isNode(hit.ent)) { this.linkTo(hit.ent.id); return; }
    this.linkPick = null;
    if (hit?.ent.kind === 'trace') {
      const cands = traceEndNodes(this.store, hit.ent.id, w).filter((n) => n.id !== this.linkStart?.end.ref);
      if (cands.length === 1) { this.linkTo(cands[0].id); return; }
      if (cands.length) { this.linkPick = cands.map((n) => n.id); this.message = ''; }
      else this.toast('この配線の先に、結べるピン・ビアがありません。先に配線の端にピンかビアを置いてください');
    } else this.toast('結線の端は、ピンかビアを押してください');
    this.request(); this.emitUi();
  }

  /** 選んでもらっている端の候補（選ぶ間に消されたものは除く）。 */
  linkCandidates(): NodeEnt[] {
    return (this.linkPick ?? []).map((id) => this.store.get(id)).filter(isNode);
  }

  /** ピン・ビアを結線の端にする。1 つ目なら始点、2 つ目なら結線を引く。 */
  linkTo(id: string) {
    const n = this.store.get(id);
    this.linkPick = null;
    if (!isNode(n)) { this.request(); this.emitUi(); return; }
    const end: LinkEnd = { ref: n.id, vtx: null, pt: [n.data.x, n.data.y] };
    const a = this.linkStart?.end;
    this.linkStart = a ? null : { end };
    if (a && a.ref !== end.ref) {
      this.store.transact((wr) => {
        const ends = [a, end].map((x) => wr.get(x.ref!)).filter(Boolean) as AnyEnt[];
        const net = this.resolveNet(wr, ends);
        for (const e of ends) if (!netOf(wr.get(e.id))) wr.put(withNet(wr.get(e.id)!, net));
        const data: LinkData = { a, b: end, net, conf: this.linkConf, note: '', auto: false };
        const lid = newId('k');
        wr.put({ id: lid, kind: 'link', data });
        pruneEmptyNets(this.store, wr);
        this.spread(wr, lid);
      });
    }
    this.request(); this.emitUi();
  }

  /* ----- 部品 ----- */
  /** 置く部品の形を変える（押した点はそのまま）。 */
  setCompSpec(patch: Partial<FullSpec>) {
    if (!this.comp) return;
    const spec = { ...this.comp.spec, ...patch };
    if (spec.kind === 'two') spec.pins = 2;
    spec.cols = spec.kind === 'header' ? spec.cols ?? spec.pins : undefined;
    this.comp = { ...this.comp, spec };
    if (!footprintError(spec)) localStorage.setItem(SPEC_KEY, JSON.stringify(spec));
    this.request(); this.emitUi();
  }
  compPrompt(): string {
    const d = this.comp;
    if (!d) return '';
    const err = footprintError(d.spec);
    if (err) return err;
    const third = d.spec.kind === 'qfp' ? '2 つ目の角をはさんだ、となりの辺の最初の端子' : '最初の端子の真向かいの端子（反対側の列）';
    return ['端の端子の中心（1 番が分かれば 1 番から）', '同じ列の、反対の端の端子', third][d.clicks.length] ?? '';
  }
  private compClick(p: Pt) {
    const d = this.comp;
    if (!d) return;
    const err = footprintError(d.spec);
    if (err) { this.toast(err); return; }
    const last = d.clicks[d.clicks.length - 1];
    if (last && G.dist(last, p) < 0.5) return;
    d.clicks.push(p);
    const need = spanPin(d.spec) ? 3 : 2;
    if (d.clicks.length < need) { this.request(); this.emitUi(); return; }
    // 1 番がどれか分からなくても置けるよう、番号の回る向きは押した順ではなく、描いている層の面から決める
    const side = this.layerOf(this.activeLayer)?.side;
    const { place, spec } = placePart(d.spec, d.clicks[0], d.clicks[1], need === 3 ? d.clicks[2] : null, side === 'top' ? false : side === 'bottom' ? true : null);
    const compId = newId('c');
    const ref = tempRef(this.store.all('component').map((c) => c.data.ref));
    this.store.transact((w) => {
      w.put({ id: compId, kind: 'component', data: { ref, value: '', footprint: spec, place, side: place.mirror ? 'bottom' : 'top', note: '' } });
      for (const lp of localPins(spec)) {
        const [x, y] = pinWorld(place, lp.u, lp.v);
        w.put({ id: newId('p'), kind: 'pad', data: { ...defaultPad(+x.toFixed(1), +y.toFixed(1), null), shape: lp.pin === '1' || lp.pin === 'A1' ? 'square' : 'round', comp: compId, pin: lp.pin } });
      }
    });
    this.comp = null;
    this.sel = compId;
    this.setTool('select');
    this.toast(`${spec.pins} 端子の部品を置きました。名前と番号は「選択中」の欄で、あとから入れられます`);
  }

  /** 部品番号を付ける。同じ番号があると、ネットリストとの照合がどちらか決まらないので断る。 */
  renameComponent(id: string, ref: string): boolean {
    const comp = this.store.get(id, 'component');
    if (!comp || !ref || ref === comp.data.ref) return false;
    if (this.store.all('component').some((c) => c.id !== id && c.data.ref === ref)) { this.toast(`${ref} はもうあります`); return false; }
    this.store.transact((w) => w.put({ ...comp, data: { ...comp.data, ref } }));
    return true;
  }

  /** 端子の位置とネットはそのままで、番号だけを付け直す。 */
  relabelComponent(compId: string, make: (s: Shape) => Shape | null) {
    const comp = this.store.get(compId, 'component');
    if (!comp || this.readonly) return;
    const next = make({ place: comp.data.place, spec: comp.data.footprint });
    if (!next) { this.toast('1 番にできるのは、端（格子なら角）の端子です'); return; }
    const put = relabelPart(comp, this.store.all('pad').filter((p) => p.data.comp === compId), next);
    this.store.transact((w) => put.forEach((e) => w.put(e)));
  }

  /** 部品のピンを、新しい形に並べ直す（ネットは残す）。ピン数が減って、使っているピンが消えるときは確かめる。 */
  reshapeComponent(compId: string, make: (s: Shape) => Shape) {
    const comp = this.store.get(compId, 'component');
    if (!comp || this.readonly) return;
    const r = this.layout(comp, make({ place: comp.data.place, spec: comp.data.footprint }));
    const gone = new Set(r.remove.map((p) => p.id));
    const links = this.store.all('link').filter((l) => gone.has(l.data.a.ref ?? '') || gone.has(l.data.b.ref ?? ''));
    const used = r.remove.filter((p) => p.data.net || p.data.note);
    if ((used.length || links.length) && !confirm(`${comp.data.ref} のピンが ${gone.size} 本なくなります（ネットかメモのあるピン ${used.length} 本、結線 ${links.length} 本も消えます）。よろしいですか？`)) { this.emitUi(); return; }
    this.store.transact((w) => {
      for (const e of r.put) w.put(e);
      for (const id of [...links.map((l) => l.id), ...gone]) w.remove(id);
      if (gone.size) pruneEmptyNets(this.store, w);
    });
  }
  private layout(comp: Ent<'component'>, shape: Shape) {
    return layoutPart(comp, this.store.all('pad').filter((p) => p.data.comp === comp.id), this.store.all('trace'), shape);
  }

  /** 選んである部品の、形を直すつまみ。画面で小さすぎるときは、部品を動かす・ピンを選ぶ邪魔になるので出さない。 */
  private handles() {
    const comp = this.tool === 'select' && !this.readonly && this.sel ? this.store.get(this.sel, 'component') : undefined;
    if (!comp) return [];
    const hs = partHandles({ place: comp.data.place, spec: comp.data.footprint });
    const close = hs.some((a, i) => hs.some((b, j) => j > i && !(a.handle === 'end' && b.handle === 'span') && G.dist(a.pt, b.pt) * this.view.s < 48));
    return close ? [] : hs;
  }
  /** つまみの上なら、形を直すドラッグを始める。 */
  private startResize(w: Pt, sp: Pt, tolPx: number): boolean {
    const near = this.handles().map((h) => ({ h, d: G.dist(h.pt, w) * this.view.s })).filter((x) => x.d <= tolPx).sort((a, b) => a.d - b.d)[0];
    if (!near) return false;
    const comp = this.store.get(this.sel!, 'component')!;
    const shape = { place: comp.data.place, spec: comp.data.footprint };
    const orig = new Map(this.layout(comp, shape).put.map((e) => [e.id, this.store.get(e.id)!]));
    this.gesture = { kind: 'resize', comp, handle: near.h.handle, at: near.h.pt, start: w, sx: sp[0], sy: sp[1], orig, moved: false };
    return true;
  }

  /* ----- ネット割当 ----- */
  private assignClick(hit: Hit | null) {
    if (!hit) return;
    if (!this.selNet) { this.toast('先に右の一覧でネットを選んでください'); return; }
    const e = hit.ent;
    if (e.kind === 'component' || e.kind === 'net' || e.kind === 'photo') return;
    const cur = netOf(e);
    this.store.transact((w) => {
      if (cur && cur !== this.selNet) {
        const a = this.store.get(cur, 'net');
        if (confirm(`「${a?.data.name}」ごと統合しますか？（キャンセルでこれだけ移す）`)) { mergeNets(this.store, w, this.selNet!, cur); return; }
      }
      w.put(withNet(e, this.selNet));
      pruneEmptyNets(this.store, w);
      if (!cur) this.spread(w, e.id);
    });
  }

  /** つないだもの（id）とつながっている全体にネットを広げる。広げた数を知らせる。 */
  private spread(w: Writer, id: string) {
    const n = spreadNet(this.store, w, [id], (a, b) => confirm(`つながった先に別のネット「${b}」があります。「${a}」に統合しますか？`));
    if (n) this.toast(`つながっている ${n} 本にもネットを付けました`);
  }

  /* ----- 写真の位置合わせ ----- */
  private alignClick(w: Pt, hit: Hit | null) {
    const ph = this.activePhoto ? this.store.get(this.activePhoto, 'photo') : undefined;
    if (!ph) { this.toast('左の一覧で位置合わせする写真を選んでください'); return; }
    if (!this.alignPend) {
      this.alignPend = hit && hit.kind === 'node' ? hit.pt : w;
      if (this.solo !== ph.id) this.setSolo(ph.id);
    } else {
      const px = G.apply(G.inv(ph.data.H), w[0], w[1]);
      const pairs = [...ph.data.pairs, { world: this.alignPend, px }];
      this.alignPend = null;
      this.updatePhoto(ph, { pairs });
    }
    this.request(); this.emitUi();
  }

  updatePhoto(ph: Ent<'photo'>, patch: Partial<Ent<'photo'>['data']>, refit = true) {
    const data = { ...ph.data, ...patch };
    if (refit && data.pairs.length >= 2) {
      const H = G.fitTransform(data.pairs.map((p) => p.px), data.pairs.map((p) => p.world), data.alignMode, data.mirrored);
      if (H) data.H = H;
    }
    this.store.transact((w) => w.put({ ...ph, data }));
  }

  nudgePhoto(t: number[]) {
    const ph = this.activePhoto ? this.store.get(this.activePhoto, 'photo') : undefined;
    if (!ph) return;
    const r = this.root.getBoundingClientRect();
    const c = this.s2w(r.width / 2, r.height / 2);
    this.updatePhoto(ph, { H: G.normalize(G.mul(G.about(c, t), ph.data.H)) }, false);
  }

  /* ----- 共通 ----- */
  setTool(t: Tool) {
    if (this.trace && t !== 'trace') this.finishTrace(null);
    if (t !== 'component') this.comp = null;
    else this.comp ??= { spec: lastSpec(), clicks: [] };
    this.bendInNode = false;
    if (t !== 'link') { this.linkStart = null; this.linkPick = null; }
    this.tool = t;
    this.alignPend = null;
    this.snap = null;
    this.request(); this.emitUi();
  }

  cancel() {
    this.bendInNode = false;
    if (this.trace) this.trace = null;
    else if (this.linkPick) this.linkPick = null;
    else if (this.linkStart) this.linkStart = null;
    else if (this.comp) { if (this.comp.clicks.length) this.comp.clicks.pop(); else { this.setTool('select'); return; } }
    else if (this.alignPend) this.alignPend = null;
    else { this.sel = null; this.selNet = null; }
    this.request(); this.emitUi();
  }
  backstep() {
    if (this.trace) { this.trace.pts.pop(); if (!this.trace.pts.length) this.trace = null; }
    else if (this.comp?.clicks.length) this.comp.clicks.pop();
    this.request(); this.emitUi();
  }

  /** ブラインド・ベリードビア（fromLayer〜toLayer）は、表示している層がその範囲にあるときだけ出す。貫通ビアはいつも出す。 */
  viaShown(v: Ent<'via'>): boolean {
    if (!this.viewLayer || !v.data.fromLayer || !v.data.toLayer) return true;
    const ids = this.board.layers.map((l) => l.id);
    const [a, b] = [ids.indexOf(v.data.fromLayer), ids.indexOf(v.data.toLayer)].sort((x, y) => x - y);
    const i = ids.indexOf(this.viewLayer);
    return a < 0 || b < 0 || (i >= a && i <= b);
  }

  /** その層だけを表示する（null で全層）。1 層だけにしたら、描く層もその層にする。 */
  setViewLayer(id: string | null) {
    this.viewLayer = id && this.layerOf(id) ? id : null;
    this.hiddenLayers.clear();
    if (this.viewLayer) {
      for (const l of this.board.layers) if (l.id !== this.viewLayer) this.hiddenLayers.add(l.id);
      this.activeLayer = this.viewLayer;
    }
    this.request(); this.emitUi();
  }
  cycleViewLayer() {
    const ids = this.board.layers.map((l) => l.id);
    const i = this.viewLayer ? ids.indexOf(this.viewLayer) : -1;
    this.setViewLayer(i + 1 < ids.length ? ids[i + 1] : null);
  }
  /** 表示の切り替えボタンの文字。2 層なら 両面／表だけ／裏だけ。 */
  viewLayerLabel(): string {
    const ls = this.board.layers;
    if (!this.viewLayer) return ls.length <= 2 ? '両面' : '全層';
    const l = this.layerOf(this.viewLayer)!;
    if (ls.length <= 2 && l.side !== 'inner') return l.side === 'top' ? '表だけ' : '裏だけ';
    return `${l.name}だけ`;
  }

  /** 選んだもの（配線の折れ点が選ばれていればその点）を d だけ動かす。矢印キーの微調整。 */
  nudgeSelected(d: Pt) {
    const e = this.sel ? this.store.get(this.sel) : undefined;
    if (!e) return;
    if (isNode(e) && !this.canMove(e)) {
      this.toast(e.kind === 'pad' && e.data.comp ? '部品のピンは、部品を選んで動かしてください' : `${e.kind === 'via' ? 'ビア' : 'ピン'}は、「${e.kind === 'via' ? 'ビア' : 'ピン'}」の道具のときだけ動かせます`);
      return;
    }
    if (e.kind === 'trace' && this.selVtx !== null && e.data.pts[this.selVtx]) {
      const pts = e.data.pts.map((q, i) => (i === this.selVtx ? [+(q[0] + d[0]).toFixed(1), +(q[1] + d[1]).toFixed(1)] as Pt : q));
      this.store.transact((w) => w.put({ ...e, data: { ...e.data, pts } }));
    } else if (e.kind === 'trace' || isNode(e) || e.kind === 'component' || e.kind === 'note') {
      this.startMove(e, [0, 0]);
      const g = this.gesture;
      if (g?.kind !== 'move') return;
      this.dragMove(g, d);
      this.gesture = null;
      this.commitLive(g.orig);
    }
    this.request(); this.emitUi();
  }

  /** 配線の角度を水平・垂直・45° にそろえる（octilinear）。そろえた本数を返す。 */
  straighten(ids: string[]): { changed: number; skipped: number } {
    let changed = 0, skipped = 0;
    this.store.transact((w) => {
      for (const id of ids) {
        const t = this.store.get(id, 'trace');
        if (!t) continue;
        const r = octilinear(t.data.pts);
        if (r.changed) { w.put({ ...t, data: { ...t.data, pts: r.pts } }); changed++; }
        else skipped++;
      }
    });
    this.request(); this.emitUi();
    return { changed, skipped };
  }

  deleteSelected() {
    const id = this.sel;
    if (!id || this.readonly) return;
    const e = this.store.get(id);
    if (!e) return;
    this.store.transact((w) => {
      if (e.kind === 'component') for (const p of this.store.all('pad')) if (p.data.comp === id) w.remove(p.id);
      for (const l of this.store.all('link')) if (l.data.a.ref === id || l.data.b.ref === id) w.remove(l.id);
      w.remove(id);
      pruneEmptyNets(this.store, w);
    });
    this.sel = null;
    this.request(); this.emitUi();
  }

  zoomToNet(net: string) {
    const pts: Pt[] = [];
    for (const e of this.store.values()) {
      if (netOf(e) !== net) continue;
      if (e.kind === 'trace') pts.push(...e.data.pts);
      else if (isNode(e)) pts.push([e.data.x, e.data.y]);
      else if (e.kind === 'link') pts.push(endPos(this.store, e.data.a), endPos(this.store, e.data.b));
    }
    this.zoomTo(pts);
  }

  toast(msg: string) { this.message = msg; this.emitUi(); setTimeout(() => { if (this.message === msg) { this.message = ''; this.emitUi(); } }, 4000); }

  cycleLayer() {
    const ls = this.board.layers;
    const i = ls.findIndex((l) => l.id === this.activeLayer);
    this.activeLayer = ls[(i + 1) % ls.length].id;
    this.request(); this.emitUi();
  }

  private onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t && t.closest('input,textarea,select,[contenteditable]')) return;
    const k = e.key;
    if ((e.metaKey || e.ctrlKey) && k.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? this.store.redo() : this.store.undo(); return; }
    if (e.metaKey || e.ctrlKey) return;
    if (this.tool === 'align' && this.activePhoto && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', '[', ']', '-', '='].includes(k)) {
      e.preventDefault();
      const st = (e.shiftKey ? 20 : 2) / this.view.s, a = ((e.shiftKey ? 2 : 0.2) * Math.PI) / 180;
      const T: Record<string, number[]> = {
        ArrowLeft: G.translate(-st, 0), ArrowRight: G.translate(st, 0), ArrowUp: G.translate(0, -st), ArrowDown: G.translate(0, st),
        '[': G.rotate(-a), ']': G.rotate(a), '-': G.scale(e.shiftKey ? 0.95 : 0.995), '=': G.scale(e.shiftKey ? 1.05 : 1.005),
      };
      this.nudgePhoto(T[k]);
      return;
    }
    if (k === ' ') {
      e.preventDefault();
      if (!e.repeat) { if (this.solo && this.prevSolo) this.setPeek(true); else { this.spaceDown = true; this.root.classList.add('pan'); } }
      return;
    }
    if (k === 'Tab') { e.preventDefault(); this.cycleSolo(e.shiftKey ? -1 : 1); return; }
    if (k === '`') { this.setSolo(null); return; }
    if (k === 'Escape') { this.cancel(); return; }
    if (k === 'Enter' && this.trace) { this.finishTrace(null); return; }
    if (k === 'Backspace' && (this.trace || this.comp)) { e.preventDefault(); this.backstep(); return; }
    if ((k === 'Delete' || k === 'Backspace') && this.sel) { e.preventDefault(); this.deleteSelected(); return; }
    if (this.sel && !this.readonly && k.startsWith('Arrow')) {
      e.preventDefault();
      const s = e.shiftKey ? 5 : e.altKey ? 0.5 : 1;
      const d: Pt = k === 'ArrowLeft' ? [-s, 0] : k === 'ArrowRight' ? [s, 0] : k === 'ArrowUp' ? [0, -s] : [0, s];
      this.nudgeSelected(d);
      return;
    }
    const map: Record<string, Tool> = { v: 'select', t: 'trace', a: 'via', p: 'pad', k: 'link', u: 'component', n: 'assign', r: 'align', m: 'note' };
    const tool = map[k.toLowerCase()];
    if (tool) { this.setTool(tool); return; }
    if (k.toLowerCase() === 'b' && this.tool === 'trace') { this.toggleBend(); return; }
    if (k.toLowerCase() === 'l') { this.cycleLayer(); return; }
    if (k.toLowerCase() === 'f') { this.fit(); return; }
    if (k.toLowerCase() === 's') { this.cycleViewLayer(); return; }
  };
  private onKeyUp = (e: KeyboardEvent) => {
    if (e.key === ' ') { this.spaceDown = false; this.root.classList.remove('pan'); this.setPeek(false); }
  };
}

export { TAG_COLORS };
