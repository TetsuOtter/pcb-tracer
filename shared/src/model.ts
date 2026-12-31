/** 基板・写真・配線の共通データモデル（フロントエンドと API で共有する）。 */

export type Role = 'owner' | 'editor' | 'viewer';
export type Pt = [number, number];
/** 3x3 射影行列（行優先、9 要素）。写真の画素座標 → 基板座標（表から見た向き）。 */
export type Mat3 = number[];

/** 写真や層の「どちらから見たか」。基板座標は常に表（部品面）から見た向きで持つ。 */
export type ViewSide = 'top' | 'bottom';

export interface Layer {
  id: string;
  name: string;
  /** top / bottom は外層、inner は内層（写真では見えない）。 */
  side: 'top' | 'bottom' | 'inner';
  color: string;
}

export type BoardPreset = 'single-top' | 'single-bottom' | 'double' | 'four' | 'six';

export interface BoardMeta {
  id: string;
  projectId: string;
  name: string;
  layers: Layer[];
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  role: Role;
  updatedAt: string;
}

export interface Member {
  githubId: number;
  login: string;
  role: Role;
  avatarUrl?: string;
  invitedBy?: number;
  createdAt: string;
}

export interface ProjectDetail {
  id: string;
  name: string;
  ownerId: number;
  role: Role;
  members: Member[];
  boards: BoardMeta[];
  createdAt: string;
  updatedAt: string;
}

export interface UserInfo {
  githubId: number;
  login: string;
  name?: string;
  avatarUrl?: string;
}

export const CONFIDENCES = ['', '実測', '写真(複数突合)', '写真', '推定', '不明'] as const;
export type Confidence = (typeof CONFIDENCES)[number];

/* ---------- 基板の中身（entity）。同期の単位は 1 entity。 ---------- */

export type EntityKind = 'net' | 'photo' | 'trace' | 'via' | 'pad' | 'link' | 'component' | 'note';

export interface NetData {
  name: string;
  color: string;
  conf: Confidence;
  note: string;
}

export interface AlignPair {
  world: Pt;
  px: Pt;
}

export interface PhotoData {
  name: string;
  /** Blob のキー。ローカルモードでは IndexedDB のキー。 */
  blobKey: string;
  side: ViewSide;
  w: number;
  h: number;
  H: Mat3;
  pairs: AlignPair[];
  alignMode: 'auto' | 'sim' | 'affine' | 'homo';
  mirrored: boolean;
  opacity: number;
  visible: boolean;
  order: number;
  /**
   * 保存するときに元の写真から切り抜いた左上（元の画素）と縮小率。元の写真の画素 p と保存した画素 q は
   * q = (p − (x, y)) · scale。bundle の位置合わせ（元の写真の画素が基準）を当て直すのに使う。古いものには無い。
   */
  crop?: { x: number; y: number; scale: number } | null;
}

export interface TraceData {
  layer: string;
  pts: Pt[];
  net: string | null;
  note: string;
  /** 表示の太さの倍率（1 = 標準。null・省略も標準）。 */
  weight?: number | null;
  /** bundle（写真からの自動トレースなど）で作ったもの。更新取り込みで置き換える。 */
  auto?: boolean;
}

export interface ViaData {
  x: number;
  y: number;
  r: number | null;
  /** 貫通ビアは null/null。ブラインド・ベリードは層 id。 */
  fromLayer: string | null;
  toLayer: string | null;
  net: string | null;
  tag: string | null;
  label: string;
  note: string;
  /** bundle（写真からの自動トレースなど）で作ったもの。更新取り込みで置き換える。 */
  auto?: boolean;
}

export interface PadData {
  x: number;
  y: number;
  r: number | null;
  shape: 'round' | 'square';
  /** null = スルーホール（全層）。SMD は層 id。 */
  layer: string | null;
  label: string;
  /** 部品から作られたピンなら部品 id とピン番号。 */
  comp: string | null;
  pin: string | null;
  net: string | null;
  tag: string | null;
  note: string;
}

