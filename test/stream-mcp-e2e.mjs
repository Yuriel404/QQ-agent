import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { bootApp, waitFor } from './_harness.mjs';

const mcp = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const { method, id } = JSON.parse(raw);
  if (method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
  const result = method === 'initialize' ? { protocolVersion:'2025-06-18', capabilities:{tools:{}} }
    : method === 'tools/list' ? { tools:[{name:'lookup',inputSchema:{type:'object'}}] }
    : { content:[{ type:'text',text:'模拟查询结果' }] };
  res.end(JSON.stringify({jsonrpc:'2.0', id, result}));
});
mcp.listen(0,'127.0.0.1');
await once(mcp,'listening');
let release;
const pending = new Promise(resolve => { release = resolve; });
const streamReply = async res => {
  const send = (args, finish_reason = null) => {
    const tool = { index:0, function:{ arguments:args } };
    if (!finish_reason) { tool.id = 'send_once'; tool.function.name = 'send_message'; }
    res.write('data: ' + JSON.stringify({ choices:[{delta:{tool_calls:[tool]}, finish_reason}] }) + '\n\n');
  };
  res.writeHead(200, {'content-type':'text/event-stream'});
  send('{"messages":["测试预览');
  await pending;
  send('成功"]}', 'tool_calls');
  res.end('data: [DONE]\n\n');
};
const ctx = await bootApp({config:{api:{stream:true}}, script:[
  { toolCalls:[{ name:'mcp_mock_lookup', args:{} }] },
  { streamReply },
  { content:'完成' }
]});
const controller = new AbortController();
try {
  fs.writeFileSync(process.env.QQ_AGENT_MCP_FILE, JSON.stringify({servers:[
    {id:'mock',url:'http://127.0.0.1:' + mcp.address().port, tools:['lookup'], chats:['group:456']}
  ]}));
  const events = await ctx.consoleFetch('/api/events', {signal:controller.signal});
  let data = '';
  const reader = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of events.body) data += decoder.decode(chunk, {stream:true});
  })().catch(() => {});
  ctx.pushGroupMsg(111, '甲', '@覆盖Bot 流式链路', 8001);
  await waitFor(() => data.includes('event: generation') && data.includes('测试预览'), 9000, '流式预览');
  assert.match(data, /event: session-update\ndata: \{"sessionId":/);
  assert.ok(ctx.llm.state.requests[0].tools.some(t => t.function.name === 'mcp_mock_lookup'));
  assert.ok(ctx.llm.state.requests[1].messages.some(m => m.role === 'tool' && m.content.includes('模拟查询结果')));
  assert.equal(ctx.llm.state.requests[1].stream, true);
  assert.equal(ctx.onebotHttp.state.sends.length, 0);
  release();
  const s = await ctx.waitSessionDone('流式链路');
  assert.equal(s.status,'done');
  assert.equal(ctx.onebotHttp.state.sends.length, 1);
  assert.equal(ctx.onebotHttp.state.sends[0].body.message[0].data.text, '测试预览成功');
  controller.abort();
  await reader;
  console.log('通过：群消息 → MCP → 预览 → 完整工具调用 → QQ 仅发送一次');
} finally {
  release();
  controller.abort();
  await ctx.teardown();
  mcp.close();
}
