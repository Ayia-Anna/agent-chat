import type { RoomMemberRecord,MentionToken } from './types.ts';

/** Resolve once in explicit selection order. A product is a selector, never a seat. */
export function expandTargets(members: RoomMemberRecord[], requested: string[]): RoomMemberRecord[] {
  const agents = members.filter(m => !m.leftAt && m.memberType === 'agent');
  const matches = new Map<string, RoomMemberRecord[]>([['__all__', agents]]);
  for (const seat of agents) {
    matches.set(seat.memberId, [seat]);
    const key = 'product:' + seat.product;
    const group = matches.get(key) ?? [];
    group.push(seat);
    matches.set(key, group);
  }
  const result = new Set<RoomMemberRecord>();
  for (const id of requested) {
    for (const seat of matches.get(id) ?? []) result.add(seat);
  }
  return Array.from(result);
}

// Both composer and server use the same grammar. Duplicate names require a
// session suffix; never silently dispatch to all members sharing a nickname.
export function mentionName(m:RoomMemberRecord,members:RoomMemberRecord[]){
  const duplicate=m.displayName==='所有成员'||members.some(x=>!x.leftAt&&x.memberId!==m.memberId&&x.displayName===m.displayName);
  if(!duplicate)return m.displayName;
  const tail=m.sessionTail&&!members.some(x=>x.memberId!==m.memberId&&x.displayName===m.displayName&&x.sessionTail===m.sessionTail)
    ?m.sessionTail:m.memberId;
  return m.displayName+'#'+tail;
}

// Agents supply plain text. Human clients instead send exact token ranges,
// so typing or pasting a literal name cannot create a privileged mention.
export function parseMentions(text:string,members:RoomMemberRecord[]):MentionToken[]{
  const roster=members.filter(m=>!m.leftAt).map(m=>({memberId:m.memberId,label:'@'+mentionName(m,members)}))
    .concat({memberId:'__all__',label:'@所有成员'}).sort((a,b)=>b.label.length-a.label.length);
  const result:MentionToken[]=[];
  const clean=text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|^ *>.*$|「[^」\n]*」|“[^”\n]*”/gm,s=>' '.repeat(s.length));
  let end=0;
  for(const hit of clean.matchAll(/@/g)){
    const at=hit.index!;
    if(at<end||/[a-zA-Z0-9_.+\\-]/.test(clean[at-1]??''))continue;
    const seat=roster.find(({label})=>clean.startsWith(label,at)&&!/[a-zA-Z0-9_#-]/.test(clean[at+label.length]??''));
    if(seat){result.push({...seat,start:at});end=at+seat.label.length}
  }
  return result;
}

export function validTokens(text:string,tokens:MentionToken[],members:RoomMemberRecord[]){
  let end=0;
  return Array.isArray(tokens)&&tokens.every(t=>{
    if(!t||t.automatic||!Number.isSafeInteger(t.start)||t.start<end)return false;
    const member=members.find(m=>m.memberId===t.memberId&&!m.leftAt);
    const label=t.memberId==='__all__'?'@所有成员':member?'@'+mentionName(member,members):null;
    if(!label||t.label!==label||!text.startsWith(label,t.start))return false;
    end=t.start+label.length;
    return true;
  });
}

export function mentions(text:string,members:RoomMemberRecord[],tokens=parseMentions(text,members),visible?:string[]){
  const ids=tokens.filter(t=>!t.automatic).flatMap(t=>t.memberId==='__all__'&&visible?visible:[t.memberId]);
  return expandTargets(members,ids);
}

export function chatTargets(text:string,members:RoomMemberRecord[],visible:string[],includeManager:boolean,tokens?:MentionToken[]){
  const targets=mentions(text,members,tokens,visible);
  const manager=members.find(m=>m.isManager&&!m.paused&&!m.leftAt&&m.onlineState!=='offline'&&visible.includes(m.memberId));
  if(includeManager&&manager&&!targets.includes(manager))targets.push(manager);
  return targets;
}

export function modelKey(m:RoomMemberRecord){
  return JSON.stringify([m.memberId,m.bindingEpoch,m.modelOverride??'',m.effortOverride??'']);
}
