# 快手平台（整合自原 kuaishou-fav 工程）

把快手「喜欢」和「收藏」搬到本地，做成可搜索、可回看、可导出的个人媒体库。
它现在是 MyLike 桌面应用的一部分：**同一个窗口、同一套界面**，在侧边栏顶部的
「抖音 / 快手」切换器里选择平台即可，两套账号与数据完全隔离。

## 在统一应用里的位置

| 原独立工程 | 现位置 |
|---|---|
| `kuaishou-fav/src/store.js` | `src/main/kuaishou/store.js` |
| `kuaishou-fav/src/engine.js` | `src/main/kuaishou/engine.js` |
| `kuaishou-fav/src/parse.js` / `export.js` | `src/main/kuaishou/parse.js` / `export.js` |
| `kuaishou-fav/src/api/*`（router / shapes / events / queue / prefs） | `src/main/kuaishou/api/*` |
| `kuaishou-fav/src/main.js` 的装配逻辑 | `src/main/kuaishou/platform.ts`（`KuaishouPlatform`） |
| `kuaishou-fav/tools/*` 自测与离线导入 | `tests/kuaishou/*` |
| `kuaishou-fav/ui/`（旧版复制的编译产物） | 不再需要：直接使用统一的 React 渲染层 |

原来的快手版是「复制抖音版编译好的 `out/renderer` 再改文案」，所以只是一套独立小工程。
整合后渲染层就是本仓库的 React 源码：`src/renderer/src/brand.tsx` 提供 `useBrand()`，
按当前平台把文案里的 `抖音` 换成 `快手`、`MyLike` 换成 `快手收藏夹`（与旧 `build-ui.js` 规则一致），
侧边栏 `Sidebar.tsx` 提供平台切换按钮。

## 命令分发

- 渲染层仍然只调用 `window.mylike.invoke(command, input)`；通道名与命令名保持不变。
- 统一主进程 `src/main/index.ts` 持有 `activePlatform`（持久化在
  `%APPDATA%\MyLikeElectron\platform.json`），按平台分发：
  - `douyin` → 原 `Application` + SQLite + `DouyinEngine`（zod 校验入参，逻辑未改）；
  - `kuaishou` → `KuaishouPlatform`（`createRouter` 的数据面，入参不套用抖音的 UUID/数字 ID 校验，
    因为快手账号 ID 固定为 `ks-local`，作品 ID 也不是纯数字）。
- `platformSwitch` 是统一层新增的命令：切换后渲染层整棵主界面按 `key` 重新挂载，
  重新拉取新平台的 `snapshot`（`Snapshot.platform` 标明当前平台）。
- `Application.snapshot()` 与快手路由的 `snapshot()` 都会在 IPC 返回前被补上 `platform` 字段。
- 快手 `router.js` 的备份/数据目录不再读 `app.getPath('userData')`，改由 `createRouter` 的 `dataDir` 注入，
  所以数据仍留在旧的 `%APPDATA%\KuaishouFav`，不会混进 `%APPDATA%\MyLikeElectron`。

### 与上游 v2.0.9 的契约适配

快手数据面按新版 `contracts.ts` 补齐了渲染层需要的命令与形状：

- 新增 `collectionAction`（`top` → 增量检查头部，`down` → 从历史断点续采/首次向下采，`stop` → 停止），
  对应「更新顶部 / 向下采集 / 停止」三键；旧 `collectionStart` / `collectionControl` 语义保持不变。
- 新增 `checkHealth`：先确认快手登录态与主页可访问，再返回完整的 `HealthSnapshot`（`self / likes / favorites / folders / folderItems`），
  供任务页「核验状态」与健康卡展示。`snapshot` 同步提供 `health`、`recovery: []`、`accessChecks: []`、`favoritesUpdate: null`。
