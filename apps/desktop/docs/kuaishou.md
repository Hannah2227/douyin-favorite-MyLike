# 快手平台（整合自原 kuaishou-fav 工程）

把快手「喜欢」和「收藏」搬到本地，做成可搜索、可回看、可导出的个人媒体库。
它现在是 MyLike 桌面应用的一部分：**同一个窗口、同一套界面**，在侧边栏顶部的
「抖音 / 快手」切换器里选择平台即可，两套账号与数据完全隔离。

## 在统一应用里的位置

| 原独立工程                                                           | 现位置                                                |
| -------------------------------------------------------------------- | ----------------------------------------------------- |
| `kuaishou-fav/src/store.js`                                          | `src/main/kuaishou/store.js`                          |
| `kuaishou-fav/src/engine.js`                                         | `src/main/kuaishou/engine.js`                         |
| `kuaishou-fav/src/parse.js` / `export.js`                            | `src/main/kuaishou/parse.js` / `export.js`            |
| `kuaishou-fav/src/api/*`（router / shapes / events / queue / prefs） | `src/main/kuaishou/api/*`                             |
| `kuaishou-fav/src/main.js` 的装配逻辑                                | `src/main/kuaishou/platform.ts`（`KuaishouPlatform`） |
| `kuaishou-fav/tools/*` 自测与离线导入                                | `tests/kuaishou/*`                                    |
| `kuaishou-fav/ui/`（旧版复制的编译产物）                             | 不再需要：直接使用统一的 React 渲染层                 |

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

- 新增 `collectionAction`（`top` → 纯头部增量，`down` → 纯历史游标向下，`stop` → 停止），
  对应「更新顶部 / 向下采集 / 停止」三键；旧 `collectionStart` / `collectionControl` 语义保持不变。
- **两个采集按钮严格分工（快手与抖音一致）**：
  - 快手「更新顶部」走专用 `top` 模式：只从最新页查 head、撞到整页已收录即完成，`backfillCursor=null`、绝不写 `resumeCursor`；不复用上一张已暂停的 head/backfill 卡。
  - 快手「向下采集」走专用 `history` 模式：有 `resumeCursor` 就直接以它为起点进入 `backfill` 往下翻（即使上一张任务卡是 top 或已停止也不会先去更新顶部）；中途停止后再点仍从落盘 `resumeCursor` 继续。历史已确认触底（`meta.historyDone=true`）时直接返回「历史已经采集到底」完成态，不发接口请求、不更新顶部。老版 `meta.json` 无 `historyDone` 字段时，若本地已有条目且 `resumeCursor` 为空则按已完成兼容；若游标非空则按断点续采。
  - 抖音同步修正：UI「更新顶部」给 `collectionStart` 传内部 `headOnly=true`（不接管旧 head/backfill 卡、不设置 `backfillCursor`）；「向下采集」启动或恢复 `mode='history'` 任务（从 `checkpoints.cursor` 纯 backfill 并正常推进 `checkpoints`），不再把已暂停的 head 转成两段式 `update` 先更新顶部。直接调用底层 `CollectionService.start` / `collectionStart` 的旧增量续跑测试语义保持兼容。
- 新增 `checkHealth`：先确认快手登录态与主页可访问，再返回完整的 `HealthSnapshot`（`self / likes / favorites / folders / folderItems`），
  供任务页「核验状态」与健康卡展示。`snapshot` 同步提供 `health`、`recovery: []`、`accessChecks: []`、`favoritesUpdate: null`。
- 新增 `queueMonths` 与 `queueCreate.monthRange`：随机播放弹窗按发布年月统计与筛选。
- `query` / `matchingIds` 支持新版筛选字段：`author`、`pastPublicationBeforeYear`、`year: 'unknown'`、
  `sort: 'liked'`、`selectedIds` / `excludeIds`；`libraryOverview` 补齐 `months`、`authors`、`anniversary`（往年今日）。
