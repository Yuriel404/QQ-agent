# QQ Agent
![平台](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20Docker-lightgrey)
![技术栈](https://img.shields.io/badge/stack-Node.js%20%7C%20原生前端-orange)
通过 Node.js 或 Docker 运行 QQ Agent，使用浏览器管理机器人。请自行提供 OneBot v11 网关。
从 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) 彻底改造而来的独立 QQ agent 应用。
## 能实现什么

- [远程 Linux Docker 沙盒](sandbox/README.md) · 按聊天分配默认离线、可配置联网的容器和持久化命名卷，支持 Python、Bash 和保留文件的容器重置。

- [流式生成预览、MCP 接入、提示词缓存与发送诊断](doc/stream-mcp.md) · 支持在控制台检查 MCP 工具目录，按群聊和私聊分别授权。
- **QQ 消息处理**：支持按 @、关键词或配置的概率响应，可发送文字、表情包、拍一拍、引用和 @ 消息
- 在 Web UI「设置 → 工具与技能 → 消息查询」启用**检索消息**（`search_messages`）后，可以在私聊里问「帮我查一下摄影群昨天谁提过 Docker，把原话找出来」。Agent 可通过 `get_chats` 按名称找到群聊或私聊，将其 `chatKey`（如 `group:123456` 或 `private:789012`）传给 `search_messages`，按关键词、发送者或时间范围查询，再用相同的 `chatKey` 和 `messageId` 调用 `get_message_detail` 阅读原文。省略 `chatKey` 时查询当前会话。能与机器人对话的用户可以借此查询其他允许会话的存档，查询遵循会话白名单、拒绝名单及成员屏蔽设置。
- **记住每个群友**：双向长期记忆——它记得谁是什么风格、爱什么梗、雷点是什么，下次聊天自然带上；记忆页随时可查看、手动编辑
- **看图与联网搜索**支持视觉模型和 7 家内置搜索服务，也可以添加兼容的自定义搜索服务。
- **花多少看多少**：每次调用的 token 和成本精确记录，按天 / 按会话 / 按模型三个维度统计，缓存命中率、峰谷分时计价、图片计费口径全标清楚
- **零编程门槛**：所有配置都在控制台点选——白名单从 QQ 里直接勾选群，模型从模型目录里点选切换，不用查群号、不用写配置
## 技术架构
**每个聊天一个持久会话**

每个群和每个私聊分别在数据目录的 `conversations/` 下保存一份会话。Web UI 仍按轮次显示触发、工具、耗时和用量，展开「持久会话」可检查送入模型的历史。升级后从首次处理开始累积，旧消息和操作时间线仍可查询，不批量重放旧会话。沿用原 Docker 数据挂载即可，同一数据目录只运行一个 Agent 实例。

- 模型看到已处理的消息、成功发出的 QQ 回复和部分工具的调用与结果（搜索、网页、节日、提醒和沙盒）。不重放模型草稿、沙盒脚本原文、媒体二进制或跨聊天查询结果。原文按消息 ID 从存档读取，撤回、删除、屏蔽和工具权限会影响后续可见内容。清空聊天存档也会清除持久会话。
- 系统提示、工具定义和已有会话尽量保持固定顺序，本轮变化放在后面。缓存命中由模型网关决定。Web UI「档位参数」中的持久会话预算对应 `store.conversationChars`，默认 48000 个序列化字符，范围 4096–256000。超过预算或 96 个事件时按完整操作压缩，保留最多 16 条摘要。历史消息原文另计约 12000 字符，当前输入、普通已读窗口、工具定义等另计。小上下文模型建议调低预算。
- 每个聊天最多一个后台沙盒调用，全局最多八个。提交后释放前台，后续消息可以继续处理。结果返回后原轮次等待前台空闲，再补入期间的消息和操作。Agent 重启会把未收到结果的任务标记为结果未知，无法重新接管远端进程，也不会自动重跑。先核对工作区再决定下一步。

**按聊天共享操作时间线**

同一聊天的处理共用 /work。新一轮会看到本聊天的后台调度状态，历史忙碌记录只代表当时。追问时可用 get_recent_messages 的 operationId 回查升级后保存的沙盒执行结果或 Zipline 链接，按源消息 ID 用 get_message_detail 读原文。回查会检查当前沙盒权限和触发消息可见性，不返回脚本或模型草稿。同群共享结果，请勿在沙盒输出秘密。旧记录被截断的部分、超时或超过 12000 字节而被远端丢弃的输出无法恢复。

