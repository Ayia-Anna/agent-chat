import { randomUUID } from 'node:crypto';
import type { ModelOption, ProductId } from '@agent-chat/shared';
import { defaultDirectory, folderSetKey } from '../project-folders.ts';
import { antigravityModels, cacheWindows, demoModels } from '../profiles.ts';
import type { RoomStore } from '../store.ts';
import type { AdapterRegistry } from './registry.ts';
import type { DiscoveredSession } from './types.ts';
import type { AcpAdapter } from './acp.ts';

type Input = {
  title:string; model?:string; effort?:string; nativeSessionId?:string;
  onCreated:(id:string, receipt?:DiscoveredSession)=>void;
};
type Context = {folders:string[]; projectName:string; binary?:string|null};
export interface SessionCreator {
  capabilities: {
    userNotification?:boolean;maxRoots:number|null; projectStrategy:'exact'|'directory'|'unassigned'|'simulated';
    modelTiming:'before'|'after'; recovery:'read'|'list'|'local';
  };
  endpoint?:string;
  detail:string;
  overrideFirstTurn?:boolean;
  models:()=>Promise<ModelOption[]>;
  create?:(input:Input)=>Promise<DiscoveredSession>;
  configure?:(input:Input)=>ReturnType<AcpAdapter['prepareSession']>;
  verify:(id:string, receipt?:DiscoveredSession)=>Promise<DiscoveredSession|undefined>;
}

export function sessionCreator(store:RoomStore, a:AdapterRegistry, product:ProductId, demo:boolean,
                               ctx:Context):SessionCreator {
  const {folders,projectName,binary} = ctx;
  const workspace = () => ({folders,projectName,defaultDirectory:folders.length ? undefined : defaultDirectory()});
  const directory = {maxRoots:1,projectStrategy:'directory',modelTiming:'before',recovery:'read'} as const;
  if (demo) return {
    capabilities:{maxRoots:null,projectStrategy:'simulated',modelTiming:'before',recovery:'local'},
    detail:'仅在演示区创建模拟对话，不调用真实 Agent。', overrideFirstTurn:true,
    models:async()=>demoModels(),
    create:async ({title,model,effort})=>({
      nativeSessionId:'demo-'+randomUUID(),nativeTitle:title,projectPath:folders[0]??'',
      model:model??demoModels()[0].id,effort,surface:'mock',onlineState:'auto_reply',
      capabilities:(await a.mock.probe()).capabilities,
    }),
    verify:async (_,receipt)=>receipt,
  };
  const acp = (adapter:AcpAdapter):SessionCreator=>({
    capabilities:{...directory,modelTiming:'after',recovery:'list'},
    detail:'此 Agent 在创建空对话后提供模型列表。对话名称用作群内昵称。',
    models:async()=>{
      if (!await adapter.canCreate(binary)) throw new RangeError('未找到 '+adapter.displayName+'，请检查安装和连接设置');
      return [];
    },
    configure:input=>adapter.prepareSession({...input,cwd:folders[0]||defaultDirectory(),customBinaryPath:binary}),
    verify:async id=>{
      const cwd=folders[0]||defaultDirectory();
      return (await adapter.discover(cwd,binary,true)).find(s=>s.nativeSessionId===id &&
        folderSetKey([s.projectPath])===folderSetKey([cwd]));
    },
  });
  const creators:Partial<Record<ProductId,()=>SessionCreator>>={
    'deepseek-harness':()=>acp(a.dsh),
    'kimi-code':()=>acp(a.kimi),
    codex:()=>({
      capabilities:{...directory,maxRoots:null,projectStrategy:'exact'}, overrideFirstTurn:true,
      detail:folders.length?'按全部源文件夹匹配 Codex 项目，找不到时自动创建。旧版 Codex 桌面侧栏可能需要重启后刷新。':'在 Codex 中创建无项目对话。',
      models:async()=>{
        const options=await a.codex.creationModels(binary);
        cacheWindows(store,product,options);
        return options;
      },
      create:input=>a.codex.createSession({...workspace(),...input},binary),
      verify:async (_,receipt)=>receipt && await a.codex.verifyCreated(receipt,binary,projectName) ? receipt : undefined,
    }),
    opencode:()=>({
      capabilities:directory,endpoint:a.opencode.connectionKey,
      detail:folders.length?'OpenCode 按项目根目录匹配或创建项目。':'使用 OpenCode 临时目录或内部默认目录。',
      models:()=>a.opencode.creationModels(),
      create:input=>a.opencode.createSession({...workspace(),...input}),
      verify:async (_,receipt)=>receipt && a.opencode.verifyCreated(receipt),
    }),
    antigravity:()=>({
      overrideFirstTurn:true,
      capabilities:{...directory,userNotification:true,maxRoots:null,projectStrategy:folders.length?'exact':'unassigned'},
      detail:(folders.length?'按全部源文件夹匹配 Antigravity 本地项目，找不到时自动创建。旧版 Codex 桌面侧栏可能需要重启后刷新。':'创建无项目对话。')+
        '房主或其他成员点名时，按本群设置以用户身份发送桥接通知。默认使用 flash，需启用桥接插件。',
      models:async()=>{
        if (!await a.antigravity.canCreate()) throw new RangeError('未连接 Antigravity 会话服务，请从宿主启动服务或邀请已有对话');
        return antigravityModels(store);
      },
      create:input=>a.antigravity.createSession({...input,folders,projectName}),
      verify:async (id,receipt)=>receipt?.nativeSessionId===id &&
        await a.antigravity.verifyCreated(receipt,folders) ? receipt : undefined,
    }),
  };
  const creator=creators[product]?.();
  if(!creator) throw new RangeError('该 Agent 不支持创建对话');
  return creator;
}
