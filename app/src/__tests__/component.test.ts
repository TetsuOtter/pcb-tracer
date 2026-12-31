import { describe, expect, it } from 'vitest';
import type { Pt } from '@pcb-tracer/shared';
import type { Ent } from '../data/board-store';
import { dragHandle, flipSide, layoutPart, partHandles, placePart, relabelPart, renamePin, startAt, tempRef, withPins, type Shape } from '../editor/component';
import { defaultPad } from '../editor/model';
import { localPins, pinWorld, type FullSpec } from '../editor/footprint';

const shape = (spec: Partial<FullSpec>, mirror = false): Shape =>
  ({ spec: { kind: 'sop', pins: 8, pitch: 1, span: 4, ...spec }, place: { origin: [100, 100], angle: 0.3, scale: 10, mirror } });
const at = (s: Shape, h: string) => partHandles(s).find((x) => x.handle === h)!.pt;
const close = (a: Pt, b: Pt) => { expect(a[0]).toBeCloseTo(b[0], 6); expect(a[1]).toBeCloseTo(b[1], 6); };

describe('置いた部品の形を直す', () => {
  const kinds: Array<[string, Shape]> = [
    ['SOP', shape({})], ['裏面の SOP', shape({}, true)], ['QFP', shape({ kind: 'qfp', pins: 44, span: 13 })],
    ['3 列ヘッダ', shape({ kind: 'header', pins: 15, cols: 5, span: 1 })], ['2 端子', shape({ kind: 'two', pins: 2 })],
    ['custom', shape({ kind: 'custom', pins: 3, custom: [{ pin: '1', u: 0, v: 0 }, { pin: '2', u: 2, v: 1 }, { pin: '3', u: 4, v: 0 }] })],
  ];
  for (const [name, s] of kinds) {
    it(`${name}: 端のつまみは指した位置に来て、もう一方の端は動かない`, () => {
      const to: Pt = [37, 180];
      const e = dragHandle(s, 'end', to);
      close(at(e, 'end'), to); close(at(e, 'start'), at(s, 'start'));
      const b = dragHandle(s, 'start', to);
      close(at(b, 'start'), to); close(at(b, 'end'), at(s, 'end'));
      expect(e.place.mirror).toBe(s.place.mirror);
    });
  }

  it('列の間隔のつまみは、1 列目を動かさず、反対側へ引いても裏返さない', () => {
    for (const [, s] of kinds.slice(0, 4)) {
      const wide = { ...s, spec: { ...s.spec, span: s.spec.span * 1.5 } };
      const r = dragHandle(s, 'span', at(wide, 'span'));
      expect(r.spec.span).toBeCloseTo(wide.spec.span, 6);
      expect(r.place).toEqual(s.place);
    }
    const over = dragHandle(kinds[0][1], 'span', at(shape({}, true), 'span'));
    expect(over.place.mirror).toBe(false);
    expect(over.spec.span).toBeGreaterThan(0);
  });

  it('ピン数を直しても、角のピンの位置と表裏は変わらない', () => {
    for (const [s, pins, cols] of [[kinds[0][1], 14], [kinds[1][1], 14], [kinds[2][1], 64], [kinds[3][1], 24, 8]] as Array<[Shape, number, number?]>) {
      const r = withPins(s, pins, cols);
      for (const h of ['start', 'end', 'span']) close(at(r, h), at(s, h));
      expect(r.place.mirror).toBe(s.place.mirror);
      expect(localPins(r.spec)).toHaveLength(pins);
    }
  });

  it('並べ直すと、ネットはピン番号で残り、付いている配線も動き、余ったピンは消す対象になる', () => {
    const s = shape({}, false);
    const comp: Ent<'component'> = { id: 'c1', kind: 'component', data: { ref: 'IC1', value: '', footprint: s.spec, place: s.place, side: 'top', note: '' } } as Ent<'component'>;
    const pads = localPins(s.spec).map((lp) => {
      const [x, y] = pinWorld(s.place, lp.u, lp.v);
      return { id: 'p' + lp.pin, kind: 'pad', data: { ...defaultPad(+x.toFixed(1), +y.toFixed(1), null), comp: 'c1', pin: lp.pin, net: 'n' + lp.pin } } as Ent<'pad'>;
    });
    const p4 = pads.find((p) => p.id === 'p4')!;
    const tr = (id: string, pts: Pt[]) => ({ id, kind: 'trace', data: { layer: 'L1', pts, net: null, note: '' } }) as Ent<'trace'>;
    const r = layoutPart(comp, pads, [tr('t1', [[p4.data.x, p4.data.y], [500, 500]]), tr('t2', [[400, 400], [500, 500]])], dragHandle(s, 'end', [160, 120]));
    const n4 = r.put.find((e) => e.id === 'p4') as Ent<'pad'>;
    expect([n4.data.x, n4.data.y, n4.data.net]).toEqual([160, 120, 'n4']);
    expect((r.put.find((e) => e.id === 't1') as Ent<'trace'>).data.pts).toEqual([[160, 120], [500, 500]]);
    expect(r.put.some((e) => e.id === 't2')).toBe(false);
    expect(r.remove).toEqual([]);

    const less = layoutPart(comp, pads, [], withPins(s, 6));
    expect(less.remove.map((p) => p.id).sort()).toEqual(['p7', 'p8']);
    const more = layoutPart(comp, pads, [], withPins(s, 10));
    expect(more.put.filter((e) => e.kind === 'pad')).toHaveLength(10);
    expect(more.remove).toEqual([]);
  });
});

