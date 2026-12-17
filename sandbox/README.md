# Agent 自主使用远程 Docker 沙盒

QQ Agent 通过 HTTPS 调用另一台 Linux 电脑上的 MCP 服务。模型只能传入脚本和秒数，服务按聊天分配专用容器。无需指令前缀或逐次确认。模型可以选择调用 `mcp_sandbox_exec`、`mcp_sandbox_reset`，也可以直接回复。没有授权、工具总开关关闭、无法发现服务时，Agent 沿用原来的本地操作限制。

## 远程 Linux 电脑

使用专用普通用户，准备 Python 3.10+、OpenSSL 和可运行 Linux 容器的 Docker CLI。建议采用 [Rootless Docker](https://docs.docker.com/engine/security/rootless/)，确认 CPU、内存、进程数限制在当前 cgroup 环境生效。服务进程本身能控制该用户的 Docker 守护进程，建议使用独立虚拟机或专用主机。不要把 Docker socket 挂到 QQ Agent 或工作容器，不要把 Docker API 暴露到公网。

以下示例假设这台电脑的 VPN 或内网地址为 `10.0.0.20`。先确认云端 QQ Agent 容器有路由能到达该地址。仅允许 QQ Agent 所在主机通过防火墙访问 TCP 8765。不同公网下建议先建立私有 VPN。不要将该 Python 服务直接开放给互联网。

把仓库的 `sandbox/` 目录复制到远端用户的 `~/qq-sandbox`。执行以下命令，使用远端实际接口 IP。

```bash
cd ~/qq-sandbox
sh setup.sh 10.0.0.20
mkdir -p ~/.config/systemd/user
install -m 644 qq-sandbox.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now qq-sandbox
systemctl --user status qq-sandbox
```

若 Rootless Docker 使用自定义 socket，在 `~/qq-sandbox/.env` 里设置 `DOCKER_HOST=unix:///run/user/实际UID/docker.sock`，然后重启用户服务。需要注销后仍运行时，请由管理员为该用户启用 linger。无 systemd 的环境可在同一目录前台运行 `set -a; . ./.env; set +a; python3 -B server.py`。

安装脚本预拉 Python 镜像，生成 365 天有效的 IP 证书和独立 256 位令牌，不覆盖已有文件。私钥 `sandbox.key` 仅保留在沙盒电脑。通过已验证的 SSH 连接传输公钥证书 `sandbox.pem` 和 `.env` 内单独一行 `QQ_AGENT_MCP_SANDBOX=…`。证书过期或 IP 改变时更新证书和客户端副本。服务默认绑定回环地址，非回环监听强制加载 TLS 证书。

## 云端 QQ Agent

使用已经包含这些改动的源码构建。以下路径针对外层 Compose 位于 `/opt/compose/llbot-Agent`、构建目录为 `./qq-agent/src` 的部署。

1. 把公钥证书放在 `./qq-agent/config/sandbox.pem`。将上面的令牌变量加入部署目录的 `.env`，保留原有控制台令牌。公钥证书和 JSON 需要容器的 node 用户可读。
2. 保留 `./qq-agent/config:/app/config:ro`。在 `services.qq-agent.environment` 追加以下配置。仓库自带 Compose 已有对应变量。

```yaml
QQ_AGENT_MCP_SANDBOX: "${QQ_AGENT_MCP_SANDBOX:?请配置沙盒令牌}"
```

3. 在 `./qq-agent/config/mcp.json` 使用 [mcp.example.json](mcp.example.json)。已有其他 MCP 服务时把示例的服务对象追加到现有 `servers` 数组。把 URL 换成与证书一致的实际 IP。`kind` 必须是 `sandbox`，客户端只给此类服务发送基于会话的工作区标识。不要关闭 TLS 验证。
4. 在外层部署目录执行：

```bash
docker compose config -q
docker compose up -d --build --no-deps qq-agent
```

5. 在「设置 → 工具与技能 → MCP 外部工具」检查连接，确认 `exec` 和 `reset`。此检查只发现工具，不创建容器。然后在已授权聊天里让 Agent 用 Python 将 6×7 写入 answer.txt，下一轮读回文件，再清空工作区。会话详情能看到实际调用和结果。

## 使用边界

- 示例的 `"chats": "allowed"` 沿用机器人会话准入策略，包括允许空名单的设置。一个群的所有成员共享该群工作区，群员可能影响工具执行和文件清理。需要限制时改用 `"chats": ["private:123456", "group:654321"]`。普通 MCP 服务仍要求具体会话列表。移除 `reset` 只能隐藏整箱重置操作，Bash 本身仍可改写工作文件。
- 工作区按服务 ID 和会话键生成 HMAC，模型不能选择其他聊天的容器。每个部署使用独立随机令牌。不要把令牌写入聊天、脚本、镜像或仓库。Agent 会把命令结果交给模型并存入会话，避免在沙盒内处理机密。
- 默认使用 `python:3.13-slim-bookworm`，具备 Bash 和 Python 标准库，离线运行。可由远端管理员提前准备兼容镜像并在 `.env` 设置 `SANDBOX_IMAGE`。镜像要带 `/bin/bash`、`/bin/sleep`，不应带密钥、宿主挂载或声明 VOLUME。
- 每次新开 Bash，工作目录为 `/work`。临时文件和未退出的进程可跨调用保留，环境变量和当前 Shell 状态不保留。最多 4 个工作区，不同工作区可并行执行，同一工作区忙时直接返回。空闲 30 分钟后回收，每分钟检查一次。单个容器设计寿命 4 小时。重置、超时、输出溢出、容器退出或服务正常重启会丢弃临时状态。服务异常退出后原容器可能保留至自行退出，使用 `docker ps --filter label=qq-agent.sandbox` 核对。
- 默认每次 10 秒，最大 15 秒，脚本最多 32768 字节，合并输出最多 12000 字节。取消 Agent 会话可能只中断网络请求，已开始的任务仍受远端限制。后台进程可能持续到工作区回收。每个容器限制 0.5 CPU、256 MiB 内存、64 个进程，`/work` 为 64 MiB 的 tmpfs，根文件系统只读。容器以非 root 用户运行，移除所有 Linux capabilities，使用 [Docker none 网络](https://docs.docker.com/engine/network/drivers/none/)。容器共享宿主内核，不能提供虚拟机级别的隔离。

## 后台执行

调用 `kind: "sandbox"` 的工具时，Agent 保留原会话并释放聊天和模型并发名额。新消息可先处理，结果返回后自动续接原会话，无需模型轮询。同一批次里排在沙盒之后的工具仍按顺序执行。每个聊天最多挂起一个任务，整个 Agent 最多挂起 8 个，超出时新调用直接报忙。远端工作区上限独立计算。

若前台正在处理同一聊天、已有待处理批次或并发名额已满，结果最多等 3 分钟再恢复。中止会话、全局暂停或撤销授权会阻止结果继续交给模型。等待状态只保存在内存中，重启后不会自动恢复。已调用沙盒的会话不会自动整轮重试，以免重复执行脚本。

更新 Agent 即可启用后台等待。要让不同聊天并行执行脚本，还需替换远端的 `server.py` 并重启 `qq-sandbox` 服务，重启会清空临时工作区。

## 本机测试

先拉取镜像，在仓库根目录执行 `npm run test:sandbox`。测试会启用临时回环服务和独立容器，检查鉴权、并行执行、隔离、跨调用文件、重置、超时和输出限制。不会读取正式服务令牌或业务数据。
