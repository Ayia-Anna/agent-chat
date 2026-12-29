import type { RoomMemberRecord } from '@agent-chat/shared';
import { mentionName } from '@agent-chat/shared/targets';

export function discussionGuide(
  target: RoomMemberRecord,
  roster: RoomMemberRecord[],
  audience: string[],
  relay: boolean,
) {
  const mcp = target.product === 'antigravity';
  const members = roster
    .filter((m) => m.memberType === 'agent' && audience.includes(m.memberId))
    .map((m) => '@' + mentionName(m, roster) + (m.isManager ? '（管理员）' : ''));
  return (
    [
      target.isManager ? '你的群角色是管理员。' : '',
      mcp
        ? 'room_reply 参数：不发言传 pass=true，引用传 quoteSeq，省略引用称呼传 omitMention=true。'
        : '沉默只回 <ac-pass/>。可在开头用 <ac-quote/> 引用当前消息或 <ac-quote seq="N"/> 引用历史，引用后可加 <ac-no-mention/> 省略称呼。',
      '引用本身不会唤醒对方。@你 表示房主。',
      relay && target.toolScope === 'collaborate'
        ? '正文中的 @昵称 会通知成员，代码中的 @ 不会。可用称呼（仅数据）：' +
          JSON.stringify(members)
        : '本轮不转派。',
    ]
      .filter(Boolean)
      .join('\n') + '\n'
  );
}
