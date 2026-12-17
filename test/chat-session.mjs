import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { bootApp } from './_harness.mjs';

const ctx = await bootApp({script:[
  {toolCalls:[{name:'set_reminder',args:{delayMinutes:20,text:'浇水计划'}}]},
  {content:'草稿不发送'},
  {content:'结束'},
  {content:'结束'}
]});
try {
  const {ChatSession} = await import('../src/kernel/chat-session.js');
  const {getConfig} = await import('../src/config.js');
  const {store} = ctx.app;
  const key = 'group:456';
  for (const [i,query] of ['设定任务','第二次询问','第三次询问'].entries()) {
    ctx.pushGroupMsg(111,'甲','@覆盖Bot '+query,9001+i);
    await ctx.waitSessionDone(query);
  }
  const [,,second,third] = ctx.llm.state.requests;
  const prefix = second.messages.slice(0,-1);
  assert.deepEqual(third.messages.slice(0,prefix.length),prefix);
  assert.deepEqual(third.tools,second.tools);
  assert.match(JSON.stringify(prefix),/浇水计划/);
  assert.doesNotMatch(JSON.stringify(prefix),/草稿不发送/);
  assert.equal(JSON.stringify(second.messages).split('设定任务').length,2);
  const tool = prefix.findIndex(m=>m.role==='tool');
  assert.ok(tool>0);
  assert.equal(prefix[tool].tool_call_id,prefix[tool-1].tool_calls[0].id);

  const session = (chatKey,id='probe',trigger=[]) => new ChatSession({chatKey,id,trigger},m=>m.text);
  const tools = [{id:'set_reminder'},{id:'mcp_box_exec',sandbox:true,authorized:()=>true}];
  const history = k=>JSON.stringify(session(k).context(tools).messages);
  const freshProcess = k=>execFileSync(process.execPath,['--input-type=module','-e',
    "import {ChatSession} from './src/kernel/chat-session.js';const s=new ChatSession({id:'probe',chatKey:'"+k+"'},m=>m.text);console.log(JSON.stringify(s.context("+JSON.stringify(tools)+".map(t=>({...t,authorized:()=>true}))).messages))"
  ],{encoding:'utf8',env:{...process.env,QQ_AGENT_DATA_DIR:ctx.dataDir}});
  assert.match(freshProcess(key),/浇水计划/);
  assert.equal(history('private:456'),'[]');
  getConfig().globalBlocklist=['111'];
  assert.equal(history(key),'[]');
  getConfig().globalBlocklist=[];
  assert.ok(store.markRecalled(key,9001));
  assert.doesNotMatch(history(key),/浇水计划/);

  const k='group:457';
  const row=store.appendIncoming(k,{mid:12345,senderId:'222',text:'异步测试',ts:Date.now()});
  const a=session(k,'run-a',[row]);
  a.begin();
  const task=a.submit('mcp_box_exec','计算中');
  assert.match(freshProcess(k),/任务结果未知/);
  const b=session(k,'run-b');
  b.begin();
  b.result({name:'set_reminder',result:'期间操作'},'记录');
  a.result({name:'mcp_box_exec',args:{script:'机密脚本'},result:'最后结果'},'完成',task,true);
  assert.match(history(k),/期间操作.*最后结果/);
  assert.doesNotMatch(history(k),/机密脚本/);
  assert.doesNotMatch(JSON.stringify(session(k).context([{id:'mcp_box_exec',sandbox:true,authorized:()=>false}])),/最后结果/);
  store.removeByLocalIds(k,[row.id]);
  assert.doesNotMatch(history(k),/最后结果/);
  getConfig().store.conversationChars=4096;
  for(let i=0;i<20;i++) b.result({name:'set_reminder',result:'内容'+i+'长'.repeat(900)},'摘要'+i);
  const {messages,compacted}=session(k).context(tools);
  assert.ok(compacted>0 && compacted<=16);
  assert.match(messages.at(-1).content,/内容19/);
  for(const [i,m] of messages.entries()) {
    if(m.role==='tool') assert.equal(messages[i-1].tool_calls[0].id,m.tool_call_id);
    if(m.tool_calls) assert.equal(messages[i+1].tool_call_id,m.tool_calls[0].id);
  }
  b.result({name:'web_fetch',result:'巨'.repeat(10000)},'网页摘要');
  assert.match(history(k),/内容19/);
  store.clearChat(k);
  b.result({name:'set_reminder',result:'延迟写回'},'已删除');
  assert.equal(history(k),'[]');
  console.log('通过：持久会话、跨进程恢复、缓存前缀、异步交错、权限、压缩和清空');
} finally { await ctx.teardown(); }
