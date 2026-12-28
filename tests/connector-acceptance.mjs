// No account access or model calls. A different CLI version is a separate baseline.
import {spawnSync} from 'node:child_process';
import {locateCodexBinary} from '../packages/server/src/adapters/codex.ts';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';

const root=fileURLToPath(new URL('..',import.meta.url));
const run=(exe,args)=>spawnSync(exe,args,{cwd:root,encoding:'utf8',windowsHide:true,timeout:180000});
const oc=path.join(process.env.LOCALAPPDATA??'','Programs/ai.opencode.desktop/resources/opencode-cli.exe');
const native=[
  ['Codex',await locateCodexBinary(),'codex-cli 0.180.0-alpha.5.1',process.execPath,['tests/codex-projects-isolated.mjs']],
  ['OpenCode',oc,'opencode v2.5.1','python',['-X','utf8','tests/opencode-isolated.py']],
];
const report={contracts:{},native:[]};
function check(label,exe,args){
  const result=run(exe,args);
  if(result.status===0)return 'pass';
  process.exitCode=1;
  console.error(label+' failed',result.error?.code??result.status);
  return 'fail';
}
for(const [name,file] of Object.entries({
  projects:'session-invites',codex:'codex-projects',opencode:'opencode-create',acp:'acp-create',delivery:'codex-native',
})){
  report.contracts[name]=check(name,process.execPath,['--import','./tests/isolated-env.mjs','--test','tests/'+file+'.test.ts']);
}
report.contracts.chrome=check('chrome','python',['-X','utf8','tests/headless.py']);
for(const [product,binary,pin,exe,args] of native){
  const found=binary && fs.existsSync(binary)?run(binary,['--version']).stdout?.trim():null;
  const exact=found===pin;
  if(!exact)process.exitCode=1;
  report.native.push({product,pin,version:exact?'matched':found?'mismatch':'missing',
    empty:exact?check(product,exe,args):'skipped',firstRealTurn:'not run',multiTurnResume:'not run'});
}
for(const product of ['DeepSeek Harness','Kimi Code','Antigravity']){
  report.native.push({product,empty:'protocol fixtures only',firstRealTurn:'not run',multiTurnResume:'not run'});
}
console.log(JSON.stringify(report,null,2));
