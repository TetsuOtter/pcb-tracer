import { describe, expect, it } from 'vitest';
import { octilinear, type Pt } from '@pcb-tracer/shared';

const angles = (P: Pt[]) => P.slice(1).map((q, i) => Math.round((Math.atan2(q[1] - P[i][1], q[0] - P[i][0]) * 180) / Math.PI));

describe('配線の角度を整える', () => {
  it('少し傾いた折れ線を水平・45°・垂直にそろえ、両端は動かさない', () => {
    const r = octilinear([[0, 0], [40, 1.5], [70, 30], [71, 80]]);
    expect(r.changed).toBe(true);
    expect(r.pts[0]).toEqual([0, 0]);
    expect(r.pts[r.pts.length - 1]).toEqual([71, 80]);
    expect(angles(r.pts).every((a) => a % 45 === 0)).toBe(true);
  });

  it('すでにそろっている配線は変えない', () => {
    const P: Pt[] = [[0, 0], [10, 0], [20, 10], [20, 30]];
    expect(octilinear(P)).toEqual({ pts: P, changed: false });
  });

  it('同じ向きになった隣の線分は 1 本にまとめる', () => {
    const r = octilinear([[0, 0], [20, 0.8], [40, 0]]);
    expect(r.pts).toEqual([[0, 0], [40, 0]]);
  });

  it('端どうしの向きが合わない 1 本は、45° と水平のくの字にする', () => {
    const r = octilinear([[0, 0], [20, 3]], { maxMove: 4 });
    expect(r.pts.length).toBe(3);
    expect(angles(r.pts).every((a) => a % 45 === 0)).toBe(true);
  });

  it('8 方向から大きく外れた線分（本当にその角度かもしれない）は触らない', () => {
    const P: Pt[] = [[0, 0], [30, 0], [50, 12], [80, 12]];
    expect(octilinear(P, { maxAngleDeg: 10 }).pts[2]).toEqual([50, 12]);
  });

  it('大きく動いてしまうなら何も変えない（写真の銅箔から外れないように）', () => {
    const P: Pt[] = [[0, 0], [200, 12]];
    expect(octilinear(P, { maxMove: 3 })).toEqual({ pts: P, changed: false });
  });
});

describe('CLI の写し', () => {
  it('cli/pcbt.mjs の octilinear は shared と同じ結果を返す（依存なしで配るための写しがずれていない）', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../../cli/pcbt.mjs', import.meta.url), 'utf8');
    const code = src.slice(src.indexOf('function octilinear'), src.indexOf('/* ---------- ブラウザで承認'));
    const cli = new Function(`${code};return octilinear`)() as typeof octilinear;
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let n = 0; n < 300; n++) {
      const P: Pt[] = [[0, 0]];
      for (let i = 0; i < 1 + Math.floor(rnd() * 5); i++) {
        const a = (Math.floor(rnd() * 8) * Math.PI) / 4 + (rnd() - 0.5) * 0.4, L = 5 + rnd() * 60;
        const q = P[P.length - 1];
        P.push([+(q[0] + Math.cos(a) * L).toFixed(1), +(q[1] + Math.sin(a) * L).toFixed(1)]);
      }
      expect(cli(P)).toEqual(octilinear(P));
    }
  });
});