describe('番号をあとから付ける', () => {
  const names = (s: FullSpec) => localPins(s).map((p) => p.pin);
  const spec = (o: Partial<FullSpec>): FullSpec => ({ kind: 'sop', pins: 8, pitch: 1, span: 4, ...o });
  /** 端子の位置 → 番号 */
  const byPos = (s: Shape) => new Map(localPins(s.spec).map((p) => [pinWorld(s.place, p.u, p.v).map((x) => Math.round(x * 100) / 100 + 0).join(), p.pin]));
  const padsOf = (s: Shape) => localPins(s.spec).map((lp) => {
    const [x, y] = pinWorld(s.place, lp.u, lp.v);
    return { id: 'p' + lp.pin, kind: 'pad', data: { ...defaultPad(+x.toFixed(1), +y.toFixed(1), null), comp: 'c', pin: lp.pin, net: 'n' + lp.pin } } as Ent<'pad'>;
  });
  const compOf = (s: Shape) => ({ id: 'c', kind: 'component', data: { ref: 'IC1', value: '', footprint: s.spec, place: s.place, side: 'top', note: '' } }) as Ent<'component'>;

  it('IC は、選んだ端子を 1 番にすると周りに沿って振り直す', () => {
    const s = startAt(spec({}), '5')!;
    expect(names(s)).toEqual(['5', '6', '7', '8', '1', '2', '3', '4']);
    expect(names(startAt(s, '5')!)).toEqual(names(spec({})));
  });

  it('1 列と格子は、端・角の端子だけを 1 番にでき、並びを折り返す', () => {
    expect(names(startAt(spec({ kind: 'sip', pins: 4 }), '4')!)).toEqual(['4', '3', '2', '1']);
    expect(startAt(spec({ kind: 'sip', pins: 4 }), '2')).toBeNull();
    const h = spec({ kind: 'header', pins: 6, cols: 3, span: 1 }); // 1 3 5 / 2 4 6
    expect(names(startAt(h, '6')!)).toEqual(['6', '4', '2', '5', '3', '1']);
    expect(startAt(h, '3')).toBeNull();
  });

  it('番号を直すと、使っていた端子と入れ替わり、重ならない', () => {
    expect(names(renamePin(spec({}), '1', '3'))).toEqual(['3', '2', '1', '4', '5', '6', '7', '8']);
    expect(names(renamePin(spec({}), '8', 'GND'))).toContain('GND');
  });

  it('面を入れ替えても端子の位置は同じで、IC は番号の回る向きが逆になる', () => {
    for (const o of [{}, { kind: 'qfp', pins: 44, span: 13 }, { kind: 'header', pins: 15, cols: 5, span: 1 }, { kind: 'sip', pins: 4 }] as Array<Partial<FullSpec>>) {
      const s = shape(o), f = flipSide(s);
      expect([...byPos(f).keys()].sort()).toEqual([...byPos(s).keys()].sort());
      expect(f.place.mirror).toBe(true);
      if (o.kind === 'header' || o.kind === 'sip') expect(byPos(f)).toEqual(new Map([...byPos(f).keys()].map((k) => [k, byPos(s).get(k)!])));
      else expect(byPos(f)).not.toEqual(byPos(s));
    }
  });

  it('どの端から押して置いても、番号の回る向きは部品の面に合う', () => {
    const s = shape({}), P = (pin: string) => { const p = localPins(s.spec).find((x) => x.pin === pin)!; return pinWorld(s.place, p.u, p.v); };
    // 本当は 1 番でない 4 番の端から押す（表の部品なのに、押した順は時計回り）
    const r = placePart(spec({ span: 1 }), P('4'), P('1'), P('5'), false);
    expect(r.place.mirror).toBe(false);
    expect(byPos(r)).toEqual(new Map([...byPos(r).keys()].map((k) => [k, byPos(s).get(k)!])));
  });

  it('番号を付け直しても、ネットは同じ位置の端子に残る', () => {
    for (const next of [(s: Shape) => ({ ...s, spec: startAt(s.spec, '5')! }), flipSide]) {
      const s = shape({}), pads = padsOf(s);
      const out = relabelPart(compOf(s), pads, next(s)).filter((e): e is Ent<'pad'> => e.kind === 'pad');
      expect(out.map((p) => p.data.pin).sort()).toEqual(pads.map((p) => p.data.pin).sort());
      for (const p of out) {
        const was = pads.find((q) => q.id === p.id)!;
        expect([p.data.x, p.data.y, p.data.net]).toEqual([was.data.x, was.data.y, was.data.net]);
        expect(p.data.shape).toBe(p.data.pin === '1' ? 'square' : 'round');
      }
    }
  });

  it('仮の部品番号は、使っていないものを付ける', () => {
    expect(tempRef(['IC1', '?1', '?3'])).toBe('?2');
  });
});
