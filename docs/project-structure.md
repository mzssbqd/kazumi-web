# 项目结构

```text
kazumi-web/
├── package.json、package-lock.json    运行命令与锁定的依赖
├── index.html、vite.config.ts         网页入口、构建模式、静态资源与离线清单
├── src/
│   ├── main.tsx、server-main.ts       应用框架与账号版启动入口
│   ├── data/                          作品模型、浏览器存储、账号与备份合并
│   ├── ui/                            发现、搜索、详情、番单、个人主页和设置
│   ├── rules/                         规则导入校验、匹配和分集解析
│   ├── player/                        播放、换源、弹幕、字幕、投屏与缓存
│   └── sw.js                          离线资源与媒体范围请求
├── go.mod、go.sum、assets*.go          Go 依赖、共享索引和内嵌网页
├── backend/
│   ├── main.go、http.go               本机、局域网和登录模式入口
│   ├── media.go、network.go           视频中转、HLS 重写和上游请求
│   ├── metadata.go、danmaku.go        作品资料与弹幕
│   └── login.go、members.go、admin.go 登录、成员与 SSH 管理后台
├── server/
│   ├── daily.ts                       每日精选、图库匹配与按日缓存
│   ├── ask-api.ts、ask-keys.ts        AI 请求转发、模型配置与账号密钥
│   ├── ask/                           对话服务、公开作品检索和系列整理
│   ├── index.ts、hosting.ts           网页服务、接口分发与请求来源检查
│   ├── login.ts、profile-api.ts       登录会话与账号资料接口
│   ├── admin.ts、members.ts           SSH 管理后台、成员登录与邀请注册
│   ├── operations.ts                  会话、统计、监控、日志和站点设置
│   ├── profiles.ts                    账号隔离、持久化与恢复点
│   ├── metadata.ts、network.ts         作品资料、请求校验与 WebDAV
│   └── media.ts、danmaku.ts           媒体中转与弹幕查询
├── assets/shaders/、public/           着色器、图标、字体和许可
├── scripts/                           服务端打包和分集索引生成
│   ├── build-go.mjs、build-server.mjs  两个后端的构建入口，共用 server-bundle.mjs
│   └── admin.mjs                      本机 SSH 隧道与浏览器启动器
├── compose.go.yaml                    可选的 Go 网页服务配置
├── compose.admin.yaml                 可选的管理后台配置
├── compose.server.yaml、login.caddy   容器与 HTTPS 网关模板
├── compose.ai.yaml                    可选的 AI 检索服务配置
├── test/                              单元测试、示例规则与浏览器回归
└── docs/                              部署和开发说明
```

Go 版从 `backend/main.go` 启动。本机模式内嵌网页，带账号的服务器模式通过私有套接字与网关通信。两种实现使用同一套前端、媒体接口、账号存储格式和 AI 服务。

Node.js 本机版由 `server/index.ts` 提供 `dist/` 与 API。账号版由 `server/login.ts` 启动登录和业务服务，`src/server-main.ts` 确认会话并加载资料后进入主界面。两种模式共用 `src/ui/pages.tsx` 的路由。作品和播放记录的类型见 `src/data/model.ts`，存储入口在 `store.ts`，数据合并在 `sync.ts`。

首页由 `src/data/useDaily.ts` 在浏览器中挑选每日作品。普通搜索由 `src/data/search.ts` 识别别名和季度，`src/ui/results.tsx` 展示结果。启用 AI 后，`src/ui/ask.tsx` 通过 `/api/ask` 请求独立的 `server/ask/service.ts` 服务。

账号版的个人主页由 `src/ui/center.tsx` 和 `src/ui/center.css` 渲染。三种样式共用 `src/data/overview.ts` 汇总的收藏、短评和播放记录。`src/data/prefs.ts` 指定默认样式。封面插画按需加载，作品海报只读取本机缓存，缺图时按片名排版。

播放请求从 `src/player/watch.tsx` 进入，`src/rules/extract.ts` 查找匹配分集，`src/player/failover.ts` 核对候选来源。`stage.tsx` 负责画面和交互，`playback.ts` 管理媒体加载。`overlay.tsx` 和 `danmaku.ts` 处理弹幕匹配、恢复和绘制，`scrub.tsx` 显示高能曲线与进度预览。

