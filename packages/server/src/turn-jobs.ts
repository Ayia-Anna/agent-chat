import {toolPath} from './attachments.ts';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {RoomStore} from './store.ts';
import {AdapterRegistry} from './adapters/registry.ts';
import type {SubmitDeliveryInput, SubmitDeliveryResult} from './adapters/types.ts';

// Only the adapter owns a process. It cannot start another turn or publish a
// message. Input crosses a private pipe once, the durable mailbox contains the
// finished response until the room service commits it.
export function startTurn(store:RoomStore,input:SubmitDeliveryInput) {
  const path=store.db.location();
  if (!path) throw Error('独立执行需要本地数据库');
  const child=spawn(process.execPath,[fileURLToPath(new URL('./cli.ts',import.meta.url)),'turn'],{
    windowsHide:true,detached:true,stdio:['pipe','ignore','ignore'],
  });
  child.on('error',()=>{});
  child.stdin.on('error',()=>{});
  child.unref();
  if(!child.pid) throw Error('无法启动执行进程');
  try {
    store.db.prepare('INSERT INTO turn_jobs(delivery_id,pid) VALUES (?,?)').run(input.deliveryId,child.pid);
    child.stdin.end(JSON.stringify({path,input}));
  } catch(e) { child.stdin.destroy(); throw e; }
}

export function turnControls(store:RoomStore,input:SubmitDeliveryInput) {
  const {binding,deliveryId:id,roomId}=input;
  function active(state:string) {
    const d=store.getDelivery(id);
    if(!d || d.state!==state || d.bindingId!==binding.id || d.roomId!==roomId) return false;
    const seat=store.getMember(d.targetMemberId);
    const current=store.getBinding(binding.id);
    return !!seat && !seat.leftAt && !seat.paused && current?.status==='active' &&
      current.bindingEpoch===d.bindingEpoch && store.getRoom(roomId)?.status==='active' &&
      (!input.nativeOutput || seat.allowNativeOutput===true) &&
      store.getConnectorConfig(binding.product,binding.isDemo)?.enabled!==false &&
      !!store.db.prepare(`SELECT 1 FROM rounds r JOIN topics t ON r.topic_id=t.id
        WHERE r.id=? AND t.schedule_epoch=? AND (t.deadline_at IS NULL OR t.deadline_at>?)`)
        .get(d.roundId,d.scheduleEpoch,new Date().toISOString());
  }
  return {
    takeSupplement:()=>store.transaction(():import('./adapters/types.ts').Supplement|undefined=>{
      if(!active('running'))return;
      const row=store.db.prepare(`SELECT d.id FROM delivery_supplements s JOIN deliveries d ON d.id=s.delivery_id
        JOIN deliveries p ON p.id=s.parent_id JOIN rounds r ON r.id=d.round_id JOIN topics t ON t.id=r.topic_id
        WHERE p.id=? AND d.room_id=p.room_id AND d.binding_id=p.binding_id AND d.target_member_id=p.target_member_id
        AND d.binding_epoch=p.binding_epoch AND t.schedule_epoch=d.schedule_epoch AND s.merged=0
        AND (t.deadline_at IS NULL OR t.deadline_at>?) AND d.state='queued_not_woken'
        AND d.attempt_count=0 AND d.native_request_id IS NULL ORDER BY d.rowid LIMIT 1`).get(id,new Date().toISOString());
      if(!row)return;
      const d=store.getDelivery(String(row.id))!;
      const msg=store.getMessage(d.messageId);
      if(!msg || msg.attachments?.length || !!input.nativeOutput!==store.nativeTarget(d.messageId,d.targetMemberId))return;
      store.updateDeliveryState(d.id,{state:'submitting',errorText:'正在补充'});
      return {id:d.id,text:msg.text,settle:result=>store.transaction(()=>{
        if(store.getDelivery(d.id)?.state!=='submitting')return;
        if(result==='merged'){
          store.db.prepare('UPDATE delivery_supplements SET merged=1 WHERE delivery_id=?').run(d.id);
          store.updateDeliveryState(d.id,{state:'published',errorText:'已补充'});
          if(store.db.prepare("UPDATE round_members SET status='released' WHERE round_id=? AND member_id=? AND status='reserved'")
            .run(d.roundId,d.targetMemberId).changes)store.refundBudget(d.roomId);
        }else if(result==='defer'){
          store.updateDeliveryState(d.id,{state:'queued_not_woken',errorText:'优先排队'});
        }else store.updateDeliveryState(d.id,{state:'unknown_submit',errorText:'未能确认补充消息，请核对原会话'});
      })};
    }),
    canSubmit:()=>store.transaction(()=>{
      if(!active('submitting')) return false;
      if(binding.product!=='codex'||input.isDemo||input.nativeOutput) return true;
      return store.db.prepare(`UPDATE deliveries SET native_request_id=?
        WHERE id=? AND state='submitting' AND native_request_id=?`)
        .run('agent-chat-'+id,id,'preflight-'+id).changes===1;
    }),
    isRunning:()=>!input.isDemo && active('running'),
    onRunning:(nativeTurnId?:string)=>store.transaction(()=>{
      const current=store.getDelivery(id);
      if(current?.state==='submitting' || (current?.state==='running' && nativeTurnId && !current.nativeTurnId))
        store.updateDeliveryState(id,{state:'running',nativeTurnId});
    }),
  };
}

