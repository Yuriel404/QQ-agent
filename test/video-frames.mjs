import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-agent-video-frames-'));
process.env.QQ_AGENT_DATA_DIR = path.join(dir, 'data');
const { DEFAULT_CONFIG, getConfig, setRuntimeConfig } = await import('../src/config.js');
const { loadPlugins } = await import('../src/plugin-loader.js');
const { skillManager } = await import('../src/skills/manager.js');
const { VideoReader } = await import('../src/video-reader.js');
const { buildToolDefs } = await import('../src/tools.js');
const roots = { skills: path.join(dir, 'skills'), plugins: path.join(dir, 'plugins') };
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const hasFfprobe = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
const clip = path.join(dir, '四色 视频.mp4');
const colors = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]];

async function loadSkill() {
  const loaded = await loadPlugins({ roots, log() {} });
  assert.deepEqual(loaded.failed, []);
  assert.deepEqual(loaded.loaded.map(s => s.id), ['video-frames']);
  skillManager.activate('video-frames');
}

before(async () => {
  const config = structuredClone(DEFAULT_CONFIG);
  Object.assign(config.api, { videoMode: 'frames', video: false, vision: true });
  setRuntimeConfig(config);
  fs.mkdirSync(roots.plugins);
  // 仿真服务器挂载的技能目录。只加载本次测试的扩展。
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const source = fileURLToPath(new URL('../plugins/video-frames/', import.meta.url));
  fs.cpSync(source, path.join(roots.plugins, 'video-frames'), { recursive: true });
  await loadSkill();
  if (hasFfmpeg) {
    // 4 秒、4 fps，每秒整屏一种颜色。用像素验证抽帧确实覆盖时间轴。
    const raw = Buffer.concat(colors.map(color => Buffer.alloc(32 * 24 * 3 * 4, Buffer.from(color))));
    execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'rawvideo', '-pixel_format', 'rgb24', '-video_size', '32x24',
      '-framerate', '4', '-i', 'pipe:0', '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', '-y', clip
    ], { input: raw });
  }
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const reader = new VideoReader({});
const media = { kind: 'video', path: clip };
const readVideo = buildToolDefs().find(tool => tool.id === 'read_video');
const context = {
  videoReader: reader,
  chatKey: 'group:1',
  store: { findByMid: () => ({ mid: 1, media: [media] }) }
};

const needsMediaTools = { skip: !hasFfmpeg || !hasFfprobe };

function checkScreenshots(result, times) {
  assert.ok(!result.isError, result.content);
  const [description, ...images] = result.content;
  const meta = JSON.parse(description.text.split('\n\n')[0]);
  assert.equal(meta.route, 'frames');
  assert.deepEqual(meta.frameTimes, times);
  assert.equal(meta.frameCount, times.length);
  assert.equal(images.length, times.length);
  for (const [i, part] of images.entries()) {
    assert.equal(part.type, 'image_url');
    const url = part.image_url.url;
    assert.match(url, /^data:image\/jpeg;base64,/);
    const bytes = Buffer.from(url.split(',')[1], 'base64');
    const rgb = execFileSync('ffmpeg', [
      '-v', 'error', '-i', 'pipe:0', '-frames:v', '1',
      '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'
    ], { input: bytes });
    assert.equal(rgb.length, 3);
    const expected = colors[Math.floor(times[i])];
    assert.ok(expected.every((value, k) => Math.abs(rgb[k] - value) < 25), times[i] + ' 秒的截图颜色不符');
  }
}

function checkPositionError(result) {
  assert.equal(typeof result.content, 'string', '定位失败应给模型说明原因');
  if (result.isError) return assert.ok(result.content.trim().length);
  const meta = JSON.parse(result.content);
  assert.equal(meta.route, 'meta');
  assert.equal(meta.frameCount, 0);
  assert.ok(meta.routeReason || meta.note);
}

