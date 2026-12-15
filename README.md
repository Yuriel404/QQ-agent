# QQ Agent
![平台](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20Docker-lightgrey)
![技术栈](https://img.shields.io/badge/stack-Node.js%20%7C%20原生前端-orange)
![测试](https://img.shields.io/badge/tests-24%20suites%20%E2%80%89620%2B%20assertions-brightgreen)
一个可以自行部署的 QQ 群聊机器人。Windows 支持桌面启动，Linux 云服务器可以用 Docker Compose 运行后端和 Web 控制台，连接已有的 OneBot v11 网关。
事件驱动 + 无状态会话架构，每次处理的 token 成本恒定可控；所有操作都在图形控制台里完成，不用碰命令行。
从 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) 彻底改造而来的独立 QQ agent 应用。
## 能实现什么
- **QQ 消息处理**：支持按 @、关键词或配置的概率响应，可发送文字、表情包、拍一拍、引用和 @ 消息
- 在 Web UI「设置 → 工具与技能 → 消息查询」启用**检索消息**（`search_messages`）后，可以在私聊里问「帮我查一下摄影群昨天谁提过 Docker，把原话找出来」。Agent 可通过 `get_chats` 按名称找到群聊或私聊，将其 `chatKey`（如 `group:123456` 或 `private:789012`）传给 `search_messages`，按关键词、发送者或时间范围查询，再用相同的 `chatKey` 和 `messageId` 调用 `get_message_detail` 阅读原文。省略 `chatKey` 时查询当前会话。能与机器人对话的用户可以借此查询其他允许会话的存档，查询遵循会话白名单、拒绝名单及成员屏蔽设置。
- **记住每个群友**：双向长期记忆——它记得谁是什么风格、爱什么梗、雷点是什么，下次聊天自然带上；记忆页随时可查看、手动编辑
- **看图与联网搜索**支持视觉模型和 7 家内置搜索服务，也可以添加兼容的自定义搜索服务。
- **花多少看多少**：每次调用的 token 和成本精确记录，按天 / 按会话 / 按模型三个维度统计，缓存命中率、峰谷分时计价、图片计费口径全标清楚
- **零编程门槛**：所有配置都在控制台点选——白名单从 QQ 里直接勾选群，模型从模型目录里点选切换，不用查群号、不用写配置
## 技术架构
**事件驱动 + 无状态会话（成本控制的核心）**
1. 群聊消息持续写入本地 JSON 存档（每条带时间与已读状态）
2. 每次有新消息（或主动机会），**新开一个独立会话**：提示词 = 系统提示（安全规则、工具协议和已启用的技能说明）+ 存档摘要 + 本次新消息
3. 会话结束即弃置，LLM 层面零历史——一次处理的成本是恒定小份，不随聊天量膨胀
4. 处理期间新来的消息只写存档；本次结束后发现未读 → 自动再开新会话，直到清空
5. 长期信息走记忆工具持久化，跨运行生效
**整体组成**
- **协议端**：通过 OneBot v11 正向 WebSocket 接 QQ（默认配 SnowLuma，任何兼容协议端均可换）
- **大脑**：任意 OpenAI 兼容 API——官方 / 中转站 / 本地网关均可，模型在设置里自选
- **桌面壳**：Electron，托盘常驻、开机自启、关窗不退出、端口被占自动让位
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
**桌面端**
- 托盘常驻 / 开机自启 / 关窗不退出；明暗主题；版本更新检查（发现新版本时直接提示）
**OneBot**
- 协议端地址可改，适配任何 OneBot v11 实现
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

QQ Agent 会加入宿主机上已有的 Docker 网络 `astrabot_network`。网络名称在 `compose.yaml` 的 `networks.default.name` 中设置。如果是全新服务器，可先运行 `docker network create --driver bridge astrabot_network` 创建它。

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

要实际收发 QQ 消息，先让 OneBot v11 网关登录 QQ 并开启**正向 WebSocket 和 HTTP API**。在「设置 → OneBot（SnowLuma）」填写容器可访问的两个地址及对应令牌。例如网关与 Agent 共享 Docker 网络、网关服务名为 `onebot` 时，可填 `ws://onebot:3001` 和 `http://onebot:3000`，端口以网关配置为准。容器内的 `127.0.0.1` 指向 Agent 自身。保存后运行 `docker compose restart qq-agent`，再在控制台配置模型和聊天白名单。

配置、搜索池密钥和聊天记录保存在命名卷 `qq-agent-data`（Compose 默认加项目前缀），每个卷只运行一个 Agent。更新代码后在同一项目目录重新运行 `docker compose up -d --build` 即可复用数据。日常停止用 `docker compose down`；加 `-v` 会同时删除数据卷。自设技能和插件分别放在宿主机项目的 `skills/` 和 `plugins/`，容器只读挂载这两个目录。

要沿用旧实例的数据，可在首次启动前停止旧实例，把备份的 `data/` 复制到云服务器的 `/srv/qq-agent/data/`。将 Compose 里的 `qq-agent-data:/var/lib/qq-agent` 改为 `/srv/qq-agent:/var/lib/qq-agent`，确保容器的 `node` 用户（默认 UID/GID 为 1000）可以读写该目录及其内容，然后启动。

### Windows 桌面端
**三步搞定**（推荐）：
```bash
git clone https://github.com/K0nd1us/QQ-agent.git
cd qq-agent
npm install
npm run setup    # 自动下载 SnowLuma + 固定版本便携 QQ
```
然后双击 `启动QQ机器人.bat`（或 `npm start`），在 SnowLuma 页签点「启动 QQ」，扫码登录即可。
**手动安装**（如果 `npm run setup` 下载失败）：
1. **装协议端**：SnowLuma 是独立第三方项目（自带 EULA，不随本仓库分发），从其官方渠道获取后解压到项目根目录，目录名保持 `snowluma`
2. **装便携 QQ**（可选）：
   - **最省事**：机器上已经装过 QQ 的话，**先完全退出 QQ**，直接跑 `npm run setup` ——
     脚本会从注册表找到已装的 QQ 并复制一份到 `runtime/qq-portable/`（约 1.6 GB，会自动跳过聊天记录）
   - 否则：下载 <https://www.kondius.cn/netdisk/api/download/QQ_9.9.33_260813_x64_01.exe>
     （约 300 MB），**正常双击安装一遍**，然后退出 QQ、重跑 `npm run setup`
   - 为什么不能自动静默安装：QQ 9.9.x 用的是腾讯自研的 **HummerSetup** 安装器，
     不接受 NSIS/Inno 的静默开关（脚本会识别出来并说明，而不是盲试到超时）
3. **启动**：双击 `启动QQ机器人.bat`（或 `npm start`），扫码登录 QQ
4. **配置**：设置页顶部体检卡会告诉你缺什么——填接口地址和 Key → 选模型 → 勾白名单
```bash
npm install          # 装依赖
npm run setup        # 一键下载 SnowLuma + 便携 QQ（幂等，可重复执行）
npm run setup:check  # 只检查是否已就绪
npm start            # 桌面端启动
npm run server       # headless 模式：浏览器打开 http://127.0.0.1:3210
npm test              # 全量测试：自测 + Skill 架构 + 工具/Skill 审查 + 链接媒体转发 + 回复抢救 + 技能设置 + 表情上下文 + 技能弹窗 + 渲染 + 滚动 + 用量端到端 + 提示词
npm run test:coverage # 覆盖测试（模块层 + 全部 HTTP 接口 + 端到端链路 + 静态界面层 + 界面接线）
npm run test:all      # 两套一起跑
npm run test:wiring   # 只跑「界面接线」检查（需要可选依赖，见下）
```
### Web 控制台登录

浏览器打开控制台时会出现 HTTP 登录窗口。用户名是 `admin`，密码是控制台令牌。桌面应用会自动登录自己启动的本机服务。

- 在本机终端运行 `npm run server`，默认监听 `127.0.0.1:3210`。没有设置令牌时，终端会显示仅本次启动有效的随机密码。
- 容器或后台服务请预设 `QQ_AGENT_CONSOLE_TOKEN`。可用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` 生成随机值。脚本访问 API 时可通过 `x-console-token` 请求头传入该值。
- 容器内设 `QQ_AGENT_HOST=0.0.0.0` 时，需要至少 32 字符的令牌。端口由 `QQ_AGENT_PORT` 指定。仅供本机访问时，将端口发布在宿主机回环地址，例如 `127.0.0.1:3210:3210`。
- 使用域名远程访问时，在反向代理终止 HTTPS，保留请求的原始 `Host` 和 `Origin`，并设 `QQ_AGENT_ALLOWED_ORIGINS=https://bot.example.org`。支持多个以逗号分隔的来源。Basic 认证依赖 HTTPS 保护传输。

也可以在配置文件中使用 `server.host`、`server.port`、`server.token` 和 `server.allowedOrigins`（字符串数组）。环境变量优先。监听地址和可信来源在重启后生效。

容器持久化时，将 `QQ_AGENT_DATA_DIR` 指向运行用户可写的数据卷，每个数据卷只运行一个实例。升级前请先停机备份该目录。首次访问旧聊天时会自动迁移到分页格式，回退旧版本时需同时恢复升级前的备份。

### 界面接线检查（可选依赖）
`test/coverage-wiring.mjs` 用 jsdom 加载真实的 `ui/index.html` 并执行 `ui/app.js`，
然后按用户的真实操作路径（点页签 / 点设置分区 / 打开各弹窗）遍历，断言
**每一个交互元素（按钮、输入框、下拉框…）都有代码在管**，并回归验证
「展开全部/收起」这类折叠按钮真的能开合。
它依赖 jsdom，但 jsdom 不是本项目的依赖 —— 未安装时该测试会打印提示并**自动跳过**，
不影响其它套件。想启用：
```bash
npm i -D jsdom      # 装完再跑 npm run test:wiring 即可
```
### QQ 怎么来的？（免安装包，推荐）
QQ 9.9.x 用的是腾讯自研的 **HummerSetup** 安装器，**不支持静默安装**（会弹 GUI）。
更麻烦的是：**机器上已有更新版本时，根本装不回指定版本**（会拒绝或直接升级掉），
而且为了做个便携版去覆盖用户日常用的 QQ，代价也不对。
所以 **QQ 以「免安装包」形式分发**：下载解压即用，**完全不需要安装 QQ**，
也不触碰系统里已装的任何东西。
```bash
npm run setup          # 自动下载免安装包 → 校验 SHA256 → 解压 → 完成
```
免安装包的特点：
- **不需要装 QQ**，解压约 1.5 GB，不写注册表、不装服务
- **不与系统里已装的 QQ 冲突**（启动时带 `--user-data-dir`，数据完全隔离）
- **不含任何用户数据**（聊天记录、登录态、账号 —— 一个字节都没有）
- 剥离了运行日志与卸载器（卸载器指向原安装路径，带过去会误导）
- 保留全部许可文件（`QQLicense.rtf` / `LICENSE.electron.txt` 等）
#### 自己打包一份
如果分发地址不可用，或你想用自己机器上的 QQ 版本：
```bash
npm run pack:qq                    # 打包 runtime/qq-portable → dist/QQ_portable.tar.zst
npm run pack:qq -- --from D:\QQ    # 或从别处打包
npm run pack:qq -- --keep-updates  # 保留待安装的更新包（默认剥离）
```
打包脚本会打印出归档的 SHA256 和两行可直接粘贴的配置（`QQ_PORTABLE_URL` / `QQ_PORTABLE_SHA256`）。
把归档上传到任意可直链下载的地方即可。实测：**1.5 GB → 653 MB（42%），打包 24 秒**。
> ⚠️ QQ 是腾讯公司的专有软件，版权与许可归腾讯所有。
> 免安装包只是为了让「免安装」成为可能而做的**复制**，不含任何修改；
> **再分发前请自行确认符合腾讯的许可条款**。本仓库不随代码分发 QQ 本体。
#### 目标版本 vs 兜底安装包（两个不同的产物）
| | 是什么 | 版本 |
|---|---|---|
| **目标版本** `QQ_VERSION` | 我们要求协议栈打交道的客户端版本；`EXPECTED_CLIENT_BUILD` 由它推导 | `9.9.33.51802` |
| **免安装包** | 分发的主体，解压即用 | 里面就是 `9.9.33-51802` |
| **兜底安装包** `QQ_9.9.33_260813_x64_01.exe` | 只在"免安装包拿不到 + 机器上也没装 QQ"时用（且必须手动双击装） | `260813` |
兜底安装包的**文件名是写死的，不再由版本号拼接** —— 分发站上现存的就是 260813 那个包。
用版本号拼的话一旦拼错，兜底下载会 404，而报错只会说"下载失败"，很难联想到是文件名不存在。
#### 兜底：从机器上已装的 QQ 复制
免安装包下载失败（比如没网、地址失效）时，会自动退回这条路：
```bash
# 完全退出 QQ（含托盘）后：
npm run setup
# 装在自定义路径时指定：
npm run setup -- --from "D:\你装到哪"
# 强制不用免安装包，就走复制：
npm run setup -- --no-portable
```
脚本按「`--from` 指定 → 注册表/常见路径里**版本匹配**的那份 → 读不到版本的 → 版本不符的（会警告）」
的顺序选来源，**不会随手拿第一个** —— 机器上同时有 QQ 9.7 和 9.9 时，拿错版本会表现为登录失败，
排查方向会完全跑偏。
### 为什么内置固定版 QQ？
- **版本锁定与对齐**：SnowLuma 协议栈里写死了两处"我是谁"的声明
  （`CLIENT_BUILD`、`BUILD_VERSION_SHORT`），用来在握手时自称客户端版本。
  `npm run setup` 会把它们**对齐到你实际运行的 QQ 版本**（当前 `9.9.33-51802`），
  这样声明与实际一致，也不会再报版本不匹配。
  - 只是握手自报家门的字段，**不参与任何协议分支选择**（全文只有 2 处引用，都在自定义表情服务里）
  - 改之前备份成 `snowluma/index.mjs.orig`；需要还原就把它盖回去
  - 关掉对齐：`set QQ_ALIGN_CLIENT_BUILD=0 && npm run setup`
  - 之所以做在 setup 里而不是手改：`snowluma/` 是下载来的，重新 setup 会覆盖掉手改的改动
- **下载源**：从 <https://www.kondius.cn/netdisk/api/download/> 取安装包
  （不依赖腾讯 CDN 的文件名规则，也不会因 CDN 清档而 404）。
  目标版本 `9.9.33.51802`（免安装包里的就是这一版）。
- **完整性校验**：安装包的 SHA256 已固定（`B25C0D3C…EC492`，2026-09-13 实测下载并校验）。
  换版本/换源时要**同步改掉它**，否则每次 setup 都会以"校验失败"告终；
  也可以设空 `QQ_X64_SHA256` 临时跳过（跳过后会打印实际哈希，方便重新固定）。
- **安装器类型**：QQ 9.9.x 用的是腾讯自研 **HummerSetup**（不是 NSIS/Inno），
  `/s /D=` 这类开关无效。脚本会识别类型，对这类安装器**不去盲试**，
  而是改用"复制机器上已装的 QQ"这条路（做便携运行靠的是 `--user-data-dir`，不需要干净副本）。
- **完全隔离**：便携 QQ 使用独立 `--user-data-dir`，与用户日常 QQ 互不干扰
- **精准控制**：关闭时只杀路径匹配 `runtime/qq-portable` 的进程，绝不碰用户已登录的 QQ
> ⚠️ **换 QQ 版本前先看这里**：如果登录被拒或接口行为异常，优先怀疑版本不匹配，
> 而不是网络或账号。setup 的提示里会给出两个方向 ——
> 换回与协议栈匹配的 QQ 版本，或换一个与当前 QQ 版本匹配的 SnowLuma。
### 风险与免责声明
- 本项目通过非官方方式接入 QQ 协议，**账号存在被风控/封禁的风险**，建议使用小号
- SnowLuma 是独立第三方项目，受其自身 EULA 约束，本项目不分发其代码
- 用户自行承担使用本项目的所有风险
### 分发前脱敏
分享自己的部署副本前执行：
```bash
node scripts/sanitize-release.mjs --dry-run   # 先看会清理什么
node scripts/sanitize-release.mjs             # 清空 Key / 白名单 / 存档 / 登录态
```
有点忘了为什么要开发这个了，本来就是看见一个qq机器人的项目，然后自己就去搭建一下拿来玩，不过没想到效果确实还不错，所以也是想到了一些可以优化节省成本的方式，然后就做了，效果至少也还不错。
改完发现省成本省的的确特别多，然后就拿去评论区装个大b（笑），不过当时也是想着把我用得这个版本里面我使用过的痕迹都删了就可以发出去给大伙用了。
但插眼的人有点过于多了，如果这个做的太糊弄感觉也不太好，想了想就多做了点东西，然后关注的人还在一直增长，插眼的人越来越多，也有一些的确提意见的，做着做着就越来越膨胀了，实际上核心的功能还是就那么一个机器人，说实话，原来那个项目的提示词写的是效果真好，如果没这个效果的话我大概率也就用两天就扔了。
最近的确是一直通宵坐在这边搞，一天基本上去除睡觉时间都在做这个东西，毕竟如果做自己都要拿来用的东西的话的确不累，再加上一想到有很多人会用这个，也许他们也会觉得大肥鱼很有趣（至少我的朋友都觉得...吧），那么至少我也做了一份贡献在里面，也会有很多源源不断的灵感，再加上现在目前也是处于一个长久的无业的状态，的确求职也相当的失败的man，因此也需要这么一个东西来让我感觉我暂时还“处于一种有用的活着的状态”。
于是QQ-agent诞生了。
以后也会有更多的版本，只要我的灵感和大家的灵感还存在的话。
我爱你们。
## 致谢
- **[Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)**——本项目由其彻底改造而来，"仿真群友"的思路是这一切的起点
- **SnowLuma**——QQ 协议端（OneBot v11）提供者，独立第三方项目，受其自身 EULA 约束
由 **Kondius** 开发与维护。
## 许可
本项目以 MIT 许可发布（见 [LICENSE](LICENSE)）。前置依赖 SnowLuma 是独立项目，受其自身许可约束，不受本项目许可覆盖。