- **互动数据与排序**：`Work` 可带 `likeCount` / `commentCount` / `collectCount`，排序支持 `likeCount`、`commentCount`、`collectCount`（缺失值在正序/倒序下都排在最后）；`Filter` 与队列 `ids` 来源新增可选 `order: 'asc' | 'desc'`（缺省 `desc`），筛选栏的「排序方向」下拉按产品口径显示 **正序 = 大到小 / 新到旧（`desc`）**、**倒序 = 小到大 / 旧到新（`asc`）**；快手 `sortItems` 与抖音 SQL 均按方向排序（发布时间、收藏时间、点赞时间、点赞数、评论数、收藏数全部支持；缺失计数项不论选正序还是倒序都排在最后；收藏夹/播放队列顺序同步生效）。
  - 快手：喜欢列表的 `photo.likeCount` 是真实点赞数，可直接排序；`photo.collectCount` 在喜欢列表恒为 `0`（仅收藏列表接口返回真实收藏数），因此喜欢采集不再写入/覆盖 `collectCount`，旧数据里的假 0 在启动时自动清理；未收藏的作品不显示收藏角标，且快手「喜欢」页的「按收藏数」选项禁用；收藏页的收藏数来自收藏列表，可用于展示和排序。
  - 快手评论数：喜欢列表不返回 `commentCount`，改为调用网页 GraphQL `visionCommentList`（`commentCountV2`，只读公开接口）批量获取，单次请求最多 5 个 `photoId`（超过会报 `max root selections: 5`）。在「喜欢 / 收藏」页点「获取评论数」，每批 5 条、约 0.4 秒间隔写入 `items.json` 的 `commentCount`。
  - 缺失项处理：只补 `commentCount` 未尝试且未标记 `commentUnavailable` 的条目；整批返回 null 时会用一条已知有评论数的作品做单条对照（单条查询不登录也能取到真实值），对照可取则本批作品确实不可用，标记 `commentUnavailable: true` 避免反复从头查；对照也取不到则按未登录/限流报错重试，3 次失败后在「喜欢/收藏」页显示错误提示与「重试获取评论数」，不误标不可用。
  - 进度与入口：顶部进度条只统计本次待补条目（`已处理 X / 待补总数 条 · 第 N 批 · %`），处理完刷新快照的 `metricsPending` 变 0，筛选栏「获取评论数」与提示条自动消失；中途停止则保留已拿到的计数，再次点击只补剩余未尝试项。`metricsError` 用于展示最近一次失败原因，再次开始或成功后清空。
  - 快手的未收藏作品仍拿不到收藏数：网页 GraphQL（`PhotoEntity` / `VisionVideoDetailPhoto`）没有收藏数字段，REST 只有收藏列表接口填充真实值。
  - 抖音：从作品 `statistics.digg_count` / `comment_count` / `collect_count` 解析，随喜欢/收藏采集页与播放详情写入 `works` 表；旧版本遗留的作品没有这些列数据，在喜欢页选择计数排序时会提示「刷新互动数据」。刷新改为**只补齐缺少互动数据的作品**：按作品详情逐个补数，已有完整互动数据的作品不会再次请求或重新收集，缺失作品较多时自动跳过已不可访问/暂未取得数据的作品并给出数量；进度按待补作品总数计算（`已检查 X / Y 条`），可在任务页停止并续跑。
  - 抖音的「刷新互动数据」使用独立任务模式 `refresh`：只更新缺失作品的 `works` 互动计数（进度与已跳过 ID 存 `metricsRefreshProgress`），**不覆盖 `checkpoints` / `collectionTail`、不改写 `liked_order`**；完成原因区分更新条数与暂未取得数据的跳过条数，`added` 保持 0（不把补充计数算作新增作品）。
  - **「补齐点赞顺序」改为本地只补缺项（不扫接口）**：`collectionStart` 的 `like-order` 分支调用本地事务 `fillUnrankedLikedOrder`——先检查缺失条数，为 0 则不改；否则按 `account_items` 的本地入库顺序（`rowid`）把缺失项连同已有条目一次性写入同一个新 `generation` 的连续 `position`（实测本机 `rowid` 顺序与原已记录的点赞顺序重合度 **99.4%**），毫秒级完成、零网络请求，UI 刷新后「待补齐」提示立即消失。补齐完成后同时清理残留的 `order/full` 任务进度。旧 `order` 翻页遍历模式与实时 `unrankedLikes` 字段仅保留作内部兼容；所有全量任务都不写 `checkpoints` / `collectionTail`。
  - 受影响账号的常规断点已恢复为完成态，并已直接用上述本地事务把 **3902 条待补顺序清零**（`liked_order` 统一为同一 generation 的 0..40446，共 40447 条，`PRAGMA integrity_check = ok`）；在真实库副本上切到「按点赞时间」验证：不显示待补齐提示、不出现进度条。处理前备份位于 `.backup-pre-local-order-fill-20261226/`（及更早的 `.backup-pre-order-coherent-20261226/`）。
