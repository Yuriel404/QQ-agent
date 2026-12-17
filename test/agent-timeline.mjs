import assert from 'node:assert/strict';
import { bootApp } from './_harness.mjs';

const ctx = await bootApp({script:[
  {toolCalls:[{name:'set_reminder',args:{delayMinutes:20,text:'给盆栽浇水'}}]},
  {content:'未发送的草稿'},
  {toolCalls:[{name:'get_recent_messages',args:{latest:true}}]},
  {content:'结束'}
]});
const key = 'group:456';
const { sessions, store } = ctx.app;
try {
  const {SessionRegistry} = await import('../src/sessions.js');
  const { action, outcome, promptEvents } = await import('../src/agent-timeline.js');
  ctx.pushGroupMsg(111,'甲','@覆盖Bot 创建提醒',8801);
  const first = await ctx.waitSessionDone('创建提醒');
  assert.equal(first.status,'noreply');
  ctx.pushGroupMsg(222,'乙','@覆盖Bot 查之前做的事情',8802);
  const second = await ctx.waitSessionDone('查之前做的事情');
  assert.match(second.userPrompt,/set_reminder.*给盆栽浇水.*已设置/);
  assert.doesNotMatch(second.userPrompt,/未发送的草稿/);
  const result = JSON.parse(second.messages.find(m=>m.toolCall)?.toolCall.result);
  assert.ok(result.messages.some(m=>m.agentEvent && !m.messageId && m.text.includes('给盆栽浇水')));
  assert.equal(result.count,2);
  assert.equal(store.unreadCount(key),0);
  assert.equal(store.recent(key).length,2);
  assert.equal(store.timeline('private:456',sessions).length,0);
  assert.ok(!store.timeline(key,sessions,{blocked:new Set(['111'])}).some(e=>e.sessionId===first.id));
  sessions.flushIndexCache();
  const reloaded = new SessionRegistry();
  assert.ok(store.timeline(key,reloaded).some(e=>e.text.includes('给盆栽浇水')));
  assert.ok(store.markRecalled(key,8801));
  assert.ok(!store.timeline(key,sessions).some(e=>e.sessionId===first.id));
  assert.equal(store.removeByLocalIds(key,[store.recent(key).at(-1).id]),1);
  assert.equal(store.timeline(key,sessions).length,0);

  const legacy = sessions.create({chatKey:key,trigger:[]});
  legacy.messages.push({toolCall:{name:'web_search',args:{query:'旧查询'},result:'{"results":[]}' }});
  sessions.finish(legacy.id,'noreply');
  assert.match(store.timeline(key,sessions)[0].text,/旧记录.*旧查询/);
  sessions.remove(legacy.id);
  assert.equal(store.timeline(key,sessions).length,0);
  const active = sessions.create({chatKey:key,trigger:[]});
  active.events = [{kind:'background',ts:Date.now(),text:'运行中'}];
  sessions.finish(active.id,'aborted');
  assert.ok(!promptEvents(store.timeline(key,sessions)).some(e=>e.kind==='background'));
  store.clearChat(key);
  assert.equal(store.timeline(key,sessions).length,0);
  assert.equal(action('mcp_box_exec',{script:'python3 job.py --secret abc'},true),'mcp_box_exec · job.py');
  assert.doesNotMatch(outcome('mcp_box_exec','output\n{"exitCode":0,"output":"token=PRIVATE_VALUE"}',{},true),/PRIVATE_VALUE/);
  assert.equal(outcome('send_message','', {partialFailure:true}),'部分失败');
  console.log('通过：静默操作、查历史、重启、隔离、撤回、删除、清空、旧记录和摘要脱敏');
} finally {
  await ctx.teardown();
}