每轮调用模型时复用持久会话。系统把本聊天最近的操作摘要与 QQ 消息按时间合并，自动带入最多 20 条近期操作，另保留正在等待的沙盒任务。沙盒会话恢复时会补充等待期间已处理的消息和操作。内部记录不算未读，不触发新会话，也不会作为 QQ 消息进入跨聊天检索。

- 在 Web UI 的消息存档里可以显示或隐藏操作，点击 Agent 标记打开对应会话。最多加载最近 100 次已结束处理中的 1000 条事件，另显示当前运行。旧会话没有逐项时间戳，按结束时间标注。
- 模型可用 `get_recent_messages` 传 `latest: true` 从最新记录回看。默认继续向前翻消息，`offset` 和 `limit` 按 QQ 消息计数，单次最多附带 40 条操作。
- 操作依附于会话记录，删除会话或清空存档后不再显示相应历史。清空存档不会删除独立的会话详情。摘要可能包含搜索词、文件名和沙盒输出短摘录，不要在工具中处理秘密。

**整体组成**
- **协议端**：通过 OneBot v11 正向 WebSocket 接 QQ（默认使用 Lucky Lillia Bot 的 @luckylillia-dev/plugin-onebot11）
- **大脑**：任意 OpenAI 兼容 API——官方 / 中转站 / 本地网关均可，模型在设置里自选
- **服务内核**由启动工厂装配，消息接入、调度、模型执行、工具和控制台分别维护。详见 [内核与扩展](doc/kernel.md)。
- **控制台**：零框架原生 HTML/CSS/JS，明暗双主题 + 跟随系统，带完整设计 token 体系
- **安全边界**：工具天然绑定会话（模型无法把消息发到别的群）、发送白名单 + 限频、联网抓取带完整 SSRF 防护（DNS 校验 / IP 固定 / 手动跟重定向）、图片地址禁内网
## 设置项都能做什么
**模型 API**
- 多提供商模型目录：填 Base URL + Key，点「获取列表」自动拉模型，选中即切换；中转站返回几百个模型时内置搜索 + 厂商/模型双栏
- 一键测试：发个 ping 立刻验证地址/Key/模型通不通，显示延迟
- 成本核算：内置 140 个模型的官方价格表自动匹配；走中转站可关掉官方价自填单价，支持「渠道：模型」两级定价、峰谷分时、图片计费规则提示
- 视觉开关：模型不支持图片时关掉，看图工具自动从提示词移除
**聊天设置**
- 在 Web UI「设置 → 人设」填写**全局人设**，也可以给某个群或私聊单独设置。清空会话人设后会沿用全局人设。两处都留空时使用基础提示词。
- **响应档位滑条**（省 token 核心）：0~100 无级调节——1 档仅 @ 响应、2 档 +关键词、3 档按概率随机响应（滑条位置线性决定概率）、4 档全响应；没命中的消息直接标已读，零 token 消耗。触发原因决定上下文条数：被 @ 时永远带最多上下文
- **表情包积极程度** 0~3 档：不鼓励 / 偶尔 / 较积极 / 表情包爱好者（提示词层面引导，不强制）
- 关键词、每群独立开关、私聊开关、屏蔽名单（被屏蔽者不存档、不触发、不进提示词）
**记忆**
- 自动记录对群友的长期印象；可手动触发整理（合并重复、删过时），或对单个群友「更新记忆」
- 随附的「跨会话记忆」技能允许 Agent 在白名单内的群聊和私聊间查阅、分享成员印象。例如在私聊问「小林在摄影群喜欢拍什么？」，Agent 可以通过 `get_chats` 按群名找到来源，读取小林的印象，必要时用 `memory_append` 记到当前会话。该技能默认开启，可在 Web UI「技能」页关闭。跨会话发送由独立开关控制。
- `get_chats` 返回 `chatKey` 和名称 `name`，私聊优先显示好友备注，其次显示昵称。无法解析名称时返回 `null`。

