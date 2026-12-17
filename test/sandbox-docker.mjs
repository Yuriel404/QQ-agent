// Opt-in integration test. Requires Python >= 3.10 and a pre-pulled Docker image.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, createHash, createHmac } from 'node:crypto';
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
const volumes = ['group:51','private:51'].map(chat => {
  const key = createHmac('sha256',token).update('box\n' + chat).digest('hex');
  return 'qq-sandbox-' + createHash('sha256').update(key).digest('hex');
});
const docker = (...args) => execFileSync('docker',args,{encoding:'utf8'}).trim();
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
  const duration = defs.find(t=>t.id==='mcp_box_exec').parameters.properties.seconds;
  assert.equal(duration.default,Number(process.env.SANDBOX_DEFAULT_SECONDS || 60));
  assert.equal(duration.maximum,Number(process.env.SANDBOX_MAX_SECONDS || 600));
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
${(process.env.SANDBOX_NETWORK || 'none') === 'none' ? 'test "$(ls /sys/class/net)" = lo' : 'test -e /sys/class/net/eth0'}
test ! -w /etc
python3 -c "print(6*7)" > sample
cat sample`});
  assert.equal(result.exitCode,0,JSON.stringify(result));
  assert.equal(result.output.trim(),'42');
  assert.equal((await first('exec',{script:'cat sample'})).output.trim(),'42');
  assert.equal((await second('exec',{script:'test ! -e sample && echo ok > other'})).exitCode,0);
  const cfg = JSON.parse(docker('inspect',volumes[0],'--format','{{json .HostConfig}}'));
  assert.equal(cfg.NetworkMode,process.env.SANDBOX_NETWORK || 'none');
  assert.equal(cfg.Memory,Number(process.env.SANDBOX_MEMORY_MB || 256)*1048576);
  assert.equal(cfg.MemorySwap,cfg.Memory);
  assert.equal(cfg.NanoCpus,Number(process.env.SANDBOX_CPUS || 0.5)*1e9);
  assert.equal(cfg.PidsLimit,Number(process.env.SANDBOX_PIDS || 64));
  const mount = JSON.parse(docker('inspect',volumes[0],'--format','{{json .Mounts}}')).find(m => m.Destination === '/work');
  assert.equal(mount.Type,'volume');
  assert.equal(mount.Name,volumes[0]);
  assert.equal((await first('exec',{script:'touch /tmp/temporary'})).exitCode,0);
  const reset = await first('reset');
  assert.equal(reset.containerReset,true);
  assert.equal(reset.workspaceReset,false);
  assert.equal((await first('exec',{script:'test ! -e /tmp/temporary && cat sample'})).output.trim(),'42');
  assert.equal((await second('exec',{script:'cat other'})).output.trim(),'ok');
  const parallel = await Promise.all([
    first('exec',{script:'sleep 1; echo A'}),
    second('exec',{script:'sleep 1; echo B'})
  ]);
  assert.deepEqual(parallel.map(r => r.output.trim()), ['A','B']);
  assert.equal((await first('exec',{script:'sleep 5',seconds:1})).error,'timeout');
  assert.equal((await second('exec',{script:'yes output'})).error,'output_limit');
  assert.equal((await first('exec',{script:'cat sample'})).output.trim(),'42');
  assert.equal((await second('exec',{script:'cat other'})).output.trim(),'ok');
  // Simulate an expired container, independent of the server's in-memory map.
  docker('rm','-f',volumes[0]);
  assert.equal((await first('exec',{script:'cat sample'})).output.trim(),'42');
  if (process.env.TEST_SANDBOX_LONG === '1') {
    const long = await first('exec',{script:'sleep 32; cat sample'});
    assert.equal(long.output.trim(),'42');
    assert.equal(long.containerReset,true);
    const resumed = await first('exec',{script:'cat sample'});
    assert.equal(resumed.newContainer,true);
    assert.equal(resumed.output.trim(),'42');
    console.log('32s script completed across lifetime boundary, work volume restored');
  }
  console.log('Docker sandbox: isolation and named-volume persistence across reset, timeout, overflow and container removal passed');
} finally {
  for (const fn of work) await fn('reset').catch(()=>{});
  proc.kill();
  await exit;
  lines.close();
  // Only remove volumes derived from this test's random token.
  for (const volume of volumes) {
    if (docker('volume','ls','-q','--filter','name=^'+volume+'$') === volume) docker('volume','rm',volume);
  }
  fs.rmSync(tmp,{recursive:true,force:true});
}
