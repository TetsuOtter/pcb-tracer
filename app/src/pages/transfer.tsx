import { useEffect, useRef, useState } from 'react';

import type { Progress } from '../data/bundle';

export type { Progress };

export function ProgressBar({ p }: { p: Progress | null }) {
  if (!p) return null;
  const pct = p.total > 0 ? Math.min(100, Math.round((100 * p.done) / p.total)) : null;
  return (
    <div className="progress" role="status" aria-live="polite">
      <div className="progress-track">
        <div className={'progress-fill' + (pct === null ? ' indeterminate' : '')} style={pct === null ? undefined : { width: `${pct}%` }} />
      </div>
      <div className="progress-label small">
        {pct !== null && <b>{pct}%</b>} {p.label}
        {p.total > 0 && <span className="mut">（{p.done}/{p.total}）</span>}
      </div>
    </div>
  );
}

/** DataTransfer からファイルを取り出す。フォルダを落とされたら中身（下の階層も）を全部。 */
export async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const items = [...dt.items].filter((i) => i.kind === 'file');
  const entries = items.map((i) => (i as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntry | null }).webkitGetAsEntry?.() ?? null);
  if (!entries.some((e) => e?.isDirectory)) return [...dt.files];
  const out: File[] = [];
  const walk = async (e: FileSystemEntry): Promise<void> => {
    if (e.isFile) {
      out.push(await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej)));
    } else if (e.isDirectory) {
      const reader = (e as FileSystemDirectoryEntry).createReader();
      // readEntries は一度に全部返すとは限らないので、空が返るまで読む。
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const c of batch) if (!c.name.startsWith('.')) await walk(c);
      }
    }
  };
  for (const e of entries) if (e) await walk(e);
  return out;
}

/**
 * 画面全体へのファイルのドロップを受ける。ドラッグ中は true を返す（案内の表示用）。
 * enabled が false の間は何もしない（ドロップもブラウザに任せない）。
 */
export function useFileDrop(onFiles: (files: File[]) => void, enabled = true): boolean {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const cb = useRef(onFiles);
  cb.current = onFiles;
  useEffect(() => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    const enter = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); depth.current++; if (enabled) setOver(true); };
    const leave = (e: DragEvent) => { if (!hasFiles(e)) return; depth.current = Math.max(0, depth.current - 1); if (!depth.current) setOver(false); };
    const overH = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = enabled ? 'copy' : 'none'; };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setOver(false);
      if (enabled && e.dataTransfer) void filesFromDrop(e.dataTransfer).then((f) => f.length && cb.current(f));
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', overH);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', overH);
      window.removeEventListener('drop', drop);
    };
  }, [enabled]);
  return over;
}

export function DropHint({ show, text }: { show: boolean; text: string }) {
  if (!show) return null;
  return <div className="drop-hint"><div>{text}</div></div>;
}
