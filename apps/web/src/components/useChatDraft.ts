import { MAX_FILES, MAX_BYTES, validAttachmentName } from '@agent-chat/shared/files';
import { useEffect, useState, useRef } from 'react';
import { type DiscussionMode, type MessageRecord, type RoomMemberRecord } from '@agent-chat/shared';
import { api } from '../api';
import { encodeFile } from './Media';
import { emptyDraft, offsets, caret, replaceRange, type Draft } from './MentionEditor';
import { mentionName, mentions, chatTargets } from '@agent-chat/shared/targets';
import { PRODUCT_LABELS } from './chatLabels';
import { useFileDrop } from './DraftFiles';
import { type Timeline } from './useRoomTimeline';

export function useChatDraft(
  activeRoomId: string,
  { members, room, followSend }: Timeline,
  agentMembers: RoomMemberRecord[],
  onMutated: () => void,
) {
  const currentRoom = useRef(activeRoomId);
  const [draftsByRoom, setDraftsByRoom] = useState<Record<string, Draft>>({});
  const [quotes, setQuotes] = useState<Record<string, MessageRecord | null>>({});
  const replyTo = quotes[activeRoomId] ?? null;
  const setReplyTo = (value: MessageRecord | null) =>
    setQuotes((prev) => ({ ...prev, [activeRoomId]: value }));
  const inputRef = useRef<HTMLDivElement>(null);
  const mentionAt = useRef(-1);
  const [selectedIndex, highlight] = useState(0);
  const [inlineFiles, setInlineFiles] = useState(false);
  const [native, setNative] = useState(false);
  const [showMentionPop, setShowMentionPop] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [shortfall, setShortfall] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [composing, setComposing] = useState(false);
  const [uploads, setUploads] = useState<Record<string, File[]>>({});
  const files = uploads[activeRoomId] ?? [];
  function setFiles(next: File[]) {
    if (next.some((f) => !validAttachmentName(f.name))) {
      setErrorMsg('附件名称含非法字符或超过 180 个字符，请重命名后添加');
      return;
    }
    if (
      next.length > MAX_FILES ||
      next.some((f) => !f.size) ||
      next.reduce((n, f) => n + f.size, 0) > MAX_BYTES
    ) {
      setErrorMsg('最多 6 个非空附件，合计不超过 16 MiB');
      return;
    }
    setErrorMsg(null);
    setShortfall(null);
    // Preserve names already shown in the draft, including after removal.
    const used = new Set<string>();
    const unique = next.map((file) => {
      const split = file.name.lastIndexOf('.');
      const ext = split > 0 ? file.name.slice(split) : '';
      const base = split > 0 ? file.name.slice(0, split) : file.name;
      let name = file.name,
        index = 0;
      while (used.has(name.toLowerCase())) {
        const suffix = '-' + ++index + ext;
        name = base.slice(0, Math.max(1, 180 - suffix.length)) + suffix;
      }
      used.add(name.toLowerCase());
      return name === file.name
        ? file
        : new File([file], name, { type: file.type, lastModified: file.lastModified });
    });
    if (unique.some((file) => !validAttachmentName(file.name))) {
      setErrorMsg('重名附件名称过长，请重命名');
      return;
    }
    if (!unique.length) setInlineFiles(false);
    setUploads((prev) => ({ ...prev, [activeRoomId]: unique }));
  }
  const [preview, setPreview] = useState(false);
  const previewRef = useRef<HTMLDivElement>(null);
  const [previewHeight,setPreviewHeight]=useState<number>();
  function switchPreview(open: boolean) {
    if (open) setPreviewHeight(inputRef.current?.getBoundingClientRect().height);
    setPreview(open);
    setShowMentionPop(false);
    requestAnimationFrame(() => (open ? previewRef : inputRef).current?.focus());
  }
  const value = draftsByRoom[activeRoomId] ?? emptyDraft;
  const draft = value.text;
  useEffect(() => {
    currentRoom.current = activeRoomId;
    setNative(false);
    setErrorMsg(null);
    setShowMentionPop(false);
    setShortfall(null);
    setPreview(false);
  }, [activeRoomId]);
  const setDraft = (val: Draft) => setDraftsByRoom((prev) => ({ ...prev, [activeRoomId]: val }));

  function insertMention(id: string, at?: number) {
    const input = inputRef.current;
    const [start, end] =
      at !== undefined ? [at, at + 1] : ((input && offsets(input)) ?? [draft.length, draft.length]);
    const seat = members.find((m) => m.memberId === id);
    if (!seat && id !== '__all__') return;
    const label = seat ? '@' + mentionName(seat, members) : '@所有成员';
    setDraft(replaceRange(value, start, end, { memberId: id, label, start }));
    setErrorMsg(null);
    setShortfall(null);
    setShowMentionPop(false);
    setPreview(false);
    requestAnimationFrame(() => {
      if (input) caret(input, start + label.length + 1);
    });
  }
  function stripQuote() {
    const t = value.tokens[0];
    return t?.start === 0 && t.automatic
      ? replaceRange(value, 0, t.label.length + Number(draft[t.label.length] === ' '))
      : value;
  }
  function quote(msg: MessageRecord) {
    const author = members.find((m) => m.memberId === msg.fromMemberId && !m.leftAt);
    const rest = stripQuote();
    const next =
      author && rest.tokens[0]?.memberId !== author.memberId
        ? replaceRange(rest, 0, 0, {
            memberId: author.memberId,
            label: '@' + mentionName(author, members),
            start: 0,
            automatic: true,
          })
        : rest;
    setDraft(next);
    setReplyTo(msg);
    setPreview(false);
    requestAnimationFrame(() => {
      if (inputRef.current) caret(inputRef.current, next.text.length);
    });
  }
  const tokens = value.tokens.map(({ memberId, label, start }) => ({ memberId, label, start }));
  const eligible = agentMembers.filter((m) => !replyTo || replyTo.visibleTo.includes(m.memberId));
  const visibleIds = eligible.map((m) => m.memberId);
  const explicit = mentions(draft, members, tokens, visibleIds);
  const selectedTargets = explicit.map((m) => m.memberId);
  const targetKey = selectedTargets.join(',');
  useEffect(() => {
    setNative(false);
    setInlineFiles(false);
  }, [activeRoomId, targetKey]);

  const resolvedTargetMembers = chatTargets(
    draft,
    members,
    visibleIds,
    !native && room?.status === 'active',
    tokens,
  );
  const mode: DiscussionMode = resolvedTargetMembers.length ? 'mention' : 'post_only';
  const requiredSlots = resolvedTargetMembers.length;
  const hiddenTarget = resolvedTargetMembers.some((m) => !eligible.includes(m));
  const missing = room && mode !== 'post_only' ? Math.max(0, requiredSlots - room.budgetRemaining) : 0;
  const canUseNative =
    room?.mode === 'live' &&
    explicit.length > 0 &&
    explicit.every((m) => m.allowExports && ['codex', 'opencode', 'antigravity'].includes(m.product));
  useEffect(() => {
    if (!canUseNative) setNative(false);
  }, [canUseNative]);
  const canSend =
    !!room &&
    room.id === activeRoomId &&
    !!(draft.trim() || files.length) &&
    !sending &&
    !hiddenTarget &&
    (mode === 'post_only' ||
      (room.status === 'active' &&
        requiredSlots <= room.budgetRemaining &&
        resolvedTargetMembers.every((m) => !m.paused && m.onlineState !== 'offline')));

  const handleSend = async () => {
    if (!room || !canSend) return;
    setErrorMsg(null);
    setShortfall(null);

    const live = room.mode === 'live' && mode !== 'post_only';
    if (live) {
      const recipients = resolvedTargetMembers.map(
        (m) =>
          m.displayName +
          ' / ' +
          m.product +
          ' / ' +
          m.sessionTail +
          (m.modelOverride ? ' · ' + m.modelOverride + ' / ' + (m.effortOverride || '默认') : '') +
          (m.allowExports === false ? ' · 禁止附件' : ' · 允许附件'),
      );
      if (
        !window.confirm(
          [
            '确认向真实会话发送？',
            room.name,
            '可见 · ' + eligible.map((m) => m.displayName + ' / ' + m.sessionTail).join('、'),
            '预计发言 · ' + requiredSlots + ' 次',
            ...recipients,
            ...(native ? ['已预授权的成员将直接生成并回传产物，其余成员需逐次审批。'] : []),
            ...(native && canUseNative
              ? ['本轮允许在专属目录新建并回传文件。Codex 和 OpenCode 还可使用原生生图，可能消耗生图额度。']
              : []),
            ...(!native
              ? [
                  '管理员可在成员回复后主动参与，成员可反复点名，直至停止或额度用尽。每次调用均消耗额度，包括选择不发言。',
                ]
              : []),
            ...(resolvedTargetMembers.some((m) => m.allowExports !== false)
              ? ['已启用附件回传的成员可向本轮受众分享本轮生成的图片和文件。']
              : []),
            ...(files.length
              ? [
                  '附件 ' + files.map((f) => f.name).join('、'),
                  inlineFiles
                    ? '本次也将附件内容传给可读材料的成员，受各宿主格式与大小限制。'
                    : '附件保存在本机，可读材料的成员可按聊天记录中的路径打开。Antigravity 可通过 MCP 补读。能否解读取决于模型。',
                ]
              : []),
            ...(resolvedTargetMembers.some((m) => m.product === 'antigravity' && m.modelOverride)
              ? ['Antigravity 将以用户身份投递指定模型的通知。']
              : []),
            '将共享本条问题和允许引用的上下文，原窗口可能调用工具。',
            draft,
          ].join('\n'),
        )
      )
        return;
    }
    setSending(true);
    try {
      const res = await api.sendMessage(room.id, {
        text: draft,
        attachments: await Promise.all(files.map(encodeFile)),
        inlineFiles: inlineFiles && !!files.length,
        mode,
        responderMemberIds: resolvedTargetMembers.map((member) => member.memberId),
        inline: true,
        mentions: tokens,
        confirmedPreview: live,
        nativeOutput: !!canUseNative && native,
        replyToMessageId: replyTo?.id ?? null,
        idempotencyKey: crypto.randomUUID(),
      });
      if (!res.ok) {
        setErrorMsg(res.error || '发送失败');
        setShortfall(res.shortfall ?? null);
      } else {
        // An in-flight response must not erase the user's next message.
        setDraftsByRoom((prev) =>
          prev[activeRoomId] === value ? { ...prev, [activeRoomId]: emptyDraft } : prev,
        );
        setUploads((prev) => ({ ...prev, [activeRoomId]: [] }));
        setQuotes((prev) => (prev[activeRoomId] === replyTo ? { ...prev, [activeRoomId]: null } : prev));
        if (currentRoom.current === activeRoomId) {
          setInlineFiles(false);
          setNative(false);
          setPreview(false);
          setShowMentionPop(false);
          followSend();
        }
        onMutated();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const [addingBudget, setAddingBudget] = useState(false);
  const handleBudgetPlus = async (delta = 1) => {
    if (!room || addingBudget) return false;
    setAddingBudget(true);
    try {
      await api.addBudget(room.id, delta);
      setErrorMsg(null);
      setShortfall(null);
      await onMutated();
      return true;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '未能增加额度，请刷新后核对');
      return false;
    } finally {
      setAddingBudget(false);
    }
  };

  const handlePauseToggle = async () => {
    if (!room) return;
    if (room.status !== 'active') await api.resumeRoom(room.id);
    else await api.pauseRoom(room.id);
    onMutated();
  };

  const handleStop = async () => {
    if (!room) return;
    const result = await api.stopRoom(room.id);
    setErrorMsg(result.externalWarnings.length ? result.externalWarnings.join('；') : null);
    onMutated();
  };

  const options = [
    { id: '__all__', label: '所有成员', note: eligible.length + ' 位' },
    ...eligible.map((m) => ({
      id: m.memberId,
      label: m.displayName,
      note: (PRODUCT_LABELS[m.product] ?? m.product) + ' / ' + m.sessionTail,
    })),
  ];
  const menuOpen = showMentionPop && eligible.length > 0;
  const activeIndex = Math.min(selectedIndex, options.length - 1);
  useEffect(() => {
    if (menuOpen) document.getElementById('mention-' + activeIndex)?.scrollIntoView({ block: 'nearest' });
  }, [menuOpen, activeIndex]);
  function chooseMention(index: number) {
    const at = mentionAt.current;
    insertMention(options[index].id, at >= 0 && draft[at] === '@' ? at : undefined);
  }

  const drop = useFileDrop(activeRoomId, { files, setFiles, sending, setErrorMsg });
  return {
    drop,
    quote,
    insertMention,
    setErrorMsg,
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
    previewHeight,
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
    inlineFiles,
    setInlineFiles,
    setNative,
    room,
    handlePauseToggle,
    handleStop,
    missing,
    requiredSlots,
  };
}
