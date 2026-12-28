# 部署带账号的番映

这套配置适用于有域名的 Linux 主机。准备 Node.js 24、Docker Compose 和支持 `basic_auth` 的 Caddy 2。应用通过 Unix 套接字与 Caddy 通信，只有 Caddy 接收外部 HTTPS 连接。请先把域名解析到主机并准备好证书或自动签发条件。

## 构建与目录

在仓库根目录执行以下命令。

```sh
npm ci
npm run build:server
cp -n .env.example .env
```

将终端输出的 `.local/server-*` 目录整体复制到服务器独立的版本目录。把同一版本的 `compose.server.yaml` 和填写好的 `.env` 放在服务器同一目录，另将 `login.caddy` 交给 Caddy 管理。已有配置时请保留原文件。

| 变量 | 填写内容 |
| --- | --- |
| `KAZUMI_PUBLIC_ORIGIN` | 对外 HTTPS 地址，如 `https://player.example.org`，不带路径 |
| `KAZUMI_RELEASE` | 构建目录的宿主机绝对路径，包含 `dist/`、`ai/`，以及 Node.js 版的 `server/` 或 Go 版的 `kazumi` |
| `KAZUMI_RUN_DIR` | 应用和 Caddy 共用的私有套接字目录 |
| `KAZUMI_PROFILE_DIR` | 独立的持久化资料目录，放在构建目录之外 |

提前创建后两个目录，属主和组为 `62087:62087`，权限为 `0700`。容器以此身份运行。Caddy 也需要能在套接字目录内创建和访问文件，例如让网关进程使用相同的 UID。账号文件和证书只挂给网关。不要在不同用户间共享资料目录或开放套接字权限。

## 账号与 HTTPS 入口

用 `caddy hash-password` 交互式生成密码散列。单独创建网关可读的账号文件，每行填写一个用户名、一个空格和对应的散列值。每位使用者分配独立账号，同名登录会共享资料。

在 Caddy 进程环境中设置 `KAZUMI_ACCOUNTS` 指向账号文件，`KAZUMI_GATE_DIR` 指向网关看到的套接字目录。它与宿主机的 `KAZUMI_RUN_DIR` 对应同一目录。以下示例假设模板位于 `/etc/caddy/login.caddy`。

```caddyfile
import /etc/caddy/login.caddy

player.example.org {
    import kazumi_login
}
```

将域名替换为实际域名，验证并加载 Caddy 配置。确认网关已创建 `verify.sock`，在 Compose 文件旁执行以下命令。

```sh
docker compose -f compose.server.yaml up -d --wait web
```

用无痕窗口打开站点，确认匿名访问首页会进入登录页，未登录请求 `/api/profile` 返回 401。登录后收藏一部作品，在另一台设备用同一账号确认同步。退出后再换账号检查资料隔离。

## 使用 Go 后端

Go 和 Node.js 共用网关、账号数据库、片单和备份格式。切换会使当前登录会话失效。已有站点请先备份资料目录、网关账号文件、`.env` 和 AI 加密密钥，保留旧构建与原 Compose 文件。避免两个实例同时写入同一份资料。

在构建机安装 Node.js 24 和 Go 1.25 或更高版本。下例生成 Linux x86-64 包，ARM64 主机将 `amd64` 换成 `arm64`。

```sh
npm ci
GOOS=linux GOARCH=amd64 npm run go:server
```

将输出的整个目录复制到服务器，保留 `kazumi` 的执行权限。将 [compose.go.yaml](../compose.go.yaml) 放到基础配置旁，把 `KAZUMI_RELEASE` 指向新目录。Caddy 网关按上节配置。下面的第一条命令适用于只运行网页服务的站点。已有管理后台或 AI 时，保留对应的配置文件和环境变量。

```sh
# 基础站点
docker compose -f compose.server.yaml -f compose.go.yaml up -d --wait web

# 同时启用 SSH 管理和 AI 找番
docker compose -f compose.server.yaml -f compose.go.yaml -f compose.admin.yaml -f compose.ai.yaml up -d --wait web ask
```

