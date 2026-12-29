import { useId, useState } from 'react';
import type { InteractionQuestion, InteractionRecord } from '@agent-chat/shared';
import { api } from '../api';
import { PRODUCT_LABELS } from './chatLabels';
import { Icon } from './Icon';
import './interaction-card.css';

export function interactionLabel(item: InteractionRecord) {
  return { question: '等待你回答', approval: '等待你授权', external: '请在原会话处理' }[item.kind];
}

type Draft = { selected: string[]; text: string };
const blank: Draft = { selected: [], text: '' };

function Question({
  question,
  draft,
  change,
}: {
  question: InteractionQuestion;
  draft: Draft;
  change: (draft: Draft) => void;
}) {
  const group = useId();
  const { selected, text } = draft;
  const options = question.options ?? [];
  const allowText = !options.length || question.allowText;
  const textProps = {
    value: text,
    'aria-label': options.length ? '其他回答' : question.question,
    autoComplete: 'off',
    placeholder: options.length ? '也可以输入其他回答' : '输入回答',
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      change({ selected: question.multiple ? selected : [], text: e.target.value });
    },
  };
  return (
    <fieldset>
      <legend>
        {question.header && <small>{question.header}</small>}
        {question.question}
        {question.multiple && options.length > 0 && <span>可多选</span>}
      </legend>
      {options.map(({ label, description }) => (
        <label className="interaction-option" key={label}>
          <input
            type={question.multiple ? 'checkbox' : 'radio'}
            name={group}
            checked={selected.includes(label)}
            onChange={(e) => {
              if (!question.multiple) change({ selected: [label], text: '' });
              else
                change({
                  selected: e.target.checked ? [...selected, label] : selected.filter((s) => s !== label),
                  text,
                });
            }}
          />
          <span>
            {label}
            {description && <small>{description}</small>}
          </span>
        </label>
      ))}
      {allowText &&
        (question.secret ? <input type="password" {...textProps} /> : <textarea rows={2} {...textProps} />)}
    </fieldset>
  );
}

export function InteractionCard({
  item,
  showMember,
  refresh,
}: {
  item: InteractionRecord;
  showMember: boolean;
  refresh: (answeredId?: string) => void;
}) {
  // Keep answers, especially masked fields, out of message drafts and local storage.
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [busy, lock] = useState(false);
  const [error, report] = useState('');
  const [copied, setCopied] = useState(false);
  const external = item.kind === 'external';
  const approval = item.kind === 'approval';
  const product = PRODUCT_LABELS[item.product] ?? item.product;
  const title = item.memberName + ' · ' + interactionLabel(item);
  const answers = item.questions.map((q, index) => {
    const { selected, text } = drafts[index] ?? blank;
    const custom = q.secret && text.trim() ? text : text.trim();
    return [q.id, custom && !selected.includes(custom) ? [...selected, custom] : selected] as const;
  });
  const complete = answers.length > 0 && answers.every(([, selected]) => selected.length > 0);

  async function act(action: 'answer' | 'skip' | 'open' | 'copy') {
    if (busy) return;
    lock(true);
    report('');
    try {
      if (action === 'open') await api.openInteraction(item.id);
      else if (action === 'copy') {
        await navigator.clipboard.writeText(item.nativeSessionId);
        setCopied(true);
      } else {
        await api.answerInteraction(
          item.id,
          action === 'skip' ? { skip: true } : { answers: Object.fromEntries(answers) },
        );
        refresh(item.id);
      }
    } catch (e) {
      report((e as Error).message);
      refresh();
    } finally {
      lock(false);
    }
  }

  return (
    <section
      className="interaction-card"
      data-interaction={item.id}
      aria-label={title}
      aria-busy={busy}
      tabIndex={-1}
    >
      {showMember && (
        <header>
          <Icon name={approval ? 'approvals' : 'sessions'} />
          <strong>{item.memberName}</strong>
          <span>{product}</span>
        </header>
      )}
      {external ? (
        <>
          {item.questions.map((q) => (
            <p key={q.id}>{q.question}</p>
          ))}
          <p>请在 {product} 原会话中回应，无需重发任务。</p>
        </>
      ) : (
        item.questions.map((q, index) => (
          <Question
            key={q.id}
            question={q}
            draft={drafts[index] ?? blank}
            change={(value) =>
              setDrafts((current) => {
                const next = [...current];
                next[index] = value;
                return next;
              })
            }
          />
        ))
      )}
      {error && <p role="alert">{error}</p>}
      <footer>
        {item.product === 'codex' || item.product === 'opencode' ? (
          <button className="interaction-open" type="button" disabled={busy} onClick={() => act('open')}>
            前往原会话 <Icon name="right" size={12} />
          </button>
        ) : external ? (
          <button className="interaction-open" type="button" disabled={busy} onClick={() => act('copy')}>
            <Icon name="copy" size={14} /> {copied ? '已复制会话 ID' : '复制会话 ID'}
          </button>
        ) : null}
        {!external && item.canSkip && (
          <button type="button" disabled={busy} onClick={() => act('skip')}>
            跳过
          </button>
        )}
        {!external && (
          <button
            type="button"
            className="btn-primary"
            disabled={busy || !complete}
            onClick={() => act('answer')}
          >
            {approval ? '提交选择' : '提交回答'}
          </button>
        )}
      </footer>
    </section>
  );
}
