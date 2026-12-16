import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { test, after } from 'node:test';
import { WebSocketServer } from 'ws';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-kernel-'));
process.env.QQ_AGENT_DATA_DIR = dir;
process.env.QQ_AGENT_HOST = '127.0.0.1';
delete process.env.QQ_AGENT_CONSOLE_TOKEN;
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const { createTransport, readForward, LuckyLilliaClient } = await import('../src/transports/onebot.js');
const { createApplication } = await import('../src/kernel/composition.js');
const { createIngest } = await import('../src/transports/ingest.js');
const { updateConfig } = await import('../src/config.js');
const { ChatStore } = await import('../src/store.js');
const { buildToolDefs } = await import('../src/tools.js');
const { skillManager } = await import('../src/skills/manager.js');
const { setPriceFeedTestUrl } = await import('../src/price-feed.js');
setPriceFeedTestUrl('http://127.0.0.1:1');
updateConfig({ allow: { groups: [456] }, extensions: { hotReload: false } });

test('LLBot 正向 WS 收事件、HTTP 分开鉴权，令牌不进入请求路径', { timeout: 6000 }, async t => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push([req.url, req.headers.authorization, JSON.parse(raw)]);
    res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 123, message_id: -321 } }));
  });
  const ws = new WebSocketServer({ server });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = '127.0.0.1:' + server.address().port;
  let resolve;
  const event = new Promise(done => { resolve = done; });
  const bot = createTransport({ cfg: { snowluma: {
    wsUrl: 'ws://' + addr, httpUrl: 'http://' + addr, accessToken: 'ws-test', httpAccessToken: 'http-test'
  } }, onEvent: resolve });
  t.after(() => {
    bot.close();
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    server.close();
  });
  const connected = once(ws, 'connection');
  await bot.connect();
  const [socket, req] = await connected;
  assert.equal(req.url, '/');
  assert.equal(req.headers.authorization, 'Bearer ws-test');
  socket.send(JSON.stringify({ post_type: 'message', message_id: -123 }));
  assert.equal((await event).message_id, -123);
  await bot.sendText('group', 456, '测试', { replyToMessageId: -123, atUserId: 222 });
  await bot.sendPoke('private', 222);
  await bot.sendPoke('group', 456, 333);
  assert.ok(requests.every(([, auth]) => auth === 'Bearer http-test'));
  assert.deepEqual(requests.find(([url]) => url === '/send_group_msg')[2], {
    group_id: 456, message: [
      { type: 'reply', data: { id: '-123' } },
      { type: 'at', data: { qq: '222' } },
      { type: 'text', data: { text: '测试' } }
    ]
  });
  assert.deepEqual(requests.slice(-2).map(([url, , params]) => [url, params]),
    [['/friend_poke', { user_id: 222 }], ['/group_poke', { group_id: 456, user_id: 333 }]]);
  const closed = once(bot.socket, 'close');
  socket.close(1008);
  await closed;
  assert.match(bot.lastConnectError, /1008/);
});

test('转发资源与外层负数 ID 分离，失败后从分页存档重试，旧记录经 get_msg 补齐', async () => {
  const onebot = new LuckyLilliaClient({});
  const calls = [];
  const mid = -2016520624;
  const message = [{ type: 'forward', data: { id: 'resource-abc' } }];
  onebot.call = async (action, params) => {
    calls.push([action, params]);
    if (calls.length === 1) throw new Error('暂时失败');
    if (action === 'get_msg') return { message_type: 'group', group_id: 456, message };
    return { messages: [{ sender: { nickname: '甲' }, content: [{ type: 'text', data: { text: '原文' } }] }] };
  };
  const store = new ChatStore(0);
  const chatKey = 'group:456';
  const ingest = createIngest({ store, onebot, log() {}, emit() {}, orchestrator: { onIncoming() {} } });
  const event = { post_type: 'message', message_type: 'group', group_id: 456, user_id: 333,
    self_id: 123, message_id: mid, message };
  await ingest({ ...event, user_id: 123 });
  await ingest({ ...event, post_type: 'message_sent' });
  assert.equal(calls.length, 0);
  await ingest(event);
  assert.equal(store.findByMid(chatKey, mid).forwardId, 'resource-abc');
  const tool = buildToolDefs().find(t => t.id === 'read_forward');
  const result = await tool.execute({ store: new ChatStore(0), onebot, chatKey }, { messageId: mid });
  assert.match(result.content, /原文/);
  assert.deepEqual(calls, Array(2).fill(['get_forward_msg', { message_id: 'resource-abc' }]));
  await readForward(onebot, mid, { chatKey });
  assert.deepEqual(calls.slice(-2), [['get_msg', { message_id: mid }], ['get_forward_msg', { message_id: 'resource-abc' }]]);
  await assert.rejects(readForward(onebot, mid, { chatKey: 'group:999' }), /当前会话/);
});

test('LLBot 收藏表情签名轮换保留原编号，图片可通过 get_image 换取新链接', async () => {
  const bot = new LuckyLilliaClient({});
  bot.call = async (action, params) => {
    if (action === 'get_image') {
      assert.deepEqual(params, { file: '123' });
      return { url: 'https://img.invalid/new' };
    }
    assert.equal(action, 'fetch_custom_face');
    return ['https://img.invalid/face?rkey=new&fileid=one', 'https://img.invalid/face?fileid=two'];
  };
  const faces = await bot.listFaces([{ source: 'qq', id: 'old', url: 'https://img.invalid/face?fileid=one&rkey=old' }]);
  assert.equal(faces.length, 2);
  assert.equal(faces[0].id, 'old');
  assert.notEqual(faces[1].id, 'old');
  assert.equal(await bot.getImageUrl(123), 'https://img.invalid/new');
  assert.equal(bot.supportsFaceWrite, false);
});

test('组件覆盖与启动失败清理，重复启停不会重复连接，退出卸载扩展', async () => {
  const log = () => {};
  assert.throws(() => createApplication({ log, components: { unknown() {} } }), /无效组件/);
  let starts = 0, stops = 0;
  const components = { transport: () => ({
    onStatus() {}, async connect() { if (++starts === 1) throw new Error('模拟连接失败'); },
    close() { stops++; }
  }) };
  const failed = createApplication({ components, log });
  await assert.rejects(failed.start(), /模拟连接失败/);
  assert.equal(failed.server.listening, false);
  assert.equal(stops, 1);
  const app = createApplication({ components, log });
  try {
    const ports = await Promise.all([app.start(), app.start()]);
    assert.equal(ports[0], ports[1]);
    assert.equal(starts, 2);
    assert.ok(skillManager.list().some(s => s.id === 'cross-chat-memory'));
  } finally {
    await Promise.all([app.stop(), app.stop()]);
  }
  assert.equal(stops, 2);
  assert.equal(skillManager.list().length, 0);
  await assert.rejects(app.start(), /已停止/);
});