只启用其中一项时，省去另一项的配置文件。没有 AI 时也去掉最后的 `ask` 服务名。下文给出的命令采用 Node.js，在 Go 站点上需在 `-f compose.server.yaml` 后保留 `-f compose.go.yaml`。AI 模型调用始终由独立的 Node.js 容器处理。

启动后确认登录、收藏同步、播放和退出都正常。需要回退时停止新容器，恢复上一版 `KAZUMI_RELEASE` 及配套 Compose 文件组合，再启动原服务。已经产生新进度时，保留当前资料，先检查兼容性，避免用旧备份覆盖新数据。

## 可选的 SSH 账号后台

**默认关闭。** 只使用原有 Caddy 账号时，可以跳过本节。关闭后台时，播放器不会发送播放统计事件，番单和观看进度仍按账号同步。启用后，后台只监听独立的 Unix 套接字，无需开放管理端口，也无需为管理页面配置 HTTPS 路由。

### 在服务器启用

将 [compose.admin.yaml](../compose.admin.yaml) 放在 `compose.server.yaml` 旁。为管理套接字和票据创建专用目录，属主为应用的 UID 62087。下面的 `fanying-admin` 是示例组名，请换成**只有 SSH 管理员加入的私有组**，确保该用户能穿过上级目录。不要把管理目录挂载给网关。

```sh
sudo install -d -o 62087 -g fanying-admin -m 2710 /srv/fanying/admin
```

在服务器的 `.env` 中补充以下两项。将示例登录名改为**所有现有 Caddy 账号名**，用英文逗号分隔，防止成员注册占用已有名称。以后新增网关账号时也要更新这份名单并重建网页服务。

```dotenv
KAZUMI_ADMIN_DIR=/srv/fanying/admin
KAZUMI_GATEWAY_USERS=owner,friend
```

根据所需功能选择一条启动命令。以后重建服务时继续带上相同的 Compose 文件。省略管理配置后，通过后台创建或邀请注册的成员将无法登录。

```sh
# 仅启用后台
docker compose -f compose.server.yaml -f compose.admin.yaml up -d --wait web

# 同时启用后台和已配置的 AI 找番
docker compose -f compose.server.yaml -f compose.admin.yaml -f compose.ai.yaml up -d --wait web ask
```

### 从自己的电脑打开

在 macOS、Windows 或 Linux 上准备 Node.js 24 和 OpenSSH 客户端。先用 `ssh my-server` 登录一次，核对服务器指纹，确认 SSH 密钥或代理可以免交互登录，然后退出。服务器需允许转发到 Unix 套接字。将以下命令中的 `my-server` 替换为你的 SSH 别名或 `用户名@主机名`，在本机源码根目录执行。

```sh
npm run admin -- --host my-server --check
npm run admin -- --host my-server
```

第一条命令检查 SSH、票据读取权限和后台连通性，完成后自动断开。第二条命令将本机 `127.0.0.1:25775` 转发到服务器的 `accounts.sock`，读取一次性票据并打开默认浏览器。后台会话有效期为两小时。不要分享登录网址或票据。使用完毕后点「退出后台」，再按 `Ctrl+C` 关闭隧道。

服务器目录与示例不同时，用 `--dir` 指定宿主机上的绝对路径。用 `--ssh-port` 指定服务器 SSH 端口，用 `--port` 更换被占用的本机端口（1024 至 65535）。例如下方命令使用自定义目录和端口。

```sh
npm run admin -- --host my-server --dir /opt/fanying/admin --ssh-port 2222 --port 25800
```

### 管理功能与数据范围