## 后端性能测试

[完整性能对比表](backend-performance.xlsx?raw=1)收录了 1.0.0 公开版的测量结果，也保留了 0.4.0 和 0.5.0 开发阶段的记录。测试客户端对两版使用相同的请求、片段内容和模拟上游，交替运行 Node.js 与 Go。各场景独立统计成功数、每秒完成次数、延迟分位数和进程常驻内存。起播组合测试包括媒体首段、作品详情和弹幕。吞吐倍数按每组 Go 吞吐量除以 Node.js 吞吐量计算，再取各组中位数。

在仓库根目录安装 Node.js 24 和 Go 1.25 或更高版本，运行以下命令。建议在空闲测试机执行，勿向正式站施压。

```sh
npm ci
npm run go:build
npm run go:test
npm run go:parity
npm run go:members
npm run go:bench
```

`go:parity` 对照接口、媒体字节、会话与一起看。`go:members` 用临时账号验证两版数据库互读。`go:bench` 默认跑 7 轮，结果写入 `.local/go-benchmark.json`。安装 Chromium 后可加 `-- --chromium` 测动态解析。单独运行 `npm run go:parity -- --sustained` 可复测连续 HLS 转发。

Excel 的前三张表是 v1.0.0 公开版。主测在 Apple M1 Pro 上运行，使用 macOS ARM64、Node.js 24.22.2 和 Go 1.27.3，Go 并行度为 3。按以下命令复测。需要为测试进程提供可执行的 Chromium 路径。

```sh
npx playwright install chromium
export KAZUMI_CHROMIUM="$(node --input-type=module -e "import { chromium } from 'playwright'; console.log(chromium.executablePath())")"
BENCH_GOMAXPROCS=3 BENCH_ROUNDS=9 npm run go:bench -- --chromium
```

主测的 72 项中，两版各完成 729,342 次操作。程序会在任一项吞吐量下降、P95 升高或成功数不足时返回非零退出码，仍会保存完整结果。本次主测中，Go 编辑资料和备份片单的 P95 分别增加 0.07 ms 和 0.80 ms。冷启动按进程创建到首次接口响应计时，包含首轮较慢的数据。

初测的 7 轮与另一次浏览器回归有重叠，写入片单时 Go 的 P95 较高。主测避开了这次回归。此外，分别用下列命令加测写入、编辑和备份，每版每项各 4,200 次，全部成功。两条命令都会写入 `.local/go-benchmark-filtered.json`，请在第二条命令前保存第一份结果。

```sh
BENCH_GOMAXPROCS=3 BENCH_ROUNDS=21 BENCH_SCALE=5 BENCH_FILTER='^profile write$' npm run go:bench -- --chromium
BENCH_GOMAXPROCS=3 BENCH_ROUNDS=21 BENCH_SCALE=5 BENCH_FILTER='^profile (edit|backup)$' npm run go:bench -- --chromium
```

在有两个可用逻辑核心的 Linux 测试机上，可用以下方式将负载生成器与服务分到不同的核心。按实际允许的 CPU 编号调整 0 和 1。

```sh
BENCH_ROUNDS=15 BENCH_SCALE=1.5 BENCH_GOMAXPROCS=1 BENCH_BACKEND_CPU=1 taskset -c 0 npm run go:bench -- --strict
```

严格检查会报告任一指标的退步，包括极小的计时差异。请同时查看成功次数和延迟绝对值。模拟上游不含公网、模型生成或真实片源等待。不同硬件、操作系统、存储介质和负载会影响复测结果。

## 浏览器回归

先按[快速开始](../README.md#快速开始)安装依赖。浏览器测试使用本机回环服务、临时目录和模拟数据，需准备 FFmpeg 与 OpenSSL。

```sh
npx playwright install chromium webkit
npm run test:browser
npm run go:browser
npm run test:failover
npm run test:resources
node test/center.browser.mjs .local/failover
```

登录回归还需安装 Caddy 2。执行 `npm run build:server` 后，将下面的路径替换为终端实际输出的目录。

```sh
npm run test:login -- .local/server-XXXXXX
```
