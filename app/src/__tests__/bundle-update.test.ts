import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import type { AnyEntity } from '@pcb-tracer/shared';
import { LocalSource } from '../data/local';
import { updateFromBundle, type Bundle } from '../data/bundle';

const LAYERS = [{ id: 'L1', name: '表', side: 'top' as const, color: '#f00' }, { id: 'L2', name: '裏', side: 'bottom' as const, color: '#00f' }];
const photo = (name: string, H = [1, 0, 0, 0, 1, 0, 0, 0, 1]) => ({ name, blobKey: `file:${name}`, side: 'top', w: 10, h: 10, H, pairs: [], alignMode: 'auto', mirrored: false, opacity: 1, visible: true, order: 0 });
const net = (name: string, color = '#888') => ({ name, color, conf: '', note: '' });
const comp = (ref: string) => ({ ref, value: '', footprint: { kind: 'custom', pins: 2, custom: [] }, place: { origin: [0, 0], angle: 0, scale: 1, mirror: false }, side: 'top', note: '' });
const pad = (comp: string | null, pin: string | null, x: number, netId: string | null, label = '') => ({ x, y: 0, r: null, shape: 'round', layer: null, label, comp, pin, net: netId, tag: null, note: '' });
const end = (ref: string) => ({ ref, vtx: null, pt: [0, 0] });

async function seed() {
  const src = new LocalSource();
  const p = await src.createProject('PF');
  const b = await src.createBoard(p.id, 'CONT', LAYERS);
  // 最初の取り込み（id はでたらめ）＋ 人の手を加えた状態
  const ents = [
    { id: 'phOld', kind: 'photo', data: { ...photo('a.jpg', [2, 0, 5, 0, 2, 7, 0, 0, 1]), blobKey: 'r2/key' } }, // 位置合わせ済み
    { id: 'nOld1', kind: 'net', data: net('VCC', '#ff0000') }, // 人が色を変えた
    { id: 'cOld', kind: 'component', data: comp('IC1') },
    { id: 'pOld1', kind: 'pad', data: { ...pad('cOld', '1', 0, 'nOld1'), tag: '#00ff00' } }, // 人が色を付けた
    { id: 'pOld2', kind: 'pad', data: pad('cOld', '2', 10, 'nOld1') },
    { id: 'pTP', kind: 'pad', data: pad(null, null, 20, null, 'TP1') },
    { id: 'lAuto', kind: 'link', data: { a: end('pOld1'), b: end('pOld2'), net: 'nOld1', conf: '推定', note: '', auto: true } },
    { id: 'vAuto', kind: 'via', data: { x: 3, y: 3, r: null, fromLayer: null, toLayer: null, net: 'nOld1', tag: null, label: '', note: '', auto: true } },
    { id: 'vHand', kind: 'via', data: { x: 4, y: 4, r: null, fromLayer: null, toLayer: null, net: 'nOld1', tag: null, label: '', note: '' } },
    { id: 'tHand', kind: 'trace', data: { layer: 'L1', pts: [[0, 0], [5, 5]], net: 'nOld1', note: '手で描いた' } },
  ];
  await src.changes(p.id, b.id, { upserts: ents as never, deletes: [] });
  return { src, pid: p.id, bid: b.id };
}

const bundle: Bundle = {
  format: 'pcb-tracer-bundle',
  version: 1,
  project: { name: 'PF' },
  boards: [{
    name: 'CONT',
    layers: LAYERS,
    entities: [
      { id: 'ph_x', kind: 'photo', data: photo('a.jpg') },
      { id: 'n_vcc', kind: 'net', data: net('VCC') },
      { id: 'n_gnd', kind: 'net', data: net('GND') },
      { id: 'c_ic1', kind: 'component', data: comp('IC1') },
      { id: 'p_1', kind: 'pad', data: pad('c_ic1', '1', 1, 'n_vcc') }, // 位置が少し変わった
      { id: 'p_2', kind: 'pad', data: pad('c_ic1', '2', 10, 'n_vcc') },
      { id: 'p_tp', kind: 'pad', data: pad(null, null, 20, 'n_gnd', 'TP1') }, // ネットが付いた
      { id: 't_auto', kind: 'trace', data: { layer: 'L1', pts: [[1, 0], [10, 0]], net: 'n_vcc', note: 'auto: photo', auto: true } },
    ] as never,
  }],
};

