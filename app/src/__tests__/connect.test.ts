import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { LocalSource } from '../data/local';
import { BoardStore, type AnyEnt } from '../data/board-store';
import { connectedIds, spreadNet, traceEndNodes } from '../editor/connect';
import { islands } from '../editor/connectivity';
import { netOf } from '../editor/model';

const LAYERS = [{ id: 'L1', name: '表', side: 'top' as const, color: '#f00' }, { id: 'L2', name: '裏', side: 'bottom' as const, color: '#00f' }];
const pad = (id: string, x: number, y: number, net: string | null, layer: string | null = null): AnyEnt =>
  ({ id, kind: 'pad', data: { x, y, r: 5, shape: 'round', layer, label: id, comp: null, pin: null, net, tag: null, note: '' } });
const via = (id: string, x: number, y: number): AnyEnt => ({ id, kind: 'via', data: { x, y, r: 6, fromLayer: null, toLayer: null, net: null, tag: null, label: '', note: '' } });
const tr = (id: string, layer: string, pts: [number, number][], net: string | null = null): AnyEnt => ({ id, kind: 'trace', data: { layer, pts, net, note: '' } });
const link = (id: string, a: string, avtx: number | null, apt: [number, number], b: string, bvtx: number | null, bpt: [number, number]): AnyEnt =>
  ({ id, kind: 'link', data: { a: { ref: a, vtx: avtx, pt: apt }, b: { ref: b, vtx: bvtx, pt: bpt }, net: null, conf: '推定', note: '', auto: false } });

async function storeWith(ents: AnyEnt[]) {
  const src = new LocalSource();
  const p = await src.createProject('t');
  const b = await src.createBoard(p.id, 'B', LAYERS);
  const st = new BoardStore(src, p.id, b.id);
  await st.load();
  st.transact((w) => [{ id: 'nS', kind: 'net', data: { name: 'SIG', color: '', conf: '', note: '' } } as AnyEnt, { id: 'nT', kind: 'net', data: { name: 'OTHER', color: '', conf: '', note: '' } } as AnyEnt, ...ents].forEach((e) => w.put(e)));
  return st;
}

describe('つないだ先へネットを広げる', () => {
  // ピン(SIG) ─ 配線 t1 ┄結線┄ 配線 t2 ─ ビア ─ 裏の配線 t3（t2 に T 字で t4）
  const board = () => [
    pad('pA', 0, 0, 'nS'),
    tr('t1', 'L1', [[0, 0], [50, 0]]),
    tr('t2', 'L1', [[80, 0], [120, 0]]),
    via('v1', 120, 0),
    tr('t3', 'L2', [[120, 0], [120, 60]]),
    tr('t4', 'L1', [[100, 0], [100, 30]]),
    tr('tX', 'L2', [[50, 0], [50, 40]]), // 別の層で t1 の端に重なるが、つながっていない
    pad('pB', 300, 300, null),
  ];

  it('配線・結線・ビア・T 字をたどり、別の層の重なりはたどらない', async () => {
    const st = await storeWith([...board(), link('k1', 't1', 1, [50, 0], 't2', 0, [80, 0])]);
    const c = connectedIds(st, ['pA']);
    expect([...c].sort()).toEqual(['k1', 'pA', 't1', 't2', 't3', 't4', 'v1']);
  });

  it('描かれた丸の中に曲がり角があれば、中心から外れていてもつながる', async () => {
    const big = via('vB', 100, 100), std = via('vS', 300, 100);
    if (big.kind === 'via') big.data.r = 60;
    if (std.kind === 'via') std.data.r = null; // 標準の大きさ（8）で描く
    const st = await storeWith([big, std, tr('tB', 'L1', [[0, 100], [155, 100], [155, 300]]), tr('tS', 'L1', [[307, 0], [307, 100], [400, 100]]), tr('tO', 'L1', [[309, 100], [309, 300]])]);
    for (const from of ['tB', 'vB']) expect([...connectedIds(st, [from])].sort()).toEqual(['tB', 'vB']);
    for (const from of ['tS', 'vS']) expect([...connectedIds(st, [from])].sort()).toEqual(['tS', 'vS']);
    const isl = islands([...st.values(), pad('pB', 155, 300, null), pad('pS', 400, 100, null)]);
    expect(isl.get('pB')).toBe(isl.get('vB'));
    expect(isl.get('pS')).toBe(isl.get('vS'));
    expect(isl.get('pS')).not.toBe(isl.get('vB'));
  });

  it('配線の先のピン・ビアを近い順に挙げ、ビアや結線の先は挙げない', async () => {
    const st = await storeWith([...board(), pad('pC', 120, 60, null), pad('pD', 100, 30, null), link('k1', 't1', 1, [50, 0], 't2', 0, [80, 0])]);
    const ids = (t: string, at: [number, number]) => traceEndNodes(st, t, at).map((n) => n.id);
    expect(ids('t2', [118, 0])).toEqual(['v1', 'pD']);
    expect(ids('t2', [100, 20])).toEqual(['pD', 'v1']);
    expect(ids('t1', [25, 0])).toEqual(['pA']);
    expect(ids('tX', [50, 20])).toEqual([]);
  });

  it('結線でつなぐと、その先の線全部に同じネットが付く', async () => {
    const st = await storeWith(board());
    st.transact((w) => { w.put(link('k1', 't1', 1, [50, 0], 't2', 0, [80, 0])); spreadNet(st, w, ['k1']); });
    for (const id of ['t1', 'k1', 't2', 'v1', 't3', 't4']) expect(netOf(st.get(id))).toBe('nS');
    expect(netOf(st.get('tX'))).toBe(null);
    expect(netOf(st.get('pB'))).toBe(null);
  });

  it('別のネットとつながったら聞き、統合しないなら何も付けない', async () => {
    const st = await storeWith([...board(), pad('pC', 120, 60, 'nT')]);
    let asked = '';
    st.transact((w) => { w.put(link('k1', 't1', 1, [50, 0], 't2', 0, [80, 0])); spreadNet(st, w, ['k1'], (a, b) => { asked = `${a}/${b}`; return false; }); });
    expect(asked).toMatch(/SIG|OTHER/);
    expect(netOf(st.get('t2'))).toBe(null);
    st.transact((w) => spreadNet(st, w, ['k1'], () => true));
    const n = netOf(st.get('t3'));
    expect(n).not.toBe(null);
    expect(netOf(st.get('pA'))).toBe(n);
    expect(netOf(st.get('pC'))).toBe(n);
  });
});
