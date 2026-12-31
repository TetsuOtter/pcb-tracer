import type { ComponentPlacement, Pt } from '@pcb-tracer/shared';
import type { AnyEnt, Ent } from '../data/board-store';
import { newId } from '../data/ids';
import { dist } from './geom';
import { type FullSpec, localPins, pinWorld, placeFromClicks, rowEndPin, spanFrom, spanPin, worldToLocal } from './footprint';
import { defaultPad } from './model';

/** 置いたあとの部品の形を直すときの、つまみ。start = 1 番、end = 1 列目の最後、span = 反対側の列。 */
export type PartHandle = 'start' | 'end' | 'span';
export interface Shape { place: ComponentPlacement; spec: FullSpec }

export function partHandles({ place, spec }: Shape): Array<{ handle: PartHandle; pin: string; pt: Pt }> {
  const pins = localPins(spec);
  const at = (handle: PartHandle, pin: string | null) => {
    const lp = pins.find((p) => p.pin === pin);
    return lp ? [{ handle, pin: lp.pin, pt: pinWorld(place, lp.u, lp.v) }] : [];
  };
  const end = pins.length > 1 ? rowEndPin(spec) : null;
  // 1 列目が 1 本だけの部品は、向きと大きさを決める 2 点目が無い
  const row = end !== null && end !== pins[0].pin;
  return [...(row ? [...at('start', pins[0].pin), ...at('end', end)] : []), ...at('span', spanPin(spec))];
}

/**
 * つまみを to へ動かした形。start・end は、もう一方を動かさずに全体を回して拡大縮小する（縦横の比は変えない）。
 * span は列の間隔だけを変える。反対側へ引いても表裏は入れ替えない（ドラッグの行き過ぎで番号の並びが変わらないように）。
 */
export function dragHandle(shape: Shape, handle: PartHandle, to: Pt): Shape {
  const { place, spec } = shape;
  const hs = partHandles(shape);
  if (handle === 'span') return { place, spec: { ...spec, span: Math.max(0.5, spanFrom(spec, worldToLocal(place, to))) } };
  const h = hs.find((x) => x.handle === handle), fix = hs.find((x) => x.handle === (handle === 'start' ? 'end' : 'start'));
  if (!h || !fix) return shape;
  const L0 = dist(h.pt, fix.pt), L1 = dist(to, fix.pt);
  const k = L1 / L0;
  if (!(L0 > 0) || place.scale * k < 0.5) return shape;
  const da = Math.atan2(to[1] - fix.pt[1], to[0] - fix.pt[0]) - Math.atan2(h.pt[1] - fix.pt[1], h.pt[0] - fix.pt[0]);
  const dx = place.origin[0] - fix.pt[0], dy = place.origin[1] - fix.pt[1], c = Math.cos(da) * k, s = Math.sin(da) * k;
  return { spec, place: { ...place, scale: place.scale * k, angle: place.angle + da, origin: [fix.pt[0] + dx * c - dy * s, fix.pt[1] + dx * s + dy * c] } };
}

/** ピン数・列数を直した形。角のピン（置くときに押した点）の位置は保ち、間のピンを割り付け直す。 */
export function withPins(shape: Shape, pins: number, cols?: number): Shape {
  // 直した番号は並びごとに決まるので、本数が変わったら規則どおりに戻す
  const spec = { ...shape.spec, names: undefined, pins, cols: shape.spec.kind === 'header' ? cols : shape.spec.cols };
  const pt = (h: PartHandle) => partHandles(shape).find((x) => x.handle === h)?.pt;
  const a = pt('start'), b = pt('end'), c = pt('span');
  if (!a || !b || rowEndPin(spec) === localPins(spec)[0].pin || (spanPin(spec) && !c)) return { place: shape.place, spec };
  return placeFromClicks(spec, a, b, spanPin(spec) ? c! : null);
}

/**
 * 部品を shape の形に並べ直したときの、変わるもの。ピンはピン番号で対応させる（ネットなどは残る）。
 * ピンに付いている配線の頂点も一緒に動かす。結線は端がピンを指しているので、そのまま追従する。
 */
export function layoutPart(comp: Ent<'component'>, pads: Ent<'pad'>[], traces: Ent<'trace'>[], { place, spec }: Shape): { put: AnyEnt[]; remove: Ent<'pad'>[] } {
  const old = new Map(pads.map((p) => [p.data.pin, p]));
  const put: AnyEnt[] = [{ ...comp, data: { ...comp.data, footprint: spec, place, side: place.mirror ? 'bottom' : 'top' } }];
  const moved: Array<[Pt, Pt]> = [];
  for (const lp of localPins(spec)) {
    const [wx, wy] = pinWorld(place, lp.u, lp.v);
    const x = +wx.toFixed(1), y = +wy.toFixed(1);
    const p = old.get(lp.pin);
    old.delete(lp.pin);
    if (p) {
      put.push({ ...p, data: { ...p.data, x, y } });
      moved.push([[p.data.x, p.data.y], [x, y]]);
    } else put.push({ id: newId('p'), kind: 'pad', data: { ...defaultPad(x, y, null), shape: lp.pin === '1' || lp.pin === 'A1' ? 'square' : 'round', comp: comp.id, pin: lp.pin } });
  }
  for (const t of traces) {
    let hit = false;
    const pts = t.data.pts.map((q) => {
      const m = moved.find(([from]) => dist(q, from) < 0.6);
      if (m) hit = true;
      return m ? m[1] : q;
    });
    if (hit) put.push({ ...t, data: { ...t.data, pts } });
  }
  return { put, remove: [...old.values()] };
}

