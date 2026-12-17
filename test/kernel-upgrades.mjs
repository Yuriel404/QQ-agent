import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-upgrades-'));
process.env.QQ_AGENT_DATA_DIR = dir;
process.env.QQ_AGENT_MCP_FILE = path.join(dir, 'mcp.json');
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { chatCompletion } = await import('../src/llm.js');
const { readCompletion } = await import('../src/kernel/llm-stream.js');
const { mcpTools, serversFrom } = await import('../src/kernel/mcp.js');
const { OneBotClient } = await import('../src/onebot.js');
const { layoutRecords } = await import('../src/prompt.js');
const { executeTool } = await import('../src/tools.js');

async function fixture(t, handle) {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    handle(req, res, raw ? JSON.parse(raw) : null);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

const event = data => 'data: ' + JSON.stringify(data) + '\r\n\r\n';
const frame = (delta, finish_reason = null) => event({ choices: [{ index: 0, delta, finish_reason }] });
test('流式解析跨 UTF-8 边界、并行工具拼接、用量、截断保护', async () => {
  const start = frame({ content: '你好', tool_calls: [
    { index: 1, id: 'b', function: { name: 'finish', arguments: '{}' } },
    { index: 0, id: 'a', function: { name: 'send_', arguments: '{"messages":' } }
  ]});
  const end = frame({ tool_calls: [{ index: 0, function: { name: 'message', arguments: '["你好"]}' } }] }, 'tool_calls');
  const delta = [];
  const bytes = Buffer.from(start + end + event({ choices: [], usage: { total_tokens: 19 } }) + 'data: [DONE]\n\n');
  const result = await readCompletion(Array.from(bytes, n => Buffer.from([n])), x => delta.push(x));
  assert.equal(delta[0].text, '你好');
  assert.equal(result.usage.total_tokens, 19);
  assert.deepEqual(result.choices[0].message.tool_calls.map(t => t.function.name), ['send_message','finish']);
  await assert.rejects(readCompletion([Buffer.from(start)], () => {}), /中断/);
  await assert.rejects(readCompletion([Buffer.from(start + frame({}, 'tool_calls'))], () => {}), /不完整/);
});

test('网关拒绝用量扩展时保留 SSE，明确拒绝流式才回退到 JSON', async t => {
  const calls = [];
  const baseUrl = await fixture(t, (_, res, body) => {
    calls.push(body);
    if (body.stream_options) { res.writeHead(400); res.end('unsupported stream_options'); }
    else if (body.stream && calls.length === 2) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frame({content: '第一轮'}, 'stop'));
    } else if (body.stream) { res.writeHead(422); res.end('stream unsupported'); }
    else res.end(JSON.stringify({ choices: [{ message: { content: '第二轮' } }] }));
  });
  const args = { messages: [{role:'user',content:'hi'}], overrides: { model:'mock',baseUrl }, onDelta() {} };
  assert.equal((await chatCompletion(args)).message.content, '第一轮');
  assert.equal((await chatCompletion(args)).message.content, '第二轮');
  assert.deepEqual(calls.map(c => c.stream), [true,true,true,true,false]);
});

test('沙盒超时支持环境变量和服务覆盖，普通 MCP 上限不变', () => {
  const previous = process.env.QQ_AGENT_SANDBOX_TIMEOUT_MS;
  const box = { id:'box', kind:'sandbox', url:'https://example.com/mcp',
    tokenEnv:'QQ_AGENT_MCP_SANDBOX', tools:['exec'], chats:'allowed' };
  const parse = (opts = {}) => serversFrom({servers:[{...box,...opts}]})[0].timeout;
  try {
    delete process.env.QQ_AGENT_SANDBOX_TIMEOUT_MS;
    assert.equal(parse(),630000);
    process.env.QQ_AGENT_SANDBOX_TIMEOUT_MS = '720000';
    assert.equal(parse(),720000);
    assert.equal(parse({timeoutMs:45000}),45000);
    assert.equal(parse({kind:undefined,chats:['group:12'],timeoutMs:720000}),30000);
    for (const timeoutMs of [0, 999, 2147483648, 'invalid']) assert.throws(() => parse({timeoutMs}));
  } finally {
    if (previous === undefined) delete process.env.QQ_AGENT_SANDBOX_TIMEOUT_MS;
    else process.env.QQ_AGENT_SANDBOX_TIMEOUT_MS = previous;
  }
});

