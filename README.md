<div align="center">

# Parro v4.4.0

**像云朵一样轻的全离线优先英语学习台 · 极简刷词 × 独立测验中心与通用 AI 助教 × 原生抽轨双语精听 × 随身听**

[![Latest Release](https://img.shields.io/github/v/release/Nox-www/-app?label=Android%20APK&color=5B9BD5&style=flat-square)](https://github.com/Nox-www/-app/releases/latest)
[![Build Android APK](https://img.shields.io/github/actions/workflow/status/Nox-www/-app/release-apk.yml?label=APK%20Build&style=flat-square)](https://github.com/Nox-www/-app/actions/workflows/release-apk.yml)
[![Version](https://img.shields.io/badge/Version-v4.4.0-3D79AE?style=flat-square)](https://github.com/Nox-www/-app/releases/latest)
[![Expo SDK](https://img.shields.io/badge/Expo%20SDK-58-4630EB?style=flat-square)](https://expo.dev)
[![React Native](https://img.shields.io/badge/React%20Native-0.88-61DAFB?style=flat-square)](https://reactnative.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?style=flat-square)](https://www.typescriptlang.org)

[📥 下载最新 Android APK](https://github.com/Nox-www/-app/releases/latest) · [📐 完整开发流程与架构文档](./docs/DEVELOPMENT_AND_ARCHITECTURE.md) · [🎨 UI 与交互设计规范](./docs/DESIGN_SYSTEM.md)

</div>

---

## 📖 项目简介

**Parro** 是一款面向长期主义语言学习者打造的 **全离线优先（Local-First）、零广告、零服务器依赖** 跨平台英语学习应用（支持 Android 原生 APK 与 Web 预览）。

应用采用「**微内核 + 热插拔插件（Micro-Kernel + Feature Plugins）**」工程架构，将**高密度列表刷词、自定义艾宾浩斯计划、3D 双向闪卡、错词闭环拼写/选择测验、App 内音视频硬件抽轨 AI 双语精听、统一 AI 深度词卡与多设备 WebDAV 增量同步**融合在同一套「冰川奶蓝马卡龙」日系文具感视觉体系之中。

---

## ✨ v4.0.0 核心功能全景

### 1. 极速列表刷词 × 自由词书排版
- **内置 10,963+ 去重核心词库**：开箱内置 **英语四级、英语六级、考研高频、日常听说基础、雅思核心 8000** 五套词书，支持 `.xlsx / .csv / .txt / .json` 自定义导入（未填释义自动匹配内置词典短释义）。
- **单行互斥物理侧滑**：左滑过 1/3 秒标「熟词」移出当前待背列表并自动重排；右滑带阻尼悬停露出 `标记-1 | 编辑`，深滑自动记「不熟 +1」，卡片与操作底槽圆角无缝贴合。
- **三态遮挡 & 单元随机**：支持「遮中文 / 遮单词 / 全不遮」循环切换（跨 Tab 持久记忆已揭开词条）与一键随机打乱当前列表；内置有道美/英双音标与后台静默离线语音预缓存。
- **完全自定义计划矩阵**：长按词书或点「排版」可自由设定 **每单元词量（1~500 词）** 与 **原书序 / 随机序**；支持自定义复习间隔周期，实时推算最高单日词量与预计完书天数。

### 2. 科学互斥词汇模型（消除「生词/熟词重叠」）
- **已学单词 vs 熟知词严格互斥**：摒弃传统背词软件“既是生词又是熟词”的逻辑冗余——所有学过且未标熟的词统一归入 **已学单词**，通过 **20+ 级不熟度阶梯色** 连续量化陌生程度（支持 `不熟度↓` 与 `A → Z` 双排序）；一旦归为 **熟知词** 自动清零全部不熟度。
- **独立书签收藏体系**：词卡右上角采用书签图标独立归入 **我的收藏**，与熟悉度解耦；「本书已学 / 已学单词 / 熟知词」抽屉均内置一键 **闪卡复习** 与 **拼写 / 选择测试**。

### 3. 3D 双向随机闪卡 × 错词闭环测验系统
- **双向 3D 旋转闪卡**：支持已学单元与全部已学筛选，「中文 / 英文」模式切换顺时针 180° 翻转，点击「洗牌」顺时针 360° 旋转重排，点击卡面左右两侧分别触发逆/顺时针物理翻面。
- **原位音节比对拼写测验**：初入新词保持静音防剧透（点喇叭播放提示音）；按回车或右下角智能合并单键（未检/重拼时为 `✓`，检错态自动变为 `下一个 ›`）必播标准发音；拼错直接于**原输入行**标红错字/漏字下划线并在下方展示按音节拆分的标准答案（如 `del·i·cate`），输入任意字母即恢复原单行重拼。
- **即时判分选择测验 & 错词循环重测**：支持 **英选汉 / 汉选英 / 听音选义** 四选一，点选即刻展示翠绿 `✓` / 珊瑚红 `✕` 判分与真实干扰项词义，长按任意选项就地弹出底部查词卡；拼写与选择在每轮结束后均自动统计错词（单轮同词最多记 1 次不熟度），支持**一键循环重测本轮错词直至 100% 全对**。

### 4. Miraa 全媒介精听工作室（原生硬件抽轨 + 本地 VAD 字幕生成）
- **App 内无字幕音视频一键生成双语字幕**：
  - **Android 原生硬件抽轨**：内置自研 Expo 原生模块 `parro-audio-extractor`（Kotlin `MediaExtractor + MediaCodec` 硬件解码线性重采样为 16kHz 单声道 WAV）；Web 端自动切换 `AudioContext / OfflineAudioContext` 解码。
  - **本地声学 VAD 切片 + 3 路流式并发转录**：本地按 20ms 帧长做自适应底噪 RMS 语音活动检测（VAD），精准切分自然语句片段，3 路 Worker 并发调用 `/audio/transcriptions` 与批量双语翻译，实时流式写入词级卡拉 OK 时间轴。
- **多媒介导入与永久本地音轨**：支持导入音视频、SRT/VTT 字幕、PDF/DOCX/TXT 文档与图片 OCR；导入时支持自定义命名，长按列表卡片支持随时重命名或删除；云端自然 TTS 合成音频永久落盘本地，二次打开零流量秒播。

### 5. 统一 AI 深度解析 × 多端同步与数据防丢
- **秒级统一查词卡**：兼容硅基流动、DeepSeek、阿里云百炼、OpenAI 等接口（全系列关闭隐式思考 + JSON Mode + 双端 SSE 实时流式渲染与后台预热），底部单入口抽屉支持自由拖拽高度、双语例句、详细释义/词根助记/易混辨析与多轮追问；自动同步导出外部 AI 教练所需的学习者画像 `SKILL.md`，并支持 `PARRO_TOMORROW:` 协议一键回流明日加餐词。
- **精致一致的视觉与防误操作体验**：全站 70+ 枚 `24×24` 纯几何矢量 SVG 图标、支持点击与 1:1 跟手拖拽切换的三栏悬浮胶囊导航栏、6 款马卡龙预设与自定义取色器、全局统一 `ParroDialog` 圆角弹窗（零原生割裂弹窗）、AI 接口与网盘配置**防误删保护锁**。
- **多重数据零丢失保障**：WebDAV LWW 毫秒级增量同步（含 `devices.json` 多设备昵称与协同设备清单） + `.parro.json` 全量本地备份导出/恢复 + SQLite 只增不删迁移 + 应用内 GitHub Release 自动检测更新推送（同包名 `com.personal.tanmiraa` 原位覆盖安装 100% 保留个人数据）。

---

## 🔄 完整开发流程与演进路线

Parro 从零到 `v4.0.0` 遵循严格的**契约驱动、离线优先、持续云端交付**开发流程（详见 [docs/DEVELOPMENT_AND_ARCHITECTURE.md](./docs/DEVELOPMENT_AND_ARCHITECTURE.md)）：

### 1. 版本迭代演进脉络
```mermaid
flowchart LR
    V1["v1.0 微内核奠基\n7表SQLite契约 + 艾宾浩斯调度\n+ WebDAV增量同步底座"] --> V2["v2.0 多媒介精听融合\nMiraa双语精听阅读器\n+ 统一AI五维查词与Skill导出"]
    V2 --> V3["v3.0~v3.05 冰川奶蓝重塑\n10,963词离线库 + 有道双音标\n+ 3D双向闪卡 + SVG图标 + OTA更新"]
    V3 --> V4["v4.0.0 全闭环定型\n原生硬件抽轨+本地VAD双语字幕\n+ 互斥词汇模型 + 错词循环测验 + 多机防误删"]
```

### 2. 标准工程开发工作流（SOP）
1. **冻结契约先行（Contract-First）**：所有跨模块数据结构统一定义于 [`src/core/contracts/types.ts`](./src/core/contracts/types.ts)，只允许向后兼容扩展，禁止破坏既有字段，保障历史 SQLite 数据与备份快照永久可读。
2. **微内核与插件边界隔离（Micro-Kernel & Slots）**：
   - `src/core/` 维护唯一事务队列 SQLite 仓储、艾宾浩斯调度器、动态马卡龙主题令牌（含 WCAG AA 对比度自动守卫）、SVG 矢量引擎、WebDAV LWW 同步与全局弹窗系统。
   - `src/features/ext-*` 封装独立业务插件，私有配置全部经 `PluginKVStore` 落入 `plugin_kv` 表，通过 `FeatureRegistry`、`SlotRenderer` 与 `EventBus` 解耦通信，严禁插件私自 `ALTER TABLE`。
3. **双端同源联调与静态门禁（Web + Android Native）**：
   - 使用 Expo SDK 58 + TypeScript 6 严格模式开发；Web 端通过 `wa-sqlite` WASM 与 HTML5 Media 实现毫秒级热重载预览，Android 端通过 Expo Modules Kotlin API 提供原生硬件加速能力（如 `ParroAudioExtractor`），任何提交前必须通过 `npm run typecheck` 零错误门禁。
4. **跨版本数据安全检验（Zero-Loss Upgrade Gate）**：
   - 数据库升级严格采用 `CREATE TABLE IF NOT EXISTS` 与列存在性探测增量迁移；内置词库升级自动检测用户已自定义的单元词量与乱序排版，绝不覆写个人学习现场。
5. **Tag 驱动云端 CI/CD 自动构建与推送（GitHub Actions Release）**：
   - 推送语义化标签（如 `v4.0.0`）自动触发 [`.github/workflows/release-apk.yml`](./.github/workflows/release-apk.yml)：在 Ubuntu 云端执行 `npm ci` → `npm run typecheck` → `npx expo prebuild --platform android --clean` → 配置持久化签名密钥 → Gradle `assembleRelease` 编译双架构（`arm64-v8a` / `armeabi-v7a`）APK → 自动发布 GitHub Release，客户端启动即可收到新版本推送。

---

## 📦 下载安装与本地开发

### 直接安装 Android APK
前往 [GitHub Releases](https://github.com/Nox-www/-app/releases/latest) 下载最新 `Parro-v4.0.0.apk`：
- **老版本升级**：直接原位覆盖安装即可，全部学习进度、词书排版、收藏、精听素材与 API/网盘配置 100% 无损保留；
- **应用内更新**：可在 **「我的 → 设置 → 版本更新与本地备份」** 中一键检测更新（内置官方直链与国内镜像加速双通道）。

### 本地开发命令
```bash
# 1. 安装依赖（需 Node.js 20+）
npm install

# 2. 启动 Web 端本地预览（http://localhost:8081）
npm run web

# 3. 启动 Android 真机/模拟器调试
npm run android

# 4. 运行全局 TypeScript 静态类型检查
npm run typecheck
```

### 触发云端自动打包发布
```bash
git tag -a v4.0.0 -m "Parro v4.0.0"
git push origin main --tags
```
> **配置固定签名密钥（推荐）**：在 GitHub 仓库 `Settings → Secrets and variables → Actions` 中配置 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`，云端构建将自动采用同一正式签名密钥打包，确保跨版本覆盖安装永不冲突。

---

## 📂 仓库目录结构

```text
├── .github/workflows/
│   └── release-apk.yml              # GitHub Actions 云端自动构建与发布 Android APK 工作流
├── app/                             # Expo Router 页面路由层
│   ├── (tabs)/                      # 主界面三栏：index(背词) / listen(精听) / profile(我的)
│   ├── study/                       # 学习会话：session(3D双向闪卡) / quiz(拼写与选择闭环测验)
│   ├── plugin/[route].tsx           # 插件动态路由容器
│   ├── books.tsx                    # 词书计划矩阵、排版自定义与词书导入页
│   ├── my-content.tsx               # 词本（本书已学/待学、明日加餐、已学单词、熟知词、我的收藏）
│   ├── settings.tsx                 # 设置中心（主题取色器、发音离线包、AI接口、网盘同步、更新与备份）
│   ├── skill-viewer.tsx             # 外部 AI 学习者画像 SKILL.md 预览与导出页
│   └── vocab-browser.tsx            # 当前词书 A-Z 全量词表速览页
├── docs/
│   ├── DEVELOPMENT_AND_ARCHITECTURE.md # 完整开发流程、分层架构与核心算法详解
│   └── DESIGN_SYSTEM.md             # 「冰川奶蓝马卡龙」UI 令牌与微交互设计规范
├── modules/
│   └── parro-audio-extractor/       # 自研 Android 原生硬件音频抽轨模块 (Kotlin MediaExtractor/MediaCodec)
├── src/
│   ├── core/                        # 微内核底座（7表 SQLite 仓储、艾宾浩斯调度、SVG 图标、主题、WebDAV、ParroDialog、自动更新）
│   └── features/                    # 可插拔业务模块（core-study / ext-miraa-studio / ext-quiz-spelling / ext-ai-coach / ext-dictionary / ext-walkman / ext-pdf-export / ext-sync-settings）
├── assets/                          # 应用图标与五大内置离线词库 JSON
├── app.json                         # Expo SDK 58 应用配置与原生权限声明
├── metro.config.js                  # Metro 打包与 Web SQLite WASM 响应头配置
└── package.json                     # 依赖清单与工程脚本
```