describe('bundle で更新（JSON だけ）', () => {
  it('名前・部品番号・ピン番号で今のものに対応させ、人の手を残し、自動のものだけ入れ替える', async () => {
    const { src, pid, bid } = await seed();
    const file = new File([JSON.stringify(bundle)], 'pf.bundle.json', { type: 'application/json' });
    const steps: number[] = [];
    const rep = await updateFromBundle(src, pid, [file], (p) => steps.push(p.done));
    const got = new Map((await src.entities(pid, bid)).entities.filter((e) => !e.deleted).map((e) => [e.id, e] as [string, AnyEntity]));

    // 写真は今のもの（位置合わせ・保存先）のまま。新しい id のものは増えない
    expect(got.get('phOld')!.data).toMatchObject({ H: [2, 0, 5, 0, 2, 7, 0, 0, 1], blobKey: 'r2/key' });
    expect(got.has('ph_x')).toBe(false);
    // ネット・部品・ピンは今の id のまま、内容は bundle に。人が付けた色は残る
    expect(got.get('nOld1')!.data).toMatchObject({ name: 'VCC', color: '#ff0000' });
    expect(got.get('pOld1')!.data).toMatchObject({ x: 1, comp: 'cOld', net: 'nOld1', tag: '#00ff00' });
    expect(got.has('n_vcc') || got.has('c_ic1') || got.has('p_1')).toBe(false);
    // 部品の無いピンは名前で対応。bundle の新しいネットは追加され、参照は張り替わる
    expect(got.get('pTP')!.data).toMatchObject({ net: 'n_gnd' });
    expect(got.get('n_gnd')!.data).toMatchObject({ name: 'GND' });
    // 自動の結線は消え、自動の配線が入る（参照は今の id に）。手で描いた配線は残る
    expect(got.has('lAuto')).toBe(false);
    expect(got.get('t_auto')!.data).toMatchObject({ net: 'nOld1', auto: true });
    expect(got.get('tHand')!.data).toMatchObject({ note: '手で描いた' });
    // 自動のビアは消え、手で置いたビアは残る
    expect(got.has('vAuto')).toBe(false);
    expect(got.has('vHand')).toBe(true);

    expect(rep.boards[0]).toMatchObject({ name: 'CONT', created: false, deleted: 2, photosKept: 1, photosAdded: 0, photosSkipped: [] });
    expect(steps.at(-1)).toBeGreaterThan(0);
  });

  it('同じ bundle で 2 回更新しても何も変わらない', async () => {
    const { src, pid, bid } = await seed();
    const file = new File([JSON.stringify(bundle)], 'pf.bundle.json', { type: 'application/json' });
    await updateFromBundle(src, pid, [file], () => {});
    const before = (await src.entities(pid, bid)).entities.filter((e) => !e.deleted).length;
    const rep = await updateFromBundle(src, pid, [file], () => {});
    expect(rep.boards[0]).toMatchObject({ added: 0, updated: 0, deleted: 0 });
    expect((await src.entities(pid, bid)).entities.filter((e) => !e.deleted).length).toBe(before);
  });

  it('無い基板は作り、ファイルの無い新しい写真は飛ばして知らせる', async () => {
    const { src, pid } = await seed();
    const b2: Bundle = { ...bundle, boards: [{ name: 'IF', layers: LAYERS, entities: [{ id: 'ph_if', kind: 'photo', data: photo('if.jpg') }, { id: 'n1', kind: 'net', data: net('A') }] as never }] };
    const rep = await updateFromBundle(src, pid, [new File([JSON.stringify(b2)], 'x.json')], () => {});
    expect(rep.boards[0]).toMatchObject({ name: 'IF', created: true, added: 1, photosSkipped: ['if.jpg'] });
  });
});