**定时提醒**
- `set_reminder` 到点后在原会话唤醒 Agent。Agent 可以结合上下文发一条自然的提醒、调用工具处理待办，或安静结束。
**搜索服务**
- 内置 Bing、DeepSeek、智谱、博查、百度千帆、秘塔和 Tavily，也可以添加多个自定义搜索服务。
- 使用 Tavily 时，在 Web UI「设置 → 搜索服务」启用联网搜索并选择 Tavily。密钥留空即可使用有限额的免密钥搜索。需要使用自己的额度时，在该页填写 Tavily API Key，或在启动服务前设置环境变量 `TAVILY_API_KEY`。机器人通过现有的 `web_search` 工具调用搜索。[Tavily 官方接入说明](https://tavily.com/agent-setup/SKILL.md)
- 在同一页点「管理搜索池」，可给一个服务添加多个凭据，并调整不同服务的先后顺序。启用后，`web_search` 优先在第一个服务的可用凭据间轮换，本次搜索都未成功时再尝试下一个服务。例如可先轮换两个 Tavily Key，再用 Bing 兜底。使用免密钥搜索或服务原有密钥时，给该服务添加一条留空的默认凭据即可。
- 每个凭据可设置按日、按月或累计的调用上限。每次发起请求计一次，失败尝试也计入。每日、每月额度按服务所在机器的本地时间重置。服务明确报告额度耗尽时也会跳过该凭据。连续失败默认 3 次停用，次数可调。修复密钥后可在管理页「清除失败状态」，用量单独重置。
**白名单**
- 从 QQ 账号拉群列表/好友列表直接勾选；机器人只对名单内的会话工作
**OneBot**
- 支持 LLBot 和旧版 SnowLuma 兼容模式
## 界面一览
- **会话**：每次处理一个会话卡片，完整留档——提示词、思考、工具调用与结果、实际发出的每条消息、用量；运行中实时刷新
- **存档**：每个群/好友的消息库，未读标记一目了然；可手动唤醒一次处理或全部标已读
- **记忆**：每个群友一份档案，可编辑、删除、单独更新
- **用量**：按时间、会话和模型查看用量，按工具类别查看调用次数。
- **设置**：以上所有
## 扩展（两型：插件 / Skill）

扩展分**两型**，按"什么时候该运行"来选，放进对应目录即生效：

| 类型 | 放哪 | 靠什么生效 | 谁决定何时执行 |
|---|---|---|---|
| **确定性型（插件）** | `plugins/<id>/` | 能力 `providers` / 钩子 `hooks` | **核心代码**：满足条件必然执行，不经过 LLM |
| **LLM 型（Skill）** | `skills/<id>/` | 工具 `registerTool` + 提示词片段 | **模型**：看工具说明自己判断 |

```
plugins/my-plugin/            skills/my-skill/
  plugin.json  清单              skill.json   清单
  index.js     providers/hooks   index.js     registerTool
```

判据一句话：**规则能写死 → 插件（`plugins/`）；要理解人话 → 技能（`skills/`）**。
（完整的定义与三问判断法见两份开发文档的 §0。）
选错类型的后果是**功能静默失效**（不报错、不崩、就是没反应），所以两份开发文档请先读：

- **确定性型** → [doc/extend_development/plugin-development.md](doc/extend_development/plugin-development.md)
- **LLM 型** → [doc/extend_development/skill-development.md](doc/extend_development/skill-development.md)
- 共同机制完整参考 → [doc/extend_development/skill-reference.md](doc/extend_development/skill-reference.md)

其它约定：

- **开关只有一处**：`config.skills[id].enabled`。关掉一个扩展，它注册的工具、
  提供的能力、提示词片段、请求改写会**同时**失效 —— 不会出现"界面关了但还在偷偷工作"。
- **按能力依赖，不按名字**：核心模块问"谁提供 `llm.request-params`"，
  不 import 具体扩展，所以换实现不用改核心代码。
- **不可能覆盖安全规则**：扩展的提示词片段优先级被强制压在核心规则之下。
- **状态可解释**：控制台的「技能」与「插件」两个页签各自直接告诉你为什么某项没生效
  （未启用 / 依赖缺失 / 加载失败 / 模型不支持），不是笼统的"工具关闭"。
- **两种清单文件功能等价**：`plugin.json` 与 `skill.json` 走同一条规范化流程，
  目录只决定语义分类，不限制能用哪些特性。
- 项目随附跨会话记忆技能 `skills/cross-chat-memory/` 和视频抽帧插件 `plugins/video-frames/`。Compose 会从宿主机项目的这两个扩展目录加载。
- **热重载默认开启**：目录放进去就生效，无需重启（`config.extensions.hotReload` 可关；
  等价于"任意落地的 JS 会被执行"，共享机器建议关掉）。
- 架构总览见 [doc/extend_development/skill-system.md](doc/extend_development/skill-system.md)。

在项目根目录运行 `node scripts/new-skill.mjs my-skill --name "我的技能"`，会生成 `skills/my-skill/`。在 `index.js` 的 `setup(api)` 中用 `api.registerTool(...)` 注册工具，将业务逻辑填入工具的 `execute`。在 Web UI 的「技能」页点「刷新」，确认已启用且显示「生效中」。脚手架生成的示例工具名为 `my-skill__run`。

**用静态图片模型看视频**。在「设置 → 模型 API → 模型配置」勾选「图片输入」、取消「视频输入」，将「视频理解方式」设为「抽帧」。GIF 会拼成一张静态图。普通视频默认抽取 8 张 JPEG，模型可以根据需要再次读取同一条视频消息，指定精确的秒数或放大某个时间区间，每次最多 12 张。可以直接问它「先概览这个视频，再仔细看看人物转身前后发生了什么」。插件设置里的「默认截图数」也可设为 1–12 张。

更新 Compose 部署时，将新版项目源码和 `plugins/video-frames/` 一并同步到云服务器，在项目目录运行 `docker compose up -d --build`。服务端负责向模型声明定位参数，插件负责抽帧。用 Web UI 的「插件」页确认「视频抽帧」已启用。Docker 镜像包含 FFmpeg，直接运行 Node 时需要将 FFmpeg 安装到 PATH。

## 安装与使用
### Linux 云服务器（Docker Compose）

QQ Agent 会加入宿主机上已有的 Docker 网络 `astrabot_network`。如要复用 edge 网络，在 .env 中设置 QQ_AGENT_NETWORK=edge。如果是全新服务器，可先运行 `docker network create --driver bridge astrabot_network` 创建它。

把项目放到已安装 Docker Engine 和 Compose 的服务器上，在含有 `compose.yaml` 的项目根目录执行：

```bash
mkdir -p skills plugins
if [ ! -e .env ]; then
  (umask 077 && token=$(openssl rand -hex 32) && printf 'QQ_AGENT_CONSOLE_TOKEN=%s\n' "$token" > .env)
fi
docker compose up -d --build
docker compose ps
```

首次启动会构建本地镜像 `qq-agent:local`。已有 `.env` 时，请在其中设置至少 32 字符的 `QQ_AGENT_CONSOLE_TOKEN`。只构建镜像可运行 `docker compose build`（Compose 仍会读取该令牌配置），或直接运行 `docker build -t qq-agent:local .`。

如果服务器无法连接 Docker Hub，可从 Amazon ECR 的 Docker Official Images 仓库获取 Node 基础镜像：

```bash
docker compose build --build-arg NODE_IMAGE=public.ecr.aws/docker/library/node:24-bookworm-slim
docker compose up -d --no-build --pull never
```

控制台默认发布到服务器回环地址。在**自己电脑**上建立 SSH 隧道，保持终端打开：

```bash
ssh -NT -L 3210:127.0.0.1:3210 用户名@服务器地址
```

在浏览器打开 <http://127.0.0.1:3210>，用户名为 `admin`，密码为服务器 `.env` 中的控制台令牌。宿主机端口被占用时，可在 `.env` 设置 `QQ_AGENT_PUBLISHED_PORT`，并相应修改 SSH 命令中第二个 `3210`。使用公网域名时，按下文「Web 控制台登录」配置 HTTPS 和 `QQ_AGENT_ALLOWED_ORIGINS`，反向代理对 `/api/events` 关闭响应缓冲。

要实际收发 QQ 消息，先让 OneBot v11 网关登录 QQ 并开启**正向 WebSocket 和 HTTP API**。在「设置 → OneBot 连接」填写容器可访问的两个地址及对应令牌。例如网关与 Agent 共享 Docker 网络、网关服务名为 `onebot` 时，可填 `ws://onebot:3001` 和 `http://onebot:3000`，端口以网关配置为准。容器内的 `127.0.0.1` 指向 Agent 自身。保存后运行 `docker compose restart qq-agent`，再在控制台配置模型和聊天白名单。

配置、搜索池密钥和聊天记录保存在命名卷 `qq-agent-data`（Compose 默认加项目前缀），每个卷只运行一个 Agent。更新代码后在同一项目目录重新运行 `docker compose up -d --build` 即可复用数据。日常停止用 `docker compose down`；加 `-v` 会同时删除数据卷。自设技能和插件分别放在宿主机项目的 `skills/` 和 `plugins/`，容器只读挂载这两个目录。

要沿用旧实例的数据，可在首次启动前停止旧实例，把备份的 `data/` 复制到云服务器的 `/srv/qq-agent/data/`。将 Compose 里的 `qq-agent-data:/var/lib/qq-agent` 改为 `/srv/qq-agent:/var/lib/qq-agent`，确保容器的 `node` 用户（默认 UID/GID 为 1000）可以读写该目录及其内容，然后启动。

### Lucky Lillia Bot

在 LLBot 插件页安装 @luckylillia-dev/plugin-onebot11。按[官方接入说明](https://luckylillia.com/guide/develop)启用 HTTP 服务和正向 WebSocket，消息格式选数组。跨容器时让网关监听容器网卡，设置令牌并加入同一 Docker 网络。无需将网关端口发布到公网。

若网关服务名为 llbot，在设置的 OneBot 连接页填写 ws://llbot:3001 和 http://llbot:3000，分别输入两个适配器的令牌。HTTP 令牌留空会沿用 WS 令牌。不要在 URL 中拼接令牌。原有 snowluma 配置键保持兼容，旧网关可选择兼容模式并重启。

使用 edge 网络时，在 .env 设置 QQ_AGENT_NETWORK=edge。需要直接用服务名访问后台时，另设 QQ_AGENT_ALLOWED_ORIGINS=http://qq-agent:3210，使用域名反代则填写实际外部来源，组合使用时以逗号分隔。既有部署请沿用原卷和 Compose 项目名。

### 直接运行

建议使用 Node.js 24，视频及 GIF 处理需要 FFmpeg 和 ffprobe。

    npm ci
    npm start

npm run server 也启动同一个 Web 服务。修改 OneBot 连接参数后请重启服务。

### Web 控制台登录

浏览器打开控制台时会出现 HTTP 登录窗口。用户名是 `admin`，密码是控制台令牌。

- 在本机终端运行 `npm run server`，默认监听 `127.0.0.1:3210`。没有设置令牌时，终端会显示仅本次启动有效的随机密码。
- 容器或后台服务请预设 `QQ_AGENT_CONSOLE_TOKEN`。可用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` 生成随机值。脚本访问 API 时可通过 `x-console-token` 请求头传入该值。
- 容器内设 `QQ_AGENT_HOST=0.0.0.0` 时，需要至少 32 字符的令牌。端口由 `QQ_AGENT_PORT` 指定。仅供本机访问时，将端口发布在宿主机回环地址，例如 `127.0.0.1:3210:3210`。
- 使用域名远程访问时，在反向代理终止 HTTPS，保留请求的原始 `Host` 和 `Origin`，并设 `QQ_AGENT_ALLOWED_ORIGINS=https://bot.example.org`。支持多个以逗号分隔的来源。Basic 认证依赖 HTTPS 保护传输。

也可以在配置文件中使用 `server.host`、`server.port`、`server.token` 和 `server.allowedOrigins`（字符串数组）。环境变量优先。监听地址和可信来源在重启后生效。

容器持久化时，将 `QQ_AGENT_DATA_DIR` 指向运行用户可写的数据卷，每个数据卷只运行一个实例。升级前请先停机备份该目录。首次访问旧聊天时会自动迁移到分页格式，回退旧版本时需同时恢复升级前的备份。

### 界面接线检查
`test/coverage-wiring.mjs` 用 jsdom 加载真实的 `ui/index.html` 并执行 `ui/app.js`，
然后按用户的真实操作路径（点页签 / 点设置分区 / 打开各弹窗）遍历，断言
**每一个交互元素（按钮、输入框、下拉框…）都有代码在管**，并回归验证
「展开全部/收起」这类折叠按钮真的能开合。
开发依赖中包含 jsdom。运行 npm run test:all 可执行完整测试。

### 风险与免责声明
- 本项目通过非官方方式接入 QQ 协议，**账号存在被风控/封禁的风险**，建议使用小号
- SnowLuma 是独立第三方项目，受其自身 EULA 约束，本项目不分发其代码
- 用户自行承担使用本项目的所有风险
## 致谢
- **[Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)**——本项目由其彻底改造而来，"仿真群友"的思路是这一切的起点
- **SnowLuma**——QQ 协议端（OneBot v11）提供者，独立第三方项目，受其自身 EULA 约束
由 **Kondius** 开发与维护。
## 许可
本项目以 MIT 许可发布（见 [LICENSE](LICENSE)）。第三方协议端受各自许可约束。
