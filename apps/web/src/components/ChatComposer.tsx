import { MentionEditor } from './MentionEditor';
import { Icon } from './Icon';
import { Markdown } from './DeferredMarkdown';
import { DraftFiles } from './DraftFiles';
import type { useChatDraft } from './useChatDraft';
export function ChatComposer({
  state,
  openMember,
}: {
  state: ReturnType<typeof useChatDraft>;
  openMember: (id: string, x: number, y: number) => void;
}) {
  const {
    selectedTargets,
    addingBudget,
    handleBudgetPlus,
    files,
    setFiles,
    sending,
    menuOpen,
    options,
    activeIndex,
    chooseMention,
    hiddenTarget,
    eligible,
    agentMembers,
    native,
    resolvedTargetMembers,
    replyTo,
    setDraft,
    stripQuote,
    setReplyTo,
    preview,
    switchPreview,
    previewRef,
    canSend,
    handleSend,
    draft,
    tokens,
    value,
    inputRef,
    setShowMentionPop,
    composing,
    mentionAt,
    highlight,
    setComposing,
    errorMsg,
    shortfall,
    canUseNative,
    setNative,
    room,
    handlePauseToggle,
    handleStop,
    missing,
    requiredSlots,
  } = state;
  return (
    <div className="composer">
      {menuOpen && (
        <div className="mention-pop" id="mention-menu" role="listbox" aria-label="点名对象">
          {options.map((o, i) => (
            <button
              key={o.id}
              role="option"
              id={'mention-' + i}
              tabIndex={-1}
              aria-selected={activeIndex === i}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => chooseMention(i)}
            >
              <span>@{o.label}</span>
              <small>{o.note}</small>
            </button>
          ))}
        </div>
      )}
      <div className="composer-targets">
        <DraftFiles files={files} setFiles={setFiles} sending={sending} />
        {files.length > 0 && room?.mode === 'live' && !native && (
          <label
            className="native-toggle"
            title="默认按本地路径读取。如原会话无法访问，可勾选后随本条消息传入内容。Codex 支持图片，其他格式视宿主能力而定。"
          >
            <input
              type="checkbox"
              checked={state.inlineFiles}
              disabled={sending}
              onChange={(e) => state.setInlineFiles(e.target.checked)}
            />
            同时传入内容
          </label>
        )}
        {hiddenTarget ? (
          <small className="limited">点名对象超出引用范围</small>
        ) : eligible.length < agentMembers.length ? (
          <small className="scope-note">引用范围内 · {eligible.length} 位可见</small>
        ) : !native &&
          resolvedTargetMembers.some((m) => m.isManager && !selectedTargets.includes(m.memberId)) ? (
          <small className="scope-note">管理员可主动参与</small>
        ) : null}
        {replyTo && (
          <span className="target-chip" style={{ background: '#292825', color: 'var(--fg)' }}>
            引用 #{String(replyTo.seq).padStart(2, '0')} {replyTo.fromDisplayName}
            <button
              onClick={() => {
                setDraft(stripQuote());
                setReplyTo(null);
              }}
            >
              ×
            </button>
          </span>
        )}
        <button className="md-switch" aria-pressed={preview} onClick={() => switchPreview(!preview)}>
          {preview ? '继续编辑' : 'Markdown 预览'}
        </button>
      </div>

      {preview && (
        <div
          className="md-preview"
          style={{height:state.previewHeight}}
          ref={previewRef}
          tabIndex={0}
          aria-label="草稿预览"
          onKeyDown={(e) => {
            if (e.key === 'Escape') switchPreview(false);
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && canSend) {
              e.preventDefault();
              handleSend();
            }
          }}
        >
          {draft.trim() ? (
            <Markdown text={draft} tokens={tokens} openMember={openMember} />
          ) : (
            <span className="hint-text">暂无文本，点击继续编辑或按 Esc 返回</span>
          )}
        </div>
      )}
      <MentionEditor
        draft={value}
        openMember={openMember}
        hidden={preview}
        ref={inputRef}
        aria-controls={menuOpen ? 'mention-menu' : undefined}
        aria-activedescendant={menuOpen ? 'mention-' + activeIndex : undefined}
        onBlur={() => setShowMentionPop(false)}
        onClick={() => setShowMentionPop(false)}
        onPaste={(e) => {
          if (!e.clipboardData.getData('text/plain') && e.clipboardData.files.length) {
            e.preventDefault();
            if (!sending) setFiles([...files, ...Array.from(e.clipboardData.files)]);
          }
        }}
        update={(next, at) => {
          setDraft(next);
          const trigger = at >= 0 && next.text[at] === '@' && !composing;
          mentionAt.current = trigger ? at : -1;
          highlight(0);
          setShowMentionPop(trigger);
        }}
        onCompositionStart={() => {
          setComposing(true);
          setShowMentionPop(false);
        }}
        onCompositionEnd={() => setComposing(false)}
        onKeyDown={(e) => {
          if (composing || e.nativeEvent.isComposing) return;
          if (menuOpen) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              highlight((activeIndex + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
              return;
            }
            if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
              e.preventDefault();
              chooseMention(activeIndex);
              return;
            }
            if (['Escape', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab'].includes(e.key))
              setShowMentionPop(false);
          }
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            if (canSend) handleSend();
          }
          if (e.key === 'Escape') setShowMentionPop(false);
        }}
      />

      {errorMsg && (
        <div className="error-banner">
          <span>{errorMsg}</span>
          {shortfall && shortfall > 0 && (
            <button className="btn-outline" onClick={() => handleBudgetPlus(shortfall)}>
              增加 {shortfall} 次额度
            </button>
          )}
        </div>
      )}

      <div className="composer-footer">
        <div className="composer-tools">
          {canUseNative && (
            <label className="native-toggle" title="仅本轮，授权生图和新建文件，自动收取产物">
              <input
                type="checkbox"
                checked={native}
                disabled={sending}
                onChange={(e) => setNative(e.target.checked)}
              />
              原生产物
            </label>
          )}
          {room?.status !== 'stopped' && (
            <>
              <button
                title="暂缓后续派单，可恢复。原会话可能仍在执行"
                onClick={handlePauseToggle}
                style={{ color: 'var(--dim)', fontSize: 13 }}
              >
                {room?.status === 'paused' ? (
                  <>
                    <Icon name="play" />
                    恢复
                  </>
                ) : (
                  <>
                    <Icon name="pause" />
                    暂停
                  </>
                )}
              </button>
              <button
                title="结束本群所有在途讨论，尝试取消已派任务"
                onClick={handleStop}
                style={{ color: 'var(--danger)', fontSize: 13 }}
              >
                <Icon name="stop" />
                停止讨论
              </button>
            </>
          )}
        </div>

        <div className="composer-right">
          {missing > 0 ? (
            <span
              className="quota-gap"
              role="status"
              title={'本轮需要 ' + requiredSlots + ' 次，剩余 ' + room?.budgetRemaining + ' 次'}
            >
              还差 {missing} 次
              <button disabled={sending || addingBudget} onClick={() => handleBudgetPlus(missing)}>
                补足额度
              </button>
            </span>
          ) : (
            <span className="hint-text">Ctrl + Enter</span>
          )}
          <button className="btn-primary" disabled={!canSend} onClick={handleSend}>
            发送 <Icon name="send" />
          </button>
        </div>
      </div>
    </div>
  );
}
