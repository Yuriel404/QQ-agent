import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const DEFAULT_COUNT = 8;
const MAX_FRAMES = 12;
const TIME_BUDGET_MS = 20_000;
// 仅解码本地视频容器，避免 FFmpeg 把伪装成视频的播放列表当成其他输入。
const VIDEO_FORMATS = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpeg,mpegts,asf,ogg';
let getSettings;
let ffmpegReady = false;

export async function setup(api) {
  getSettings = api.config;
  try {
    await run('ffmpeg', ['-version'], { timeout: 3000, killSignal: 'SIGKILL', windowsHide: true });
    ffmpegReady = true;
  } catch {
    ffmpegReady = false;
  }
}

export function available() {
  return ffmpegReady ? { ok: true } : { ok: false, reason: '请安装 FFmpeg，然后在插件页点「刷新」。' };
}

function validSecond(value) {
  return Number.isFinite(value) && value >= 0;
}

function planFrameTimes({ count, durationSec, timestamps, startSec, endSec }, defaultCount) {
  const duration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : undefined;
  const hasRange = startSec !== undefined || endSec !== undefined;
  if (timestamps !== undefined) {
    if (hasRange || count !== undefined) return { error: 'timestamps 不能与 startSec、endSec 或 frames 同时使用。' };
    if (!Array.isArray(timestamps) || !timestamps.length || timestamps.length > MAX_FRAMES) {
      return { error: 'timestamps 需要 1 至 12 个时间点（单位为秒）。' };
    }
    if (timestamps.some(t => !validSecond(t))) return { error: 'timestamps 中的时间必须是非负的有限数字。' };
    if (duration !== undefined && timestamps.some(t => t >= duration)) {
      return { error: `时间点必须小于视频时长 ${duration} 秒。` };
    }
    return { times: [...new Set(timestamps)].sort((a, b) => a - b) };
  }

  if (startSec !== undefined && !validSecond(startSec)) return { error: 'startSec 必须是非负的有限秒数。' };
  if (endSec !== undefined && !validSecond(endSec)) return { error: 'endSec 必须是非负的有限秒数。' };
  const start = startSec ?? 0;
  if (duration !== undefined && start >= duration) return { error: `起点必须小于视频时长 ${duration} 秒。` };
  if (endSec !== undefined && endSec <= start) return { error: 'endSec 必须大于区间起点。' };
  let end = endSec;
  if (duration !== undefined) end = Math.min(end ?? duration, duration);
  const requested = Number(count ?? defaultCount);
  if (hasRange && count !== undefined && (!Number.isInteger(requested) || requested < 1 || requested > MAX_FRAMES)) {
    return { error: '区间抽帧的 frames 必须是 1 至 12 之间的整数。' };
  }
  if (end === undefined) return { times: [start] };
  const size = Number.isFinite(requested) ? Math.max(1, Math.min(MAX_FRAMES, Math.trunc(requested))) : DEFAULT_COUNT;
  // 每段取起点，最后的 end 为开区间；以 FFmpeg 支持的微秒精度计算定位。
  const times = Array.from({ length: size }, (_, i) => Number((start + (end - start) * (i / size)).toFixed(6)));
  return { times: [...new Set(times)] };
}

async function extractFrames(options) {
  const { filePath, signal } = options;
  signal?.throwIfAborted();
  if (!ffmpegReady) return { error: available().reason };
  const plan = planFrameTimes(options, getSettings().defaultCount);
  if (plan.error) return plan;
  if (typeof filePath !== 'string' || !filePath || /^(?:[a-z][a-z0-9+.-]*:\/\/|[\\/]{2})/i.test(filePath)) {
    return { error: '抽帧需要已下载到本机的视频文件。' };
  }
  const file = path.resolve(filePath);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || !info.size || info.size > 200 * 1024 * 1024) {
    return { error: '视频文件不可读、为空或超过 200 MiB。' };
  }

  const frames = [];
  const times = [];
  const deadline = Date.now() + TIME_BUDGET_MS;
  for (const seconds of plan.times) {
    signal?.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const { stdout } = await run('ffmpeg', [
        '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', VIDEO_FORMATS,
        '-threads', '1', '-max_pixels', '16777216', '-ss', seconds.toFixed(6), '-i', file,
        '-map', '0:V:0', '-frames:v', '1', '-an', '-sn', '-dn', '-filter_threads', '1',
        '-vf', "scale='min(768,iw)':'min(768,ih)':force_original_aspect_ratio=decrease",
        '-threads', '1', '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1'
      ], { encoding: 'buffer', maxBuffer: 1024 * 1024, timeout: remaining, killSignal: 'SIGKILL', windowsHide: true, signal });
      if (!stdout.length) break; // 时间点已超过最后一帧。
      frames.push('data:image/jpeg;base64,' + stdout.toString('base64'));
      times.push(seconds);
    } catch {
      signal?.throwIfAborted();
      break; // 已取得的截图仍然可以交给模型。
    }
  }
  return frames.length ? { frames, times } : { error: 'FFmpeg 在选择的时间位置未能解码出截图，请检查视频或调整时间位置。' };
}

export const providers = {
  'video.frames.available': available,
  'video.frames': extractFrames,
  'video.frames.positioned': extractFrames
};
