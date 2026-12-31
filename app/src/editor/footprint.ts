import type { ComponentPlacement, FootprintSpec, Pt } from '@pcb-tracer/shared';

/**
 * 部品のピン配置。座標はピッチ単位で、u は 1 列目の並び（1 番 → 1 列目の最後）、
 * v は 2 列目の側。表から見て反時計回りの番号付け（一般的な IC の番号順）。
 */
export interface LocalPin {
  pin: string;
  u: number;
  v: number;
}

export interface FootprintExtra {
  /** header のピン名の付け方。zigzag: 1,2 が列をまたぐ（2 列ヘッダの一般形）。rows: A1..An, B1..Bn。 */
  numbering?: 'zigzag' | 'rows';
  rowNames?: string[];
  /** 人が直したピン番号（規則で付く順に全部）。無ければ規則どおり。 */
  names?: string[];
}

export type FullSpec = FootprintSpec & FootprintExtra;

/** 配置で 1 列目の最後としてクリックするピン（u 方向の長さを決める）。 */
export function rowEndPin(spec: FullSpec): string {
  const pins = localPins(spec);
  const k = pinsPerFirstRow(spec);
  return pins[k - 1].pin;
}

/** 配置で 3 点目にクリックするピン（列間隔と向きを決める）。1 列だけの部品は null。 */
export function spanPin(spec: FullSpec): string | null {
  const pins = localPins(spec);
  switch (spec.kind) {
    case 'two':
    case 'sip':
    case 'custom':
      return null;
    case 'qfp':
      return pins[pinsPerFirstRow(spec)].pin;
    case 'sop':
    case 'dip':
      return pins[pins.length - 1].pin;
    case 'header': {
      const rows = Math.round(spec.pins / (spec.cols || spec.pins));
      if (rows < 2) return null;
      // 最後の列の 1 本目（1 番の真向かい）。
      return pins.find((p) => Math.abs(p.u) < 1e-9 && Math.abs(p.v - (rows - 1) * spec.span) < 1e-9)!.pin;
    }
  }
}

function pinsPerFirstRow(spec: FullSpec): number {
  switch (spec.kind) {
    case 'two': return 2;
    case 'sip': return spec.pins;
    case 'qfp': return spec.pins / 4;
    case 'sop':
    case 'dip': return spec.pins / 2;
    case 'header': return spec.cols || spec.pins;
    case 'custom': return 2;
  }
}

export function footprintError(spec: FullSpec): string | null {
  const n = spec.pins;
  if (!Number.isInteger(n) || n < 1 || n > 1024) return 'ピン数が不正です';
  if (spec.kind === 'qfp' && n % 4) return 'QFP のピン数は 4 の倍数にしてください';
  if ((spec.kind === 'sop' || spec.kind === 'dip') && n % 2) return 'SOP/DIP のピン数は偶数にしてください';
  if (spec.kind === 'header') {
    const c = spec.cols || n;
    if (n % c) return 'ヘッダのピン数は列数の倍数にしてください';
  }
  if (spec.kind === 'two' && n !== 2) return '2 端子部品のピン数は 2 です';
  return null;
}

export function localPins(spec: FullSpec): LocalPin[] {
  const pins = numberedPins(spec);
  const names = spec.names;
  return names?.length === pins.length ? pins.map((p, i) => ({ ...p, pin: names[i] })) : pins;
}

