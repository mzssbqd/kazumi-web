<div align="center">
  <img src="public/icon-192.png" width="92" alt="番映图标">
  <h1>番映 · Kazumi Web</h1>
  <p>基于 <a href="https://github.com/Predidit/Kazumi">Kazumi</a> 开发的非官方 Web 番剧播放器</p>
  <a href="#web-版的改进">功能</a> · <a href="#界面展示">界面展示</a> · <a href="#快速开始">快速开始</a> · <a href="docs/deployment.md">自部署</a> · <a href="#go-后端和性能对比">Go 性能对比</a> · <a href="#启用-ai-找番">配置 AI</a> · <a href="https://github.com/mzssbqd/kazumi-web/releases">下载源码</a> · <a href="docs/project-structure.md">开发导览</a>
</div>

在 iOS 上安装 Kazumi 有点麻烦。我想在 iPhone 和 iPad 上打开 Safari 就能追番，于是做了番映（FanYing）。

把番映[部署到自己的服务器](docs/deployment.md)后，手机、平板和电脑共用一个网址，有了新版也只需在服务器上更新一次。用同一账号登录，番单和观看进度会自动同步。电脑上没看完的那一集，换到手机就能接着看。

## Web 版的改进

[番剧时间轴与 AI 找番](#1-番剧时间轴与-ai-找番) · [多源弹幕](#2-多源弹幕) · [一键加源与自动换源](#3-一键加源与自动换源) · [首页推荐与多端适配](#4-首页推荐与多端适配) · [个人主页](#5-个人主页) · [管理后台](#6-自部署管理后台)

### 1. 番剧时间轴与 AI 找番

番映能识别别名和季数，把同一系列的正篇、短篇、OVA 和剧场版按首播日期排在**同一条番剧时间轴**上。比如搜「我内心的糟糕念头」，就能找到《我心里危险的东西》。点「第 2 季」切换到续作，点旁边的「剧场版」就能查看电影。系列较长时，可以左右滑动或用箭头翻页。

[![《我心里危险的东西》的时间轴依次列出第 1 季、推危短篇、第 2 季、剧场版和第 3 季，当前选中第 2 季](docs/screenshots/desktop-search.webp)](docs/screenshots/desktop-search.webp)

**AI 找番**支持[接入自己的模型 API](#启用-ai-找番)。忘了片名，可以直接问[小映](docs/screenshots/mobile-ask.webp)「女孩躲在纸箱里弹吉他，是哪部番？」有动画截图时，也可以点相机图标识别片名和集数。普通搜索和时间轴无需配置 AI。

### 2. 多源弹幕

[Kazumi 原版](https://github.com/Predidit/Kazumi#致谢)通过弹弹play 获取弹幕，但公开源码不包含原版的 API 密钥。为了让自己部署的站点也能直接看弹幕，我给番映的服务器版接入了**哔哩哔哩、巴哈姆特动画疯（Gamer）、Animeko 和爱奇艺**。

播放正篇时，番映按作品和集数自动匹配，把各来源的弹幕按时间合并。列表里能看到每条弹幕的来源，点击时间就能跳转。匹配有误时，可在「弹幕 → 在线匹配」里手动选集。

[![《夏目友人帐》第 1 集共加载 11,253 条弹幕，右侧列表显示筛选后的 10,450 条，进度条上方显示高能曲线](docs/screenshots/desktop-player.webp)](docs/screenshots/desktop-player.webp)

以《夏目友人帐》第 1 集为例，截图时从哔哩哔哩、爱奇艺和 Animeko 共加载了 **11,253 条弹幕**。去重并应用屏蔽词后，右侧列表保留了 **10,450 条**。演示画面使用[第一集官方剧照](https://www.natsume-anime.jp/introduction/series1)。

进度条上的高能曲线显示各段的弹幕密度。关闭画面弹幕后仍可查看曲线。个别来源暂时不可用时，已加载的弹幕会保留。断网后恢复连接，播放器会重试中断的自动匹配。

### 3. 一键加源与自动换源

1. **安装视频源**　在「设置 → 视频源 → 规则仓库」找到信任的规则，点「安装」即可启用。
2. **启用多个源**　在「已安装」里确认至少有两个源已启用，点右侧的「…」可以调整顺序。
3. **自动换源**　当前线路播放失败时，服务器版会尝试从其他源匹配同一集，并保留播放进度、手选弹幕和外挂字幕。[查看手机端换源示例](#安装视频源与自动换源)

[![规则仓库中已安装海风放映室和晴空剧场，点右侧的「安装」可添加其他视频源](docs/screenshots/desktop-rules.webp)](docs/screenshots/desktop-rules.webp)

**番映不预装视频源，也不提供影片。** 你可以[导入自己的规则](#播放第一段视频)或播放本地文件。

### 4. 首页推荐与多端适配

「发现」页每天轮换当季新番、近期佳作、经典和冷门作品，尽量避开过去一周推荐过的番。「猜你喜欢」由浏览器根据番单和观看记录挑选，开启无痕模式后会暂停使用这些偏好。

[![电脑端「发现」页并排展示每日精选的简介和剧照，下方是 AI 找番入口和片单](docs/screenshots/desktop-home.webp)](docs/screenshots/desktop-home.webp)

电脑上，简介与宽幅剧照并排显示，鼠标移到播放进度条就能预览画面。在[手机端首页](#每日精选分季搜索与-ai-找番)可以左右滑动切换推荐，播放时横滑定位、长按变速。「外观与首页」提供三种界面风格和八种主题色。

手机上点右下角的全屏按钮，视频会横向铺满网页，保留弹幕、字幕和高能曲线。轻点画面可显示或收起进度条，点左上角「退出」返回播放页。iPhone 用户也可在「播放设置」里选择「系统全屏」。

### 5. 个人主页

在自部署的账号版中，点电脑右上角的头像或手机底栏的「我的」打开**追番手帐**。最近观看列出最多六部番剧，点封面就能接着看。想找某天看过的那一集，可以在「观看足迹」里点带圆点的日期。收藏海报、评分和短评也在同一页。

[![演示账号的追番手帐，左侧是观看足迹日历，右侧是最近观看、我的收藏、评分与短评](docs/screenshots/desktop-journal.webp)](docs/screenshots/desktop-journal.webp)

点封面右上角的「主页样式」可切换到**海风展柜**或**屋顶放映室**。浏览器会为每个账号记住上次选择。[对比手机端三种样式](#追番手帐海风展柜与屋顶放映室)

### 6. 自部署管理后台

从 **v0.5.0** 起，想和朋友共用站点时，你可以在后台直接创建账号，也可以把一次性邀请链接发给对方，让对方自己设置登录名和密码。每个人都有独立的番单、观看进度和个人主页。

[![站点概览显示成员数、在线人数、今日访问、视频中转流量、近七天趋势和各项服务状态](docs/screenshots/desktop-admin-home.webp)](docs/screenshots/desktop-admin-home.webp)

在[成员管理](docs/screenshots/desktop-admin-members.webp)里可以重置密码、停用账号或调整 AI 权限。设备遗失时，可以在「登录会话」里让那台设备退出。后台还能查看操作日志、导出近 7 天或 30 天的统计数据、监控服务器资源，以及发布公告、设置邀请期限和视频中转策略。

**后台默认关闭**，关闭时播放器不发送后台统计事件。后台与个人主页分开，只有具备相应 SSH 权限的管理员才能打开。按[部署说明](docs/deployment.md#可选的-ssh-账号后台)启用后，在自己电脑的项目目录运行以下命令，将 `my-server` 换成 SSH 别名或 `用户名@主机名`。

```sh
npm run admin -- --host my-server
```

浏览器会自动打开后台。使用期间保持终端打开，结束时按 `Ctrl+C` 关闭隧道。

## Go 后端和性能对比

从 v1.0.0 起，可以用 Go 运行网页服务、视频中转、HLS 播放列表重写、弹幕和账号同步。已有的 Node.js 启动命令继续可用。感谢 [#1](https://github.com/mzssbqd/kazumi-web/issues/1) 提出的建议。

[下载完整 Excel 性能对比表](docs/backend-performance.xlsx?raw=1) · [测试方法与复测命令](docs/project-structure.md#后端性能测试) · [Go 自部署](docs/deployment.md#使用-go-后端)

在 Apple M1 Pro 上，用 v1.0.0 公开源码对照测试 72 个场景，每个场景交替运行 9 轮。两版各完成 **729,342 次操作，全部成功**。逐场景计算 Go 与 Node.js 的吞吐量之比，中位数为 **2.68 倍**。Go 在 70 个场景的 P95 延迟更低。

| v1.0.0 实测 | Node.js | Go |
| --- | ---: | ---: |
| 冷启动到首次响应，中位数 | 168.26 ms | 41.02 ms |
| 启动后常驻内存 | 114.59 MiB | 30.08 MiB |
| 首次重写 600 段 HLS 清单，P95 | 8.90 ms | 2.38 ms |
| 32 路并发读取 64 KiB，P95 | 10.84 ms | 2.28 ms |
| 中转 2 MiB 视频，P95 | 20.46 ms | 8.38 ms |
| 起播组合请求，P95 | 23.32 ms | 9.82 ms |
| 编辑个人资料，P95 | 6.96 ms | 7.03 ms |
| 备份片单，P95 | 7.27 ms | 8.07 ms |

P95 表示约 95% 的操作在这个时间内完成。表中取每轮 P95 的中位数。起播测试包含播放列表、视频首段、作品详情和弹幕，使用本地模拟源。实际播放还受网络、设备和片源影响。

编辑和备份在主测中稍慢，单独加测 21 轮时 Go 又略快。首轮冷启动也有差异，Go 用了 563 ms，Node.js 用了 213 ms。Excel 保留了各轮数据。

<details>
<summary>查看早期 Linux ARM64 单核测试结果</summary>

下面是 0.5.0 开发版在 Linux ARM64 虚拟机上的测试。两个后端轮流使用同一个 CPU 核心，客户端和模拟上游在另一核心上运行。每项取 15 轮中位数。

| 指标 | Node.js | Go |
| --- | ---: | ---: |
| 冷启动 | 323.66 ms | 39.72 ms |
| 启动后常驻内存 | 103.31 MiB | 24.63 MiB |
| 首次重写 600 段 HLS 清单，P95 | 21.34 ms | 5.99 ms |
| 32 路并发读取 64 KiB，P95 | 29.60 ms | 5.96 ms |
| 中转 2 MiB 视频，P95 | 48.83 ms | 23.16 ms |
| 起播组合请求，P95 | 60.74 ms | 22.89 ms |
| 成功操作数 | 1,929,555 / 1,929,555 | 1,929,555 / 1,929,555 |

另一次限额容器测试中，Go 读取登录页的吞吐量低了 2.3%。完整表格也列出了在线请求失败和测试条件。

</details>

## 界面展示

管理后台截图来自 v0.5.0，其余截图来自 v0.4.0。账号、统计数据、观看记录和视频源均为示例。点击图片可查看大图。

### 电脑端

[每日精选](docs/screenshots/desktop-home.webp) · [番剧时间轴](docs/screenshots/desktop-search.webp) · [多源弹幕](docs/screenshots/desktop-player.webp) · [规则仓库](docs/screenshots/desktop-rules.webp) · [追番手帐](docs/screenshots/desktop-journal.webp) · [站点概览](docs/screenshots/desktop-admin-home.webp) · [成员管理](docs/screenshots/desktop-admin-members.webp)

### 手机端

以下截图使用浏览器模拟手机屏幕截取。

#### 每日精选、分季搜索与 AI 找番

<p align="center">
  <a href="docs/screenshots/mobile-home.webp"><img src="docs/screenshots/mobile-home.webp" width="31%" alt="发现页的每日精选、AI 找番入口和继续观看"></a>
  <a href="docs/screenshots/mobile-search.webp"><img src="docs/screenshots/mobile-search.webp" width="31%" alt="在手机端时间轴上选中《我心里危险的东西》剧场版"></a>
  <a href="docs/screenshots/mobile-ask.webp"><img src="docs/screenshots/mobile-ask.webp" width="31%" alt="小映的 AI 找番对话入口"></a>
</p>

#### 放送时间表、作品详情与我的番单

<p align="center">
  <a href="docs/screenshots/mobile-calendar.webp"><img src="docs/screenshots/mobile-calendar.webp" width="31%" alt="按日期查看本周放送的番剧"></a>
  <a href="docs/screenshots/mobile-detail.webp"><img src="docs/screenshots/mobile-detail.webp" width="31%" alt="查看作品简介、剧集与评分"></a>
  <a href="docs/screenshots/mobile-shelf.webp"><img src="docs/screenshots/mobile-shelf.webp" width="31%" alt="按观看状态和类型筛选番单"></a>
</p>

#### 安装视频源与自动换源

<p align="center">
  <a href="docs/screenshots/mobile-rules.webp"><img src="docs/screenshots/mobile-rules.webp" width="31%" alt="1. 在手机端规则仓库安装晴空剧场"></a>
  <a href="docs/screenshots/mobile-installed.webp"><img src="docs/screenshots/mobile-installed.webp" width="31%" alt="2. 已安装并启用海风放映室和晴空剧场"></a>
  <a href="docs/screenshots/mobile-failover.webp"><img src="docs/screenshots/mobile-failover.webp" width="31%" alt="3. 第 1 集切换到晴空剧场，播放器提示已自动换源"></a>
</p>

#### 界面外观、倍速调节与播放设置

<p align="center">
  <a href="docs/screenshots/mobile-appearance.webp"><img src="docs/screenshots/mobile-appearance.webp" width="31%" alt="切换界面风格和主题色"></a>
  <a href="docs/screenshots/mobile-speed.webp"><img src="docs/screenshots/mobile-speed.webp" width="31%" alt="在播放器中拖动滑块调整倍速"></a>
  <a href="docs/screenshots/mobile-settings.webp"><img src="docs/screenshots/mobile-settings.webp" width="31%" alt="设置超分辨率、进度条预览和自动连播"></a>
</p>

#### 追番手帐、海风展柜与屋顶放映室

<p align="center">
  <a href="docs/screenshots/mobile-journal.webp"><img src="docs/screenshots/mobile-journal.webp" width="31%" alt="追番手帐以两列显示最近观看的六部番剧和播放进度"></a>
  <a href="docs/screenshots/mobile-coast.webp"><img src="docs/screenshots/mobile-coast.webp" width="31%" alt="海风展柜在海边列车封面下展示收藏海报"></a>
  <a href="docs/screenshots/mobile-night.webp"><img src="docs/screenshots/mobile-night.webp" width="31%" alt="屋顶放映室在夜景封面下横向展示可续播的番剧"></a>
</p>

## 快速开始

### 在 iPhone 或 iPad 上使用

先按[部署说明](docs/deployment.md)搭建 HTTPS 站点，再用 Safari 打开网址并登录。还可以从分享菜单选择「添加到主屏幕」，以后点一下番映图标就能打开。

### 在电脑上本地运行

准备 [Node.js 24](https://nodejs.org/) 和 Git，在终端运行以下命令。

```sh
git clone https://github.com/mzssbqd/kazumi-web.git
cd kazumi-web
npm ci
npm run build
npm start
```

打开 [http://127.0.0.1:4173](http://127.0.0.1:4173)。本机服务默认只接受这台电脑的连接。下次启动只需要在项目目录执行 `npm start`。

### 用 Go 启动本机版

准备 Go 1.25 或更高版本。在上面的仓库目录完成 `npm ci` 后，执行以下命令。已运行 Node.js 网页服务时，请先停止它，或用 `PORT` 改端口。

```sh
npm run go:build
npm run go:start
```

构建需要 Node.js 24。生成的 `.local/kazumi`（Windows 上是 `.local/kazumi.exe`）内置网页，可复制到相同系统和架构的电脑直接运行。启动后访问 [http://127.0.0.1:4173](http://127.0.0.1:4173)。动态解析需安装 Chrome 或 Chromium，AI 找番使用单独的 Node.js 服务。

### 播放第一段视频

- **本地文件**　在本机版的「打开视频」页面选择电脑上的视频文件。文件由浏览器直接读取。
- **媒体地址**　在「打开视频」输入有权访问的媒体地址。
- **按片名选集**　在[规则仓库安装视频源](#3-一键加源与自动换源)，或在「设置 → 视频源 → 导入」粘贴 JSON、`kazumi://` 链接或规则文件网址。打开作品详情，点击「播放」即可匹配分集。

匹配时，番映会把片名发送给已启用的来源。请仅使用有权访问的内容。想先试用规则功能，可以导入 [MDN 公开视频示例](test/fixtures/mdn-video.json)，在「打开视频」搜索 `multiple-video-formats`。

本机版可以导入 XML 或 JSON 弹幕文件，使用弹弹play 在线匹配需要另行配置密钥。播放器支持外挂字幕和 Anime4K 超分，超分需要 WebGL 2。电脑上按 `←` / `→` 快退或快进，按 `N` 播放下一集。

## 启用 AI 找番

启用后，可以从首页进入「AI 找番」与小映对话，也可以打开搜索框旁的 AI 开关，在普通搜索结果上方查看回答和继续追问。

按[本地运行步骤](#在电脑上本地运行)完成构建后，先停止正在运行的网页服务。在项目目录打开两个终端，分别运行以下命令。自部署用户请按[服务器 AI 配置](docs/deployment.md#启用-ai-找番)启动。

```sh
# 终端一
npm run ai

# 终端二（macOS 或 Linux）
KAZUMI_AI=1 npm start
```

使用 Go 时，在第二个终端把 `npm start` 换成 `npm run go:start`。Windows PowerShell 用户在第二个终端依次运行 `$env:KAZUMI_AI = "1"` 和 `npm start`。

打开「设置 → AI 设置」，填写公网 HTTPS API 地址、API Key 和模型名称。服务需兼容 OpenAI Chat Completions，模型需支持工具调用和 JSON 输出。**测试连接和对话可能产生费用。** 测试通过后点击「保存设置」。

提问时，所选模型服务会收到本次问题、最近三轮对话和检索到的公开作品资料。番映不会自动附上观看记录或视频源。本机版只在网页服务内存中保留配置，重启后需重新填写。服务器版按账号加密保存配置。

## 在多台设备上使用

| 使用方式 | 适合的场景 | 数据保存位置 |
| --- | --- | --- |
| 本机运行 | 播放本地文件、整理番单 | 当前浏览器。清理网站数据或更换浏览器前请先导出备份 |
| [自部署 HTTPS 站点](docs/deployment.md) | 手机和电脑接续观看，多个账号分别使用 | 番单、进度、个人资料和屏蔽词按账号保存。视频源、播放偏好与下载留在各设备 |

可以导出 JSON 备份、使用 WebDAV 保存副本，或与 Bangumi 同步收藏。合并前先检查预览，保留一份本地备份。仅在信任的服务器上填写 WebDAV 凭据。

远程站点需要登录。服务器中转会消耗部署者的带宽，直连播放受来源的跨域策略和浏览器支持的媒体格式限制。

## 开发与测试

前端使用 React、TypeScript 和 Vite。页面从 [src/main.tsx](src/main.tsx) 启动。后端入口分别为 [server/index.ts](server/index.ts) 和 [backend/main.go](backend/main.go)。模块分工、启动流程和测试依赖见[项目结构](docs/project-structure.md)。

```sh
npm run dev           # 在本机开发
npm run check         # TypeScript 类型检查
npm test              # 单元测试和接口测试
npm run build:server  # 打包带账号功能的服务端和网页
```

反馈问题时请附上版本号、浏览器、复现步骤和预期结果。请先移除日志中的账号、令牌、带签名的播放地址及个人记录。

## 来源与许可

番映基于 [Kazumi](https://github.com/Predidit/Kazumi) 开发，采用 [GPL-3.0](LICENSE)。mzssbqd 于 2026 年 12 月 18 日发布 Web 改编版，新增浏览器界面、播放控制、自部署登录与账号同步。

- [Anime4K](https://github.com/bloc97/Anime4K) 着色器和 [KazumiRules](https://github.com/Predidit/KazumiRules) 规则相关许可见 [Anime4K MIT](assets/shaders/LICENSE) 和 [KazumiRules MIT](public/kazumi-rules-license.txt)。标题字体为 [Noto Serif SC](public/fonts/OFL.txt) 子集。
- 作品资料由 [Bangumi](https://bgm.tv/) 等提供。平台和分集索引由 [bangumi-data](https://github.com/bangumi-data/bangumi-data) 与 [@wan0ge/bangumi-data](https://www.npmjs.com/package/@wan0ge/bangumi-data) 筛选、整理生成，遵循 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。
- 每日精选使用 [BangumiExtLinker](https://github.com/Rhilip/BangumiExtLinker) 的条目映射（CC BY 4.0）和 [TVmaze](https://www.tvmaze.com/api) 的图片元数据（CC BY-SA）。横图索引按 Bangumi 编号筛选整理。
- 在线封面、剧照、视频、字幕和弹幕归相应权利人所有。第三方服务的可用性和使用条件以各服务提供方为准。