- **播放地址刷新**：旧采集保存的 `videoUrl` 所指向的 `*.djvod.ndcimgs.com` CDN 节点会过期/无法解析（`ERR_NAME_NOT_RESOLVED`）。`media` 每次取链时在隐藏采集窗口的页面上下文调用 GraphQL `visionVideoDetail`（4.5 秒超时），取当前有效的 `manifest.adaptationSet.representation.url` 与 `photoUrl`，返回多个候选地址给播放器依次尝试；节点域名变化时回写 `items.json` 的 `videoUrl`，接口失败/超时则回退旧地址。播放器「刷新地址重试」会重新走这条取链，从而拿到新地址。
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

| 页面   | 快手模式下的能力                                                                                                                                                                     |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 仪表盘 | 本地内容 / 视频 / 图集 / 数据占用、收录足迹（年份与月份）、作者榜、往年今日                                                                                                          |
| 喜欢   | 网格浏览、按类型/年份/月份/作者筛选、按发布/点赞顺序及点赞数排序、按评论数排序（需先点击「获取评论数」）、顺序或按年月随机播放、批量选择、取消点赞（收藏数喜欢列表未返回，排序禁用） |
| 收藏   | 单独一条数据流（快手收藏接口）、更新顶部/向下采集、与喜欢列表互不干扰                                                                                                                |
| 任务   | 健康卡与「核验状态」、喜欢/收藏采集控制、取消点赞任务进度与逐条结果、运行记录                                                                                                        |
| 设置   | 应用偏好（主题/启动页/浏览方式/缩放/动效）、播放偏好、快捷键、账号、数据与存储                                                                                                       |
| 播放器 | 沉浸全屏、上下切换、倍速、静音、连播、清屏、进度记忆、快捷键、收藏与取消点赞、复制快手作品链接                                                                                       |
| 其它   | 白天 / 经典 / 黑夜主题、常见问题、备份与诊断                                                                                                                                         |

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

| 用途     | 请求                                        | 请求体                                   |
| -------- | ------------------------------------------- | ---------------------------------------- |
| 点赞列表 | `POST /rest/v/feed/liked?__NS_hxfalcon=…`   | `{pcursor, page:"profile"}`              |
| 收藏列表 | `POST /rest/v/collect/list?__NS_hxfalcon=…` | `{userId, pcursor, page:"collect"}`      |
| 取消点赞 | `POST /rest/v/photo/like?__NS_hxfalcon=…`   | `{cancel:1, exp_tag, user_id, photo_id}` |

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
- 快手喜欢列表接口的 `collectCount` 恒为 0、且不返回评论数；真实收藏数只有收藏列表接口提供。因此快手「喜欢」页不显示收藏数（也不会再显示假的 ★ 0），「按收藏数」在喜欢页禁用；收藏页可显示并按收藏数排序。
- 快手评论数需要手动点「获取评论数」逐批通过 GraphQL 补齐（约 9800 条需 10–20 分钟，取决于网络与限流）；补齐前卡片不显示评论角标、按评论数排序会把缺失项排在最后。已获取的评论数持久化在 `items.json`；平台对已删除/不可见/不支持评论的作品会返回 `commentCountV2: null`，这类条目记 `commentUnavailable` 后不再重试，全部处理后入口自动隐藏。
- 若平台批量返回全 null 且对照作品也取不到（通常是未登录或被限流），会停在错误提示而不是把条目误标为不可用；重新登录/稍后点「重试获取评论数」即可继续。
- 抖音旧版本遗留记录未保存点赞/评论/收藏数，需在「喜欢」页选择计数排序后点「刷新互动数据」：仅对缺失任一互动计数的作品逐个补数，已有完整数据的作品不再重复请求或处理。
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
