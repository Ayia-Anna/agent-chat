import {useLayoutEffect, useRef, useState, type ReactNode} from 'react';

const key = 'agent-chat.people-ratio';
function readRatio() {
  try {
    const value = Number(localStorage.getItem(key));
    if (value > 0 && value < 1) return value;
  } catch { /* Storage may be disabled. */ }
  return null;
}

export function RoomSurface({children}: {children: ReactNode}) {
  const surface = useRef<HTMLDivElement>(null);
  const drag = useRef<{id:number; x:number; offset:number; initial:number|null} | null>(null);
  const [ratio, setRatio] = useState(readRatio);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(surface.current!);
    return () => observer.disconnect();
  }, []);

  const max = Math.floor(Math.min(width * .48, width - 470));
  const min = Math.min(280, Math.max(0, max));
  const clamp = (n:number) => Math.max(min, Math.min(max, Math.round(n)));
  const size = clamp(ratio === null ? Math.min(550, Math.max(330, width * .315)) : width * ratio);
  function commit(next: number | null) {
    setRatio(next);
    try {
      if (next === null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(next));
    } catch { /* Keep the in-memory preference. */ }
  }
  function fromPointer(x:number) {
    return clamp(surface.current!.getBoundingClientRect().right - x + drag.current!.offset) / width;
  }
  const label = '调整成员栏宽度';
  return <div ref={surface} className="room-surface"
    style={{'--people-width': size + 'px'} as React.CSSProperties}>
    {children}
    <div className="room-divider" tabIndex={0} role="separator" aria-label={label}
      aria-orientation="vertical" aria-valuemin={min} aria-valuemax={Math.max(0,max)}
      aria-valuenow={size} aria-valuetext={size + ' 像素'}
      title="左右拖动或使用方向键调整成员栏，双击恢复默认"
      onDoubleClick={() => commit(null)}
      onKeyDown={e => {
        if (drag.current || !width) return;
        const step = e.shiftKey ? 48 : 16;
        switch (e.key) {
          case 'ArrowLeft': commit(clamp(size + step) / width); break;
          case 'ArrowRight': commit(clamp(size - step) / width); break;
          case 'Home': commit(max / width); break;
          case 'End': commit(min / width); break;
          case 'Enter': commit(null); break;
          default: return;
        }
        e.preventDefault();
      }}
      onPointerDown={e => {
        if (e.button !== 0 || drag.current || !width) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = {id:e.pointerId, x:e.clientX, offset:size - surface.current!.getBoundingClientRect().right + e.clientX, initial:ratio};
      }}
      onPointerMove={e => {
        if (drag.current?.id === e.pointerId && width) setRatio(fromPointer(e.clientX));
      }}
      onPointerUp={e => {
        const start = drag.current;
        if (start?.id !== e.pointerId) return;
        const next = width && e.clientX !== start.x ? fromPointer(e.clientX) : start.initial;
        drag.current = null;
        commit(next);
      }}
      onLostPointerCapture={e => {
        if (drag.current?.id !== e.pointerId) return;
        setRatio(drag.current.initial);
        drag.current = null;
      }}
    />
  </div>;
}
