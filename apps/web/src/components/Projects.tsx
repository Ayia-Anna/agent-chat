import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type RoomWithMembers } from '../api';
import { roomLink } from '../room-links';
import { Icon } from './Icon';
import { ProjectFolders } from './ProjectFolders';

interface Props {
  names: string[];
  pinnedProjects: string[];
  versions: ReadonlyMap<string, import('../api').ProjectVersion>;
  projectFolders: ReadonlyMap<string, string[]>;
  rooms: RoomWithMembers[];
  active: string;
  select: (id: string) => void;
  create: (name: string) => void;
  mode: 'live' | 'demo';
  refresh: () => void;
}

type Entry = {
  project: string;
  version: import('../api').ProjectVersion;
  room?: RoomWithMembers;
  button: HTMLButtonElement;
  projectRoomIds?: string[];
};
const copyActions = [
  { key: 'L', label: '复制深度链接', format: 'link', done: '已复制群聊链接' },
  { key: 'M', label: '复制为 Markdown', format: 'markdown', done: '已复制群聊 Markdown' },
  { key: 'D', label: '复制工作目录', format: 'directory', done: '已复制工作目录' },
] as const;
type CopyAction = (typeof copyActions)[number];
const roomType = 'application/x-agent-chat-room';

export function Projects({
  names,
  pinnedProjects,
  versions,
  projectFolders,
  rooms,
  active,
  select,
  create,
  mode,
  refresh,
}: Props) {
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(''), 2000);
    return () => window.clearTimeout(timeout);
  }, [notice]);
  const [fold, setFold] = useState<string[]>([]);
  const [editor, setEditor] = useState<{
    project?: string;
    version?: import('../api').ProjectVersion;
    button: HTMLButtonElement;
  } | null>(null);
  const [entry, setEntry] = useState<Entry | null>(null);
  const [error, report] = useState('');
  const [drag, setDrag] = useState<{ id: string; over?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const open = (p: string) => setFold((prev) => prev.filter((n) => n !== p));
  const activeProject = rooms.find((r) => r.id === active)?.projectName;
  useEffect(() => {
    if (activeProject) open(activeProject);
  }, [active, activeProject]);
  const groups = new Map(names.map((n) => [n, [] as RoomWithMembers[]]));
  for (const room of rooms) groups.get(room.projectName)?.push(room);

  async function run(action: () => Promise<unknown>, reveal?: string) {
    if (busy) return;
    setBusy(true);
    report('');
    try {
      await action();
      if (reveal) open(reveal);
      setEntry(null);
      setEditor(null);
      refresh();
    } catch (err) {
      report((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function move(room: RoomWithMembers, project: string) {
    if (room.projectName !== project)
      void run(() => api.changeRoom(mode, room.id, { projectName: project }), project);
  }
  async function copyRoom(action: CopyAction) {
    if (!entry?.room || busy) return;
    const { room, button } = entry;
    setBusy(true);
    report('');
    setNotice('');
    try {
      const text =
        action.format === 'link'
          ? roomLink(room.mode, room.id)
          : (await api.copyRoom(room, action.format)).text;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        throw new Error('无法写入剪贴板，请允许剪贴板访问后重试');
      }
      setNotice(action.done);
      setEntry((current) => (current === entry ? null : current));
      button.focus({ preventScroll: true });
    } catch (err) {
      report((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function more(project: string, room?: RoomWithMembers) {
    const expanded = !!entry && entry.project === project && entry.room?.id === room?.id;
    const label = (room ? '群聊「' + room.name : '项目「' + project) + '」更多操作';
    return (
      <button
        className="entry-more"
        title={label}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={expanded}
        onClick={(e) => {
          report('');
          setEntry(
            expanded ? null : { project, room, button: e.currentTarget, version: versions.get(project)! },
          );
        }}
      >
        <Icon name="more" />
      </button>
    );
  }
  return (
    <>
      {notice && (
        <div className="room-notice" role="status">
          {notice}
        </div>
      )}
      <header className="rail-head">
        <span>项目</span>
        <button
          title="新增项目"
          disabled={busy}
          aria-haspopup="dialog"
          onClick={(e) => {
            setEditor({ button: e.currentTarget });
            setEntry(null);
            report('');
          }}
        >
          <Icon name="plus" size={20} />
        </button>
      </header>
      {editor && (
        <ProjectFolders
          project={editor.project}
          folders={projectFolders.get(editor.project ?? '') ?? []}
          busy={busy}
          error={error}
          cancel={() => {
            setEditor(null);
            report('');
            editor.button.focus({ preventScroll: true });
          }}
          save={(name, folders) =>
            run(
              () =>
                editor.project
                  ? api.changeProject(mode, editor.project, { folders, ...editor.version! })
                  : api.createProject(name, mode, folders),
              name,
            )
          }
        />
      )}
      {!entry && !editor && error && (
        <div className="rail-error" role="alert">
          {error}
        </div>
      )}
      {[...groups].map(([p, items]) => {
        const expanded = !fold.includes(p);
        const pending = items.reduce((sum, r) => sum + (r.pendingQuestions ?? 0), 0);
        const pinned = pinnedProjects.includes(p);
        return (
          <section
            className="folder"
            key={p}
            data-drop={drag?.over === p || undefined}
            onDragOver={(e) => {
              if (!drag || !e.dataTransfer.types.includes(roomType) || items.some((r) => r.id === drag.id))
                return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (drag.over !== p) setDrag({ ...drag, over: p });
            }}
            onDragLeave={(e) => {
              if (drag?.over === p && !e.currentTarget.contains(e.relatedTarget as Node | null))
                setDrag({ id: drag.id });
            }}
            onDrop={(e) => {
              if (!drag || e.dataTransfer.getData(roomType) !== drag.id) return;
              e.preventDefault();
              setDrag(null);
              const room = rooms.find((r) => r.id === drag.id);
              if (room) move(room, p);
            }}
          >
            <div className="project-row">
              <button
                aria-expanded={expanded}
                title={p}
                onClick={() => (expanded ? setFold([...fold, p]) : open(p))}
              >
                <Icon name={expanded ? 'down' : 'right'} size={15} />
                <strong>{p}</strong>
                {pinned && (
                  <span className="pin-mark" aria-label="已置顶">
                    <Icon name="pin" size={14} />
                  </span>
                )}
                {!expanded && pending > 0 && <small className="pending-count">待回答 {pending}</small>}
                <small>{items.length}</small>
              </button>
              {more(p)}
              <button
                title={'在' + p + '新建群聊'}
                onClick={() => {
                  open(p);
                  create(p);
                }}
              >
                <Icon name="plus" />
              </button>
            </div>
            {expanded &&
              (items.length ? (
                items.map((r) => (
                  <section key={r.id} className="room-row" data-dragging={drag?.id === r.id || undefined}>
                    <button
                      className={'room-item' + (r.id === active ? ' active' : '')}
                      title={r.name}
                      onClick={() => select(r.id)}
                      draggable={!busy}
                      onDragStart={(e) => {
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData(roomType, r.id);
                        setDrag({ id: r.id });
                        setEntry(null);
                        report('');
                      }}
                      onDragEnd={() => setDrag(null)}
                    >
                      {r.pinned ? (
                        <span className="pin-mark" aria-label="已置顶">
                          <Icon name="pin" size={14} />
                        </span>
                      ) : (
                        <i className="hash">#</i>
                      )}
                      <span>{r.name}</span>
                      {!!r.pendingQuestions && (
                        <small className="pending-count">待回答 {r.pendingQuestions}</small>
                      )}
                      <small className="idx">{r.messageCount}</small>
                    </button>
                    {more(p, r)}
                  </section>
                ))
              ) : (
                <button className="empty-group" onClick={() => create(p)}>
                  <Icon name="plus" size={14} />
                  新建群聊
                </button>
              ))}
          </section>
        );
      })}
      {entry?.projectRoomIds && (
        <DeleteProjectDialog
          project={entry.project}
          count={entry.projectRoomIds.length}
          busy={busy}
          error={error}
          cancel={() => {
            setEntry(null);
            report('');
            entry.button.focus({ preventScroll: true });
          }}
          remove={(includeRooms) =>
            run(
              () =>
                api.deleteProject(
                  mode,
                  entry.project,
                  entry.version,
                  includeRooms ? entry.projectRoomIds : undefined,
                ),
              includeRooms ? undefined : '默认项目',
            )
          }
        />
      )}
      {entry && !entry.projectRoomIds && (
        <EntryMenu
          key={entry.room?.id ?? entry.project}
          entry={entry}
          copy={copyRoom}
          names={names}
          busy={busy}
          error={error}
          pinned={entry.room?.pinned ?? pinnedProjects.includes(entry.project)}
          close={() => {
            setEntry(null);
            report('');
          }}
          editFolders={() => {
            setEditor({ project: entry.project, version: entry.version, button: entry.button });
            setEntry(null);
            report('');
          }}
          pin={(pinned) =>
            run(() =>
              entry.room
                ? api.changeRoom(mode, entry.room.id, { pinned })
                : api.changeProject(mode, entry.project, { pinned, ...entry.version }),
            )
          }
          rename={(value) =>
            run(
              () =>
                entry.room
                  ? api.changeRoom(mode, entry.room.id, { name: value })
                  : api.changeProject(mode, entry.project, { newName: value, ...entry.version }),
              entry.room ? undefined : value,
            )
          }
          remove={() => {
            const { room, project } = entry;
            if (room) return run(() => api.changeRoom(mode, room.id, null));
            const items = groups.get(project);
            if (!items) return report('项目不存在，请刷新后重试');
            report('');
            setEntry({ ...entry, projectRoomIds: items.map((r) => r.id) });
          }}
          move={(p) => {
            if (entry.room) move(entry.room, p);
          }}
        />
      )}
    </>
  );
}

function DeleteProjectDialog({
  project,
  count,
  busy,
  error,
  cancel,
  remove,
}: {
  project: string;
  count: number;
  busy: boolean;
  error: string;
  cancel: () => void;
  remove: (includeRooms: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    cancelButton.current?.focus({ preventScroll: true });
    return () => el.close();
  }, []);
  function dismiss() {
    if (busy) return;
    dialog.current?.close();
    cancel();
  }
  return (
    <dialog
      className="modal-box delete-project"
      ref={dialog}
      aria-labelledby="delete-project-title"
      aria-describedby="delete-project-scope"
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) dismiss();
      }}
    >
      <section>
        <h2 id="delete-project-title">删除项目</h2>
        <div id="delete-project-scope">
          <Icon name="folder" size={18} />
          <strong>{project}</strong>
          <span>{count} 个群聊</span>
        </div>
        <button
          className="project-choice"
          disabled={busy}
          onClick={() => remove(false)}
          aria-labelledby="keep-rooms"
          aria-describedby="keep-rooms-detail"
        >
          <Icon name="swap" size={20} />
          <span>
            <strong id="keep-rooms">仅删除项目</strong>
            <small id="keep-rooms-detail">
              {count
                ? '群聊移到「默认项目」，保留消息、成员和工作树。'
                : '这是空项目，删除不会影响其他群聊。'}
            </small>
          </span>
          <Icon name="right" />
        </button>
        {count > 0 && (
          <button
            className="project-choice destructive"
            disabled={busy}
            onClick={() => remove(true)}
            aria-labelledby="delete-rooms"
            aria-describedby="delete-rooms-detail"
          >
            <Icon name="trash" size={20} />
            <span>
              <strong id="delete-rooms">删除项目及全部群聊</strong>
              <small id="delete-rooms-detail">
                同时删除 {count} 个群聊及其消息和工作树记录，无法撤销。原生对话、本地归档和文件会保留。
              </small>
            </span>
            <Icon name="right" />
          </button>
        )}
        {error && (
          <p className="rail-error" role="alert">
            {error}
          </p>
        )}
        <footer className="modal-actions">
          <button className="btn-outline" ref={cancelButton} disabled={busy} onClick={dismiss}>
            取消
          </button>
        </footer>
      </section>
    </dialog>
  );
}

function EntryMenu({
  entry,
  copy,
  names,
  busy,
  pinned,
  error,
  close,
  pin,
  rename,
  remove,
  move,
  editFolders,
}: {
  copy: (action: CopyAction) => void;
  entry: Entry;
  names: string[];
  busy: boolean;
  pinned: boolean;
  error: string;
  close: () => void;
  pin: (value: boolean) => void;
  rename: (name: string) => void;
  remove: () => void;
  move: (project: string) => void;
  editFolders: () => void;
}) {
  const { room, project, button } = entry;
  const current = room?.name ?? project;
  const kind = room ? '群聊' : '项目';
  const editable = !!room || project !== '默认项目';
  const [step, setStep] = useState<'menu' | 'rename' | 'delete' | 'move'>('menu');
  const [value, setValue] = useState(current);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = panel.current!;
    const rect = button.getBoundingClientRect();
    el.style.left = Math.max(8, Math.min(rect.right + 6, window.innerWidth - el.offsetWidth - 8)) + 'px';
    el.style.top = Math.max(8, Math.min(rect.top, window.innerHeight - el.offsetHeight - 8)) + 'px';
  }, [button, step, error]);
  useLayoutEffect(() => {
    const el = panel.current!;
    const field = el.querySelector('input');
    if (field) {
      field.focus();
      field.select();
    } else el.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [step]);
  useEffect(() => {
    const dismiss = (e: Event) => {
      if (!busy && !panel.current?.contains(e.target as Node) && !button.contains(e.target as Node)) close();
    };
    document.addEventListener('pointerdown', dismiss);
    window.addEventListener('resize', close);
    const rail = button.closest('.rail-scroll');
    rail?.addEventListener('scroll', close);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('resize', close);
      rail?.removeEventListener('scroll', close);
    };
  }, [button, busy, close]);
  return (
    <div
      ref={panel}
      className="entry-menu"
      role="dialog"
      aria-label={kind + '操作'}
      data-step={step}
      data-room={!!room || undefined}
      onKeyDown={(e) => {
        if (
          room &&
          step === 'menu' &&
          !e.ctrlKey &&
          !e.altKey &&
          !e.metaKey &&
          !e.shiftKey &&
          !e.nativeEvent.isComposing
        ) {
          const action = copyActions.find((a) => a.key === e.key.toUpperCase());
          if (action) {
            e.preventDefault();
            if (!e.repeat && !busy) copy(action);
            return;
          }
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          close();
          button.focus({ preventScroll: true });
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const choices = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
          );
          const i = choices.indexOf(document.activeElement as HTMLButtonElement);
          choices[(i + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length]?.focus();
        }
      }}
    >
      <strong title={current}>
        {step === 'menu'
          ? current
          : step === 'move'
            ? '移动到项目'
            : (step === 'delete' ? '删除' : '重命名') + kind}
      </strong>
      {step === 'menu' && (
        <>
          <button disabled={busy} onClick={() => pin(!pinned)}>
            <Icon name="pin" />
            {pinned ? '取消置顶' : '置顶'}
          </button>
          {editable && (
            <button onClick={() => setStep('rename')}>
              <Icon name="rename" />
              重命名
            </button>
          )}
          {editable && !room && (
            <button disabled={busy} onClick={editFolders}>
              <Icon name="folder" />
              编辑文件夹
            </button>
          )}
          {room && (
            <button onClick={() => setStep('move')}>
              <Icon name="folder" />
              移动到项目
              <Icon name="right" />
            </button>
          )}
          {room &&
            copyActions.map((action) => (
              <button
                key={action.key}
                className={'copy-' + action.format}
                aria-label={action.label}
                aria-keyshortcuts={action.key}
                disabled={busy}
                onClick={() => copy(action)}
              >
                <Icon name="copy" size={17} />
                {action.label}
                <kbd aria-hidden="true">{action.key}</kbd>
              </button>
            ))}
          {editable && (
            <button
              className="remove-entry"
              disabled={busy}
              onClick={() => (room ? setStep('delete') : remove())}
            >
              <Icon name="trash" />
              删除{kind}
            </button>
          )}
        </>
      )}
      {step === 'move' &&
        names.map((n) => (
          <button key={n} title={n} disabled={busy || n === project} onClick={() => move(n)}>
            <Icon name="folder" />
            <span>{n}</span>
            {n === project && <small>当前</small>}
          </button>
        ))}
      {step === 'rename' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            rename(value.trim());
          }}
        >
          <input
            aria-label={kind + '名称'}
            value={value}
            maxLength={room ? 128 : 48}
            onChange={(e) => setValue(e.target.value)}
          />
          <footer>
            <button type="button" onClick={close}>
              取消
            </button>
            <button className="btn-primary" disabled={busy || !value.trim() || value.trim() === current}>
              保存
            </button>
          </footer>
        </form>
      )}
      {step === 'delete' && (
        <>
          <p>
            删除「{current}」？群内消息和工作树记录将从工作台移除，无法撤销。原生对话、本地归档和文件会保留。
          </p>
          <footer>
            <button onClick={close}>取消</button>
            <button disabled={busy} className="remove-entry" onClick={remove}>
              确认删除
            </button>
          </footer>
        </>
      )}
      {error && (
        <p className="rail-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
