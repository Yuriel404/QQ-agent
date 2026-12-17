import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { bootApp, waitFor } from './_harness.mjs';

const calls = [];
const mcp = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const { method, id } = JSON.parse(raw);
  if (method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
  if (method === 'tools/call') await new Promise(resolve => calls.push(resolve));
  const result = method === 'initialize' ? { protocolVersion:'2025-06-18', capabilities:{tools:{}} }
    : method === 'tools/list' ? { tools:[{name:'exec',inputSchema:{type:'object'}}] }
    : { content:[{type:'text', text:JSON.stringify({exitCode:0,output:'unique-output'})}] };
  res.end(JSON.stringify({jsonrpc:'2.0', id, result}));
});
mcp.listen(0,'127.0.0.1');
await once(mcp,'listening');
process.env.QQ_AGENT_MCP_SANDBOX = randomBytes(32).toString('hex');
const run = {toolCalls:[{name:'mcp_box_exec',args:{script:'echo test'}}]};
const send = messages => ({toolCalls:[{name:'send_message',args:{messages:[messages]}}]});
const done = {content:'完成'};
const gate = (message = {role:"assistant",content:"完成"}) => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return {
    release: resolve,
    async streamReply(res) {
      await promise;
      res.writeHead(200, {'content-type':'application/json'});
      res.end(JSON.stringify({ choices:[{ message, finish_reason:message.tool_calls ? 'tool_calls' : 'stop' }] }));
    }
  };
};
const foreground = gate(), overlap = gate();
const pause = gate({role:'assistant',content:null,tool_calls:[
  { id:'paused',type:'function',function:{name:'mcp_box_exec',arguments:'{"script":"echo test"}'} }
]});
const ctx = await bootApp({config:{maxConcurrentRuns:1}, script:[
  run, send('新问题回复'), done, send('计算回复'), {toolCalls:[{name:'finish',args:{summary:'话题结束'}}]},
  run, foreground, run, run, overlap, done, pause, run
]});
const o = ctx.app.orchestrator;
const key = 'group:456';
const push = (text, id) => ctx.pushGroupMsg(111,'甲','@覆盖Bot ' + text, id);
try {
  fs.writeFileSync(process.env.QQ_AGENT_MCP_FILE, JSON.stringify({servers:[
    {kind:'sandbox',id:'box',url:'http://127.0.0.1:' + mcp.address().port,
      tools:['exec'], chats:'allowed',tokenEnv:'QQ_AGENT_MCP_SANDBOX'}
  ]}));
  push('异步计算',8001);
  await waitFor(() => calls.length === 1,9000,'沙盒开始');
  assert.equal(o.runningChats.size,0);
  const original = o.sandboxRuns.get(key);
  push('新问题',8002);
  const next = await ctx.waitSessionDone('新问题');
  assert.notEqual(next.id,original);
  assert.match(next.userPrompt,/沙盒后台执行中.*mcp_box_exec/);
  assert.doesNotMatch(next.userPrompt,/unique-output/);
  assert.equal(ctx.onebotHttp.state.sends.length,1);
  o.activeTopics.set(key,{topic:'新会话的话题',until:Date.now()+60000});
  calls[0]();
  const first = await ctx.waitSessionDone('异步计算');
  assert.equal(first.id,original);
  assert.ok(ctx.llm.state.requests[3].messages.some(m => m.role === 'user' &&
    m.content.includes('后台等待期间') && m.content.includes('@覆盖Bot 新问题') && m.content.includes('新问题回复')));
  const archive = await (await ctx.consoleFetch('/api/chats/group_456/messages?timeline=1')).json();
  assert.ok(archive.events.some(e => e.sessionId === original && e.text.includes('unique-output')));
  assert.equal(archive.messages.filter(m => m.self).length,2);
  assert.equal(archive.events.some(e => e.text.includes('echo test')),false);
  assert.equal(o.activeTopics.get(key)?.topic,'新会话的话题');
  o.activeTopics.delete(key);
  assert.equal(first.status,'done');
  assert.ok(ctx.llm.state.requests[3].messages.some(m => m.role === 'tool' && m.content.includes('unique-output')));
  assert.deepEqual(ctx.onebotHttp.state.sends.map(s=>s.body.message[0].data.text),['新问题回复','计算回复']);

  push('取消计算',8003);
  await waitFor(() => calls.length === 2,9000,'第二次沙盒开始');
  assert.match(ctx.llm.state.requests[5].messages[1].content,/unique-output/);
  assert.doesNotMatch(ctx.llm.state.requests[5].messages[1].content,/沙盒后台执行中/);
  push('前台任务',8004);
  await waitFor(() => ctx.llm.state.requests.length === 7,9000,'前台响应中');
  const fg = o.activeRuns.get(key);
  assert.ok(fg);
  assert.ok(o.abortSession(o.sandboxRuns.get(key)).ok);
  assert.equal((await ctx.waitSessionDone('取消计算')).status,'aborted');
  assert.equal(o.activeRuns.get(key),fg);
  calls[1]();
  foreground.release();
  assert.equal((await ctx.waitSessionDone('前台任务')).status,'noreply');

  push('后台等待',8005);
  await waitFor(() => calls.length === 3,9000,'第三次沙盒开始');
  push('重复执行',8006);
  await waitFor(() => ctx.llm.state.requests.length === 10,9000,'第二个沙盒请求已拒绝');
  assert.ok(ctx.llm.state.requests[9].messages.some(m => m.role === 'tool' && m.content.includes('本次未执行')));
  assert.equal(calls.length,3);
  calls[2]();
  await waitFor(() => ctx.app.sessions.current.get(o.sandboxRuns.get(key))?.activity.includes('等待继续'),
    4000,'前台占用时后台等待');
  assert.equal(ctx.llm.state.requests.length,10);
  overlap.release();
  assert.equal((await ctx.waitSessionDone('重复执行')).status,'noreply');
  assert.equal((await ctx.waitSessionDone('后台等待')).status,'noreply');

  push('暂停前请求',8007);
  await waitFor(() => ctx.llm.state.requests.length === 12,9000,'等待模型决定使用沙盒');
  o.setPaused(true);
  pause.release();
  assert.equal((await ctx.waitSessionDone('暂停前请求')).status,'aborted');
  assert.equal(calls.length,3);
  o.setPaused(false);

  push('撤销授权',8008);
  await waitFor(() => calls.length === 4,9000,'撤销前沙盒开始');
  fs.writeFileSync(process.env.QQ_AGENT_MCP_FILE, '{"servers":[]}');
  calls[3]();
  assert.equal((await ctx.waitSessionDone('撤销授权')).status,'aborted');
  assert.equal(ctx.llm.state.requests.length,13);
  assert.equal(o.sandboxRuns.size,0);
  assert.equal(o.runningChats.size,0);
  console.log('通过：单名额沙盒后台执行、同群新消息、原会话续接、中止隔离和授权撤销');
} finally {
  pause.release();
  foreground.release();
  overlap.release();
  for (const release of calls) release();
  await ctx.teardown();
  mcp.closeAllConnections();
  mcp.close();
}
