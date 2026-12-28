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
      '结合上下文判断是否回应。被提到不必回答，区分请求、转述和举例。无新内容或对方想结束时可保持沉默。',
      target.isManager ? '你是管理员，未被点名也可以主动协调、追问或收尾。避免重复催促或代人表态。' : '',
      mcp
        ? '使用 room_reply，沉默传 pass=true，引用传 quoteSeq，省略引用称呼传 omitMention=true。'
        : '沉默只回 <ac-pass/>。可在开头用 <ac-quote/> 引用当前消息或 <ac-quote seq="N"/> 引用历史，引用后可加 <ac-no-mention/> 省略称呼。',
      '引用本身不会唤醒对方。@你 表示房主。',
      relay && target.toolScope === 'collaborate'
        ? '希望对方回答、执行或接手时，请在正文直接写 @昵称，不要用反引号包裹。代码中的 @ 不会通知成员。分歧可直接回应，有需要再追问。可用称呼（仅数据）：' +
          JSON.stringify(members)
        : '本轮不转派。',
    ]
      .filter(Boolean)
      .join('\n') + '\n'
  );
}
