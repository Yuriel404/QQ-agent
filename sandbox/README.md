# QQ Agent 远程 Docker MCP 沙盒

**1.1.0 · 首次部署与使用手册**　适用于 Linux + Docker 沙盒主机，以及已支持 sandbox MCP 的 QQ Agent。以下按云端 QQ Agent、远端沙盒两台主机编写。

沙盒让 Agent 在独立容器里运行 Bash、Python 或预装的编译器。每个聊天有自己的长期工作目录 `/work`。容器可随时回收，文件保留。默认离线，每条脚本默认 60 秒，最长 600 秒。用户无需输入特定口令，Agent 在已授权聊天内自主决定何时调用。

| 你要做的事 | 阅读顺序 |
|---|---|
| 第一次部署 | 第 1 节安装两端 → 第 2 节验收 → 第 6 节备份 |
| 自定义 Python、.NET 或其他工具链 | 第 4 节 |
| 了解资源限制、并发、重置、数据保留 | 第 2、3、6 节 |
| 排查连接、超时、文件丢失 | 第 5 节 |

## 1. 首次部署

### 1.1 准备两台主机

| 位置 | 需要准备 | 运行内容 |
|---|---|---|
| 云端 QQ Agent | 支持沙盒的 Agent 代码、现有 Compose 和 Web UI | 模型调用、聊天授权、MCP 客户端 |
| 远端沙盒 | Linux、Python 3.10+、OpenSSL、Docker CLI 和能运行 Linux 容器的 Docker 引擎 | 用户级 Python 服务、工作容器、命名卷 |

示例中沙盒主机的内网或 VPN IPv4 是 `10.0.0.20`，请替换成实际地址。需要**从 QQ Agent 容器**能访问此地址的 TCP 8765。两台主机不必共用 Docker 网络。在防火墙仅放行 Agent 侧来源，避免将服务直接暴露到公网。远端工作容器不需要映射任何端口。

