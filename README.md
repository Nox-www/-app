<div align="center">

# Parro

**像云朵一样轻的英语学习台 · 极简日系文具风背词 × Miraa 精听 × 统一 AI 深度解析**

[![Latest Release](https://img.shields.io/github/v/release/Nox-www/-app?label=Android%20APK&color=5B9BD5&style=flat-square)](https://github.com/Nox-www/-app/releases/latest)
[![Build Android APK](https://img.shields.io/github/actions/workflow/status/Nox-www/-app/release-apk.yml?label=APK%20Build&style=flat-square)](https://github.com/Nox-www/-app/actions/workflows/release-apk.yml)
[![Expo SDK](https://img.shields.io/badge/Expo%20SDK-58-4630EB?style=flat-square)](https://expo.dev)
[![React Native](https://img.shields.io/badge/React%20Native-0.88-61DAFB?style=flat-square)](https://reactnative.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178C6?style=flat-square)](https://www.typescriptlang.org)

[📥 下载最新 Android APK](https://github.com/Nox-www/-app/releases/latest) · [📐 架构与设计文档](./ARCHITECTURE.md) · [🧭 交接与开发规范](./ARCHITECTURE_RULES.md)

</div>

---

## ✨ 为什么做 Parro？

Parro 是一款为重度英语学习者打造的 **全离线优先（Local-First）** 跨端语言学习应用（Android / Web）。  
它把**极速刷词、科学复习、原声/云端精听、AI 深度词卡、跨设备网盘同步**揉进同一套「冰川奶蓝马卡龙」极简日系文具视觉体系，彻底告别弹窗轰炸、臃肿广告和割裂的学习流程。

---

## 🚀 核心功能一览

### 1. 极速刷词首页 × 科学艾宾浩斯计划
- **探探式双侧滑交互**：左滑过 1/3 秒标「熟词」平滑移出并重排；右滑带阻尼悬停露出 `标记-1 | 编辑释义 | 加入生词本`，深滑自动记「不熟 +1」；
- **三态遮挡 & 一键随机**：支持「遮中文 / 遮单词 / 全不遮」三态切换，跨 Tab 持久保持已揭开状态，支持当前单元一键随机重排；
- **内置 10,963+ 精选高频词库**：开箱即用 **四级 / 六级 / 考研 / 基础日常 / 雅思 8000** 五大内置词书，同时支持 `.txt / .csv / .xlsx / .json` 自定义导入；
- **词书排版完全自定义**：长按词书或点击「排版」可自由设定 **每单元单词量（1~500）** 与 **原书序 / 随机序**，并支持自定义艾宾浩斯复习节奏与最高日负荷实时推算；
- **有道美/英双音标与离线发音**：主界面直接展示动态美/英音标，点击揭开自动播报，支持当天 List 静默预缓存及设置页一键整书离线缓存。

### 2. 3D 双向随机闪卡 × 拼写/选择测验 × 随身听
- **双向 3D 旋转闪卡**：支持「看中文想英文 / 看英文想中文」180° 切换、360° 顺时针洗牌、点击左右两侧对应顺/逆时针翻面；
- **生词本 & 熟知词直达复习**：词本内的「生词」与「熟知词」内置 **闪卡复习** 与 **拼写 / 四选一测验** 双入口，针对薄弱词与熟词精准巩固；
- **随身听磨耳朵**：支持连续播报当天或指定 List 单词与释义，碎片时间闭眼听词。

### 3. Miraa 风格精听工作室
- **多源导入**：支持导入本地 MP3/MP4 音视频（可选 SRT/VTT 字幕）、PDF/Word/TXT 文档、外刊截图 OCR 识别或直接粘贴双语文本；
- **本地永久音轨 + 波形级音画同步**：兼容硅基流动 / OpenAI `/audio/speech` 云端自然人声（CosyVoice2 / MOSS-TTSD / Fish-Speech 自动容错回退），合成后永久落盘缓存（Android 持久目录 / Web IndexedDB），结合 PCM 波形能量 VAD 校准词级高亮，并支持并发预取与本地离线 TTS 无感兜底；
- **生词联动**：文章内自动高亮你的生词与不熟词，点词即弹统一查词卡片，一键「加入明日背词」。

### 4. 统一 AI 深度解析 × 外部 AI Skill 闭环
- **一处配置全站通用**：兼容硅基流动、DeepSeek、通义千问、Kimi、智谱 GLM 及任意 OpenAI 兼容网关，自动关闭混合思考模型长思考链（`enable_thinking: false`）实现秒级查词；
- **统一查词卡片**：0ms 秒开本地释义 + 免费/AI 双语例句 + 详细词典释义、核心神韵、助记妙记、高频搭配、易混辨析与继续追问，支持手势自由拖拽卡片高度；
- **学习者全景 Skill 导出 & 回流协议**：一键导出结构化 `SKILL.md` 学习者画像供外部 AI 教练使用，并支持粘贴 `PARRO_TOMORROW:` 协议块把外部 AI 推荐词汇一键导入明日计划。

### 5. 精致视觉体验 × 数据安全保障
- **全站 24×24 几何矢量 SVG 图标**：基于 `react-native-svg` 精绘 70+ 枚矢量图标，配合自适应光学线宽，告别字体图标发虚与偏移；
- **底部胶囊滑动导航栏**：等宽三栏（「背词 / 精听 / 我的」）支持点击滑块平滑过渡与按住左右拖拽 1:1 跟手切换；
- **动态马卡龙主题引擎**：内置 6 款马卡龙预设色 + 悬浮三胶囊自定义取色器（色相 / 柔和度 / `#HEX`），完整适配浅色、深色与跟随系统；
- **四重数据防丢失机制**：
  1. SQLite 只增不删版本迁移 + 内置词库升级防覆写用户排版；
  2. **WebDAV 双机增量同步**（支持坚果云等标准 WebDAV 网盘）；
  3. **一键导出 / 导入 `.parro.json` 全量本地备份**（含进度、生词、词书排版、API Key 与精听素材）；
  4. **应用内 GitHub Release 自动检测更新推送**（更新前自动云同步，提供官方直链与国内镜像加速双通道，原位覆盖安装 100% 保留数据）。

---

## 📦 下载与安装

### 直接下载 Android APK（推荐）
前往 [GitHub Releases](https://github.com/Nox-www/-app/releases/latest) 下载最新 `Parro-v*.apk` 安装包：
- 同包名（`com.personal.tanmiraa`）原位覆盖安装，自动保留全部学习记录与个人配置；
- 已安装用户可在 App 内 **「我的 → 设置 → 版本更新与本地备份」** 直接检测并下载新版。

### 本地开发与运行
```bash
# 1. 安装依赖（Node.js 20+）
npm install

# 2. 启动 Web 端本地预览（默认 http://localhost:8081）
npm run web

# 3. 启动 Android 开发调试
npm run android

# 4. TypeScript 类型检查
npm run typecheck
```

### 云端自动打包 APK（GitHub Actions）
项目内置 [.github/workflows/release-apk.yml](./.github/workflows/release-apk.yml)，推送形如 `v3.05` 的标签即可自动触发 Ubuntu 云端 `expo prebuild` + Gradle 编译并发布 GitHub Release：
```bash
git tag -a v3.05 -m "Parro v3.05"
git push origin v3.05
```
> **可选配置永久签名密钥**：在仓库 `Settings → Secrets and variables → Actions` 配置 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` 后，云端打包将自动使用您的永久 Release Keystore 签名。

---

## 🛠️ 技术栈

| 层级 | 技术选型 |
| :--- | :--- |
| 应用框架 | Expo SDK 58 · React Native 0.88 · React 19 · Expo Router · TypeScript 6 |
| 状态与数据 | `expo-sqlite`（7 表核心内核 + `plugin_kv` 隔离存储）· Zustand 5 |
| 图形与动效 | `react-native-svg` · `react-native-reanimated` 4 · `react-native-gesture-handler` 3 |
| 媒体与通知 | `expo-audio` · `expo-video` · `expo-speech` · `expo-notifications` · `expo-haptics` |
| 同步与导入 | WebDAV 增量 LWW 同步引擎 · `.parro.json` 全量快照 · `expo-document-picker` |

---

## 📂 目录结构

```text
├── app/                     # Expo Router 页面（背词 / 精听 / 我的 / 词书计划 / 词本 / 设置 / 闪卡 / 测验）
├── src/
│   ├── core/                # 核心内核（SQLite 仓储、艾宾浩斯调度、SVG 图标引擎、动态主题、WebDAV 同步、版本更新推送）
│   └── features/            # 插件化功能模块（core-study / ext-miraa-studio / ext-ai-coach / ext-quiz-spelling / ext-walkman 等）
├── assets/                  # 应用图标、启动资源与内置词库数据
├── ARCHITECTURE.md          # 完整架构与模块联动说明文档
└── .github/workflows/       # Android Release APK 自动编译与发版工作流
```
