import { forwardRef, useLayoutEffect, useRef, type HTMLAttributes } from 'react';
import type { MentionToken } from '@agent-chat/shared';

export type Draft = { text: string; tokens: MentionToken[] };
export const emptyDraft: Draft = { text: '', tokens: [] };
export function replaceRange(d: Draft, start: number, end: number, token?: MentionToken): Draft {
  const insert = token ? token.label + ' ' : '';
  const tokens = d.tokens.filter((t) => t.start + t.label.length <= start);
  if (token) tokens.push({ ...token, start });
  for (const t of d.tokens)
    if (t.start >= end) tokens.push({ ...t, start: t.start + insert.length - (end - start) });
  return { text: d.text.slice(0, start) + insert + d.text.slice(end), tokens };
}
export function offsets(root: HTMLElement) {
  const sel = window.getSelection();
  if (!sel?.rangeCount || !root.contains(sel.getRangeAt(0).commonAncestorContainer)) return;
  const range = sel.getRangeAt(0);
  const measure = (node: Node, index: number) => {
    const prefix = range.cloneRange();
    prefix.selectNodeContents(root);
    prefix.setEnd(node, index);
    return read(prefix.cloneContents()).text.length;
  };
  return [measure(range.startContainer, range.startOffset), measure(range.endContainer, range.endOffset)];
}
export function caret(root: HTMLElement, at: number) {
  root.focus();
  for (const [index, n] of root.childNodes.entries()) {
    const len = n.textContent?.length ?? 0;
    if (at <= len && n.nodeType === Node.TEXT_NODE) {
      window.getSelection()?.collapse(n, at);
      return;
    }
    if (at <= len) {
      window.getSelection()?.collapse(root, index + (at > 0 ? 1 : 0));
      return;
    }
    at -= len;
  }
  window.getSelection()?.collapse(root, root.childNodes.length);
}
function read(root: Node) {
  const tokens: MentionToken[] = [];
  let text = '';
  function visit(n: Node) {
    if (n instanceof HTMLElement && n.dataset.seat) {
      const label = n.textContent ?? '';
      tokens.push({ memberId: n.dataset.seat, label, start: text.length });
      text += label;
    } else if (n instanceof HTMLBRElement) {
      if (n.nextSibling) text += '\n';
    } else if (n.nodeType === Node.TEXT_NODE) text += n.textContent;
    else {
      if (n instanceof HTMLDivElement && n.previousSibling) text += '\n';
      n.childNodes.forEach(visit);
    }
  }
  root.childNodes.forEach(visit);
  return { text, tokens };
}
type Props = HTMLAttributes<HTMLDivElement> & {
  draft: Draft;
  update: (d: Draft, at: number) => void;
  openMember: (id: string, x: number, y: number) => void;
};
export const MentionEditor = forwardRef<HTMLDivElement, Props>(function MentionEditor(
  { draft, update, openMember, ...props },
  ref,
) {
  const root = useRef<HTMLDivElement | null>(null);
  const composing = useRef(false);
  useLayoutEffect(() => {
    if (composing.current) return;
    const el = root.current!;
    const current = read(el);
    const normalize = el.querySelector('div,br') !== null;
    if (
      !normalize &&
      current.text === draft.text &&
      current.tokens.length === draft.tokens.length &&
      current.tokens.every(
        (t, i) => t.start === draft.tokens[i].start && t.memberId === draft.tokens[i].memberId,
      )
    )
      return;
    const pos = normalize && document.activeElement === el ? offsets(el)?.[0] : undefined;
    const nodes: Node[] = [];
    let i = 0;
    for (const t of draft.tokens) {
      const chip = document.createElement('span');
      chip.contentEditable = 'false';
      chip.className = 'inline-mention';
      chip.textContent = t.label;
      chip.dataset.seat = t.memberId;
      chip.setAttribute('role', t.memberId === '__all__' ? 'note' : 'button');
      nodes.push(document.createTextNode(draft.text.slice(i, t.start)), chip);
      i = t.start + t.label.length;
    }
    // An empty text node after a browser-inserted <br> looks like a real line break to read().
    if (draft.text) nodes.push(document.createTextNode(draft.text.slice(i)));
    el.replaceChildren(...nodes);
    if (pos !== undefined) caret(el, pos);
  }, [draft]);
  return (
    <div
      {...props}
      ref={(el) => {
        root.current = el;
        if (typeof ref === 'function') ref(el);
        else if (ref) ref.current = el;
      }}
      role="textbox"
      aria-multiline="true"
      aria-label="输入消息"
      className="mention-editor"
      contentEditable="plaintext-only"
      suppressContentEditableWarning
      onClick={(e) => {
        props.onClick?.(e);
        const id = (e.target as HTMLElement).dataset.seat;
        if (id) openMember(id, e.clientX, e.clientY);
      }}
      onCompositionStart={(e) => {
        composing.current = true;
        props.onCompositionStart?.(e);
      }}
      onCompositionEnd={(e) => {
        composing.current = false;
        props.onCompositionEnd?.(e);
        update(read(e.currentTarget), -1);
      }}
      onInput={(e) => {
        if (composing.current || (e.nativeEvent as InputEvent).isComposing) return;
        const value = read(e.currentTarget);
        const pos = offsets(e.currentTarget)?.[0] ?? 0;
        update(value, (e.nativeEvent as InputEvent).data === '@' ? pos - 1 : -1);
      }}
      onKeyDown={(e) => {
        if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
        props.onKeyDown?.(e);
        if (e.defaultPrevented || e.nativeEvent.isComposing) return;
        if (e.key === 'Backspace' || e.key === 'Delete') {
          const range = offsets(e.currentTarget);
          if (!range || range[0] !== range[1]) return;
          const pos = range[0];
          const t = draft.tokens.find((t) =>
            e.key === 'Delete'
              ? pos === t.start
              : pos === t.start + t.label.length ||
                (pos === t.start + t.label.length + 1 && draft.text[pos - 1] === ' '),
          );
          if (t) {
            e.preventDefault();
            update(replaceRange(draft, t.start, Math.max(pos, t.start + t.label.length)), -1);
            requestAnimationFrame(() => root.current && caret(root.current, t.start));
          }
        }
      }}
    />
  );
});
