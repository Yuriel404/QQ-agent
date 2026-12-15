# 视频理解：两条路怎么选

## 结论

**两条路互斥，二选一**，由设置页的「视频理解方式」决定：

| 值 | 行为 |
|---|---|
| `auto`（默认） | 配了「视频输入专用模型」→ 原生读视频；否则抽帧；抽帧不可用 → 只给元信息 |
| `native` | 强制把视频直接交给全模态模型 |
| `frames` | 强制抽帧成图片 |
| `off` | 只读时长/分辨率等元信息，不喂画面 |

对于只收静态图片的网关，在「设置 → 模型 API → 模型配置」中开启「图片输入」，关闭「视频输入」，选择「抽帧」。GIF 将抽样画面拼成一张 PNG。普通视频由 `plugins/video-frames/` 提供 JPEG 截图，默认 8 张。插件设置可调整默认张数，已有的自定义张数继续生效。

`read_video` 可以多次读取同一条 QQ 消息。比如要检查一段 60 秒的视频，模型可先看全片，再根据返回的画面自行决定下次读哪里。下表中 `messageId` 均指原视频的 QQ 消息 ID。

| 想看的内容 | 工具参数示例 |
|---|---|
| 全片概览 | `{"messageId":12345}` |
| 第 5 秒、18.5 秒和 42 秒的画面 | `{"messageId":12345,"timestamps":[5,18.5,42]}` |
| 在第 20 至 26 秒之间均匀抽 6 张 | `{"messageId":12345,"startSec":20,"endSec":26,"frames":6}` |

每次最多请求 12 张。指定 `timestamps` 时，张数由时间点列表决定。使用区间时，`startSec` 和 `endSec` 的单位是秒，`frames` 决定该区间的取样密度。工具结果中的 `frameTimes` 逐张对应返回截图的取样位置。

Compose 会将宿主机项目中的 `plugins/` 挂到容器的 `/app/plugins/`。从旧版升级定位功能时，需要同时更新主程序和插件并运行 `docker compose up -d --build`。在 Web UI「插件」页确认「视频抽帧」已启用。会话中 `read_video` 的 `route: "frames"` 与大于 0 的 `frameCount` 表示已取得截图。缺少 FFmpeg、插件停用或视频文件不可读时，工具会返回能取得的元信息，并在 `routeReason` 或 `note` 中说明原因。

## 为什么不能两条一起喂

1. **重复计费**：同一段内容既当视频又当图片发一遍，token 翻倍。
2. **格式冲突**：多数 OpenAI 兼容网关不接受一条消息里同时出现 `video_url` 和 `image_url`，
   会直接 400。
3. **语义重复**：模型看到同一段内容两种呈现，容易过度描述。

所以是刻意互斥，不是偷懒。

## 职责分层

| 层 | 负责 | 位置 |
|---|---|---|
| 选哪条路 | `auto/native/frames/off` 的判定 | `src/video-reader.js` 的 `resolveVideoRoute()`（纯函数） |
| 用哪个模型和网关 | 原生视频优先用视频配置，抽帧用图片配置 | `src/llm.js` 的 `specializedRouteFor()` |
| 怎么抽帧 | ffmpeg 调用、帧数/尺寸/质量 | `plugins/video-frames`（能力 `video.frames`） |
| 组装消息 | 把画面拼成正确的 parts | `src/tools.js` 的 `read_video` + `src/orchestrator.js` |

抽帧做成 Skill 的理由：ffmpeg 是外部程序（装没装、装在哪都看环境），
抽几帧/多大/什么质量是口味问题，而这些都不该写死在核心里。
**关掉这个 Skill 就自动退回"只读元信息"**，不会报错。

## 原生视频输入的现状（重要）

OpenAI 兼容的**视频输入没有统一标准**，各家格式不同：

| 厂商 | 格式 |
|---|---|
| Gemini 兼容端点 | `file_data` / `video_url` |
| Qwen-VL | `video_url` |
| OpenRouter | 部分模型透传 `video_url` |
| GPT-4o 系列 | 实际上仍是**逐帧当图片**，没有真正的 video 部分 |
| 多数中转网关 | 不认识 `video_url`，会 400 |

本项目采用 `{ type: 'video_url', video_url: { url } }`，**由配置显式开启**（`videoMode: native`
或填了 `videoModel`）。为什么不由代码猜：

- 维护一张"哪些模型支持视频"的表必然滞后且不准；
- 猜错的代价是请求直接 400，比"没启用"更糟。

所以规则是：**你填了 `videoModel` = 你声明"我有能读视频的模型"**，核心不猜。

如果 native 被网关拒绝：把「视频理解方式」改成 `frames` 即可。这是已知的、需要人工切换的场景。

## 为什么不让 ffmpeg 直接读 URL

社区版的做法是 `ffmpeg -ss 30 -i https://...`，只拉真正需要的那几段字节
（10 分钟视频取 4 帧只传几百 KB，而不是几十 MB），确实省流量。

**但那有 SSRF 缺口**：URL 来自 OneBot 消息段（发送方可影响），ffmpeg 会自己解析 DNS 并连接，
我们没有任何机会做内网校验 —— 让群友发一条"视频链接"就能让宿主去探内网端口。

所以本项目坚持：先经 `safe-fetch` 校验并落地成文件，再对本地文件抽帧。
代价是下载整个视频（上限 200MB），换来的是不能被当跳板。

## 相关配置

```jsonc
{
  "api": {
    "model": "cheap-text-model",        // 日常聊天用便宜的纯文本模型
    "visionModel": "qwen-vl-max",       // 有图片的请求自动切到这个
    "visionProvider": "image-gateway",  // 图片模型所属提供商的目录 ID
    "videoModel": "gemini-2.5-pro",     // 有视频的请求自动切到这个（并启用原生视频输入）
    "videoProvider": "video-gateway",   // 视频模型所属提供商的目录 ID
    "videoMode": "auto"
  }
}
```

在 Web UI 的「模型配置」里选择专用模型并保存，即可绑定该渠道的地址和密钥。旧配置只记录了模型 ID，会沿用主调用的网关；升级后想用独立网关，需要重新选一次对应渠道下的专用模型并保存。