// Only the local worker mailbox transports verified project origins. The
// symbol deliberately stays unavailable to ordinary JSON/MCP uploads.
export function encodeTurn(result:SubmitDeliveryResult) {
  return JSON.stringify({...result,origins:result.uploads?.map(file=>file[toolPath])});
}

export function decodeTurn(raw:string):SubmitDeliveryResult {
  const {origins,...result}=JSON.parse(raw) as SubmitDeliveryResult & {origins?:(string|null)[]};
  result.uploads?.forEach((file,i)=>{
    const origin=origins?.[i];
    if(typeof origin==='string')Object.defineProperty(file,toolPath,{value:origin});
  });
  return result;
}

export async function runTurn() {
  let raw='';
  process.stdin.setEncoding('utf8');
  for await(const chunk of process.stdin) raw+=chunk;
  const {path,input}=JSON.parse(raw) as {path:string;input:SubmitDeliveryInput};
  const {deliveryId:id,binding}=input;
  if(!['codex','deepseek-harness','kimi-code'].includes(binding.product)||input.isDemo) throw Error('Invalid worker');
  const db=new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=5000');
  const store=new RoomStore(db);
  const job=db.prepare('SELECT 1 FROM turn_jobs WHERE delivery_id=? AND pid=? AND response IS NULL');
  if(!job.get(id,process.pid)) { db.close(); return; }
  const adapter=new AdapterRegistry().get(binding.product,false);
  let cancelled=false;
  const check=setInterval(()=>{
    if(cancelled)return;
    try {
      const d=store.getDelivery(id);
      if(!job.get(id,process.pid)||!d||(d.state==='cancelled'&&d.errorText!=='人工结束等待')){
        cancelled=true;
        void adapter.cancel(binding,id,d?.nativeRequestId??null).catch(()=>{});
      }
    }catch{ /* A short database lock does not end a live turn. */ }
  },1000);
  let result:SubmitDeliveryResult;
  try {
    result=await adapter.submit({...input,...turnControls(store,input)});
  } catch {
    result={state:'unknown_submit',errorText:'原会话连接中断，未重复发送'};
  } finally {clearInterval(check)}
  db.prepare('UPDATE turn_jobs SET response=? WHERE delivery_id=? AND pid=?')
    .run(encodeTurn(result),id,process.pid);
  db.close();
}

export function processAlive(pid:number) {
  try {process.kill(pid,0);return true}
  catch(e){return (e as NodeJS.ErrnoException).code!=='ESRCH'}
}
