import type { MentionToken } from '@agent-chat/shared';
import { lazy, memo, Suspense } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import gfm from 'remark-gfm';
import math from 'remark-math';
import './rich-markdown.css';

const Diagram = lazy(() => import('./Diagram'));
const MathFormula = lazy(() => import('./MathFormula'));

function formula(text: string, display: boolean) {
  return (
    <Suspense fallback={<code>{text}</code>}>
      <MathFormula text={text} display={display} />
    </Suspense>
  );
}

// Keep literal examples in code spans and fenced blocks intact.
function mathDelimiters(text: string) {
  if (!/\\[([]/.test(text)) return text;
  return text.replace(
    /(`+|~{3,})[\s\S]*?\1|\\\\|\\\((.+?)\\\)|\\\[([\s\S]+?)\\\]/g,
    (original, _code, inline, block) =>
      inline ? '$' + inline + '$' : block ? '$$' + block.trim() + '$$' : original,
  );
}

const components: Components = {
  pre: ({ node, children }) => {
    const code = node?.children[0];
    if (code?.type === 'element' && code.tagName === 'code' && code.children[0]?.type === 'text') {
      const lang = String(code.properties.className ?? '')
        .split(',')[0]
        .toLowerCase();
      const text = code.children[0].value.replace(/\n$/, '');
      if (
        /^language-(mermaid|mmd)$/.test(lang) ||
        ((!lang || lang === 'language-flowchart') &&
          /^\s*(?:flowchart|graph)\s+(?:TB|TD|LR|RL|BT)\b/i.test(text))
      ) {
        return (
          <Suspense fallback={<pre>{children}</pre>}>
            <Diagram source={text} />
          </Suspense>
        );
      }
      if (/^language-(math|latex|tex)$/.test(lang)) return formula(text, true);
    }
    return <pre>{children}</pre>;
  },
  // Untrusted chat content must never initiate network requests on render.
  img: ({ alt }) => <span>[图片 · {alt || '外部资源未加载'}]</span>,
  a: ({ href, children }) =>
    href && /^https?:\/\//i.test(href) ? (
      <a
        href={href}
        title={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          if (!window.confirm('打开外部链接？\n' + href)) e.preventDefault();
        }}
      >
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
  table: ({ children }) => (
    <div className="md-scroll">
      <table>{children}</table>
    </div>
  ),
};

export const Markdown = memo(function Markdown({
  text,
  tokens = [],
  openMember,
}: {
  text: string;
  tokens?: MentionToken[];
  openMember?: (id: string, x: number, y: number) => void;
}) {
  const parts: string[] = [];
  let offset = 0;
  tokens.forEach((token, i) => {
    if (token.start < offset || !text.startsWith(token.label, token.start)) return;
    const before = text.slice(offset, token.start);
    parts.push(before);
    // GFM consumes the opening "[mention" as part of an adjacent bare URL.
    // Separate them only in the render source, keeping stored token offsets intact.
    const adjacent = before.split(/[\s<>]/).at(-1) ?? '';
    if (/https?:\/\/|www\./i.test(adjacent)) parts.push(' ');
    parts.push('[mention](#ac-seat-' + i + ')');
    offset = token.start + token.label.length;
  });
  parts.push(text.slice(offset));
  const source = mathDelimiters(parts.join(''));
  const code: Components['code'] = ({ className, children, node }) => {
    if (!className?.includes('math-inline')) {
      const example = !className && /^@[^\s@]+$/.test(String(children));
      return (
        <code className={className} title={example ? '代码中的 @ 只显示文字，不会通知成员。' : undefined}>
          {children}
        </code>
      );
    }
    const start = node?.position?.start.offset ?? 0;
    const display = source.startsWith('$$', start);
    const tex = String(children);
    // Do not turn ranges like "$5 to $10" into equations.
    if (!display && /^\d.*\s$/.test(tex)) return <>{'$' + tex + '$'}</>;
    return formula(tex, display);
  };
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[gfm, math]}
        components={
          !tokens.length
            ? { ...components, code }
            : {
                ...components,
                code,
                a: (props) => {
                  const index = /^#ac-seat-(\d+)$/.exec(props.href ?? '');
                  const t = index && tokens[Number(index[1])];
                  if (!t) return <Link {...props} />;
                  return t.memberId === '__all__' ? (
                    <span className="inline-mention">{t.label}</span>
                  ) : (
                    <button
                      type="button"
                      className="inline-mention"
                      onClick={(e) => openMember?.(t.memberId, e.clientX, e.clientY)}
                    >
                      {t.label}
                    </button>
                  );
                },
              }
        }
      >
        {source}
      </ReactMarkdown>
    </div>
  );
});
const Link = components.a as React.ComponentType<React.ComponentProps<'a'>>;
