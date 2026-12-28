import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import './project-folders.css';

interface Props {
  project?: string;
  folders: string[];
  busy: boolean;
  error: string;
  cancel: () => void;
  save: (name: string, folders: string[]) => void;
}

type FolderBridge = {
  postMessage(command: string): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
};

function append(paths: string[], path: string) {
  return path && !paths.includes(path) ? [...paths, path] : paths;
}

export function ProjectFolders({ project, folders, busy, error, cancel, save }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(project ?? '');
  const [paths, setPaths] = useState(folders);
  const [input, setInput] = useState('');
  const [canPick, setCanPick] = useState(false);
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState('');
  const bridge = (window as Window & { chrome?: { webview?: FolderBridge } }).chrome?.webview;
  // Windows Explorer's “Copy as path” includes the surrounding quotes.
  const path = input.trim().replace(/^"(.*)"$/, '$1');
  const duplicate = paths.includes(path);
  const disabled = busy || picking;
  const canSave = !disabled && !!name.trim() && (paths.length > 0 || !!path) && !duplicate;

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector<HTMLInputElement>('input:not([readonly])')?.focus();
    return () => el.close();
  }, []);

  // Older desktop builds and browsers keep the manual path field.
  useEffect(() => {
    if (!bridge) return;
    function receive({ data }: MessageEvent) {
      if (data?.type === 'folders:available') setCanPick(true);
      if (data?.type === 'folders:result') {
        setPicking(false);
        if (data.error) setPickError(data.error);
        if (typeof data.path === 'string') setPaths(current => append(current, data.path));
      }
    }
    bridge.addEventListener('message', receive);
    bridge.postMessage('folders:probe');
    return () => bridge.removeEventListener('message', receive);
  }, [bridge]);

  function dismiss() {
    if (disabled) return;
    dialog.current?.close();
    cancel();
  }

  function add() {
    if (disabled || !path || duplicate) return;
    setPaths(append(paths, path));
    setInput('');
    field.current?.focus();
  }

  function pick() {
    if (!bridge || disabled) return;
    setPicking(true);
    setPickError('');
    try {
      bridge.postMessage('folders:pick');
    } catch {
      setPicking(false);
      setPickError('无法打开文件夹选择器，请输入绝对路径。');
    }
  }

  // The rail disappears at narrow widths. An open dialog must stay reachable on resize.
  return createPortal(
    <dialog className="modal-box project-folders" aria-labelledby="project-folders-title" ref={dialog}
      onCancel={e => { e.preventDefault(); dismiss(); }}
      onClick={e => { if (e.target === e.currentTarget) dismiss(); }}>
      <form onSubmit={e => {
        e.preventDefault();
        if (!canSave) return;
        setPickError('');
        save(name.trim(), append(paths, path));
      }}>
        <header>
          <h2 id="project-folders-title">{project ? '编辑文件夹' : '创建项目'}</h2>
          <button type="button" aria-label="关闭" disabled={disabled} onClick={dismiss}><Icon name="close"/></button>
        </header>
        <label className="project-name">
          项目名称
          <span>
            <Icon name="folder" size={18}/>
            <input placeholder="项目名称" maxLength={48} readOnly={!!project} disabled={disabled}
              value={name} onChange={e => setName(e.target.value)}/>
          </span>
        </label>
        <h3>源文件夹</h3>
        <section aria-label="源文件夹">
          {paths.length > 0 && <ul>
            {paths.map((item, i) => (
              <li key={item}>
                <Icon name="folder"/>
                <span title={item}>{item}</span>
                {i === 0 ? <strong>主目录</strong> : (
                  <button type="button" disabled={disabled} aria-label={'设为主目录 ' + item}
                    onClick={() => setPaths([item, ...paths.filter(p => p !== item)])}>设为主目录</button>
                )}
                <button className="remove-path" type="button" disabled={disabled}
                  aria-label={'移除 ' + item} title="移除文件夹" onClick={() => setPaths(paths.filter(p => p !== item))}>
                  <Icon name="close" size={14}/>
                </button>
              </li>
            ))}
          </ul>}
          {canPick && <button type="button" className="btn-outline choose-folder" disabled={disabled} onClick={pick}>
            <Icon name="folder"/>{picking ? '选择中…' : '选择文件夹'}
          </button>}
          <div className="path-entry">
            <input ref={field} value={input} onChange={e => setInput(e.target.value)} disabled={disabled}
              placeholder="文件夹绝对路径" aria-label="文件夹绝对路径" spellCheck={false}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && path) {
                  e.preventDefault();
                  add();
                }
              }}/>
            <button className="btn-outline" type="button" disabled={disabled || !path || duplicate} onClick={add}>
              <Icon name="plus" size={14}/>添加
            </button>
          </div>
        </section>
        <p>至少添加一个文件夹。新对话从主目录开始，已有对话不受影响。</p>
        {(duplicate || pickError || error) && <p className="rail-error" role="alert">
          {duplicate ? '已添加此文件夹' : pickError || error}
        </p>}
        <footer className="modal-actions">
          <button type="button" className="btn-outline" disabled={disabled} onClick={dismiss}>取消</button>
          <button className="btn-primary" disabled={!canSave}>{busy ? '保存中…' : project ? '保存' : '创建项目'}</button>
        </footer>
      </form>
    </dialog>,
    document.body,
  );
}
