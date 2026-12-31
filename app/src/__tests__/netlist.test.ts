import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { BoardStore } from '../data/board-store';
import { LocalSource } from '../data/local';
import { parseCsv, parseNetlist, importNetlist, drawKnownLinks, exportNetlist } from '../editor/netlist';
import { islands } from '../editor/connectivity';
import { defaultPad, defaultVia } from '../editor/model';

async function makeStore() {
  const src = new LocalSource();
  const p = await src.createProject('t');
  const b = await src.createBoard(p.id, 'CONT', [{ id: 'L1', name: '表', side: 'top', color: '#f00' }, { id: 'L2', name: '裏', side: 'bottom', color: '#00f' }]);
  const st = new BoardStore(src, p.id, b.id);
  await st.load();
  return { st, src, p, b };
}

describe('CSV', () => {
  it('引用符・改行・カンマ入りの値を読める', () => {
    expect(parseCsv('a,b\n"x,1","he said ""hi""\nok"\n')).toEqual([['a', 'b'], ['x,1', 'he said "hi"\nok']]);
  });
  it('ネットリストの列を名前で拾い、確度を正規化する', () => {
    const rows = parseNetlist('net,board,ref,pin,pin_name,confidence,evidence,note\nRXD,CONT,IC3,14,RxD,実測,x,\nTXD,,IC3,9,,なぞ,,\n');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ net: 'RXD', board: 'CONT', ref: 'IC3', pin: '14', pinName: 'RxD', conf: '実測' });
    expect(rows[1].conf).toBe('不明');
  });
});

describe('ネットリストの取り込みと既知の結線', () => {
  it('ピン名で照合してネットを付け、つながっていない島を最短の結線で結ぶ', async () => {
    const { st } = await makeStore();
    st.transact((w) => {
      w.put({ id: 'a', kind: 'pad', data: { ...defaultPad(0, 0, null), label: 'IC3-40' } });
      w.put({ id: 'b', kind: 'pad', data: { ...defaultPad(100, 0, null), label: 'IC1-50' } });
      w.put({ id: 'c', kind: 'pad', data: { ...defaultPad(100, 100, null), label: 'IC9-1' } });
      w.put({ id: 'd', kind: 'pad', data: { ...defaultPad(500, 500, null), label: 'IC2-3' } });
    });
    const r = importNetlist(st, 'CONT', parseNetlist('net,board,ref,pin,confidence\n/CS,CONT,IC3,40,実測\n/CS,CONT,IC1,50,実測\n/CS,CONT,IC9,1,推定\nX,IF,IC2,3,\nY,CONT,IC7,1,\n'));
    expect(r.matched).toBe(3);
    expect(r.unmatched.map((u) => u.ref)).toEqual(['IC7']);
    const net = st.all('net').find((n) => n.data.name === '/CS')!;
    expect(net.data.conf).toBe('実測');
    expect(st.get('d', 'pad')!.data.net).toBeNull(); // 別の基板の行は使わない
    expect(drawKnownLinks(st)).toBe(2);
    expect(drawKnownLinks(st)).toBe(0); // 2 回目は全部つながっている
    expect(exportNetlist(st, 'CONT')).toContain('/CS,CONT,IC1,50');
  });

  it('配線でつながっているピンは同じ島になる（分岐は頂点を共有）', async () => {
    const { st } = await makeStore();
    st.transact((w) => {
      w.put({ id: 'p1', kind: 'pad', data: defaultPad(0, 0, null) });
      w.put({ id: 'p2', kind: 'pad', data: defaultPad(100, 0, null) });
      w.put({ id: 'v1', kind: 'via', data: defaultVia(50, 80) });
      w.put({ id: 'p3', kind: 'pad', data: defaultPad(300, 300, null) });
      w.put({ id: 't1', kind: 'trace', data: { layer: 'L1', pts: [[0, 0], [50, 0], [100, 0]], net: null, note: '' } });
      w.put({ id: 't2', kind: 'trace', data: { layer: 'L2', pts: [[50, 0], [50, 80]], net: null, note: '' } });
    });
    const isl = islands(st.values());
    expect(isl.get('p1')).toBe(isl.get('p2'));
    expect(isl.get('p1')).toBe(isl.get('v1'));
    expect(isl.get('p3')).not.toBe(isl.get('p1'));
  });
});

describe('BoardStore', () => {
  it('変更を保存し、読み直すと同じ中身になり、undo/redo できる', async () => {
    const { st, src, p, b } = await makeStore();
    st.transact((w) => w.put({ id: 'v', kind: 'via', data: defaultVia(1, 2) }));
    st.transact((w) => w.put({ id: 'v', kind: 'via', data: defaultVia(3, 4) }));
    st.undo();
    expect(st.get('v', 'via')!.data.x).toBe(1);
    st.redo();
    await st.flush();
    const again = new BoardStore(src, p.id, b.id);
    await again.load();
    expect(again.get('v', 'via')!.data.x).toBe(3);
    st.transact((w) => w.remove('v'));
    await st.flush();
    const r = await src.entities(p.id, b.id, 0);
    expect(r.entities.find((e) => e.id === 'v')!.deleted).toBe(true);
  });

  it('他の人の変更を取り込むが、未保存の自分の変更は上書きしない', async () => {
    const { st, src, p, b } = await makeStore();
    const other = new BoardStore(src, p.id, b.id);
    await other.load();
    other.transact((w) => { w.put({ id: 'x', kind: 'via', data: defaultVia(9, 9) }); w.put({ id: 'y', kind: 'via', data: defaultVia(1, 1) }); });
    await other.flush();
    st.transact((w) => w.put({ id: 'y', kind: 'via', data: defaultVia(5, 5) }));
    await st.pull();
    expect(st.get('x', 'via')!.data.x).toBe(9);
    expect(st.get('y', 'via')!.data.x).toBe(5);
  });

  it('閲覧のみでは変更できない', async () => {
    const { src, p, b } = await makeStore();
    const ro = new BoardStore(src, p.id, b.id, true);
    expect(() => ro.transact(() => {})).toThrow();
  });
});
