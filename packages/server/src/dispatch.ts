import type { RoomMemberRecord } from '@agent-chat/shared';
import type { RoomStore } from './store.ts';

type Policy={product:string;ceiling:number|null;used:number};

export function dispatchPolicy(store:RoomStore,roomId:string){
  const rows=store.db.prepare('SELECT product,ceiling,used FROM dispatch_limits WHERE room_id=?').all(roomId) as Policy[];
  const products=[...new Set(store.listMembers(roomId,false).filter(m=>m.memberType==='agent').map(m=>m.product))];
  return products.map(product=>rows.find(p=>p.product===product)??{product,ceiling:null,used:0});
}

export function setDispatchPolicy(store:RoomStore,roomId:string,product:unknown,ceiling:unknown){
  if(typeof product!=='string'||!dispatchPolicy(store,roomId).some(p=>p.product===product)||
    (ceiling!==null && (typeof ceiling!=='number'||!Number.isSafeInteger(ceiling)||ceiling<0)))
    throw new RangeError('派单上限必须为非负整数，留空表示仅使用群总额度');
  store.db.prepare(`INSERT INTO dispatch_limits(room_id,product,ceiling,used) VALUES (?,?,?,0)
    ON CONFLICT(room_id,product) DO UPDATE SET ceiling=excluded.ceiling`).run(roomId,product,ceiling);
  store.emitEvent(roomId,'dispatch.updated',{product,ceiling});
}

// Called inside the message transaction. A batch reserves all destinations together.
export function dispatchBlock(store:RoomStore,roomId:string,targets:RoomMemberRecord[]){
  const counts=new Map<string,number>();
  for(const member of targets){
    counts.set(member.product,(counts.get(member.product)??0)+1);
    const gate=store.db.prepare(`SELECT title,status FROM tasks WHERE room_id=? AND assignee_member_id=?
      AND dispatch_gate=1 AND status<>'done'`).get(roomId,member.memberId);
    if(gate && gate.status!=='in_progress') return member.displayName+' 的关联任务尚未开始或正在复核';
  }
  for(const [product,count] of counts){
    const row=store.db.prepare('SELECT ceiling,used FROM dispatch_limits WHERE room_id=? AND product=?').get(roomId,product);
    if(row && row.ceiling!==null && Number(row.used)+count>Number(row.ceiling)) return product+' 管理员派单额度不足';
  }
}

export function chargeDispatch(store:RoomStore,roomId:string,roundId:string,targets:RoomMemberRecord[]){
  const add=store.db.prepare(`INSERT INTO dispatch_limits(room_id,product,used) VALUES (?,?,1)
    ON CONFLICT(room_id,product) DO UPDATE SET used=used+1`);
  const link=store.db.prepare(`INSERT INTO task_dispatches(task_id,round_id,member_id)
    SELECT id,?,assignee_member_id FROM tasks WHERE room_id=? AND assignee_member_id=?
    AND dispatch_gate=1 AND status='in_progress'`);
  for(const target of targets){
    add.run(roomId,target.product);
    link.run(roundId,roomId,target.memberId);
  }
}

export function assignmentOpen(store:RoomStore,roundId:string,memberId:string){
  const task=store.db.prepare(`SELECT t.status FROM task_dispatches a JOIN tasks t ON a.task_id=t.id
    WHERE a.round_id=? AND a.member_id=?`).get(roundId,memberId);
  return !task||task.status==='in_progress';
}

export function assignmentGuide(store:RoomStore,member:RoomMemberRecord,roundId:string){
  const task=store.db.prepare(`SELECT t.id,t.title,w.allowed FROM tasks t LEFT JOIN task_trees w ON w.task_id=t.id
    JOIN task_dispatches a ON a.task_id=t.id WHERE a.round_id=? AND a.member_id=?`).get(roundId,member.memberId);
  if(!task)return '';
  return '当前任务数据 '+JSON.stringify({id:task.id,title:task.title,files:task.allowed?.toString().split('\n')??[]})+
    '。仅提交建议，写入由房主在隔离工作树审批。\n';
}