test('MCP 会话隔离、目录过滤、SSE 响应、关闭会话和撤权', async t => {
  let closed = 0, calls = 0;
  const url = await fixture(t, (req,res,body) => {
    if (req.method === 'DELETE') { closed++; res.writeHead(204); return res.end(); }
    if (body.method === 'initialize') res.setHeader('Mcp-Session-Id', 'test-session');
    else assert.equal(req.headers['mcp-session-id'], 'test-session');
    const reply = result => res.end(JSON.stringify({ jsonrpc:'2.0', id:body.id, result }));
    if (body.method === 'initialize') return reply({protocolVersion:'2025-06-18',capabilities:{tools:{}}});
    if (body.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
    if (body.method === 'tools/list') return reply({tools:['query','other'].map(name => ({name,inputSchema:{type:'object'}}))});
    assert.equal(body.method, 'tools/call');
    assert.equal(body.params.arguments.q, 'hello');
    calls++;
    res.setHeader('Content-Type','text/event-stream');
    res.end(event({jsonrpc:'2.0',id:body.id,result:{content:[{type:'text',text:'命中'}]}}));
  });
  const save = servers => fs.writeFileSync(process.env.QQ_AGENT_MCP_FILE, JSON.stringify({servers}));
  const server = { id:'notes', url, chats:['group:12'], tools:['query'] };
  assert.throws(() => serversFrom({ servers: [{ ...server, chats:['*'] }] }));
  const { updateConfig } = await import('../src/config.js');
  updateConfig({ allow: { groups: ['12'], private: ['12'] } });
  save([server]);
  assert.deepEqual(await mcpTools('private:12'), []);
  const defs = await mcpTools('group:12');
  assert.deepEqual(defs.map(d=>d.id), ['mcp_notes_query']);
  const run = () => executeTool(defs, {chatKey:'group:12'}, 'mcp_notes_query', '{"q":"hello"}');
  assert.match((await run()).content, /命中/);
  assert.equal(closed, 2);
  updateConfig({ deny: { groups: ['12'] } });
  assert.equal((await run()).isError, true);
  updateConfig({ deny: { groups: [] } });
  save([]);
  assert.equal((await run()).isError, true);
  assert.equal(calls, 1);
  save([{ ...server, tokenEnv:'QQ_AGENT_MCP_TEST_MISSING' }]);
  assert.deepEqual(await mcpTools('group:12'), []);
});

test('发送失败区分 HTTP、业务拒绝和缺失回执，不回显远端正文', async t => {
  const cases = [[403, {},'authorization'], [200,{status:'failed',retcode:400},'rejected'], [200,{retcode:0},'invalid']];
  let i = 0;
  const httpUrl = await fixture(t, (_, res) => {
    const [status, body] = cases[i++];
    res.writeHead(status);
    res.end(JSON.stringify({ ...body, wording:'sensitive-example' }));
  });
  const bot = new OneBotClient({httpUrl});
  for (const [,,category] of cases) {
    await assert.rejects(bot.sendSegments('group', 123, []), e =>
      e.diagnostic.category === category && !e.message.includes('sensitive-example'));
  }
  assert.equal(i, 3);
});

test('记忆重排仍保持前缀，修改、删除立即失效，重复项按次数匹配', () => {
  const rows = ['甲','乙\n第二行','甲'];
  const {anchor} = layoutRecords(rows);
  const next = layoutRecords(['乙\n第二行','丙','甲','甲'], anchor);
  assert.deepEqual(next.head, rows);
  assert.deepEqual(next.tail, ['丙']);
  assert.deepEqual(layoutRecords(['甲','乙\n第二行'], anchor).head, ['甲','乙\n第二行']);
  assert.deepEqual(layoutRecords(['甲','改','甲'], anchor).head, ['甲','改','甲']);
});

test('表情集合不变时按固定顺序展示，不受使用次数影响', async () => {
  const { buildStickerContext } = await import('../src/stickers.js');
  const entries = [{id:'a', desc:'你好', useCount:1}, {id:'b', desc:'早安', useCount:2}];
  const show = () => buildStickerContext(entries, 2, { stableOrder:true });
  const before = show();
  assert.match(before, /早安/);
  entries[0].useCount = 10;
  assert.equal(show(), before);
});

test('分段发送的部分失败回执包含序号，不提示重发已送达的消息', async () => {
  const { buildToolDefs } = await import('../src/tools.js');
  const ctx = { chatKey:'group:12', session:{sent:[]}, emit(){}, sender:{
    async sendTextBatch() {
      return { sent:[{text:'成功',messageId:1}], failed:[{index:1,error:'响应超时，送达状态未知，请勿重复发送'}] };
    }
  }};
  const result = await executeTool(buildToolDefs(), ctx, 'send_message', {messages:['成功','待确认']});
  assert.equal(result.partialFailure, true);
  assert.equal(ctx.session.sent.length,1);
  assert.match(result.content, /第2条.*送达状态未知/);
});