test('read_video 默认用八张静态截图概览视频', needsMediaTools, async () => {
  assert.equal(await reader.framesAvailable(), true);
  checkScreenshots(await readVideo.execute(context, { messageId: 1 }), [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5]);
});

test('模型可对同一视频先读指定秒数，再从感兴趣的区间取更多画面', needsMediaTools, async () => {
  for (const key of ['timestamps', 'startSec', 'endSec']) assert.ok(readVideo.parameters.properties[key]);
  const firstLook = await readVideo.execute(context, { messageId: 1, timestamps: [3.25, 0.25, 3.25] });
  checkScreenshots(firstLook, [0.25, 3.25]);
  const closeLook = await readVideo.execute(context, { messageId: 1, startSec: 2, endSec: 4, frames: 4 });
  checkScreenshots(closeLook, [2, 2.5, 3, 3.5]);
});

test('时间区间支持省略一端并将超出末尾的结束时间截短', needsMediaTools, async () => {
  for (const [options, expected] of [
    [{ startSec: 2 }, [2, 3]],
    [{ endSec: 2 }, [0, 1]],
    [{ startSec: 2, endSec: 10 }, [2, 3]]
  ]) {
    checkScreenshots(await readVideo.execute(context, { messageId: 1, frames: 2, ...options }), expected);
  }
});

test('错误时间和互斥参数不会被静默当作全片概览', needsMediaTools, async () => {
  for (const options of [
    { timestamps: [] }, { timestamps: [-1] }, { timestamps: [4] },
    { timestamps: Array(13).fill(1) }, { timestamps: [1], startSec: 0 },
    { timestamps: [1], frames: 2 }, { startSec: 2, endSec: 1 }, { startSec: 4 },
    { startSec: 1, frames: 13 }, { startSec: 1, frames: 1.25 }
  ]) {
    checkPositionError(await readVideo.execute(context, { messageId: 1, ...options }));
  }
});

test('指定时间遇到关闭画面或原生路线时会提示模型，避免误发整段视频', needsMediaTools, async () => {
  const cfg = getConfig();
  const previousMode = cfg.api.videoMode;
  const input = { ...media, url: 'https://example.invalid/video.mp4' };
  // 使用本地合成文件，同时提供 URL，让 native 确实有条件走原生路径。
  const ctx = { ...context, store: { findByMid: () => ({ mid: 1, media: [input] }) } };
  try {
    for (const mode of ['off', 'native']) {
      cfg.api.videoMode = mode;
      const result = await readVideo.execute(ctx, { messageId: 1, timestamps: [2] });
      checkPositionError(result);
    }
  } finally {
    cfg.api.videoMode = previousMode;
  }
});

test('旧版能力只能做全片抽帧，指定时间时不会返回错位的概览帧', needsMediaTools, async t => {
  const providers = skillManager.getCapabilityProviders.bind(skillManager);
  let legacyCalls = 0;
  t.mock.method(skillManager, 'getCapabilityProviders', (name, ...args) => {
    if (name === 'video.frames.positioned') return [];
    if (name === 'video.frames') {
      return [{ fn: () => {
        legacyCalls++;
        return { frames: ['data:image/jpeg;base64,legacy'], times: [0] };
      } }];
    }
    return providers(name, ...args);
  });
  const overview = await reader.probe(media);
  assert.equal(overview.route, 'frames');
  assert.equal(legacyCalls, 1);
  checkPositionError(await readVideo.execute(context, { messageId: 1, timestamps: [3] }));
  assert.equal(legacyCalls, 1, '定位请求不应交给忽略定位参数的旧插件');
});

