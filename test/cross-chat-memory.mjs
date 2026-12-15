import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cross-memory-'));
process.env.QQ_AGENT_DATA_DIR = path.join(dir, 'data');
const { DEFAULT_CONFIG, setRuntimeConfig, getConfig } = await import('../src/config.js');
const { MemoryStore } = await import('../src/memory.js');
const { loadPlugins } = await import('../src/plugin-loader.js');
const { skillManager } = await import('../src/skills/manager.js');
const { buildToolDefs, executeTool } = await import('../src/tools.js');
const { getToolAvailability } = await import('../src/tool-registry.js');
const toolId = 'cross-chat-memory__read';
const skills = path.join(dir, 'skills');
const memoryDir = path.join(process.env.QQ_AGENT_DATA_DIR, 'memory');
let defs;
let memory;

before(async () => {
  fs.mkdirSync(skills);
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  fs.cpSync(fileURLToPath(new URL('../skills/cross-chat-memory/', import.meta.url)), path.join(skills, 'cross-chat-memory'), { recursive: true });
  const loaded = await loadPlugins({ roots: { skills, plugins: path.join(dir, 'plugins') }, log() {} });
  assert.deepEqual(loaded.failed, []);
  skillManager.activate('cross-chat-memory');
  defs = buildToolDefs();
});
beforeEach(() => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.allow = { groups: ['100', '200', '201', '400'], private: ['300', '301', '50'] };
  cfg.deny = { groups: ['201'], private: [] };
  cfg.globalBlocklist = ['50'];
  cfg.blocklist = { 100: ['51'], 200: ['52'] };
  cfg.tools.crossChatSend = false;
  setRuntimeConfig(cfg);
  fs.rmSync(memoryDir, { recursive: true, force: true });
  fs.mkdirSync(memoryDir, { recursive: true });
  memory = new MemoryStore();
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function call(current, name, args) {
  return executeTool(defs, { chatKey: current, memory }, name, JSON.stringify(args));
}
async function read(current, source, args = {}) {
  const result = await call(current, toolId, { chatKey: source, ...args });
  assert.ok(!result.isError, result.content);
  return JSON.parse(result.content);
}
function member(chat, id, count = 1) {
  const folder = path.join(memoryDir, chat.replace(':', '_'));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, id + '.json'), JSON.stringify({
    userId: id, name: '成员' + id,
    impressions: Array.from({ length: count }, (_, i) => ({ content: '印象' + i, createdAt: i + 1 }))
  }));
}

test('get_chats 可翻页发现有记忆的会话，关闭读取权限后仅返回当前聊天', async () => {
  member('group:100', '301');
  member('group:200', '301');
  member('group:201', '301'); // 被禁止的来源不占用页数，也不暴露 ID。
  const list = async (args = {}) => JSON.parse((await call('private:300', 'get_chats', args)).content);
  const first = await list({ limit: 2 });
  assert.equal(first.chats[0].chatKey, 'private:300');
  assert.equal(first.chats.length, 2);
  const next = await list({ limit: 2, offset: first.nextOffset });
  assert.deepEqual([...first.chats, ...next.chats].map(c => c.chatKey).sort(), ['group:100', 'group:200', 'private:300']);
  assert.equal(next.nextOffset, null);
  const cfg = getConfig();
  cfg.skills['cross-chat-memory'] = { enabled: false };
  assert.deepEqual((await list()).chats.map(c => c.chatKey), ['private:300']);
  assert.ok((await call('private:300', toolId, { chatKey: 'group:100' })).isError);
  cfg.skills['cross-chat-memory'].enabled = true;
  cfg.tools.categories.memory = false;
  assert.deepEqual((await list()).chats.map(c => c.chatKey), ['private:300']);
  cfg.tools.categories.memory = true;
  cfg.tools.overrides[toolId] = false;
  assert.deepEqual((await list()).chats.map(c => c.chatKey), ['private:300']);
});

test('真实加载工具：群聊与私聊可互查、分享和同步成员印象', async () => {
  const tool = defs.find((d) => d.id === toolId);
  assert.ok(tool.listsMemoryChats);
  assert.equal(getToolAvailability(tool.id, { skills: skillManager, toolsCfg: getConfig().tools }).enabled, true);
  member('group:100', '301', 3);
  const source = await read('private:300', 'group:100', { userId: '301', limit: 2 });
  assert.equal(source.sourceChatKey, 'group:100');
  assert.equal(source.total, 3);
  assert.deepEqual(source.memberImpression.map((m) => m.content), ['印象2', '印象1']);
  const rest = await read('private:300', 'group:100', { userId: 301, offset: source.nextOffset, limit: 2 });
  assert.deepEqual(rest.memberImpression.map((m) => m.content), ['印象0']);
  assert.equal(rest.nextOffset, null);
  assert.equal(memory.cache.has('group:100'), false);
  assert.equal(fs.existsSync(path.join(memoryDir, 'private_300')), false);
  const { userId, target, content } = source.memberImpression[0];
  assert.ok(!(await call('private:300', 'memory_append', { category: 'memberImpression', userId, target, content })).isError);
  const copied = await read('group:200', 'private:300');
  assert.equal(copied.memberImpression[0].content, '印象2');
  assert.equal(copied.memberImpression[0].userId, '301');
});

test('重查来源和当前会话权限，拒绝目录穿越与不合法筛选参数', async () => {
  for (const [current, source] of [
    ['group:100', 'group:201'], ['group:201', 'private:300'], ['group:100', 'private:50'],
    ['private:50', 'group:100'], ['group:100', 'private:302'], ['group:100', 'group:100/../../data']
  ]) {
    assert.equal((await call(current, toolId, { chatKey: source })).isError, true);
  }
  for (const args of [{ userId: '../301' }, { userId: ['301'] }, { offset: -1 }, { limit: 1000 }]) {
    assert.equal((await call('group:100', toolId, { chatKey: 'private:301', ...args })).isError, true);
  }
  assert.deepEqual(fs.readdirSync(memoryDir), []);
  assert.equal(memory.cache.size, 0);
  member('private:301', '301');
  assert.equal((await read('group:100', 'private:301')).total, 1);
  getConfig().deny.private.push('301');
  assert.equal((await call('group:100', toolId, { chatKey: 'private:301' })).isError, true);
});

test('跨群读取不暴露任一群已屏蔽及全局屏蔽的成员条目或条数', async () => {
  for (const id of ['50', '51', '52', '53']) member('group:100', id);
  const page = await read('group:200', 'group:100');
  assert.equal(page.total, 1);
  assert.deepEqual(page.memberImpression.map((m) => m.userId), ['53']);
  assert.equal((await read('group:200', 'group:100', { userId: '52' })).total, 0);
});

test('可从旧版单文件读取记忆，保留未绑定 QQ 号的成员和原始记录时间', async () => {
  fs.writeFileSync(path.join(memoryDir, 'group_400.json'), JSON.stringify({
    memberImpression: [{ target: '旧名字', content: '引用的原文', createdAt: 1234 }]
  }));
  const readOnce = await read('private:300', 'group:400');
  assert.deepEqual(readOnce.memberImpression, [{ userId: '', target: '旧名字', content: '引用的原文', createdAt: 1234 }]);
  assert.equal((await read('private:300', 'group:400')).total, 1);
});
