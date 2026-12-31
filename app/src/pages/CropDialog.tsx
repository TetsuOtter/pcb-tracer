import { useEffect, useRef, useState } from 'react';
import type { Rect } from '../data/crop';

type Handle = 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
export type CropChoice = { kind: 'crop'; rect: Rect; restAuto: boolean } | { kind: 'full' } | { kind: 'cancel' };

/**
 * 切り抜き範囲の調整。自動で見つけた範囲を初期値にして、枠の辺・角・中をドラッグして直す（指・Pencil・マウス）。
 */
export function CropDialog({ url, imgW, imgH, auto, name, index, count, onDone }: {
  url: string; imgW: number; imgH: number; auto: Rect; name: string; index: number; count: number;
  onDone: (c: CropChoice) => void;
}) {
  const [rect, setRect] = useState<Rect>(auto);
  const box = useRef<HTMLDivElement>(null);
  const [k, setK] = useState(1); // 画面の 1px あたりの画像の画素
  const drag = useRef<{ h: Handle; sx: number; sy: number; r: Rect } | null>(null);

  useEffect(() => setRect(auto), [auto]);
  useEffect(() => {
    const fit = () => {
      const maxW = Math.min(window.innerWidth * 0.9, 1100), maxH = window.innerHeight * 0.68;
      setK(Math.max(imgW / maxW, imgH / maxH));
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [imgW, imgH]);

  const min = 64;
  function onDown(h: Handle, e: React.PointerEvent) {
    e.stopPropagation();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { h, sx: e.clientX, sy: e.clientY, r: rect };
  }
  function onMove(e: React.PointerEvent) {
    const d = drag.current;
    if (!d) return;
    const dx = (e.clientX - d.sx) * k, dy = (e.clientY - d.sy) * k;
    let { x, y, w, h } = d.r;
    let x1 = x + w, y1 = y + h;
    if (d.h === 'move') {
      x = Math.min(Math.max(0, x + dx), imgW - w); y = Math.min(Math.max(0, y + dy), imgH - h);
      setRect({ x: Math.round(x), y: Math.round(y), w, h });
      return;
    }
    if (d.h.includes('w')) x = Math.min(Math.max(0, x + dx), x1 - min);
    if (d.h.includes('e')) x1 = Math.max(Math.min(imgW, x1 + dx), x + min);
    if (d.h.includes('n')) y = Math.min(Math.max(0, y + dy), y1 - min);
    if (d.h.includes('s')) y1 = Math.max(Math.min(imgH, y1 + dy), y + min);
    setRect({ x: Math.round(x), y: Math.round(y), w: Math.round(x1 - x), h: Math.round(y1 - y) });
  }
  const up = () => { drag.current = null; };

  const dw = imgW / k, dh = imgH / k;
  const st = { left: rect.x / k, top: rect.y / k, width: rect.w / k, height: rect.h / k };
  const handles: Handle[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
  const pct = Math.round((100 * rect.w * rect.h) / (imgW * imgH));

  return (
    <div className="modal-bg">
      <div className="modal crop-modal">
        <div className="row-between">
          <h3>基板の範囲 <span className="mut small">{name}（{index + 1}/{count}）</span></h3>
        </div>
        <div className="mut small">自動で見つけた範囲です。枠の辺・角をドラッグして直してください（枠の中をドラッグすると移動）。基板の外は保存しません。</div>
        <div ref={box} className="crop-box" style={{ width: dw, height: dh }} onPointerMove={onMove} onPointerUp={up} onPointerCancel={up}>
          <img src={url} alt="" draggable={false} style={{ width: dw, height: dh }} />
          <div className="crop-rect" style={st} onPointerDown={(e) => onDown('move', e)}>
            {handles.map((h) => <span key={h} className={`crop-h crop-${h}`} onPointerDown={(e) => onDown(h, e)} />)}
          </div>
        </div>
        <div className="hstack wrap">
          <span className="mut small">写真の {pct}% を残す（{rect.w}×{rect.h}）</span>
          <span className="grow" />
          <button className="btn small" onClick={() => setRect(auto)}>自動の範囲に戻す</button>
          <button className="btn small" onClick={() => setRect({ x: 0, y: 0, w: imgW, h: imgH })}>全体</button>
        </div>
        <div className="hstack wrap">
          <button className="btn" onClick={() => onDone({ kind: 'cancel' })}>この写真をやめる</button>
          <button className="btn" onClick={() => onDone({ kind: 'full' })}>切り抜かない</button>
          <span className="grow" />
          {count - index > 1 && <button className="btn" onClick={() => onDone({ kind: 'crop', rect, restAuto: true })}>これで決定、残りは自動</button>}
          <button className="btn primary" onClick={() => onDone({ kind: 'crop', rect, restAuto: false })}>この範囲で切り抜く</button>
        </div>
      </div>
    </div>
  );
}
