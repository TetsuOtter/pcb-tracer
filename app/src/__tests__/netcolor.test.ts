import { describe, expect, it } from 'vitest';
import { autoNetColor, GND_COLOR, netDisplayColor, netKind, POWER_COLOR } from '@pcb-tracer/shared';

describe('ネットの色の自動選択', () => {
  it('電源は赤、GND は白に近い灰色（名前で見分ける）', () => {
    for (const n of ['VCC', 'vdd', 'TPV', '+5V', '3.3V', 'VCC_IO']) expect(netKind(n)).toBe('power');
    for (const n of ['GND', 'AGND', 'VSS', 'TPG', '0V']) expect(netKind(n)).toBe('gnd');
    for (const n of ['TXD', 'CN1_B4', 'VOICE_I0', '/RESET', 'CLK6M144']) expect(netKind(n)).toBe('signal');
    expect(autoNetColor('n1', 'VCC')).toBe(POWER_COLOR);
    expect(autoNetColor('n1', 'TPG')).toBe(GND_COLOR);
  });

  it('信号のネットは id ごとに決まった色で、電源の赤に近い色は使わない', () => {
    const cs = Array.from({ length: 200 }, (_, i) => autoNetColor(`net${i}`, `S${i}`));
    expect(autoNetColor('net7', 'S7')).toBe(cs[7]);
    expect(new Set(cs).size).toBeGreaterThan(100);
    for (const c of cs) {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
      expect(r > 200 && g < 90 && b < 90).toBe(false);
    }
  });

  it('色を指定したネットはその色、空なら自動', () => {
    expect(netDisplayColor({ id: 'a', data: { name: 'X', color: '#123456' } })).toBe('#123456');
    expect(netDisplayColor({ id: 'a', data: { name: 'GND', color: '' } })).toBe(GND_COLOR);
  });
});