/** 規則どおりの番号を付けたピン。 */
function numberedPins(spec: FullSpec): LocalPin[] {
  const n = spec.pins, S = spec.span;
  const out: LocalPin[] = [];
  switch (spec.kind) {
    case 'custom':
      return (spec.custom ?? []).map((p) => ({ ...p }));
    case 'two':
    case 'sip':
      for (let i = 0; i < n; i++) out.push({ pin: String(i + 1), u: i, v: 0 });
      return out;
    case 'sop':
    case 'dip': {
      const k = n / 2;
      for (let i = 0; i < k; i++) out.push({ pin: String(i + 1), u: i, v: 0 });
      for (let i = 0; i < k; i++) out.push({ pin: String(k + i + 1), u: k - 1 - i, v: S });
      return out;
    }
    case 'qfp': {
      const k = n / 4, half = (k - 1) / 2;
      const cu = half, cv = S / 2;
      for (let i = 0; i < k; i++) out.push({ pin: String(i + 1), u: i, v: 0 });
      for (let i = 0; i < k; i++) out.push({ pin: String(k + i + 1), u: cu + S / 2, v: cv - half + i });
      for (let i = 0; i < k; i++) out.push({ pin: String(2 * k + i + 1), u: k - 1 - i, v: S });
      for (let i = 0; i < k; i++) out.push({ pin: String(3 * k + i + 1), u: cu - S / 2, v: cv + half - i });
      return out;
    }
    case 'header': {
      const cols = spec.cols || n, rows = n / cols;
      const names = spec.rowNames && spec.rowNames.length >= rows ? spec.rowNames : null;
      for (let r = 0; r < rows; r++)
        for (let c = 0; c < cols; c++) {
          let pin: string;
          if (names) pin = names[r] + (c + 1);
          else if (spec.numbering === 'rows') pin = String(r * cols + c + 1);
          else pin = String(c * rows + r + 1);
          out.push({ pin, u: c, v: r * S });
        }
      return out;
    }
  }
}

/** 部品の軸。v は表から見て u の右手側（画面座標は y 下向き）。裏面実装は反対側。 */
export function axes(place: ComponentPlacement): { eu: Pt; ev: Pt } {
  const eu: Pt = [Math.cos(place.angle), Math.sin(place.angle)];
  const ev: Pt = place.mirror ? [-eu[1], eu[0]] : [eu[1], -eu[0]];
  return { eu, ev };
}

export function pinWorld(place: ComponentPlacement, u: number, v: number): Pt {
  const { eu, ev } = axes(place);
  return [place.origin[0] + place.scale * (u * eu[0] + v * ev[0]), place.origin[1] + place.scale * (u * eu[1] + v * ev[1])];
}

export function worldToLocal(place: ComponentPlacement, p: Pt): { u: number; v: number } {
  const { eu, ev } = axes(place);
  const dx = (p[0] - place.origin[0]) / place.scale, dy = (p[1] - place.origin[1]) / place.scale;
  return { u: dx * eu[0] + dy * eu[1], v: dx * ev[0] + dy * ev[1] };
}

/** spanPin がこの位置（部品の座標）にあるときの列の間隔。 */
export function spanFrom(spec: FullSpec, { u, v }: { u: number; v: number }): number {
  // QFP の 2 列目の 1 本目は u = 中心 + S/2 にある。
  if (spec.kind === 'qfp') return 2 * (u - (pinsPerFirstRow(spec) - 1) / 2);
  if (spec.kind === 'header') return v / Math.max(1, spec.pins / (spec.cols || spec.pins) - 1);
  return v;
}

/**
 * クリックした点から配置を求める。p1 = 1 番、pEnd = 1 列目の最後、pSpan = spanPin（あれば）。
 * pSpan が v の負側にあれば裏面実装（鏡映）とみなす。
 */
export function placeFromClicks(spec: FullSpec, p1: Pt, pEnd: Pt, pSpan: Pt | null): { place: ComponentPlacement; spec: FullSpec } {
  const k = pinsPerFirstRow(spec);
  const dx = pEnd[0] - p1[0], dy = pEnd[1] - p1[1];
  const L = Math.hypot(dx, dy);
  const place: ComponentPlacement = { origin: p1, angle: Math.atan2(dy, dx), scale: k > 1 ? L / (k - 1) : L || 1, mirror: false };
  const out = { ...spec };
  if (pSpan) {
    const { u, v: v0 } = worldToLocal(place, pSpan);
    const v = Math.abs(v0);
    if (v0 < 0) place.mirror = true;
    out.span = spanFrom(spec, { u, v });
    if (spec.kind === 'qfp') out.span = Math.max(1, out.span);
  }
  out.pitch = 1;
  return { place, spec: out };
}
