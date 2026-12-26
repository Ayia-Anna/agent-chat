import {createInterface} from 'node:readline';
const mode = process.argv[2];
const send = msg=>console.log(JSON.stringify({jsonrpc:'2.0',...msg}));
function chunk(text,sessionId='test',extra={}) {
  send({method:'session/update',params:{sessionId,update:{
    sessionUpdate:'agent_message_chunk',content:{type:'text',text},...extra
  }}});
}
for await(const line of createInterface({input:process.stdin})) {
  const {id,method,params,result}=JSON.parse(line);
  if(method==='initialize') send({id,result:{protocolVersion:1,agentCapabilities:
    mode==='unsupported'?{}:mode==='load'?{loadSession:true}:{sessionCapabilities:{resume:{}}}}});
  if(method==='session/list') send({id,result:{sessions:[{sessionId:'test',cwd:params.cwd}]}});
  if(method==='session/load'||method==='session/resume') {
    chunk('replay');
    if((mode==='load')!==(method==='session/load')) send({id,error:{}});
    else send({id,result:{}});
    chunk('before prompt');
  }
  if(method==='session/prompt') {
    if(mode==='cancel') continue;
    if(mode==='approve'){
      send({id,method:'session/request_permission',params:{sessionId:'test',toolCall:{title:'test tool',toolCallId:'tool-1',rawInput:{path:'file.js'}},
        options:[{kind:'allow_always',optionId:'forever'},{kind:'allow_once',optionId:'once'}]}});
      continue;
    }
    send({id,method:'session/request_permission',params:{}});
  }
  if(result?.outcome?.outcome==='selected'){
    chunk(result.outcome.optionId);
    send({id:3,result:{stopReason:'end_turn'}});
  }
  if(result?.outcome?.outcome==='cancelled') {
    chunk('foreign','other');
    chunk('thinking','test',{sessionUpdate:'agent_thought_chunk'});
    chunk('background','test',{_meta:{background:true}});
    chunk('回答','test',{messageId:'a'});
    chunk('完成','test',{messageId:mode==='mixed'?'b':'a'});
    send({id:3,result:{stopReason:'end_turn'}});
    chunk('late');
  }
  if(method==='session/cancel') send({id:3,result:{stopReason:'cancelled'}});
}
