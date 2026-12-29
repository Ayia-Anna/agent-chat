import { useEffect, useId, useRef, useState } from 'react';
import type { RoomRecord } from '@agent-chat/shared';
import { api, apiFetch } from '../api';
import { PRODUCT_LABELS } from './chatLabels';

type Limit = { product: string; used: number; ceiling: number | null };
type Settings = {
  limits: Limit[];
  defaultRoomBudget: number;
  projectSerialization?: { projectId: string; revision: number; enabled: boolean };
  journal?: { history: string; members: string };
};

export function RoomSettings({
  room,
  refresh,
  changed,
}: {
  room: RoomRecord;
  refresh: number;
  changed: () => void;
}) {
  const [data, set] = useState<Settings>();
  const projectHint = useId();
  const [loadError, fail] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const ready = !!data;
  useEffect(() => {
    if (ready) panel.current?.closest('.desk-group')?.scrollIntoView({ block: 'nearest' });
  }, [ready]);
  const [error, report] = useState('');
  const [saving, save] = useState('');
  const [saved, confirmSaved] = useState('');
  const url = '/v1/rooms/' + encodeURIComponent(room.id) + '/dispatch';
  useEffect(() => {
    if (saving) return;
    const controller = new AbortController();
    apiFetch<Settings>(url, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        set(result);
        fail('');
      })
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message);
      });
    return () => controller.abort();
  }, [url, refresh, saving]);

  async function update(field: string, body: object) {
    save(field);
    report('');
    try {
      const result = await apiFetch<Settings>(url, { method: 'PATCH', body: JSON.stringify(body) });
      set(result);
      confirmSaved(field);
    } catch (e) {
      report((e as Error).message);
    } finally {
      save('');
    }
  }

  return (
    <div className="room-settings" ref={panel}>
      {(loadError || error) && <p role="alert">{loadError || error}</p>}
      {!data && !loadError && <p>正在读取群聊设置…</p>}
      {data && (
        <RoomBudgetLimit
          key={room.budgetTotal + ':' + room.budgetFollowsDefault}
          room={room}
          defaultLimit={data.defaultRoomBudget}
          changed={changed}
        />
      )}
      {data?.projectSerialization && (
        <div className="project-queue">
          <label>
            <strong>同项目跨群排队</strong>
            <input
              type="checkbox"
              role="switch"
              aria-describedby={projectHint}
              checked={data.projectSerialization.enabled}
              disabled={!!saving}
              onChange={(e) =>
                void update('project', {
                  projectSerialization: { ...data.projectSerialization, enabled: e.target.checked },
                })
              }
            />
          </label>
          <p id={projectHint}>
            源文件夹完全相同的所有群聊共用此设置。开启后，跨群任务依次执行。已开始的任务和隔离工作树不受影响。
          </p>
        </div>
      )}
      {data && (
        <div className="dispatch-limits">
          <strong>管理员派单额度</strong>
          {!data.limits.length ? (
            <p>邀请成员后可以按 Agent 设置派单上限。</p>
          ) : (
            <>
              <p>
                按 Agent 累计，每位接单成员计 1 次。留空共用群额度，填 0 暂停派单。你直接 @
                成员不受此上限影响。
              </p>
              {data.limits.map((r) => {
                const name = PRODUCT_LABELS[r.product] ?? r.product;
                return (
                  <form
                    key={r.product + ':' + r.ceiling}
                    onSubmit={(e) => {
                      e.preventDefault();
                      const value = new FormData(e.currentTarget).get('cap');
                      void update(r.product, {
                        product: r.product,
                        ceiling: value === '' ? null : Number(value),
                      });
                    }}
                  >
                    <label htmlFor={'cap-' + r.product}>
                      {name}
                      <small>已用 {r.used} 次</small>
                    </label>
                    <input
                      type="number"
                      name="cap"
                      id={'cap-' + r.product}
                      aria-label={name + ' 派单上限'}
                      min="0"
                      step="1"
                      defaultValue={r.ceiling ?? ''}
                      placeholder="不限"
                      disabled={!!saving}
                      onChange={() => confirmSaved('')}
                    />
                    <button disabled={!!saving} aria-label={'保存 ' + name + ' 派单上限'}>
                      {saving === r.product ? '保存中' : saved === r.product ? '已保存' : '保存'}
                    </button>
                  </form>
                );
              })}
            </>
          )}
        </div>
      )}
      {data?.journal && (
        <div className="journal-files">
          <strong>本群文件</strong>
          <FilePath label="聊天记录" path={data.journal.history} />
          <FilePath label="成员清单" path={data.journal.members} />
          <p>聊天记录只包含当前成员共同可见的消息。</p>
        </div>
      )}
    </div>
  );
}

function RoomBudgetLimit({
  room,
  defaultLimit,
  changed,
}: {
  room: RoomRecord;
  defaultLimit: number;
  changed: () => void;
}) {
  const [draft, edit] = useState(String(room.budgetTotal));
  const [busy, setBusy] = useState(false);
  const [error, report] = useState('');
  const limit = Number(draft);
  const valid = Number.isSafeInteger(limit) && limit > 0;
  async function save(value: number | null) {
    if (busy) return;
    setBusy(true);
    report('');
    try {
      await api.setBudgetLimit(room.id, value);
      changed();
    } catch (e) {
      report((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="room-limit">
      <strong>本群发言上限</strong>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) void save(limit);
        }}
      >
        <label>
          <input
            type="number"
            min={1}
            step={1}
            required
            max={Number.MAX_SAFE_INTEGER}
            aria-label="本群发言上限"
            disabled={busy}
            value={draft}
            onChange={(e) => {
              edit(e.target.value);
              report('');
            }}
          />{' '}
          次
        </label>
        <button aria-label="保存本群发言上限" disabled={busy || !valid || limit === room.budgetTotal}>
          保存
        </button>
      </form>
      <div className="room-limit-source">
        {room.budgetFollowsDefault ? '跟随默认上限' : '本群单独设置'}
        {!room.budgetFollowsDefault && (
          <button type="button" disabled={busy} onClick={() => void save(null)}>
            恢复默认（{defaultLimit} 次）
          </button>
        )}
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : !valid ? (
        <p role="alert">请输入正整数</p>
      ) : limit < room.budgetRemaining ? (
        <p>保存后剩余额度将降至 {limit} 次。</p>
      ) : (
        limit > room.budgetTotal && <p>保存后仍剩 {room.budgetRemaining} 次，可在群聊顶部补满。</p>
      )}
    </div>
  );
}

function FilePath({ label, path }: { label: string; path: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [status, set] = useState('');
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => set(''), 2400);
    return () => clearTimeout(timer);
  }, [status]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(path);
      set('已复制');
    } catch {
      input.current?.select();
      set('按 Ctrl+C');
    }
  }
  return (
    <div className="room-path">
      <label>
        {label}
        <input
          aria-label={label + '路径'}
          readOnly
          ref={input}
          value={path}
          title={path}
          onFocus={(e) => e.currentTarget.select()}
        />
      </label>
      <button aria-label={'复制' + label + '路径'} onClick={copy}>
        {status || '复制路径'}
      </button>
    </div>
  );
}
