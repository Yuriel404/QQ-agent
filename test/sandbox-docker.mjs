// Opt-in integration test. Requires Python >= 3.10 and a pre-pulled Docker image.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-test-sandbox-'));
const token = randomBytes(32).toString('hex');
process.env.QQ_AGENT_DATA_DIR = tmp;
process.env.QQ_AGENT_MCP_FILE = path.join(tmp, 'mcp.json');
process.env.QQ_AGENT_MCP_SANDBOX = token;
const python = process.platform === 'win32' ? 'python' : 'python3';
const tls = Boolean(process.env.SANDBOX_CERT);
if (tls) fs.copyFileSync(process.env.SANDBOX_CERT, path.join(tmp, 'sandbox.pem'));
const proc = spawn(python, ['-B','sandbox/server.py'], {
  env: { ...process.env, SANDBOX_PORT:'0', PYTHONUTF8:'1' }, stdio:['ignore','pipe','inherit']
});
const exit = once(proc, 'exit');
const lines = createInterface({ input:proc.stdout });
let work = [];
try {
  const line = await Promise.race([once(lines,'line').then(([s])=>s),exit.then(()=>{throw Error('沙盒启动失败');})]);
  const url = (tls ? 'https://' : 'http://') + '127.0.0.1:' + Number(line.split(':').at(-1)) + '/mcp';
  const { updateConfig } = await import('../src/config.js');
  const { mcpTools, inspectMcp } = await import('../src/kernel/mcp.js');
  const { buildSystemPrompt } = await import('../src/prompt.js');
  const { executeTool } = await import('../src/tools.js');
  const server = { id:'box', kind:'sandbox', url, tokenEnv:'QQ_AGENT_MCP_SANDBOX',
    tools:['exec','reset'], chats:'allowed' };
  const save = () => fs.writeFileSync(process.env.QQ_AGENT_MCP_FILE, JSON.stringify({servers:[server]}));
  save();
  if (tls) {
    assert.ok((await inspectMcp())[0].error, '自签证书默认必须拒绝');
    server.caFile = 'sandbox.pem';
    save();
  }
  updateConfig({allow:{groups:['51'],private:['51']},allowAllWhenEmpty:false});
  const { Agent } = await import('undici');
  const dispatcher = tls ? new Agent({connect: {ca:fs.readFileSync(process.env.SANDBOX_CERT)}}) : undefined;
  assert.equal((await fetch(url,{dispatcher,method:'POST'})).status,401);
  assert.equal((await fetch(url,{dispatcher,method:'POST',headers:{authorization:'Bearer '+token},
    body:JSON.stringify({jsonrpc:'2.0',method:'tools/call',id:1})})).status,403);
  await dispatcher?.destroy();
  assert.deepEqual((await inspectMcp())[0].tools,server.tools);
  assert.deepEqual(await mcpTools('private:52'),[]);
  const a = 'group:51', b = 'private:51';
  const defs = await mcpTools(a);
  assert.ok(defs.every(t=>t.sandbox));
  assert.match(buildSystemPrompt({sandboxTools:defs.map(t=>t.id)}), /自主决定使用远程隔离沙盒/);
  assert.doesNotMatch(buildSystemPrompt(), /远程隔离沙盒/);
  work = [a,b].map(chatKey=>async(name,args={})=>{
    const result = await executeTool(await mcpTools(chatKey),{chatKey},'mcp_box_'+name,args);
    if (result.isError) assert.match(result.content, /timeout|output_limit/);
    return JSON.parse(result.content.split('\n').slice(1).join('\n'));
  });
  const [first,second] = work;
  const result = await first('exec',{script:`set -e
test "$(id -u)" = 65534
test ! -e /var/run/docker.sock
test -z "$QQ_AGENT_MCP_SANDBOX"
test "$(ls /sys/class/net)" = lo
test ! -w /etc
python3 -c "print(6*7)" > sample
cat sample`});
  assert.equal(result.exitCode,0,JSON.stringify(result));
  assert.equal(result.output.trim(),'42');
  assert.equal((await first('exec',{script:'cat sample'})).output.trim(),'42');
  assert.equal((await second('exec',{script:'test ! -e sample && echo ok > other'})).exitCode,0);
  assert.equal((await first('reset')).workspaceReset,true);
  assert.equal((await first('exec',{script:'test ! -e sample'})).exitCode,0);
  assert.equal((await second('exec',{script:'cat other'})).output.trim(),'ok');
  const parallel = await Promise.all([
    first('exec',{script:'sleep 1; echo A'}),
    second('exec',{script:'sleep 1; echo B'})
  ]);
  assert.deepEqual(parallel.map(r => r.output.trim()), ['A','B']);
  assert.equal((await first('exec',{script:'sleep 5',seconds:1})).error,'timeout');
  assert.equal((await second('exec',{script:'yes output'})).error,'output_limit');
  console.log('Docker sandbox: authorization, isolation, files, reset, timeout and output limit passed');
} finally {
  for (const fn of work) await fn('reset').catch(()=>{});
  proc.kill();
  await exit;
  lines.close();
  fs.rmSync(tmp,{recursive:true,force:true});
}
