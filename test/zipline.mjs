import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { randomBytes, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { bootApp } from './_harness.mjs';

const calls = [];
const link = 'https://files.example.org/u/report.pdf';
const mcp = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const { method, id, params } = JSON.parse(raw);
  if (method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
  if (method === 'tools/call') calls.push({ params, key: req.headers['x-qq-workspace'] });
  const result = method === 'initialize' ? { protocolVersion:'2025-06-18', capabilities:{tools:{}} }
    : method === 'tools/list' ? { tools:[{name:'zipline_upload',inputSchema:{type:'object'}}] }
    : { content:[{type:'text', text:JSON.stringify({url:link,bytes:300})}] };
  res.end(JSON.stringify({jsonrpc:'2.0', id, result}));
});
mcp.listen(0,'127.0.0.1');
await once(mcp,'listening');
const token = process.env.QQ_AGENT_MCP_SANDBOX = randomBytes(32).toString('hex');
const args = {path:'/work/report.pdf'};
const ctx = await bootApp({ script:[
  {toolCalls:[{name:'zipline__upload',args}]},
  {toolCalls:[{name:'send_message',args:{messages:[link]}}]},
  {content:'完成'}
] });
try {
  const { mcpTools } = await import('../src/kernel/mcp.js');
  const defs = ctx.app.orchestrator.toolDefs;
  const config = {kind:'sandbox',id:'box',url:'http://127.0.0.1:' + mcp.address().port,
    tools:['zipline_upload'], chats:['group:456'],tokenEnv:'QQ_AGENT_MCP_SANDBOX'};
  const save = servers => fs.writeFileSync(process.env.QQ_AGENT_MCP_FILE, JSON.stringify({servers}));
  save([config]);
  const key = 'group:456';
  assert.deepEqual(await mcpTools('private:777',null,defs),[]);
  assert.deepEqual(await mcpTools(key,null,[]),[]);
  const tools = await mcpTools(key,null,defs);
  assert.deepEqual(tools.map(t=>t.id),['zipline__upload']);
  assert.ok(tools[0].sandbox);
  assert.ok((await tools[0].execute({chatKey:key},{...args,url:link})).isError);
  assert.ok((await tools[0].execute({chatKey:'private:777'},args)).isError);
  ctx.pushGroupMsg(111,'甲','@覆盖Bot 请发报告文件',9001);
  await ctx.waitSessionDone('请发报告文件');
  assert.deepEqual(calls,[{params:{name:'zipline_upload',arguments:args},
    key:createHmac('sha256',token).update('box\n'+key).digest('hex')}]);
  assert.ok(ctx.llm.state.requests[1].messages.some(m=>m.role==='tool' && m.content.includes(link)));
  assert.equal(ctx.onebotHttp.state.sends.length,1);
  save([]);
  assert.ok((await tools[0].execute({chatKey:key},args)).isError);
  assert.equal(calls.length,1);
  console.log('通过：Zipline Skill 加载、会话授权、工具调用、返回链接及撤销');
} finally {
  await ctx.teardown();
  mcp.closeAllConnections();
  mcp.close();
}
