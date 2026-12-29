import { useEffect, useRef, useState } from 'react';
import type { ProductId } from '@agent-chat/shared';
import { api, apiFetch, type NewSessionProfile } from '../api';
import { agentProducts } from './agentProducts';
import { Icon } from './Icon';
import './NewSessionForm.css';

interface Props {
  room: string;
  mode: 'demo' | 'live';
  version: import('../api').ProjectVersion;
  projectName: string;
  folders: string[];
  busy: boolean;
  setBusy: (busy: boolean) => void;
  joined: () => void;
}

export function NewSessionForm({ room, mode, version, projectName, folders, busy, setBusy, joined }: Props) {
  const [product, setProduct] = useState<ProductId>('codex');
  const [profile, setProfile] = useState<NewSessionProfile>();
  const [loadError, setLoadError] = useState('');
  const [revision, retry] = useState(0);
  const [roleNote, setNote] = useState('');
  const [notice, notify] = useState('');
  const [title, setTitle] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [prepared, setPrepared] = useState(false);
  const [changingModel, setChangingModel] = useState(false);
  const [error, report] = useState('');
  const requestIds = useRef(new Map<string, string>());
  const needsFolders = projectName !== '默认项目' && !folders.length;
  const selected = profile?.options.find((option) => option.id === model);
  const prepareFirst = profile?.prepare && !prepared;
  const missingModel = prepared && profile?.model === '' && !selected;

  useEffect(() => {
    if (needsFolders) return;
    const controller = new AbortController();
    const { signal } = controller;
    api
      .newSessionOptions(room, product, signal)
      .then((result) => {
        if (!signal.aborted) setProfile(result);
      })
      .catch((err) => {
        if (!signal.aborted) setLoadError(err.message);
      });
    return () => controller.abort();
  }, [room, product, revision, needsFolders]);

  async function submit(action: 'prepare' | 'join', targetModel = model) {
    if (busy || !profile || needsFolders) return;
    const confirmUserNotification = !!profile.capabilities?.userNotification;
    if (
      confirmUserNotification &&
      !confirm(
        '房主或其他成员点名时，允许以用户身份向此 Antigravity 会话发送通知？将使用本群为它设置的模型和思考深度。',
      )
    )
      return;
    setBusy(true);
    setChangingModel(action === 'prepare' && prepared);
    report('');
    try {
      const target = {
        ...version,
        confirmUserNotification,
        projectName,
        folders,
        product,
        roleNote: roleNote.trim(),
        title: title.trim() || undefined,
      };
      const body = {
        ...target,
        model: targetModel || undefined,
        effort: action === 'join' ? effort || undefined : undefined,
      };
      // Retrying a lost response and configuring an ACP session must reuse the native conversation.
      const key = JSON.stringify(prepared || prepareFirst ? target : body);
      const requestId = requestIds.current.get(key) ?? crypto.randomUUID();
      requestIds.current.set(key, requestId);
      if (action === 'prepare') {
        const result = await api.prepareSessionMember(room, { ...body, requestId });
        setPrepared(true);
        setProfile(result);
        const current = result.model ?? targetModel;
        setModel(result.options.some(({ id }) => id === current) ? current : '');
        setEffort('');
      } else {
        await api.createSessionMember(room, { ...body, requestId });
        joined();
      }
    } catch (err) {
      report((err as Error).message);
    } finally {
      setChangingModel(false);
      setBusy(false);
    }
  }

  function changeModel(value: string) {
    if (prepared) return void submit('prepare', value);
    setModel(value);
    setEffort('');
    report('');
  }

  return (
    <form
      className="new-session"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(prepareFirst ? 'prepare' : 'join');
      }}
    >
      <section className="session-project">
        <strong>
          <Icon name="folder" />
          <span>{projectName}</span>
        </strong>
        {needsFolders ? (
          <p role="alert">请先在项目的「…」菜单中选择「编辑文件夹」，添加源文件夹。</p>
        ) : folders.length ? (
          <details>
            <summary>{folders.length} 个源文件夹</summary>
            {folders.map((path, index) => (
              <div key={path}>
                {index === 0 && <b>主目录</b>}
                {path}
              </div>
            ))}
          </details>
        ) : (
          <p>使用默认工作目录，无需指定源文件夹。</p>
        )}
        {mode === 'live' && product === 'codex' && folders.length > 0 && (
          <p>创建时会在 Codex 中信任主目录，允许加载项目配置。已明确不信任的目录不会更改。</p>
        )}
      </section>
      {!needsFolders && (
        <>
          <label className="field">
            Agent
            <select
              value={product}
              disabled={busy || prepared}
              onChange={(event) => {
                setProduct(event.target.value as ProductId);
                setProfile(undefined);
                setModel('');
                setEffort('');
                setLoadError('');
                report('');
              }}
            >
              {agentProducts.map(({ id, label }) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {loadError ? (
            <>
              <p role="alert">{loadError}</p>
              <button
                type="button"
                className="btn-outline"
                onClick={() => {
                  setLoadError('');
                  retry((n) => n + 1);
                }}
              >
                重新读取
              </button>
            </>
          ) : !profile ? (
            <p role="status">正在读取可用模型…</p>
          ) : (
            <>
              {!prepareFirst && (
                <>
                  <label className="field">
                    模型
                    <select
                      value={model}
                      disabled={busy || !profile.options.length}
                      title={model}
                      onChange={(event) => changeModel(event.target.value)}
                    >
                      {(!prepared || !model) && (
                        <option value="">{missingModel ? '请选择模型' : 'Agent 默认'}</option>
                      )}
                      {profile.options.map(({ id, label }) => (
                        <option key={id} value={id}>
                          {label || id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    推理强度
                    <select
                      value={effort}
                      disabled={busy || !selected?.efforts.length}
                      onChange={(event) => {
                        setEffort(event.target.value);
                        report('');
                      }}
                    >
                      <option value="">
                        {selected?.defaultEffort ? '默认 · ' + selected.defaultEffort : '默认'}
                      </option>
                      {selected?.efforts.map((level) => (
                        <option key={level}>{level}</option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              <label className="field">
                对话名称
                <input
                  placeholder={prepared ? '默认名称' : '选填'}
                  maxLength={48}
                  value={title}
                  disabled={busy || prepared}
                  onChange={(event) => {
                    setTitle(event.target.value);
                    report('');
                  }}
                />
              </label>
              <label className="field">
                角色说明
                <input
                  value={roleNote}
                  disabled={busy || prepared}
                  maxLength={500}
                  placeholder="选填，如负责审查变更"
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
              <button
                className="btn-outline"
                type="button"
                disabled={busy || !title.trim()}
                onClick={async () => {
                  setBusy(true);
                  report('');
                  notify('');
                  try {
                    await apiFetch('/v1/roles?mode=' + mode, {
                      method: 'POST',
                      body: JSON.stringify({ product, title, roleNote, model, effort }),
                    });
                    notify('已保存「' + title.trim() + '」，建群时可勾选。');
                  } catch (e) {
                    report((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                保存为角色模板
              </button>
              {notice && <p role="status">{notice}</p>}
              {profile.capabilities && (
                <p>
                  {profile.capabilities.maxRoots === null
                    ? '支持多目录'
                    : profile.capabilities.maxRoots === 0
                      ? '仅默认项目'
                      : '单工作目录'}
                  {' · '}
                  {profile.capabilities.modelTiming === 'after' ? '创建后选模型' : '创建前选模型'}
                  {' · '}
                  {profile.capabilities.recovery === 'list'
                    ? '通过会话列表核对'
                    : profile.capabilities.recovery === 'local'
                      ? '本地核对'
                      : '按编号核对'}
                </p>
              )}
              {profile.detail && <p>{profile.detail}</p>}
              {profile.prepare && <p>返回列表或切换到已有对话后，Agent 中已创建的空对话会保留。</p>}
              {error && <p role="alert">{error}</p>}
              {missingModel && (
                <p role="status">
                  {profile.options.length
                    ? '宿主没有默认模型，请先选择模型。'
                    : '请先在 Agent 中配置可用模型。'}
                </p>
              )}
              <button className="btn-primary" disabled={busy || missingModel}>
                {changingModel
                  ? '正在读取推理强度…'
                  : busy
                    ? '正在处理…'
                    : prepareFirst
                      ? '创建空对话并读取模型'
                      : prepared
                        ? '加入本群'
                        : '创建并加入本群'}
              </button>
            </>
          )}
        </>
      )}
    </form>
  );
}