- **成员管理** 支持直接开户、修改登录名、重置密码、停用、恢复、设置备注和 AI 权限。修改登录名、重置密码和停用会结束该成员的全部会话。原有网关账号继续在 Caddy 管理。
- **邀请管理** 提供 1 小时至 7 天的单次邀请，可备注用途、查看注册结果和撤销未使用的链接。链接原文仅在生成时返回，请立即复制并私发。
- **登录会话** 列出设备、最近活动和过期时间。可结束单个会话或让指定账号退出全部设备。近 5 分钟有验证请求的账号计入在线人数。
- **使用统计** 保留近 30 天的数据，可选择 7 天或 30 天并导出 CSV。访问次数按整页加载统计，播放次数按主播放器首次开始播放统计。无痕模式、DNT 和 GPC 下不发送播放事件。服务端仍统计登录、请求和中转用量。操作日志保留最近 1000 条，页面和导出显示最近 500 条。
- **服务器监控** 显示主机负载、网页进程和容器资源、资料盘可用容量及服务套接字连通性。中转用量按媒体响应发送字节估算，直连流量由浏览器单独处理。
- **站点设置** 可发布登录页公告，调整注册开关、邀请时长、登录时长、会话数量上限、AI 和中转开关、每日中转流量提醒。关闭中转可能中断正在中转的视频。登录时长和数量上限在新登录时应用。

## 启用 AI 找番

基础部署默认关闭 AI。要启用它，将同一版本的 [compose.ai.yaml](../compose.ai.yaml) 放在 `compose.server.yaml` 旁，确认构建目录包含 `ai/service.mjs`，并使用同一版本的 `login.caddy` 转发 `/api/ask`。

在服务器的 `.env` 中增加两个变量，限制该文件仅管理员可读。

| 变量 | 填写内容 |
| --- | --- |
| `KAZUMI_AI_DIR` | 用于检索服务套接字的独立空目录绝对路径。属主和组为 `62087:62087`，权限为 `0700`，与网关及资料目录分开 |
| `KAZUMI_AI_SECRET` | 用 `openssl rand -hex 32` 生成的独立加密密钥。请单独备份并在升级时保留，丢失后无法解密已保存的模型配置 |

只启用 AI 时按下方命令启动。已启用管理后台时，请使用[同时启用两项功能的命令](#在服务器启用)。重建网页服务会使现有会话退出。

```sh
docker compose -f compose.server.yaml -f compose.ai.yaml up -d --wait web ask
```

登录后，每位用户在「设置 → AI 设置」中填写自己的模型地址、API Key 和模型名称。模型配置按账号加密保存在资料目录的 `ai-keys/` 下。费用和对话数据的使用范围见 [AI 找番说明](../README.md#启用-ai-找番)。

## 数据与升级

从 v0.4.0 升级时，先停止写入并备份资料目录、`.env`、Caddy 账号文件和已有的 AI 加密密钥。保留原有配置，按上面的步骤构建新版本并更新 `KAZUMI_RELEASE`。继续使用原有网关账号无需迁移。按需添加后台配置，重启后检查原账号登录、番单和观看进度。

启用后台后，备份需覆盖资料目录中的 `accounts/members.sqlite`（含密码散列、邀请摘要和管理数据）。请在服务停止后备份整个资料目录，妥善保管备份。无需备份管理目录中的临时套接字和登录票据。

- 不要设置绕过网关直接访问应用的路径。关闭请求体日志，避免记录 Cookie、Authorization 和 WebDAV 凭据。账号目录和备份按个人数据保护。
- 首页每日精选默认使用 TVmaze。可在服务端环境中分别设置 `TMDB_READ_TOKEN` 和 `FANART_API_KEY`，增加高清横图来源。部署前请核对图库使用条件，密钥仅放在服务器上。
- 使用弹弹play 在线弹幕时填写自己的 `DANDANAPI_APPID` 和 `DANDANAPI_KEY`，也可直接导入本地弹幕。
- 升级前备份资料目录并保留上一版构建。更新 `KAZUMI_RELEASE`、Compose 和网关模板后重新启动。回退时恢复上一版配套文件。任何时刻只运行一个写入资料目录的应用实例。重启后需重新登录。