/* ----- 番号の付け直し（端子の位置は変えない） ----- */

/** 名前をまだ入れていない部品の仮の部品番号。「?」で始め、本物の番号と紛れないようにする。 */
export const isTempRef = (ref: string) => /^\?\d+$/.test(ref);
export function tempRef(used: Iterable<string>): string {
  const s = new Set(used);
  let n = 1;
  while (s.has(`?${n}`)) n++;
  return `?${n}`;
}

const isRing = (spec: FullSpec) => spec.kind === 'qfp' || spec.kind === 'sop' || spec.kind === 'dip';
const withNames = (spec: FullSpec, names: string[] | undefined): FullSpec => {
  const plain = { ...spec, names: undefined };
  return !names || localPins(plain).every((p, i) => p.pin === names[i]) ? plain : { ...spec, names };
};

/** pin を先頭（1 番）にする。IC は周りに沿ってずらし、1 列・格子は並びを折り返す。格子の角でないなど、できなければ null。 */
export function startAt(spec: FullSpec, pin: string): FullSpec | null {
  const names = localPins(spec).map((p) => p.pin);
  const first = localPins({ ...spec, names: undefined })[0].pin;
  const i = names.indexOf(pin), j = Math.max(0, names.indexOf(first)), n = names.length;
  if (i < 0 || spec.kind === 'custom') return null;
  if (isRing(spec)) return withNames(spec, names.map((_, k) => names[(((k - i + j) % n) + n) % n]));
  const cols = spec.kind === 'header' ? spec.cols || n : n, rows = n / cols;
  const [r, c, r0, c0] = [Math.floor(i / cols), i % cols, Math.floor(j / cols), j % cols];
  const fr = r !== r0, fc = c !== c0;
  if ((fr && r !== rows - 1 - r0) || (fc && c !== cols - 1 - c0)) return null;
  return withNames(spec, names.map((_, k) => names[(fr ? rows - 1 - Math.floor(k / cols) : Math.floor(k / cols)) * cols + (fc ? cols - 1 - (k % cols) : k % cols)]));
}

/** pin の番号を to にする。to を使っているピンがあれば入れ替える（1 本ずつ直していく途中で重ならないように）。 */
export function renamePin(spec: FullSpec, pin: string, to: string): FullSpec {
  return withNames(spec, localPins(spec).map((p) => (p.pin === pin ? to : p.pin === to ? pin : p.pin)));
}

/**
 * 表面実装・裏面実装を入れ替える。端子は写真の上の位置が正しいので動かさず、番号の回る向きだけが変わる
 * （1 列目を逆の端から数える）。1 列・格子の部品は、番号が面によらないのでそのまま残す。
 */
export function flipSide(shape: Shape): Shape {
  const { place, spec } = shape;
  const pins = localPins(spec);
  const last = Math.max(...pins.filter((p) => Math.abs(p.v) < 1e-9).map((p) => p.u));
  const next: ComponentPlacement = { ...place, origin: pinWorld(place, spec.kind === 'qfp' ? spec.pins / 4 - 1 : last, 0), angle: place.angle + Math.PI, mirror: !place.mirror };
  if (isRing(spec)) return { place: next, spec: withNames(spec, undefined) };
  const names = localPins(spec).map((q) => pins.find((p) => Math.abs(p.u - (last - q.u)) < 1e-6 && Math.abs(p.v - q.v) < 1e-6)!.pin);
  return { place: next, spec: withNames(spec, names) };
}

/** 押した点から置く。番号の回る向きは部品の面で決まるので、面が分かっていれば（mirror）それに合わせる。 */
export function placePart(spec: FullSpec, p1: Pt, pEnd: Pt, pSpan: Pt | null, mirror: boolean | null): Shape {
  const s = placeFromClicks(spec, p1, pEnd, pSpan);
  return pSpan && mirror !== null && s.place.mirror !== mirror ? flipSide(s) : s;
}

/** 端子の位置で対応させて、番号だけを shape のものに付け直す。ネットなどは、その位置の端子に残る。 */
export function relabelPart(comp: Ent<'component'>, pads: Ent<'pad'>[], { place, spec }: Shape): AnyEnt[] {
  const rest = new Set(pads);
  const put: AnyEnt[] = [{ ...comp, data: { ...comp.data, footprint: spec, place, side: place.mirror ? 'bottom' : 'top' } }];
  for (const lp of localPins(spec)) {
    const at = pinWorld(place, lp.u, lp.v);
    let best: Ent<'pad'> | null = null, bd = place.scale * 0.45;
    for (const p of rest) { const d = dist([p.data.x, p.data.y], at); if (d < bd) { bd = d; best = p; } }
    if (!best) continue;
    rest.delete(best);
    put.push({ ...best, data: { ...best.data, pin: lp.pin, shape: lp.pin === '1' || lp.pin === 'A1' ? 'square' : 'round' } });
  }
  return put;
}