/** 結線の端。ref があればその部品・ビア・配線頂点の位置に追従する。 */
export interface LinkEnd {
  ref: string | null;
  /** ref が配線のとき、その頂点番号。 */
  vtx: number | null;
  pt: Pt;
}

/** 写真では見えないが、つながりが分かっている区間（導通確認・推定）。 */
export interface LinkData {
  a: LinkEnd;
  b: LinkEnd;
  net: string | null;
  conf: Confidence;
  note: string;
  /** CSV・bundle の取り込みで自動生成したもの。更新取り込みで置き換える。 */
  auto: boolean;
  /** 表示の太さの倍率（1 = 標準。null・省略も標準）。 */
  weight?: number | null;
}

export type PackageKind = 'qfp' | 'sop' | 'dip' | 'sip' | 'header' | 'two' | 'custom';

export interface FootprintSpec {
  kind: PackageKind;
  pins: number;
  /** header のとき列数（rows は pins / cols）。 */
  cols?: number;
  /** ピン間隔（基板座標の単位ではなく、相対値。配置時の 2 点で実寸に合わせる）。 */
  pitch: number;
  /** 列と列の間隔（sop/dip/header）、QFP は対辺のピン列間隔。pitch に対する比。 */
  span: number;
  /** kind = custom のときのピン位置（ピッチ単位、1 番ピン基準）。千鳥配列のコネクタなど、規則で作れない部品用。 */
  custom?: Array<{ pin: string; u: number; v: number }>;
}

export interface ComponentPlacement {
  /** 1 番ピンの位置。 */
  origin: Pt;
  /** 基板座標での 1 ピッチの長さ。 */
  scale: number;
  /** ラジアン。 */
  angle: number;
  /** 裏面実装（表から見て左右反転）。 */
  mirror: boolean;
}

export interface ComponentData {
  ref: string;
  value: string;
  footprint: FootprintSpec;
  place: ComponentPlacement;
  side: ViewSide;
  note: string;
}

/**
 * 吹き出しメモ。基板の座標 at を指して、人や AI が指示・質問・気づきを残す。
 * ref があれば、その entity（部品・ピン・ビア・配線）についてのメモ（位置は at のまま）。
 */
export interface NoteData {
  at: Pt;
  text: string;
  /** 書いた人の login（AI からなら CLI が付ける名前）。 */
  author: string;
  /** 吹き出しの本文を置く向き（at からのずれ、画面の画素）。null なら右上。 */
  offset: Pt | null;
  ref: string | null;
  /** 表示する層（null = どの面でも出す）。 */
  layer: string | null;
  resolved: boolean;
  color: string | null;
}

export interface EntityDataMap {
  net: NetData;
  photo: PhotoData;
  trace: TraceData;
  via: ViaData;
  pad: PadData;
  link: LinkData;
  component: ComponentData;
  note: NoteData;
}

export interface Entity<K extends EntityKind = EntityKind> {
  id: string;
  kind: K;
  data: EntityDataMap[K];
  rev: number;
  deleted: boolean;
  updatedBy: number | null;
  updatedAt: string;
}

export type AnyEntity = { [K in EntityKind]: Entity<K> }[EntityKind];

export function presetLayers(p: BoardPreset): Layer[] {
  const top: Layer = { id: 'L1', name: '表 (L1)', side: 'top', color: '#ff5050' };
  const bot = (n: number): Layer => ({ id: `L${n}`, name: `裏 (L${n})`, side: 'bottom', color: '#4d9dff' });
  const inner = (n: number): Layer => ({
    id: `L${n}`,
    name: `内層 (L${n})`,
    side: 'inner',
    color: ['#e0c040', '#50d070', '#c070ff', '#40d0d0'][(n - 2) % 4],
  });
  switch (p) {
    case 'single-top':
      return [{ ...top, name: '銅箔 (表)' }];
    case 'single-bottom':
      return [{ id: 'L1', name: '銅箔 (裏)', side: 'bottom', color: '#4d9dff' }];
    case 'double':
      return [top, bot(2)];
    case 'four':
      return [top, inner(2), inner(3), bot(4)];
    case 'six':
      return [top, inner(2), inner(3), inner(4), inner(5), bot(6)];
  }
}
