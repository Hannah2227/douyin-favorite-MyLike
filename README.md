<div align="center">

<img src="apps/desktop/assets/icon.svg" width="120" alt="MyLike Logo" />

# MyLike

**把喜欢，再喜欢一遍。**

一个回看抖音喜欢与收藏的 Windows 桌面应用。

[![Release](https://img.shields.io/github/v/release/Hannah2227/douyin-favorite-MyLike?style=flat-square&color=ff5c8a)](https://github.com/Hannah2227/douyin-favorite-MyLike/releases/latest)
[![Windows x64](https://img.shields.io/badge/Windows-x64-5865f2?style=flat-square)](https://github.com/Hannah2227/douyin-favorite-MyLike/releases/latest)
[![Build](https://github.com/Hannah2227/douyin-favorite-MyLike/actions/workflows/desktop.yml/badge.svg?branch=main)](https://github.com/Hannah2227/douyin-favorite-MyLike/actions/workflows/desktop.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-6bb99b?style=flat-square)](LICENSE)

[![Stars](https://img.shields.io/github/stars/Hannah2227/douyin-favorite-MyLike?style=flat-square&logo=github&label=Stars&color=f5c451)](https://github.com/Hannah2227/douyin-favorite-MyLike/stargazers)
[![Forks](https://img.shields.io/github/forks/Hannah2227/douyin-favorite-MyLike?style=flat-square&label=Forks&color=8ba6fa)](https://github.com/Hannah2227/douyin-favorite-MyLike/forks)
[![Downloads](https://img.shields.io/github/downloads/Hannah2227/douyin-favorite-MyLike/total?style=flat-square&label=Downloads&color=ff5c8a)](https://github.com/Hannah2227/douyin-favorite-MyLike/releases)

[下载应用](https://github.com/Hannah2227/douyin-favorite-MyLike/releases/latest) · [功能特性](#功能特性) · [界面预览](#界面预览) · [反馈问题](https://github.com/Hannah2227/douyin-favorite-MyLike/issues)

</div>

## 界面预览

| 喜欢的内容 | 仪表盘 |
| :---: | :---: |
| <a href="assets/readme/likes-preview.png"><img src="assets/readme/likes-preview.png" alt="喜欢的内容" width="420"></a> | <a href="assets/readme/dashboard-preview.png"><img src="assets/readme/dashboard-preview.png" alt="仪表盘" width="420"></a> |

## 下载

**[下载最新版 · Windows x64](https://github.com/Hannah2227/douyin-favorite-MyLike/releases/latest)**

在发布页下载 `*-win-x64-setup.exe`，可选择应用目录。

macOS（社区版本）：请前往[贡献者维护的仓库](https://github.com/billybobz-design/douyin-favorite-MyLike)下载，相关问题请在该仓库反馈。


## 功能特性

- **收录喜欢与收藏**　按账号保存作品清单和采集进度，支持断点续采、收藏夹同步和按夹浏览。
- **查找作品**　搜索标题、作者或发布日期，按类型和年月筛选。仪表盘可以按作品发布年份、月份和作者回看作品。
- **整理本地库**　同一作品可以放进多个文件夹。同一数据目录下的账号共享本地库，各自的喜欢和收藏分开保存。
- **沉浸回看**　点播、按年月随机播放、断点续播、视频 / 图集 / 实况原声混音、倍速、全屏、清屏、播放列表与自定义快捷键。
- **接着上次看**　喜欢、收藏和本地库各自保留一组点播和最多三组随机队列。临时点开一条视频，原来的随机进度仍在。
- **边看边用电脑**　小窗默认置顶，支持滚轮切换作品和图集翻页。

## 快速上手

1. 点击左下角的加号，添加账号，在弹出的抖音窗口中登录。
2. 分别打开「喜欢」和「收藏」，点击「向下采集」。中途停止后，再点同一个按钮可以继续。以后想补最近新增的作品，点「更新顶部」。
3. 点卡片直接播放，或用「随机播放」选择作品发布的起止年月。下次回到原页面，在「上次看到」里选择「点播」或「随机」继续。
4. 如果采集暂停，打开「任务」查看提示。完成滑块验证后会自动继续。其他情况可稍后再次点击原来的「更新顶部」或「向下采集」继续，无需先点「核验状态」。

首次使用时，数据默认存放在安装目录旁边。例如安装到 `D:\Apps\MyLike`，数据在 `D:\Apps\MyLike 数据`。从 Electron 便携版升级则沿用 `%APPDATA%\MyLikeElectron`。在「设置 → 数据与存储」可更改目录，数据库、备份和登录态会随之迁移。卸载保留数据。历史便携版仍只识别原数据目录，改盘后请使用安装版打开迁移后的内容。

## 开发

使用 Electron + TypeScript + React + SQLite。需要 Node.js 24.12+、pnpm 11.22。

```powershell
cd apps/desktop
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm test` 运行单元测试，`pnpm test:e2e` 运行桌面集成测试，`pnpm package:win` 生成 Windows 发行包。旧版源码、测试和构建流程统一保存在 [`legacy/`](legacy/)。

## 免责声明

- 本项目用于个人学习与账号内容整理，与抖音 / 字节跳动无关联，未经其授权或背书。
- 请仅访问和整理本人账号或已获授权的数据，遵守适用法律法规、平台服务条款及内容权利人的合法权益。请勿用于未经授权的采集、侵权传播或其他滥用行为。
- 视频、图片、音乐等内容的权利归原权利人所有；本地收录不代表获得转载、传播或其他使用授权。
- 平台接口、访问限制或内容状态变化可能导致功能不可用、采集不完整。请自行备份重要数据，并在批量取消点赞等操作前确认账号和范围。
- 软件按现状提供，不保证持续可用或适用于特定用途。在适用法律允许的范围内，作者不承担因使用本软件产生的账号限制、数据丢失等损失责任；具体以 [MIT License](LICENSE) 的担保与责任条款为准。

## 许可证

本项目采用 [MIT License](LICENSE)，第三方组件保留各自的版权和许可证，相关声明随发行包提供。
