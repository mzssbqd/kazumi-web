<div align="center">
  <img src="public/icon-192.png" width="92" alt="番映图标">
  <h1>番映 · Kazumi Web</h1>
  <p>基于 <a href="https://github.com/Predidit/Kazumi">Kazumi</a> 开发的非官方 Web 番剧播放器</p>
  <a href="#快速开始">快速开始</a> · <a href="docs/deployment.md">自部署</a> · <a href="#启用-ai-找番">配置 AI</a> · <a href="https://github.com/mzssbqd/kazumi-web/releases">下载源码</a> · <a href="docs/project-structure.md">开发导览</a>
</div>

在 iOS 上安装 Kazumi 有点麻烦。我想在 iPhone 和 iPad 上打开 Safari 就能追番，于是做了番映（FanYing）。

把番映[部署到自己的服务器](docs/deployment.md)后，手机、平板和电脑共用一个网址，有了新版也只需在服务器上更新一次。用同一账号登录，番单和观看进度会自动同步。电脑上没看完的那一集，换到手机就能接着看。

## Web 版的改进

[番剧时间轴与 AI 找番](#番剧时间轴与-ai-找番) · [多源弹幕](#多源弹幕) · [一键加源与自动换源](#一键加源与自动换源) · [首页推荐与多端适配](#首页推荐与多端适配)

### 番剧时间轴与 AI 找番

在 Kazumi 里找续作时，正篇、剧场版和短篇混在搜索结果里，很难一眼看出哪部是第二季。番映会识别别名和季数，把同一系列的正篇排在**番剧时间轴**上，剧场版和短篇单独列在下方。

比如搜「我内心的糟糕念头」，也能找到《我心里危险的东西》。点时间轴上的「第 2 季」，海报、集数和开播日期就会切换到第二季，点「播放」即可观看。

![按别名搜索，时间轴展示各季开播年月，下方单列短篇和剧场版](docs/screenshots/desktop-search.webp)

忘了片名，可以打开 **AI 找番**，把记得的情节讲给小映听。比如「女孩躲在纸箱里弹吉他，是哪部番？」找到之后还能接着问「有类似的番吗？」

小映可以[使用你自己的模型 API](#启用-ai-找番)。普通搜索和时间轴无需配置 AI。搜索结果可以按类型和年份筛选、按评分排序。手头只有一张动画截图时，可以点相机图标识别片名和集数。

<p align="center">
  <a href="docs/screenshots/mobile-search.webp"><img src="docs/screenshots/mobile-search.webp" width="32%" alt="手机端搜索与分季时间轴"></a>
  <a href="docs/screenshots/mobile-ask.webp"><img src="docs/screenshots/mobile-ask.webp" width="32%" alt="向小映描述剧情或询问续作"></a>
  <a href="docs/screenshots/mobile-ai-settings.webp"><img src="docs/screenshots/mobile-ai-settings.webp" width="32%" alt="AI 设置中的 API 地址、密钥和模型名称"></a>
</p>

### 多源弹幕

[Kazumi 原版](https://github.com/Predidit/Kazumi#致谢)通过弹弹play 获取弹幕，但公开源码不包含原版的 API 密钥。为了让自己部署的站点也能直接看弹幕，我给番映的服务器版接入了**哔哩哔哩、巴哈姆特动画疯（Gamer）、Animeko 和爱奇艺**。

播放正篇时，番映按作品和集数自动匹配，把各来源返回的弹幕按时间合并。弹幕列表会标出每条弹幕的来源，点击时间可以跳到对应片段。自动匹配有误时，可以在「弹幕 → 在线匹配」里手动选集。

![播放器右侧合并显示 Bilibili、Gamer、Animeko 和爱奇艺的示例弹幕](docs/screenshots/desktop-player.webp)

图中用示例弹幕演示四个来源的合并效果。本机版可导入 XML 或 JSON 弹幕文件，使用弹弹play 在线匹配需另行配置密钥。

### 一键加源与自动换源

打开「设置 → 视频源 → 规则仓库」，找到信任的规则，点「安装」就能启用。在「已安装」里可以调整视频源的顺序，或暂时停用某个源。

启用多个视频源后，如果当前线路播放失败，服务器版会尝试从其他源匹配**同一集**，并保留播放进度。下图里，「海风放映室」未能播放第 1 集，播放器自动换到了「晴空剧场」的第 1 集。

<p align="center">
  <a href="docs/screenshots/mobile-rules.webp"><img src="docs/screenshots/mobile-rules.webp" width="32%" alt="在规则仓库一键安装视频源"></a>
  <a href="docs/screenshots/mobile-installed.webp"><img src="docs/screenshots/mobile-installed.webp" width="32%" alt="已安装的两个示例视频源均已启用"></a>
  <a href="docs/screenshots/mobile-failover.webp"><img src="docs/screenshots/mobile-failover.webp" width="32%" alt="第 1 集切换到晴空剧场，播放器提示已自动换源"></a>
</p>

**番映不预装视频源，也不提供影片。** 图中的《海风来信》和视频源仅用于演示。你也可以[导入自己的规则或播放本地文件](#播放第一段视频)。

### 首页推荐与多端适配

「发现」页每天轮换当季新番、近期佳作、经典和冷门作品，尽量避开过去一周推荐过的番。「猜你喜欢」由浏览器根据番单和观看记录挑选，开启无痕模式后会暂停使用这些偏好。

电脑上，简介和宽幅剧照并排显示。手机上，剧照放在片名上方，左右滑动就能切换推荐。界面有三种风格和八种主题色，播放器控件也会跟着换色。

<p align="center">
  <a href="docs/screenshots/desktop-home.webp"><img src="docs/screenshots/desktop-home.webp" width="75%" alt="电脑端首页的每日精选、AI 找番和片单"></a>
  <a href="docs/screenshots/mobile-home.webp"><img src="docs/screenshots/mobile-home.webp" width="20%" alt="手机端纵向排列的每日精选与片单"></a>
</p>

电脑上把鼠标移到进度条就能预览画面，按 `←` / `→` 快退或快进，按 `N` 播放下一集。手机上横滑定位，长按临时倍速播放。播放器还支持外挂字幕和 Anime4K 超分，超分需要设备支持 WebGL 2。

<details>
<summary>放送时间表、作品详情与我的番单</summary>

按放送日查看本周更新，打开详情查看分集、角色和讨论。把作品标为想看、在看或看过，还可以评分、写短评。下图使用「柔和圆角」和「樱花」主题色。

<p align="center">
  <a href="docs/screenshots/mobile-calendar.webp"><img src="docs/screenshots/mobile-calendar.webp" width="32%" alt="手机端按日期查看放送时间表"></a>
  <a href="docs/screenshots/mobile-detail.webp"><img src="docs/screenshots/mobile-detail.webp" width="32%" alt="手机端查看作品评分、简介和剧集"></a>
  <a href="docs/screenshots/mobile-shelf.webp"><img src="docs/screenshots/mobile-shelf.webp" width="32%" alt="手机端按追番状态和分类筛选番单"></a>
</p>

</details>

<details>
<summary>界面风格、倍速调节与播放手势</summary>

在「设置 → 外观与首页」切换经典漫画、柔和圆角或简约直角。在「播放与手势」调整默认倍速、进度条预览和自动连播。

<p align="center">
  <a href="docs/screenshots/mobile-appearance.webp"><img src="docs/screenshots/mobile-appearance.webp" width="32%" alt="界面风格与八种主题色"></a>
  <a href="docs/screenshots/mobile-speed.webp"><img src="docs/screenshots/mobile-speed.webp" width="32%" alt="手机播放器的倍速滑块与弹幕列表"></a>
  <a href="docs/screenshots/mobile-settings.webp"><img src="docs/screenshots/mobile-settings.webp" width="32%" alt="播放与手势设置中的超分辨率、进度条预览和自动连播"></a>
</p>

</details>

以上截图来自番映 v0.3.0，手机界面使用 Chrome 移动视口截取。点击图片可查看大图。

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

### 播放第一段视频

- **本地文件**　在本机版的「打开视频」页面选择电脑上的视频文件。文件由浏览器直接读取。
- **媒体地址**　在「打开视频」输入有权访问的媒体地址。
- **按片名选集**　在[规则仓库安装视频源](#一键加源与自动换源)，或在「设置 → 视频源 → 导入」粘贴 JSON、`kazumi://` 链接或规则文件网址。打开作品详情，点击「播放」即可匹配分集。

匹配时，番映会把片名发送给已启用的来源。请仅使用有权访问的内容。想先试用规则功能，可以导入 [MDN 公开视频示例](test/fixtures/mdn-video.json)，在「打开视频」搜索 `multiple-video-formats`。

## 启用 AI 找番

启用后，可以从首页进入「AI 找番」与小映对话，也可以打开搜索框旁的 AI 开关，在普通搜索结果上方查看回答和继续追问。

按[本地运行步骤](#在电脑上本地运行)完成构建后，先停止正在运行的网页服务。在项目目录打开两个终端，分别运行以下命令。自部署用户请按[服务器 AI 配置](docs/deployment.md#启用-ai-找番)启动。

```sh
# 终端一
npm run ai

# 终端二（macOS 或 Linux）
KAZUMI_AI=1 npm start
```

Windows PowerShell 用户在第二个终端依次运行 `$env:KAZUMI_AI = "1"` 和 `npm start`。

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

前端使用 React、TypeScript 和 Vite，服务端使用 Node.js。页面从 [src/main.tsx](src/main.tsx) 启动，本机接口从 [server/index.ts](server/index.ts) 进入。模块分工、启动流程和测试依赖见[项目结构](docs/project-structure.md)。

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
