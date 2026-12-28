import { useId, useRef, useState, type ReactNode } from 'react';
import { Icon } from './Icon';

export function DeskGroup({ title, count, initial=false, children }: {
  title: string;
  count?: number | string;
  initial?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(initial);
  const id = useId();
  const root = useRef<HTMLElement>(null);
  return <section className="desk-group" ref={root}>
    <button type="button" className="rail-head" aria-expanded={open} aria-controls={id}
      onClick={() => {
        setOpen(!open);
        if (!open) requestAnimationFrame(() => root.current?.scrollIntoView({block:'nearest'}));
      }}>
      {title}
      {count != null && <small>{typeof count === 'number' ? String(count).padStart(2, '0') : count}</small>}
      <Icon name={open ? 'down' : 'right'}/>
    </button>
    <div id={id} hidden={!open}>{open && children}</div>
  </section>;
}
