import type { Confidence, LinkData } from '@pcb-tracer/shared';
import { CONFIDENCES } from '@pcb-tracer/shared';
import type { AnyEnt, BoardStore, Ent } from '../data/board-store';
import { newId } from '../data/ids';
import { bridgeIslands, islands } from './connectivity';
import { CONF_RANK, NET_COLORS, labelOf, netOf, splitLabel } from './model';

export interface NetlistRow {
  net: string;
  board: string;
  ref: string;
  pin: string;
  pinName: string;
  conf: Confidence;
  note: string;
}

/** RFC 4180 程度の CSV（ダブルクォート・改行入りの値に対応）。 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); rows.push(row); row = []; cur = '';
    } else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

export function toCsv(rows: string[][]): string {
  return rows.map((r) => r.map((v) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(',')).join('\n') + '\n';
}

/** 列: net, board, ref, pin, pin_name, confidence[, evidence, note]（docs/wiring/pf-netlist.csv と同じ）。 */
export function parseNetlist(text: string): NetlistRow[] {
  const rows = parseCsv(text.replace(/^\uFEFF/, ''));
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = (n: string) => head.indexOf(n);
  const ix = { net: col('net'), board: col('board'), ref: col('ref'), pin: col('pin'), name: col('pin_name'), conf: col('confidence'), note: col('note') };
  if (ix.net < 0 || ix.ref < 0 || ix.pin < 0) throw new Error('CSV に net, ref, pin の列が必要です');
  return rows.slice(1).map((r) => {
    const conf = (r[ix.conf] ?? '').trim();
    return {
      net: (r[ix.net] ?? '').trim(),
      board: ix.board >= 0 ? (r[ix.board] ?? '').trim() : '',
      ref: (r[ix.ref] ?? '').trim(),
      pin: (r[ix.pin] ?? '').trim(),
      pinName: ix.name >= 0 ? (r[ix.name] ?? '').trim() : '',
      conf: ((CONFIDENCES as readonly string[]).includes(conf) ? conf : conf ? '不明' : '') as Confidence,
      note: ix.note >= 0 ? (r[ix.note] ?? '').trim() : '',
    };
  }).filter((r) => r.net && r.ref);
}

export interface ImportResult {
  matched: number;
  netsCreated: number;
  unmatched: NetlistRow[];
  conflicts: Array<{ label: string; was: string; now: string }>;
}

/** 部品・ピンを「REF-PIN」で探す表（部品から作ったピンと、手で名前を付けたピンの両方）。 */
/** ピン番号のないもの（テストポイントなど）は部品番号だけで引く。 */
export const pinKey = (ref: string, pin: string) => (pin ? `${ref}-${pin}` : ref).toUpperCase();

function pinIndex(store: BoardStore): Map<string, AnyEnt> {
  const m = new Map<string, AnyEnt>();
  const comps = new Map(store.all('component').map((c) => [c.id, c.data.ref]));
  for (const e of store.values()) {
    if (e.kind === 'pad' && e.data.comp && e.data.pin) m.set(pinKey(comps.get(e.data.comp) ?? '', e.data.pin), e);
    const label = labelOf(e);
    const s = splitLabel(label);
    if (s) m.set(pinKey(s.ref, s.pin), e);
    else if (label) m.set(pinKey(label.split(/\s+/)[0], ''), e);
  }
  return m;
}

/**
 * ネットリストを取り込み、ピンにネットを割り当てる。board 列が空でない行は、基板名と一致するものだけ使う。
 * 既に別のネットに入っているピンは上書きし、conflicts に記録する。
 */