- 新增 `queueMonths` 与 `queueCreate.monthRange`：随机播放弹窗按发布年月统计与筛选。
- `query` / `matchingIds` 支持新版筛选字段：`author`、`pastPublicationBeforeYear`、`year: 'unknown'`、
  `sort: 'liked'`、`selectedIds` / `excludeIds`；`libraryOverview` 补齐 `months`、`authors`、`anniversary`（往年今日）。
- `media` 返回 `liked` / `collected` 状态；`copyWorkLink` 复制快手作品链接；`theme` 支持新版 `classic` 主题。
- 新版界面里的「本地库」、移动版清单导出、评论、播放器点赞、数据目录迁移在快手模式下隐藏入口，
  快手路由对相应命令返回明确的「暂不支持」提示，避免出现空白或内部错误。

## 数据存在哪（与抖音版隔离）

```
%APPDATA%\KuaishouFav\preferences.json        # 主题、播放偏好、队列、快捷键
%APPDATA%\KuaishouFav\data\items.json         # 全部条目（liked / collected 两个标志位）
%APPDATA%\KuaishouFav\data\meta.json          # 主页地址、userId、昵称、断点游标
%APPDATA%\KuaishouFav\data\tasks.json         # 喜欢/收藏任务卡状态（续采时恢复）
%APPDATA%\KuaishouFav\backups\                # 设置页「备份」产物
```

Chromium 登录态分区名仍是 `persist:ksfav`，但在统一应用里它位于
`%APPDATA%\MyLikeElectron\Partitions\ksfav`。首次以统一版启动时，
`KuaishouPlatform` 会把旧的 `%APPDATA%\KuaishouFav\Partitions\ksfav` 整套复制过来（只复制一次，原目录保留），
因此不需要重新扫码。删掉目标目录等于退出快手登录。

抖音版的数据仍是 `%APPDATA%\MyLikeElectron\mylike.sqlite` 等，互不影响。

## 它能做什么

| 页面 | 快手模式下的能力 |
|---|---|
| 仪表盘 | 本地内容 / 视频 / 图集 / 数据占用、收录足迹（年份与月份）、作者榜、往年今日 |
| 喜欢 | 网格浏览、按类型/年份/月份/作者筛选、按发布/点赞顺序排序、顺序或按年月随机播放、批量选择、取消点赞 |
| 收藏 | 单独一条数据流（快手收藏接口）、更新顶部/向下采集、与喜欢列表互不干扰 |
| 任务 | 健康卡与「核验状态」、喜欢/收藏采集控制、取消点赞任务进度与逐条结果、运行记录 |
| 设置 | 应用偏好（主题/启动页/浏览方式/缩放/动效）、播放偏好、快捷键、账号、数据与存储 |
| 播放器 | 沉浸全屏、上下切换、倍速、静音、连播、清屏、进度记忆、快捷键、收藏与取消点赞、复制快手作品链接 |
| 其它 | 白天 / 经典 / 黑夜主题、常见问题、备份与诊断 |

快手模式不提供新版界面里的「本地库」「移动版清单导出」「应用内评论」「播放器点赞」「数据目录迁移」，
对应入口会隐藏；核心的采集、收藏、取消点赞与回看能力不受影响。

## 启动与构建

```bash
cd apps/desktop
pnpm install --frozen-lockfile
pnpm dev            # 开发模式（electron-vite dev）
pnpm build          # typecheck + electron-vite build + licenses
pnpm package:win    # 可选：构建 Windows 发行包
```

启动或运行异常看终端 / 主进程 stderr；统一版不再单独写快手旧版的启动日志文件。

### 构建注意点

- `tsconfig.json` 开启了 `allowJs` / 关闭 `checkJs`：快手数据面保持原 CommonJS `.js` 实现（只做了 `dataDir` 注入等最小改动），
  由 `electron.vite.config.ts` 里 `main.build.commonjsOptions.include` 一并打进 `out/main/index.cjs`；
  新增的 `src/main/kuaishou/platform.ts` 用 TypeScript 包装这些模块。
