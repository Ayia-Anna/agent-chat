import {execFile, spawn} from 'node:child_process';
import path from 'node:path';

const OUTPUT_LIMIT=256*1024;

// Only the test process we start owns this group. Don't kill just the runner:
// node --test executes suites in children that can otherwise outlive it.
export function runWorktreeTests(cwd:string,file:string,timeout=30_000){
  const windows=process.platform==='win32';
  return new Promise<string>((resolve,reject)=>{
    const child=spawn(process.execPath,['--test',file],{
      cwd,windowsHide:true,detached:!windows,stdio:['ignore','pipe','pipe'],
      env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP}
    });
    let size=0,output='',failure='';
    const timer=setTimeout(()=>stop('测试超时'),timeout);
    function stop(reason:string){
      if(failure||!child.pid)return;
      failure=reason;
      if(windows){
        if(child.exitCode!==null||child.signalCode!==null)return;
        const exe=path.join(process.env.SystemRoot??'C:\\Windows','System32','taskkill.exe');
        execFile(exe,['/PID',String(child.pid),'/T','/F'],{windowsHide:true,timeout:5000},error=>{
          if(error&&child.exitCode===null)child.kill();
        });
      }else{
        try{process.kill(-child.pid,'SIGKILL');}catch{child.kill();}
      }
    }
    for(const stream of [child.stdout,child.stderr]){
      stream.setEncoding('utf8');
      stream.on('data',(text:string)=>{
        size+=Buffer.byteLength(text);
        if(size>OUTPUT_LIMIT)return stop('测试输出过大');
        output=(output+text).slice(-1200);
      });
    }
    child.once('error',err=>{clearTimeout(timer);reject(err);});
    child.once('close',code=>{
      clearTimeout(timer);
      if(failure||code!==0)reject(new RangeError('测试失败 · '+(failure||code)+' '+output.slice(-800)));
      else resolve(output);
    });
  });
}