test('技能配置允许单图，工具参数可覆盖；未知时长和超界数量均有界', { skip: !hasFfmpeg || !hasFfprobe }, async () => {
  const cfg = getConfig();
  cfg.skills['video-frames'] = { defaultCount: 1 };
  try {
    const single = await readVideo.execute(context, { messageId: 1 });
    assert.deepEqual(single.content.map(p => p.type), ['text', 'image_url']);
    const pair = await readVideo.execute(context, { messageId: 1, frames: 2 });
    assert.deepEqual(pair.content.map(p => p.type), ['text', 'image_url', 'image_url']);
    const provider = skillManager.getCapabilityProviders('video.frames', {})[0];
    assert.deepEqual((await provider.fn({ filePath: clip, count: 20 })).times, [0]);
    const bounded = await provider.fn({ filePath: clip, durationSec: 4, count: 200 });
    assert.ok(bounded.frames.length > 1 && bounded.frames.length <= 12);
    assert.equal(bounded.times.length, bounded.frames.length);
    const positioned = skillManager.getCapabilityProviders('video.frames.positioned', {})[0];
    const unknownEnd = await positioned.fn({ filePath: clip, startSec: 2, count: 3 });
    assert.deepEqual(unknownEnd.times, [2], '时长未知时仍能从所选秒数取帧');
    const knownEnd = await positioned.fn({ filePath: clip, startSec: 1, endSec: 3, count: 2 });
    assert.deepEqual(knownEnd.times, [1, 2]);
    assert.ok((await provider.fn({ filePath: 'https://example.invalid/movie.mp4' })).error);
  } finally {
    delete cfg.skills['video-frames'];
  }
});

test('FFmpeg 不可用时通过技能状态与 read_video 回退到视频元信息', async () => {
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = dir;
    await loadSkill();
    assert.equal(await reader.framesAvailable(), false);
    if (!fs.existsSync(clip)) fs.writeFileSync(clip, '模拟仅有文件信息的本地缓存');
    const result = await readVideo.execute(context, { messageId: 1 });
    assert.ok(!result.isError);
    const meta = JSON.parse(result.content);
    assert.equal(meta.route, 'meta');
    assert.equal(meta.frameCount, 0);
    assert.equal(meta.sizeBytes, fs.statSync(clip).size);
  } finally {
    process.env.PATH = savedPath;
  }
});

test('已取消的会话中止视频读取', async () => {
  const reason = new Error('测试会话已取消');
  await assert.rejects(reader.probe(media, { signal: AbortSignal.abort(reason) }), err => err === reason);
});

test('复看同一消息共用下载文件，结束会话仅清理自行下载的副本', async (t) => {
  const config = getConfig();
  const previous = config.security.allowPrivateImageHosts;
  const mode = config.api.videoMode;
  config.security.allowPrivateImageHosts = true;
  config.api.videoMode = 'off';
  t.after(() => { config.security.allowPrivateImageHosts = previous; config.api.videoMode = mode; });
  const bytes = Buffer.from('测试 OneBot 缓存文件');
  const onebotFile = path.join(dir, 'onebot-sample.mp4');
  fs.writeFileSync(onebotFile, bytes);
  let downloads = 0;
  const server = http.createServer((_req, res) => { downloads++; res.end(bytes); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/sample.mp4';
  const cache = new Map();
  const ctx = { ...context, videoDownloadCache: cache, store: {
    findByMid: () => ({ mid: 2, media: [{ kind: 'video', url }] })
  } };
  const get = () => readVideo.execute(ctx, { messageId: 2 });
  const files = () => fs.readdirSync(path.join(process.env.QQ_AGENT_DATA_DIR, 'video-cache'));
  const replies = await Promise.all([get(), get()]);
  assert.ok(replies.every(result => !result.isError && JSON.parse(result.content).sizeBytes === bytes.length));
  await get();
  assert.equal(downloads, 1);
  assert.equal(files().length, 1);
  await reader.probe({ path: onebotFile }, { downloadCache: cache, messageId: 3 });
  await reader.releaseDownloads(cache);
  assert.deepEqual(files(), []);
  assert.ok(fs.existsSync(onebotFile));
  await reader.probe({ url });
  assert.equal(downloads, 2);
  assert.deepEqual(files(), [], '单独读取没有会话，可在返回时释放下载');
});