export function importNetlist(store: BoardStore, boardName: string, rows: NetlistRow[]): ImportResult {
  const idx = pinIndex(store);
  const res: ImportResult = { matched: 0, netsCreated: 0, unmatched: [], conflicts: [] };
  const use = rows.filter((r) => !r.board || r.board.toUpperCase() === boardName.toUpperCase());
  store.transact((w) => {
    const byName = new Map(store.all('net').map((n) => [n.data.name, n as Ent<'net'>]));
    for (const r of use) {
      const pad = idx.get(pinKey(r.ref, r.pin));
      if (!pad) { res.unmatched.push(r); continue; }
      let net = byName.get(r.net);
      if (!net) {
        net = { id: newId('n'), kind: 'net', data: { name: r.net, color: NET_COLORS[byName.size % NET_COLORS.length], conf: r.conf, note: '' } };
        byName.set(r.net, net);
        res.netsCreated++;
        w.put(net);
      } else if (CONF_RANK[r.conf] > CONF_RANK[net.data.conf]) {
        net = { ...net, data: { ...net.data, conf: r.conf } };
        byName.set(r.net, net);
        w.put(net);
      }
      const cur = w.get(pad.id)!;
      const was = netOf(cur);
      if (was && was !== net.id) res.conflicts.push({ label: r.pin ? `${r.ref}-${r.pin}` : r.ref, was: store.get(was, 'net')?.data.name ?? was, now: r.net });
      const data = { ...cur.data, net: net.id } as AnyEnt['data'];
      if (cur.kind === 'pad' && r.pin && r.pinName && !cur.data.label.includes(' ')) (data as { label: string }).label = `${r.ref}-${r.pin} ${r.pinName}`;
      w.put({ ...cur, data } as AnyEnt);
      res.matched++;
    }
  });
  return res;
}

/**
 * 各ネットで、まだ描かれた線でつながっていないピン・ビアの島どうしを、自動の結線で最短につなぐ。
 * 既知のつながり（導通確認・写真）を、配線を描く前から画面で見えるようにするため。
 */
export function drawKnownLinks(store: BoardStore, onlyNet?: string): number {
  const isl = islands(store.values());
  let made = 0;
  store.transact((w) => {
    const byNet = new Map<string, Array<{ id: string; p: [number, number]; island: string }>>();
    for (const e of store.values()) {
      if (e.kind !== 'pad' && e.kind !== 'via') continue;
      const n = e.data.net;
      if (!n || (onlyNet && n !== onlyNet)) continue;
      (byNet.get(n) ?? byNet.set(n, []).get(n)!).push({ id: e.id, p: [e.data.x, e.data.y], island: isl.get(e.id) ?? e.id });
    }
    for (const [net, pts] of byNet) {
      const conf = store.get(net, 'net')?.data.conf ?? '';
      for (const [a, b] of bridgeIslands(pts)) {
        const pa = pts.find((q) => q.id === a)!.p, pb = pts.find((q) => q.id === b)!.p;
        const data: LinkData = { a: { ref: a, vtx: null, pt: pa }, b: { ref: b, vtx: null, pt: pb }, net, conf, note: '', auto: true };
        w.put({ id: newId('k'), kind: 'link', data });
        made++;
      }
    }
  });
  return made;
}

/** 名前付きのピン・ビアを CSV に書き出す（取り込みと同じ列）。 */
export function exportNetlist(store: BoardStore, boardName: string): string {
  const rows = [['net', 'board', 'ref', 'pin', 'pin_name', 'confidence', 'evidence', 'note']];
  const comps = new Map(store.all('component').map((c) => [c.id, c.data.ref]));
  for (const n of store.all('net').sort((a, b) => a.data.name.localeCompare(b.data.name))) {
    for (const e of store.values()) {
      if ((e.kind !== 'pad' && e.kind !== 'via') || e.data.net !== n.id) continue;
      let s = splitLabel(e.data.label);
      if (!s && e.kind === 'pad' && e.data.comp && e.data.pin) s = { ref: comps.get(e.data.comp) ?? '', pin: e.data.pin, name: '' };
      if (!s) continue;
      rows.push([n.data.name, boardName, s.ref, s.pin, s.name, n.data.conf, 'pcb-tracer', [n.data.note, e.data.note].filter(Boolean).join(' / ')]);
    }
  }
  return toCsv(rows);
}
