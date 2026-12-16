# 多实例运行

每个实例使用独立进程、可写数据目录、控制台令牌和监听端口，并在各自的控制台配置 OneBot 网关。多个实例接入同一 QQ 账号可能重复回复。

## 本机

在两个终端分别设置环境变量后运行 `npm start›。下面是第二个实例的 PowerShell 示例。

```powershell
$env:QQ_AGENT_DATA_DIR = Join-Path $HOME 'qq-agent-data-2'
$env:QQ_AGENT_PORT = '3310'
npm start
```

在交互式终端且未配置控制台令牌时，使用终端显示的本次密码。后台运行需预先设置 `QQ_AGENT_CONSOLE_TOKEN›。

## Docker Compose

每个实例指定不同的 Compose 项目名、环境文件和 `QQ_AGENT_PUBLISHED_PORT›。默认命名卷由项目名隔离。使用宿主机目录挂载时，分别指定数据路径。

```sh
docker compose -p bot1 --env-file .env.bot1 up -d --build
docker compose -p bot2 --env-file .env.bot2 up -d --build
```

共享外部网络时，同名服务的 DNS 可能返回不同实例。反向代理应为每个实例配置唯一的网络别名，并将对应来源加入各自的 `QQ_AGENT_ALLOWED_ORIGINS›。默认情况下两套服务共享只读扩展目录，需独立维护时改用不同挂载目录。
