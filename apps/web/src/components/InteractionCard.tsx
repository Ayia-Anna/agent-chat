import { useId, useState } from 'react';
import { fieldError, visibleQuestions } from '@agent-chat/shared';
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
  error,
}: {
  question: InteractionQuestion;
  draft: Draft;
  error?: string;
  change: (draft: Draft) => void;
}) {
  const group = useId();
  const { selected, text } = draft;
  const options = question.options ?? [];
  const allowText = !options.length || question.allowText;
  const kind = question.inputType;
  const placeholder =
    kind === 'date-time'
      ? '2026-01-01T10:00:00+08:00'
      : kind === 'email'
        ? '输入邮箱'
        : kind === 'url'
          ? '输入完整地址'
          : kind === 'number' || kind === 'integer'
            ? kind === 'integer'
              ? '输入整数'
              : '输入数字'
            : '输入回答';
  const textProps = {
    'aria-invalid': !!error,
    value: text,
    'aria-label': options.length ? '其他回答' : question.question,
    autoComplete: 'off',
    placeholder: options.length ? '也可以输入其他回答' : placeholder,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      change({ selected: question.multiple ? selected : [], text: e.target.value });
    },
  };
  return (
    <fieldset>
      <legend>
        {question.header && <small>{question.header}</small>}
        {question.question}
        {question.optional && <span>选填</span>}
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
        (question.secret || kind ? (
          <input
            className="interaction-field"
            type={question.secret ? 'password' : kind === 'date' ? 'date' : 'text'}
            inputMode={
              kind === 'integer'
                ? 'numeric'
                : kind === 'number'
                  ? 'decimal'
                  : kind === 'email' || kind === 'url'
                    ? kind
                    : undefined
            }
            {...textProps}
          />
        ) : (
          <textarea rows={2} {...textProps} />
        ))}
      {question.optional && !question.multiple && selected.length > 0 && (
        <button type="button" className="interaction-clear" onClick={() => change(blank)}>
          清除选择
        </button>
      )}
      {error && <small role="alert">{error}</small>}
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
  const values = item.questions.map((q, index) => {
    const { selected, text } = drafts[index] ?? blank;
    const custom = q.secret && text.trim() ? text : text.trim();
    return custom && !selected.includes(custom) ? [...selected, custom] : selected;
  });
  const visible = visibleQuestions(item.questions, values);
  const answers = item.questions.map((q, i) => [q.id, visible[i] ? values[i] : []] as const);
  const errors = item.questions.map((q, i) => (visible[i] ? fieldError(q, values[i]) : undefined));
  const complete = visible.some(Boolean) && !errors.some(Boolean);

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
      {item.description && <p>{item.description}</p>}
      {external ? (
        <>
          {item.questions.map((q) => (
            <p key={q.id}>{q.question}</p>
          ))}
          <p>请在 {product} 原会话中回应，无需重发任务。</p>
        </>
      ) : (
        item.questions.map(
          (q, index) =>
            visible[index] && (
              <Question
                key={q.id}
                question={q}
                draft={drafts[index] ?? blank}
                error={values[index].length ? errors[index] : undefined}
                change={(value) =>
                  setDrafts((current) => {
                    const next = [...current];
                    next[index] = value;
                    return next;
                  })
                }
              />
            ),
        )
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
