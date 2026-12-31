import type { Confidence, LinkEnd, NetData, PadData, Pt, ViaData } from '@pcb-tracer/shared';
import type { AnyEnt, BoardStore, Ent, Writer } from '../data/board-store';
import { newId } from '../data/ids';

export const NET_COLORS = ['#ff5c5c', '#ffb03d', '#e8e83d', '#5fe05f', '#3de0d0', '#4da3ff', '#9d7bff', '#ff6bd0',
  '#ff8c66', '#b5e04d', '#66c2ff', '#d98cff', '#ff9eb5', '#7fffbf', '#ffd27f', '#c0c0ff'];
export const TAG_COLORS = ['#ff4d4d', '#ffa53d', '#ffe03d', '#6ee06e', '#3dd5ff', '#4d7dff', '#b46bff', '#ff6bd0', '#ffffff', '#8a8a8a'];

/** 確度の強さ。複数の根拠が重なったとき強いほうを採る。 */
export const CONF_RANK: Record<Confidence, number> = { '': 0, '不明': 1, '推定': 2, '写真': 3, '写真(複数突合)': 4, '実測': 5 };

export type NodeEnt = Ent<'pad'> | Ent<'via'>;

export function isNode(e: AnyEnt | undefined): e is NodeEnt {
  return !!e && (e.kind === 'pad' || e.kind === 'via');
}

/** ビア・ピンの、画面に描く半径。大きさを決めていない部品のピンは、部品のピッチから決める。 */
export function nodeRadius(store: { get(id: string): AnyEnt | undefined }, n: NodeEnt): number {
  if (n.data.r !== null) return n.data.r;
  const comp = n.kind === 'pad' && n.data.comp ? store.get(n.data.comp) : undefined;
  return comp?.kind === 'component' ? comp.data.place.scale * 0.32 : 8;
}

export function netOf(e: AnyEnt | undefined): string | null {
  if (!e) return null;
  switch (e.kind) {
    case 'trace':
    case 'via':
    case 'pad':
    case 'link':
      return e.data.net;
    default:
      return null;
  }
}

export function withNet(e: AnyEnt, net: string | null): AnyEnt {
  return { ...e, data: { ...e.data, net } } as AnyEnt;
}

/** 結線の端の現在位置（参照先が動いたら追従する）。 */
export function endPos(store: { get(id: string): AnyEnt | undefined }, end: LinkEnd): Pt {
  if (end.ref) {
    const e = store.get(end.ref);
    if (e && (e.kind === 'pad' || e.kind === 'via')) return [e.data.x, e.data.y];
    if (e && e.kind === 'trace' && end.vtx !== null && e.data.pts[end.vtx]) return e.data.pts[end.vtx];
  }
  return end.pt;
}

export function newNetEnt(store: BoardStore, name?: string): Ent<'net'> {
  const nets = store.all('net');
  let n = nets.length + 1;
  const names = new Set(nets.map((x) => x.data.name));
  while (!name && names.has(`N${String(n).padStart(3, '0')}`)) n++;
  // 色は自動（''）。電源・GND は名前から、ほかはネットごとに違う色になる（netDisplayColor）。
  const data: NetData = { name: name || `N${String(n).padStart(3, '0')}`, color: '', conf: '', note: '' };
  return { id: newId('n'), kind: 'net', data };
}

/** drop を keep に統合する（drop に属していたものを keep に付け替え、drop を消す）。 */
export function mergeNets(store: BoardStore, w: Writer, keep: string, drop: string) {
  if (keep === drop) return;
  for (const e of [...store.values()]) if (netOf(e) === drop) w.put(withNet(e, keep));
  const k = store.get(keep, 'net'), d = store.get(drop, 'net');
  if (k && d) {
    const conf = CONF_RANK[d.data.conf] > CONF_RANK[k.data.conf] ? d.data.conf : k.data.conf;
    const note = [k.data.note, d.data.note].filter(Boolean).join(' / ');
    w.put({ ...k, data: { ...k.data, conf, note } });
  }
  w.remove(drop);
}

export function netMembers(store: BoardStore, net: string): AnyEnt[] {
  const out: AnyEnt[] = [];
  for (const e of store.values()) if (netOf(e) === net) out.push(e);
  return out;
}

/** 何にも属さなくなった自動命名のネットを消す。 */
export function pruneEmptyNets(store: BoardStore, w: Writer) {
  const used = new Set<string>();
  for (const e of store.values()) { const n = netOf(e); if (n) used.add(n); }
  for (const n of store.all('net'))
    if (!used.has(n.id) && /^N\d+$/.test(n.data.name) && !n.data.note && !n.data.conf) w.remove(n.id);
}

export function defaultVia(x: number, y: number): ViaData {
  return { x, y, r: null, fromLayer: null, toLayer: null, net: null, tag: null, label: '', note: '' };
}
export function defaultPad(x: number, y: number, layer: string | null): PadData {
  return { x, y, r: null, shape: 'round', layer, label: '', comp: null, pin: null, net: null, tag: null, note: '' };
}

export function labelOf(e: AnyEnt): string {
  if (e.kind === 'pad' || e.kind === 'via') return e.data.label;
  return '';
}

/** 「IC1-50 /CS0」→ ref=IC1, pin=50, name=/CS0。 */
export function splitLabel(label: string): { ref: string; pin: string; name: string } | null {
  const m = label.match(/^(\S+?)-(\S+)\s*(.*)$/);
  return m ? { ref: m[1], pin: m[2], name: m[3] } : null;
}