使用专用普通用户运行服务。该用户能够管理所连接的 Docker 引擎，建议使用 [Rootless Docker](https://docs.docker.com/engine/security/rootless/) 和独立主机。不要开放 Docker API，也不要向 QQ Agent 或沙盒工作容器挂载 docker.sock。

### 1.2 在远端 Linux 上安装

将配套的 `qq-sandbox.tar.gz` 上传至远端用户主目录，或直接把新版源码的 `sandbox/` 目录复制为 `~/qq-sandbox/`。以下解压命令仅用于安装包。

```bash
cd ~
tar -xzf qq-sandbox.tar.gz
cd ~/qq-sandbox
python3 --version
docker version
openssl version
sh setup.sh 10.0.0.20
```

安装脚本预拉 `python:3.13-slim-bookworm`，生成 365 天有效的 IP 证书、私钥和随机 256 位令牌。已有同名密钥或配置时脚本会拒绝覆盖。默认使用 Python 镜像，需要 .NET 时可在此处按第 4 节完成构建。

| 文件 | 如何处理 |
|---|---|
| `~/qq-sandbox/.env` | 远端服务配置。只复制其中的 `QQ_AGENT_MCP_SANDBOX=…` 一行到云端部署目录的 .env |
| `~/qq-sandbox/sandbox.pem` | 公钥证书。通过已验证的 SSH 连接复制到云端的 qq-agent/config/ |
| `~/qq-sandbox/sandbox.key` | TLS 私钥。仅保留在远端，切勿上传、提交或发给模型 |
| `server.py`、`zipline_upload.py`、`qq-sandbox.service` | 远端 MCP 服务及 systemd 用户单元 |

```bash
mkdir -p ~/.config/systemd/user
install -m 644 qq-sandbox.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now qq-sandbox
systemctl --user status qq-sandbox --no-pager
```

服务默认工作目录为 `~/qq-sandbox`。Rootless Docker 若使用其他 socket，在远端 `.env` 增加 `DOCKER_HOST=unix:///run/user/实际UID/docker.sock` 并重启。若需退出 SSH 后继续运行，可由管理员为该用户执行 `loginctl enable-linger 用户名`。没有 systemd 时可在服务目录前台运行以下命令，前提是 .env 来自可信管理员。

```bash
set -a
. ./.env
set +a
python3 -B server.py
```

### 1.3 在云端配置 QQ Agent

以下匹配你的外层部署目录 `/opt/compose/llbot-Agent`。部署前确认 `./qq-agent/src` 是支持 MCP 沙盒及异步调度的版本。持久化由远端安装包提供，无需在云端 Compose 创建工作卷或新建沙盒服务。

```bash
cd /opt/compose/llbot-Agent
mkdir -p ./qq-agent/config
```

把公钥证书保存为 `./qq-agent/config/sandbox.pem`。用受信任的编辑器将沙盒令牌行加入外层 `.env`，保留原来的控制台令牌。两种令牌用途不同，请勿复用。保护 .env 的读取权限。

在外层 `compose.yaml` 的现有 `qq-agent` 服务里合并以下内容。已有同名挂载时保留一份即可。保留现有 build、网络、数据卷、控制台设置和 LLBot 配置。

```yaml
services:
  qq-agent:
    environment:
      QQ_AGENT_MCP_SANDBOX: "${QQ_AGENT_MCP_SANDBOX:?请配置沙盒令牌}"
      QQ_AGENT_SANDBOX_TIMEOUT_MS: "${QQ_AGENT_SANDBOX_TIMEOUT_MS:-630000}"
    volumes:
      - ./qq-agent/config:/app/config:ro
```

创建 `./qq-agent/config/mcp.json`。已有其他 MCP 服务时只追加下方的服务对象。以下示例与安装包的 `mcp.example.json` 一致。

```json
{
  "servers": [
    {
      "id": "sandbox",
      "kind": "sandbox",
      "url": "https://10.0.0.20:8765/mcp",
      "tokenEnv": "QQ_AGENT_MCP_SANDBOX",
      "caFile": "sandbox.pem",
      "tools": ["exec", "reset"],
      "chats": "allowed"
    }
  ]
}
```

| 字段 | 含义 |
|---|---|
| id | 决定工具名前缀和工作区标识。以小写字母开头，最多 16 位，只用小写字母、数字、短横线。投入使用后保持稳定 |
| kind | 必须为 sandbox，才能启用聊天隔离、沙盒授权和后台等待 |
| url | 证书中的 IPv4、端口和 /mcp 路径。跨主机用 HTTPS，不能把远端地址写成容器自己的 127.0.0.1 |
| tokenEnv | Agent 容器内的环境变量名称。实际令牌为 64 位小写十六进制，勿在 JSON 内填入明文 |
| caFile | 证书文件名，相对于 mcp.json 所在目录。当前自签证书部署需要 sandbox.pem |
| tools | 允许的工具，支持 exec、reset 和可选的 zipline_upload（见下文）。需要禁止容器重置时仅保留 exec，脚本仍能修改文件 |
| chats | allowed 沿用机器人会话准入，包括空名单放行设置。也可限制为下方的会话列表。两个条件均需满足 |
| timeoutMs | 可选，覆盖云端环境变量。建议省略，默认 630000 毫秒 |
| enabled | 可选，设为 false 停用该服务，不会删除数据卷 |

### 可选功能：用 Zipline 交付沙盒文件

1. 在远端将同版本的 server.py 和 zipline_upload.py 放在服务目录。编辑 systemd 使用的 .env（权限 600），保留原有配置，追加下面三项后重启服务。地址填 HTTPS 站点根地址，服务调用 [POST /api/upload](https://zipline.diced.sh/docs/api/api/upload/post)。使用有配额的独立普通账号，填 [Zipline 用户令牌](https://zipline.diced.sh/docs/api/authentication) 原文，不加 Bearer。不要把令牌放进 QQ、Skill、工作容器或云端 MCP 配置。

```dotenv
ZIPLINE_URL=https://files.example.org
ZIPLINE_TOKEN=替换为专用账号令牌
ZIPLINE_MAX_MB=16
```

2. 更新云端 QQ Agent 主程序并将源码的 skills/zipline 整个目录复制到挂载的 /app/skills 下。在 config/mcp.json 现有 sandbox 服务的 tools 里追加 `zipline_upload`，保留原有 id、令牌和 chats。不要给同一聊天授权多个上传服务，否则工具会隐藏。重建 Agent 容器，在 Web UI 检查 MCP 连接，并确认“沙盒文件分享”已开启。
3. 对 Agent 说“在沙盒生成一份 hello.txt，写入 hello，发我下载链接”。模型通过 zipline__upload 提交一个路径，沙盒服务从当前聊天的 /work 读取文件并上传。宿主服务需可访问 Zipline，工作容器可以断网。返回链接会进入聊天和会话记录，任何能看到链接的人都可能下载。同群共享工作区和上传权限，建议先限于可信聊天。

仅支持非空普通文件，禁止隐藏路径、软链接及目录。多个文件先打包。默认 16 MiB，范围 1 到 64 MiB，另受服务端和反代限制。上传由远端服务在内存中缓冲，不占用模型上下文。结果未知时先查 Zipline 后台，避免重复上传。两项地址和令牌均不设置时关闭此功能。调试可运行 node test/zipline.mjs 和 python -B test/zipline.py（后者需要 Docker 和预装的 SANDBOX_IMAGE，模拟 HTTPS 上传）。

### 聊天授权

首次试用建议将 `"chats": "allowed"` 换成 `"chats": ["private:123456", "group:654321"]`，将数字替换成自己的测试账号和群号。授权单位是一个聊天，群内成员共享权限。配置文件支持最多 8 个服务，所有启用服务合计最多 32 个工具。

确保容器内 node 用户可读两个配置文件。执行以下命令检查 Compose，并仅重建 QQ Agent 服务。

```bash
docker compose config -q
docker compose up -d --build --no-deps qq-agent
docker compose exec qq-agent node -e '
const fs = require("node:fs");
for (const p of ["/app/config/mcp.json","/app/config/sandbox.pem"]) {
  fs.accessSync(p, fs.constants.R_OK);
  console.log(p,"OK");
}
console.log("token format OK", /^[a-f0-9]{64}$/.test(process.env.QQ_AGENT_MCP_SANDBOX || ""));
'
```

### 1.4 验收

1. 在 **Web UI → 设置 → 工具与技能** 开启工具总开关，展开 **MCP 外部工具 → 检查连接**。应发现 `exec` 和 `reset`。此步骤只检查工具目录，不创建容器。
2. 在授权聊天按第 2 节写入并读回测试文件。确认会话详情有真实的工具调用、退出码和输出。
3. 在同一聊天重置后再次读取文件。用另一个授权聊天检查该文件不存在。请使用独特的新文件名，并确认两个聊天都实际调用了沙盒。
4. 在沙盒主机执行 `docker volume ls --filter label=qq-agent.workspace=v1`。每个实际执行过脚本的聊天应有独立卷。

## 2. 工作原理与使用方式

```text
QQ 群聊或私聊 → LLBot → QQ Agent → 模型选择工具
                           │
                           └─ HTTPS POST /mcp
                               ↓
                    远端 Linux 用户服务 server.py
                               ↓ Docker CLI
                    聊天专用容器 → /work 命名卷
```

聊天中直接描述目标即可，无需特殊前缀。仍需满足机器人原有的触发规则，例如群聊里 @ 机器人。模型自主决定是否调用。要验收时可以明确要求使用沙盒，打开 Web UI 会话详情核对工具调用和返回值。

| 可直接发给 Agent 的消息 | 预期行为 |
|---|---|
| 请用沙盒的 Python 计算 6×7，把结果写到新文件 demo42.txt，若已存在不要覆盖。 | 调用 exec，文件存入当前聊天的 /work |
| 读一下上次的 demo42.txt，告诉我内容。 | 同一聊天读到 42 |
| 请检查沙盒里有哪些 Python 和 .NET 版本。 | 在容器里运行版本命令，缺失的工具会报错 |
| 请把刚才的计算脚本保存下来，以后继续用。 | 保存代码文件，下一次需重新运行 |
| 请重置运行环境后读回 demo42.txt。 | reset 后再 exec，验证持久化 |

默认支持 Bash 和 Python 标准库。适合计算、编译小程序、处理已经写入工作区的文本与数据。没有直接挂载 QQ 附件、云端聊天档案、宿主目录或 Docker socket。模型接收工具返回的文本；没有专门的二进制上传下载、远程桌面、交互式终端、端口发布或长任务查询接口。不要把密钥和隐私数据放入脚本、文件或输出。

### 工具参数及返回值

示例配置的服务 ID 为 `sandbox`。实际工具名为 `mcp_<id>_<工具名>`，参数由模型生成，用户不必在 QQ 里发送 JSON。

**mcp_sandbox_exec** 在当前聊天的容器中执行 Bash。以下是一次工具调用的参数。

```json
{
  "script": "set -e\npython3 -c 'print(6*7)' > demo42.txt\ncat demo42.txt",
  "seconds": 10
}
```

`script` 必填，必须是非空字符串。示例里的重定向会覆盖同名文件，测试请使用新文件名。`seconds` 可选，默认 60，必须为 1 到配置上限（默认 600）的整数。不能传其他字段，不能指定目标聊天、镜像、容器或挂载点。每次从 `/work` 启动新 Bash，`cd`、函数和 `export` 只在本次有效。需要目录时每次先切换。模型看到的工具正文包含提示文字和如下 JSON。

```json
{"newContainer":true,"exitCode":0,"output":"42\n"}
```

`newContainer` 只表示创建了运行容器，原卷可能已有数据。`output` 合并标准输出和标准错误。非零退出码会标为工具错误，一般保留容器。脚本发生超时或输出超限，返回 `error` 为 `timeout` 或 `output_limit`，丢弃本次输出并销毁容器。已写入的工作文件不会回滚，重要结果宜先写临时文件，再在同一卷内改名。

**mcp_sandbox_reset** 只接受空对象 `{}`。返回 `{"containerReset":true,"workspaceReset":false}`，下次调用再创建容器。忙时会直接拒绝，不能用它打断正在执行的脚本。当前没有单独的清卷工具。Bash 仍能改写和删除卷中的文件。

### 后台执行和返回顺序

工具调用开始后，Agent 释放当前聊天和全局模型并发名额，保留原会话等待 HTTPS 返回。同群其他消息可以先收到回复。结果返回后重新检查权限，等前台空闲后继续原会话，由模型决定如何回复。无需模型轮询。同一批工具调用仍按顺序执行，排在沙盒之后的工具要等它返回。

- 每个聊天最多挂起 1 个沙盒调用，每个 Agent 进程总计 8 个。多余请求直接报忙。普通 MCP 工具不适用此调度。
- 有同一聊天的前台任务、待处理批次或全局名额已满时，已返回的结果最多等待约 180 秒。此时间不增加脚本可运行的秒数。
- 可在会话详情中止等待。全局暂停也会中止已挂起的会话。中止客户端请求不保证远端脚本立即停止。恢复前若发现授权已撤销，结果不会继续交给模型。
- 等待状态在 Agent 内存中，重启不会恢复。调用过沙盒的会话不会自动整轮重试。网络超时后应先检查文件和执行状态，避免重复写入。

## 3. 资源和隔离边界

| 项目 | 当前实现 |
|---|---|
| 远端并发 | 每个服务进程最多跟踪 4 个工作容器，包含空闲未回收的容器。不同工作区可并行，同一工作区互斥 |
| 运行时间 | 默认 60 秒，单次最高 600 秒。客户端沙盒 MCP 超时默认 630 秒，包含建连、初始化和调用 |
| 输入输出 | 脚本最多 32768 个 UTF-8 字节，不允许 NUL。合并输出最多 12000 字节。服务 HTTP 请求体上限 131072 字节 |
| 容器寿命 | 空闲 60 分钟回收，单容器寿命 24 小时，到期时正在执行的调用结束后再回收。后台进程可能跨调用存活，脚本超时只约束当前调用 |
| CPU 与内存 | 每个工作容器 0.5 核、256 MiB 内存，内存加交换总限额同为 256 MiB |
| 进程与文件 | PID 上限 64，单进程打开文件上限 256，共享内存 8 MiB |
| 文件系统 | 根文件系统只读，/tmp 为 16 MiB tmpfs，/work 为读写命名卷。项目没有给卷设置硬容量或总数上限 |
| 网络 | 工作容器默认断网，可按下文配置专用网桥。云端 Agent 到远端服务仍需网络连通 |
| 权限 | 工作脚本以 UID/GID 65534 运行，移除所有 capabilities，禁止提权。初始化卷时单独启动短时容器，仅增加 CHOWN 权限修改卷根属主 |

同群成员共享同一个工作区，其他人可以通过 Agent 影响已有文件。不同群、私聊与群聊分别隔离。不要直接运行其他成员留下的未知脚本。Docker 共享宿主内核，建议使用独立主机或虚拟机。使用 Rootless Docker 时，按 [Docker 资源限制说明](https://docs.docker.com/engine/security/rootless/tips/#limiting-resources) 核对 cgroup v2、systemd 和控制器委派；上表是启动参数，实际生效情况依赖主机。

### 调整执行时间和回收策略

**联网和资源限制**

修改远端 systemd 服务的 `EnvironmentFile` 指向的 .env。已有部署需同时替换 server.py 和 zipline_upload.py，保留令牌、镜像和证书，不要重新运行 setup.sh。以下为默认值，容量单位为 MiB。

```dotenv
SANDBOX_NETWORK=none
SANDBOX_MAX_CONTAINERS=4
SANDBOX_CPUS=0.5
SANDBOX_MEMORY_MB=256
SANDBOX_PIDS=64
SANDBOX_TMP_MB=16
SANDBOX_SHM_MB=8
SANDBOX_NOFILE=256
```

需要联网时，在运行服务的同一个 Docker 引擎创建专用网桥，关闭容器间直接通信：

```sh
docker network create --driver bridge --opt com.docker.network.bridge.enable_icc=false qq-sandbox-net
```

将 `SANDBOX_NETWORK` 改为 `qq-sandbox-net`，等任务结束再重启服务。系统级服务用 `systemctl restart qq-sandbox`，用户级用 `systemctl --user restart qq-sandbox`。改回 none 并重启即可断网。服务启动时校验网桥，卷初始化容器始终离线。网络对全部获准聊天生效。网桥不限制互联网目的地，仍可能访问内网、宿主机和云元数据，也可能外传工作区文件。启用前在宿主机或上游配置出站访问控制，按需放行。不要接入业务网桥。内存和交换总额度同步调整。容器数包含空闲容器。命名卷容量须在存储层另行管理。

**时间设置**

远端 `~/qq-sandbox/.env` 的四项由 `setup.sh` 写入，单位均为秒。修改后重启 `qq-sandbox`。默认时间不得超过最大时间，所有值必须是正整数。工具目录会向模型公布实际默认值和上限。

```dotenv
SANDBOX_DEFAULT_SECONDS=60
SANDBOX_MAX_SECONDS=600
SANDBOX_IDLE_SECONDS=3600
SANDBOX_LIFETIME_SECONDS=86400
```

空闲时间从最近一次命令完成算起，持续调用不会刷新容器的总寿命。正在执行的脚本仍受自身超时限制。服务正常运行时每秒检查回收；异常退出时容器内的 sleep 提供兜底，时长为总寿命加最大执行时间再加 15 秒。后台子进程不会独立延长寿命。维护重启前请等待长任务结束。

云端外层 Compose 的 `.env` 可设置 `QQ_AGENT_SANDBOX_TIMEOUT_MS=630000`，单位为毫秒。通过上文 environment 传入后重建 Agent 容器。优先级为单个服务的 `timeoutMs`、云端环境变量、内置默认值。若配置里有 `"timeoutMs": 30000`，请删去该项或增大数值。建议至少比远端最大执行时间多留 30 秒，并同步检查代理超时。普通 MCP 调用仍限 30 秒，沙盒工具目录发现仍限 4 秒。

## 4. 自定义工具链

默认镜像提供 Bash 和 Python 3.13，不含 .NET SDK。工作容器离线、非 root、根文件系统只读。请在沙盒主机**构建镜像时**安装软件和依赖。不要把凭据、宿主机目录或运行所需的秘密写入镜像。请使用可信镜像，提供 `/bin/bash`、`/bin/sleep`、`/bin/chown`，不要声明额外的 VOLUME。镜像里预放在 /work 下的文件不会复制到命名卷。

### 可选示例 · .NET 10 SDK 与 Python

安装包附带 [image/Dockerfile](image/Dockerfile)，使用 [微软 .NET SDK 镜像](https://github.com/dotnet/dotnet-docker/blob/main/README.sdk.md) 加 Ubuntu 的 python3。Python 小版本可能与默认镜像不同。需要支持 Dockerfile heredoc 的 BuildKit。首次构建需主机能访问软件源。

```bash
cd ~/qq-sandbox
docker build -t qq-sandbox:dev-v1 ./image
docker image inspect qq-sandbox:dev-v1 --format '{{.Id}}'
```

在远端 `~/qq-sandbox/.env` 中新增或修改唯一一行，保留其他设置。

```dotenv
SANDBOX_IMAGE=qq-sandbox:dev-v1
```

已启动服务时执行 `systemctl --user restart qq-sandbox`，首次部署则继续第 1 节。服务只使用本地已有的镜像，不会自动拉取。换镜像时先等脚本结束；文件保留，旧进程和 /tmp 会丢失。回退时改回原镜像标签并重启。无需改云端 Compose。

可要求 Agent 在沙盒里执行以下脚本。工具描述不会自动列出新增的工具链，可在自设提示词里注明有 csrun。

```bash
set -e
python3 --version
dotnet --version
printf '%s\n' 'Console.WriteLine(6 * 7);' > /tmp/demo.cs
csrun /tmp/demo.cs
```

预期最后输出 42。示例的 `csrun` 使用 SDK 内置 Roslyn 编译小型 C# 文件，引用 .NET 10 标准库，不处理项目文件或 NuGet 还原。常规 `dotnet run` 冷启动较慢，必要时显式指定 `seconds`。依赖网络下载、交互输入、大型构建、常驻 Web 服务和高内存作业均不适合当前配置。

## 5. 排障和日常检查

| 现象 | 优先检查 |
|---|---|
| Web UI 未配置 MCP 服务 | 外层挂载是否指向 /app/config，文件名是否 mcp.json，JSON 是否有效，enabled 是否关闭 |
| 工具目录正常，聊天里没有工具 | 工具总开关、机器人准入、chats、工具名冲突和聊天是否触发模型。成功目录缓存 60 秒，沙盒发现失败缓存 15 秒，手动检查可刷新 |
| MCP 连接失败或 TLS 报错 | 检查容器路由、防火墙、服务监听 IP、证书有效期和 IP SAN。自签证书的客户端副本必须匹配，勿关掉 TLS 校验 |
| HTTP 401 或 403 | 401 检查两端令牌一致性及容器环境；403 检查 /mcp 路径、kind 和工作区标识。直接用浏览器打开 URL 不能验证工具调用 |
| 沙盒正忙 / 已达上限 | 同一聊天等当前任务结束。空闲容器也占 4 个名额，必要时在对应聊天重置闲置容器，保留文件 |
| 容器不可用 | 检查服务用户能否运行 Docker、镜像是否已下载、卷标签与驱动、残留同名容器及 /bin/chown。异常退出的容器可能仍在，先核对归属再停止 |
| timeout / output_limit | 缩小计算，分步保存进度，大输出写到 /work，只打印摘要。MCP 网络超时并不表示远端没有执行 |
| 文件突然不见 | 确认是否写进 /tmp，聊天、令牌、服务 ID、Docker context 和数据盘是否改变。先查旧卷，避免在新卷覆盖数据 |
| command not found / 无法装包 | 确认实际镜像和工具版本，回到第 4 节在构建时安装依赖 |
| 重启后脚本没继续 | 保留的是工作文件，进程、模型等待状态和未完成调用不会重放。检查已有结果后再决定是否重跑 |

**远端服务和资源**

```bash
systemctl --user status qq-sandbox --no-pager
journalctl --user -u qq-sandbox -n 80 --no-pager
docker ps -a --filter label=qq-agent.sandbox
docker volume ls --filter label=qq-agent.workspace=v1
docker system df -v
openssl x509 -in ~/qq-sandbox/sandbox.pem -noout -dates -ext subjectAltName
```

**云端工具目录**。下方命令使用容器已有的 Node，在容器内部读取控制台令牌，不打印令牌。状态接口 `GET /api/status` 的 `orchestrator.sandboxSessions` 列出后台等待的聊天和会话 ID。

```bash
cd /opt/compose/llbot-Agent
docker compose exec qq-agent node -e '
fetch("http://127.0.0.1:3210/api/mcp/check", {
  method:"POST", headers:{"x-console-token":process.env.QQ_AGENT_CONSOLE_TOKEN}
}).then(async r=>console.log(r.status,await r.json()))'
```

服务端使用 JSON-RPC 2.0 和 HTTP POST，协议版本 2025-06-18。客户端依次初始化、通知初始化完成、列出或调用工具。服务端支持 initialize、notifications/initialized、tools/list、tools/call 和 ping。客户端附加 Bearer 令牌及调用专用的 X-QQ-Workspace。沙盒工具发现最长约 4 秒。这里只提供两个沙盒工具，不能通过 MCP 管理宿主机 Docker。

## 6. 长期数据、备份和维护

远端每个工作区使用本地命名卷 `qq-sandbox-<摘要>`。客户端用沙盒令牌作 HMAC-SHA256 密钥，对服务 ID、换行符和聊天键计算工作区标识。远端对标识再做 SHA-256 生成卷名。聊天键示例为 `group:123` 和 `private:123`。同一服务、令牌和聊天键在同一 Docker 数据目录下会复用卷。多个 Agent 部署若复用相同参数，也会访问同一卷。

| 操作 | /work | /tmp 和进程 |
|---|---|---|
| 连续调用同一个存活容器 | 保留 | 可保留，Shell 状态不继承 |
| reset、超时、超限、空闲回收、正常重启服务或更换镜像 | 保留 | 清空 |
| 只重启云端 Agent | 保留 | 受远端容器寿命限制，正在等待的会话不会恢复 |
| 更换令牌、MCP 服务 ID 或聊天键 | 使用另一卷，原卷仍留在原主机 | 使用另一环境 |
| 主动删文件、删除卷、丢失 Docker 数据盘 | 可能永久丢失 | 不能用于恢复 |

[命名卷独立于容器生命周期](https://docs.docker.com/engine/storage/volumes/)。服务不会自动删除历史卷。空闲时卷可能没有容器引用，[清理所有未使用卷](https://docs.docker.com/reference/cli/docker/volume/prune/) 可能把这些长期数据也清掉。请配置磁盘监控、备份及主机侧容量管理。不要将工作区作为唯一副本。

### 对单个命名卷做离线备份

在目标聊天运行 `hostname`，用返回的容器短 ID 对照远端 `docker ps --filter label=qq-agent.sandbox`，核对容器名和卷名。记录目标卷名后，等待所有脚本完成，维护期间暂停新请求。以下操作会短暂停止整台沙盒服务。默认备份镜像需已在本地并含 tar。

```bash
(
set -eu
umask 077
VOL='替换为目标卷全名'
test "$(docker volume inspect -f '{{index .Labels "qq-agent.workspace"}}' "$VOL")" = v1
mkdir -p "$HOME/qq-backup"
OUT="$HOME/qq-backup/$VOL-$(date +%Y%m%d-%H%M%S).tar"
systemctl --user stop qq-sandbox
trap 'systemctl --user start qq-sandbox' EXIT
test -z "$(docker ps -q --filter "volume=$VOL")"
docker run --rm --pull=never --network=none --read-only \
  --mount "type=volume,src=$VOL,dst=/data,readonly,volume-nocopy" \
  python:3.13-slim-bookworm tar -C /data -cf - . > "$OUT"
tar -tf "$OUT" >/dev/null
systemctl --user start qq-sandbox
trap - EXIT
printf '已备份到 %s\n' "$OUT"
)
```

将备份加密保存到独立存储。恢复时先在目标聊天建立一个空工作区，核对卷名后停止服务，确认目标没有需要保留的文件。只使用自己验证过的归档。以下命令需自行替换卷名和备份路径，使用工作用户权限并拒绝覆盖同名文件。恢复失败时检查部分写入的内容后再决定下一步。

```bash
VOL='替换为已确认的空目标卷全名'
ARCHIVE='/path/to/verified.tar'
test "$(docker volume inspect -f '{{index .Labels "qq-agent.workspace"}}' "$VOL")" = v1 &&
test -z "$(docker ps -q --filter "volume=$VOL")" &&
docker run --rm -i --pull=never --network=none --read-only \
  --user=65534:65534 --cap-drop=ALL --security-opt=no-new-privileges \
  --mount "type=volume,src=$VOL,dst=/data,volume-nocopy" \
  python:3.13-slim-bookworm tar --keep-old-files --no-same-owner -C /data -xf - < "$ARCHIVE"
```

恢复成功后执行 `systemctl --user start qq-sandbox`，在对应聊天读回一个已知文件。定期演练恢复。证书到期或 IP 改变时更新两边的证书，保留沙盒令牌和服务 ID。必须轮换令牌时先备份，再将旧数据恢复到新标识对应的卷。

## 7. 开发者验证

在完整的 QQ Agent 源码根目录安装依赖后执行。Docker 集成测试需要 Python 3.10+、可用的 Docker 和预拉取的测试镜像。测试使用随机令牌和独立工作区。

```bash
node test/sandbox-async.mjs
docker pull python:3.13-slim-bookworm
npm run test:sandbox
```

前者检查同群消息、恢复顺序、中止及授权变更。后者检查鉴权、聊天隔离、并行执行、容器删除和超限后的文件保留。单独的远端安装包无需 Node，按第 1.4 节验收即可。
