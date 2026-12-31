/**
 * ネットの色を自動で決める。color が空（''）のネットは「自動」。
 * - 電源（VCC・VDD・TPV・+5V など）は赤、GND（GND・VSS・TPG・0V）は白に近い灰色に固定する（よく使うので一目でわかるように）
 * - それ以外は id から色相を決める（同じネットは端末をまたいでも同じ色）。赤のあたりは電源のために空けておく
 */
export const POWER_COLOR = '#ff3b3b';
export const GND_COLOR = '#d9dee7';
export const NO_NET_COLOR = '#b3bdd1';

const POWER = /^(\+?\d+(\.\d+)?V\d*|VCC\w*|VDD\w*|AVCC|DVCC|V\+|TPV|PWR\w*|VBAT|VIN|\+\w+)$/i;
const GND = /^(GND\w*|AGND|DGND|PGND|VSS\w*|TPG|0V|COM)$/i;

export function netKind(name: string): 'power' | 'gnd' | 'signal' {
  const n = name.trim();
  if (GND.test(n)) return 'gnd';
  if (POWER.test(n)) return 'power';
  return 'signal';
}

export function autoNetColor(id: string, name: string): string {
  const k = netKind(name);
  if (k === 'power') return POWER_COLOR;
  if (k === 'gnd') return GND_COLOR;
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0;
  // 色相 30°〜330° のどこか（赤の ±30° を避ける）。明るさは暗い基板の上で見えるよう高め。
  const hue = 30 + (h % 300);
  const light = 58 + ((h >>> 9) % 3) * 6;
  return hsl(hue, 90, light);
}

/** ネットの表示色。color が指定されていればそれ、空なら自動。 */
export function netDisplayColor(net: { id: string; data: { name: string; color: string } } | undefined): string {
  if (!net) return NO_NET_COLOR;
  return net.data.color || autoNetColor(net.id, net.data.name);
}

function hsl(h: number, s: number, l: number): string {
  s /= 100; l /= 100;
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const c = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(c * 255).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}
