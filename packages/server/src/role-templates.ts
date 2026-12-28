import {randomUUID} from 'node:crypto';
import type { ProductId,RoomRecord } from '@agent-chat/shared';
import type { RoomStore } from './store.ts';
import type { AdapterRegistry } from './adapters/registry.ts';
import { inviteNewSession,newSessionOptions } from './session-invites.ts';
import { projectVersion } from './store/rooms.ts';

type Mode=RoomRecord['mode'];
type Role={id:string;product:ProductId;title:string;roleNote:string;model:string|null;effort:string|null};

export function roles(store:RoomStore,mode:Mode) {
  return store.db.prepare('SELECT id,product,title,roleNote,model,effort FROM role_templates WHERE mode=? ORDER BY title')
    .all(mode) as Role[];
}

export function saveRole(store:RoomStore,adapters:AdapterRegistry,mode:Mode,body:Record<string,unknown>){
  function field(value:unknown,max:number){
    if(value===undefined)return '';
    if(typeof value!=='string'||value.length>max||/[\x00-\x1f]/.test(value)) throw new RangeError('模板字段无效');
    return value.trim();
  }
  const title=field(body.title,48),product=body.product as ProductId,roleNote=field(body.roleNote,500);
  const model=field(body.model,1024),effort=field(body.effort,128);
  if(!title||!adapters.supports(product)||(!model&&effort)) throw new RangeError('请填写角色名称并检查模型配置');
  if(!store.db.prepare('INSERT OR IGNORE INTO role_templates(id,mode,product,title,model,effort,roleNote) VALUES (?,?,?,?,?,?,?)')
      .run(randomUUID(),mode,product,title,model||null,effort||null,roleNote).changes)
    throw new RangeError('已有同名模板，请更换名称或先在建群窗口中删除旧模板');
}

export function planSeats(store:RoomStore,room:RoomRecord,body:Record<string,unknown>){
  if(body.roles===undefined || (Array.isArray(body.roles)&&!body.roles.length))return;
  if(!Array.isArray(body.roles)||body.roles.length>16||new Set(body.roles).size!==body.roles.length||body.exclusive||body.isolateHosts)
    throw new RangeError('普通讨论群一次最多选择 16 个不同的角色模板');
  const list=roles(store,room.mode);
  const selected=body.roles.map(id=>{
    const role=list.find(r=>r.id===id);
    if(!role)throw new RangeError('角色模板已变化，请重新选择');
    return role;
  });
  const version=projectVersion(store,room.mode,room.projectName);
  const expected=body.version as typeof version|undefined;
  if(expected?.projectId!==version.projectId||expected.revision!==version.revision)
    throw new RangeError('项目已变化，请刷新后重试');
  const target={...version,projectName:room.projectName,folders:store.getProjectFolders(room.mode,room.projectName)};
  return async (adapters:AdapterRegistry)=>{
    const seats:{title:string;error?:string}[]=[];
    for(const {title,product,roleNote,model,effort} of selected){
      try{
        const input={...target,title,roleNote,product,requestId:randomUUID(),confirmUserNotification:body.confirmUserNotification===true};
        if((await newSessionOptions(store,adapters,room.id,product)).prepare){
          await inviteNewSession(store,adapters,room.id,{...input,prepare:true});
        }
        await inviteNewSession(store,adapters,room.id,{...input,model:model??undefined,effort:effort??undefined});
        seats.push({title});
      }catch(error){seats.push({title,error:error instanceof RangeError?error.message:'请在讨论与恢复中核对邀请'})}
    }
    return seats;
  };
}
