# 内核与扩展

服务由 Node.js 进程托管。借鉴 qqa 的内核装配和内置模块组织方式，沿用本项目已有的 Web UI、存档格式和扩展接口。运行时不需要 qqa 目录或本机 QQ 客户端，QQ 登录由外部网关负责。

## 一条消息的处理路径

1. `src/server.js› 调用 `src/kernel/composition.js› 的 `createApplication›。构造时取得数据目录锁，启动时依次监听控制台、加载扩展、连接网关、启动主动消息和提醒调度。Web 可用只说明 HTTP 服务已启动，QQ 是否在线要看控制台的连接与登录状态。
2. `src/transports/onebot.js› 选择协议实现。`src/onebot.js› 处理 WebSocket 连接和 HTTP 请求。`src/transports/ingest.js› 处理接收到的事件、消息段、过滤与存档。
3. `src/orchestrator.js› 负责会话调度、聚批和取消。`src/kernel/agent-runner.js› 负责单次模型运行中的提示词、模型请求、工具调用及结果处理。定时提醒沿用原会话的唤醒逻辑。
4. `src/bundled/index.js› 依次注册发送、表情、消息查询、多媒体、记忆、系统和网络工具。`src/tools.js› 保留统一的模型工具定义转换和执行入口。添加内置工具时在所属模块的 `setup(registerTool)› 内注册，并核对权限、能力条件和对应测试。
5. `src/console/› 处理 HTTP、事件流和用量统计。`src/routes.js› 声明 API，`ui/› 提供浏览器端页面。控制台令牌与网关令牌分别配置。

## 接入 Lucky Lillia Bot

在 LLBot 启用 [OneBot 11 插件](https://luckylillia.com/guide/develop)，同时开启正向 WebSocket 和 HTTP，消息格式选数组。两端共享 Docker 网络时可填 `ws://llbot:3001› 和 `http://llbot:3000›，将 llbot 换成实际服务名。两个服务分别使用 Bearer 认证。HTTP 令牌为空时沿用 WS 令牌。修改连接参数后重启 QQ Agent。

- 默认适配器为 LLBot。历史配置继续用 `snowluma› 键，仍使用旧网关时选择兼容模式并重启。
- [get_msg](https://api.luckylillia.com/api-147574979) 接收数字消息号，可以为负。[get_forward_msg](https://api.luckylillia.com/api-159742006) 的 `message_id› 是字符串。模型传入会话内的消息号，适配器优先读取内联内容或转发段的 `data.id›。旧存档缺少资源号时先查原消息，检查返回的会话归属，再提取转发段。仅在没有资源号时回退到字符串消息号。原消息过期或网关不再持有内容时仍可能展开失败。
- 图片可通过 [get_image](https://api.luckylillia.com/api-151567554) 刷新 URL。对仅支持静态图片的模型，打开图片输入，关闭原生视频输入并把视频理解方式设为抽帧。镜像内提供 FFmpeg。
- LLBot 通过 `fetch_custom_face› 读取收藏。当前适配器只把新增收藏写入 Agent 本地库，不会写入 QQ 账号。旧版 [SnowLuma 能力表](extend_development/snowluma-capabilities.md) 仅适用于兼容模式。

## 扩展与进程生命周期

普通技能目录为 `skills/›，插件目录为 `plugins/›。参见[技能开发](extend_development/skill-development.md)与[插件开发](extend_development/plugin-development.md)。用 Compose 部署时在宿主机修改挂载目录。服务会执行扩展代码，仅安装可信来源的扩展。`src/kernel/extensions.js› 将启动扫描、手动刷新、文件监听排入同一队列。可通过 `extensions.hotReload=false› 关闭监听，开发变量 `QQ_AGENT_DEV=1› 会强制打开监听。

需要替换基础组件时，由宿主显式传入工厂。例如在项目根目录的 ES 模块中记录收到的事件类型，沿用默认协议处理和存储。

```js
import { createApplication } from './src/kernel/composition.js';
import { createTransport } from './src/transports/onebot.js';

const app = createApplication({
  components: {
    transport({ onEvent, ...options }) {
      return createTransport({
        ...options,
        onEvent(event) {
          console.log(event.post_type);
          return onEvent(event);
        }
      });
    }
  }
});
try {
  await app.start();
  await new Promise(resolve => process.once('SIGINT', resolve));
} finally {
  await app.stop();
}
```

嵌入时预设 `QQ_AGENT_CONSOLE_TOKEN›。旧入口 `src/app.js› 继续导出 `createApp›。同一对象重复调用 `start()› 或 `stop()› 复用相应任务。停止后需要创建新实例。配置、日志和技能管理器仍在进程内共享，多账号请使用[独立进程或容器](extend_development/multi-instance.md)。

## 部署与验证

沿用原 Compose 项目名和数据卷，升级前停机备份。若宿主机已有 `edge› 网络，在 `.env› 中设置 `QQ_AGENT_NETWORK=edge›。其他容器要直接访问 `http://qq-agent:3210› 时，在 `QQ_AGENT_ALLOWED_ORIGINS› 中加入此来源，请求仍需携带控制台令牌。反代使用实际外部来源。详见 [README](../README.md)。

- `node test/kernel-llbot.mjs› 使用本地模拟 HTTP 和 WebSocket 检查协议及生命周期。
- `npm test› 运行功能回归，`npm run test:coverage› 检查离线模块、HTTP 路由、端到端场景与页面接线。
- 实际接入时，先确认控制台显示预期 QQ 账号且白名单可读。使用测试群验证普通消息、带图片的合并转发、收藏列表和视频抽帧。容器健康检查无法代替这些测试。