- 渲染层 React 是同一棵树，切平台时由 `App` 用 `key` 整棵重挂载；`src/renderer/src/ErrorBoundary.tsx`
  替代了旧快手版放在 `ui/guard.js` 里的「整窗空白 → 重新加载界面」兜底。

## 断点续采与筛选口径（原样保留）

- 翻页游标是 `pcursor`，**每翻过一页就落盘**（`meta.json` 的历史断点 + `data/tasks.json` 的任务卡），
  暂停/停止/杀进程后都能从下一页接着采。
- 两段式：`head` 从头部检查新增，遇到整页已收录就判定「头部没有新的了」；`backfill` 从历史断点一路翻到底。
  `head` 阶段的游标绝不写进历史断点；`incremental` 只走 `head`，不碰 `resumeCursor`。
- 重启后 `tasks.json` 里状态为 `running` 的任务会被改判为 `paused`，点「继续采集」从断点接着采。
- 年份下拉的候选只受「来源 + 收藏夹」约束，不受年份/月份/类型/关键词影响（与抖音版 `yearScope` 同口径）。
- 月份写死 1–12；`year`/`month` 一律转成数字再比较。

## 接口速查（逆向结果）

| 用途 | 请求 | 请求体 |
|---|---|---|
| 点赞列表 | `POST /rest/v/feed/liked?__NS_hxfalcon=…` | `{pcursor, page:"profile"}` |
| 收藏列表 | `POST /rest/v/collect/list?__NS_hxfalcon=…` | `{userId, pcursor, page:"collect"}` |
| 取消点赞 | `POST /rest/v/photo/like?__NS_hxfalcon=…` | `{cancel:1, exp_tag, user_id, photo_id}` |

- 所有接口都强制 `__NS_hxfalcon` 签名。做法是不逆向：让真实页面自己发一次带签名的请求，
  用 debugger 截获 URL 后复用（实测签名只绑 path、不绑请求体，改 `pcursor` 即可翻页）。
- 结果码：`1` 成功、`2` 风控、`21` 参数格式错误、`50` 签名失效、`109` 未登录。
- 实测（2026-10-27）：签名重抓 0 次；约每 100 页触发一次 `result:2`（退避 30 秒后继续）；
  取消点赞 100% 成功；视频直链可用率 100%。

## 已知限制

- 快手没有「收藏夹」概念，收藏页只有一个虚拟文件夹「全部收藏」，新建收藏夹会明确报错。
- 取消收藏未接入，会明确标记失败；取消点赞已接入。
- 单账号：账号区固定一个「快手账号」，没有多账号切换。
- 运行记录只存在本次运行内存里（最多 300 条，10 秒内相同异常合并），不落库。
- 快手模式不提供本地库、移动版清单导出、评论、播放器点赞与数据目录迁移；对应 UI 已隐藏，命令会返回明确提示。
- 平台文案通过 `brandText()` 做机械替换（与旧快手版一致）。个别抖音语义的句子在快手模式下会显示成「快手」对应说法，功能上以快手路由的既有行为为准。
- 平台文案通过 `brandText()` 做机械替换（与旧快手版一致）。个别抖音语义的句子（如「抖音昵称」「取消抖音收藏」）
  在快手模式下会显示成「快手昵称」「取消快手收藏」，功能上对应快手路由的既有行为。

## 自测

```bash
pnpm test                              # 包含下面两个快手脚本 + 原 vitest 单元测试
pnpm test:kuaishou                     # 仅快手自测
node tests/kuaishou/selftest.js        # 纯逻辑：解析、CSV、JSON、存储、运行记录形状
node tests/kuaishou/resume-selftest.js # 断点续采：离线桩引擎验证游标账本
```

## 免责声明

仅供个人备份自己账号可见的内容，请遵守快手用户协议，不要用于批量抓取他人数据。

## 许可

本目录下的快手数据层代码沿用原 `kuaishou-fav` 的 MIT 许可；渲染层来自
[Hannah2227/douyin-favorite-MyLike](https://github.com/Hannah2227/douyin-favorite-MyLike)（MIT）。
