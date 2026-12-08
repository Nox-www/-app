# 炭语精听背词 (`tantan-miraa-vocab`) — 项目交接文档

> **项目根目录**：`C:\Users\www\.gemini\antigravity\scratch\tantan-miraa-vocab`  
> **新会话启动指引**：在 Antigravity 新会话中直接把本文件夹设为当前工作区（Active Workspace），让 AI 先读取本文件与 `ARCHITECTURE_RULES.md` 即可零丢失无缝续写。

---

## 1. 项目目标
打造一款**个人自用、零广告、零商业干扰、支持后期无伤热插拔扩展**的 Android + Web 词汇记忆与沉浸式全媒介精听阅读 App（灵感结合 **《炭炭背单词》** 极简列表/计划表架构 + **《Miraa》** 音视频/文档精听点查交互）：
- **炭炭式极简核心背词**：启动直达列表背词页（无底部传统多 Tab 栏），支持跨词书通用的 **20+ 级红色不熟悉度计数**、左右侧滑快捷操作、遮罩背词、汉→英翻转闪卡、连续不跳日学习计划矩阵表。
- **双主题全界面零白屏**：「炭炭深邃黑」与「纯净极简白」两套全局主题 100% 穿透所有页面、弹窗、词典面板，严禁“外面黑、点进去变白”。
- **零服务器双机同步**：通过免费 WebDAV（如坚果云）增量 `sync_oplog`（LWW 毫秒级无冲突合并）+ 本地 `.tansync` 文件离线互导。
- **内置 AI 查词 + 自动导出外部 AI Skill**：内置 5 维 AI 查词 Skill 与多轮「继续提问」；每次打卡/拼错自动刷新 `vocab-memory-coach/SKILL.md` 与 `learning_state.json`，供外部语音 AI 围绕今日薄弱词对话。

---

## 2. 当前目录结构
```text
tantan-miraa-vocab/
├── app/                              # Expo Router 路由层
│   ├── _layout.tsx                   # 根布局（SQLite v2 迁移初始化 + 插件引导 + 全局状态栏）
│   ├── settings.tsx                  # 图11 精简设置页（发音/词书/同步/还原释义/主题/字号/提醒/AI/Skill）
│   ├── my-content.tsx                # 图12 我的内容页（完成度进度条/已学待学/累计词数/生词熟词/我的收藏）
│   ├── skill-viewer.tsx              # Skill 原文实时预览与右上角一键导出页
│   ├── (tabs)/
│   │   ├── _layout.tsx               # 隐藏传统底部 TabBar，启动直达首界面
│   │   ├── index.tsx                 # 图1/2/9/10 首界面（列表背词 + Day半屏控制面板 + 右展单元胶囊）
│   │   ├── books.tsx                 # 图4 学习计划矩阵页（在学词书切换/导入 + 连续不跳日计划表 + PDF入口）
│   │   └── profile.tsx               # 图3 个人中心页（✨一键切主题/⚙️设置 + 四宫格 + 底部同步栏）
│   ├── study/session.tsx             # 汉→英翻转闪卡（含 AI 妙记 & i+1 例句背面）学习会话页
│   └── plugin/[route].tsx            # 微内核插件动态路由容器（自动识别全屏/普通插件页）
├── src/
│   ├── core/                         # 🔒 微内核底座（插件只读调用，严禁反向耦合）
│   │   ├── contracts/types.ts        # 全局唯一冻结类型契约
│   │   ├── theme/theme.ts            # 双主题令牌 + 20+级红色不熟悉度阶梯色 + 字号缩放
│   │   ├── database/
│   │   │   ├── schema.ts             # SQLite v2 核心 7 表 + FIFO 独占事务队列 + Web WASM 兼容
│   │   │   ├── repositories.ts       # 全量仓储（跨词书确定性 wordId、不熟悉度增减、oplog 自动记账）
│   │   │   └── PluginKVStore.ts      # 插件私有无损 JSON KV 存储
│   │   ├── scheduler/                # EbbinghausScheduler.ts + DailyTaskService.ts
│   │   ├── state/                    # appStore.ts（全局设置与任务） + userContentStore.ts（自定义释义/收藏/冷却锁）
│   │   ├── audio/AudioService.ts     # 本地缓存 -> 有道发音 -> 离线 TTS 三级兜底 + PCM WAV 按键/正误音效
│   │   ├── sync/WebDavSyncEngine.ts  # WebDAV LWW 增量同步 + Skill 自动上传 + .tansync 导入导出
│   │   ├── ai-skills/wordLookupSkill.ts # 全场景统一 AI 5维查词模板 + 多轮追问 Prompt 构建器
│   │   ├── event-bus/EventBus.ts     # 跨模块解耦事件总线
│   │   └── plugin-system/            # FeatureRegistry.ts + SlotRenderer.tsx
│   └── features/                     # 🔌 热插拔业务与插件层
│       ├── registerAllPlugins.ts     # 唯一插件总闸门（一行注册/注释即可插拔模块）
│       ├── core-study/               # 核心背词组件（TantanWordRow 侧滑词行、汉→英闪卡等）
│       ├── ext-dictionary/           # 图8 三栏（词典/妙记/纠音）+ 五源（默认/AI/ECDICT/WordNet/Wiktionary）查词
│       ├── ext-quiz-spelling/        # 图6 单词拼写 + 图7 选择题测试（英选汉/汉选英 4选1）
│       ├── ext-walkman/              # 图5 单词听读（随身听循环/倍速/定时关闭）
│       ├── ext-pdf-export/           # 双栏记忆词表 PDF 生成打印
│       ├── ext-miraa-studio/         # Miraa 多媒介精听阅读器（音视频/PDF/Word/图片OCR + 词级点按跳播/长按查词）
│       ├── ext-ai-coach/             # UniversalAiWordCard + SkillAutoExporter + 多模型 API 配置
│       └── ext-sync-settings/        # WebDAV 双机同步与本地备份配置面板
├── assets/wordbooks/                 # 内置演示词书 JSON（首次空库启动自动单事务导入）
├── metro.config.js                   # Web 端 SQLite WASM + COOP/COEP 响应头配置
└── 双击*.bat                         # Windows 一键预览启动脚本（Web 浏览器 / 局域网 / Ngrok 穿透）
```

---

## 3. 已完成的功能（全量 `tsc --noEmit` + Android/Web 双端打包 0 报错）
1. **全量核心精简词库（3046 词）+ 智能短释义清洗**：
   - 内置 `cet4_core.json`（四级）、`cet6_core.json`（六级）、`kaoyan_core.json`（考研）、`essential_base.json`（日常听说基础全库），单事务批量灌库，所有词条精简为最常见 1~3 个短释义（配合 `conciseMeaning.ts` 自动剔除在线词典括号废话与冷僻义）。
2. **首界面列表背词 + 双胶囊 Liquid Glass 展开托盘 + 全局丝滑转场**：
   - 顶栏 `☰ | ‹ Day X ▼ › | 🔍`；Apple HIG WCAG AA 高对比度双主题（浅色翡翠青 `#0F7B70` 对比度 `5.12:1` + 深色炭炭黑）+ 原生 Stack 滑动转场与遮罩淡入动画。
   - 左下角拆为两个独立胶囊 `[List1]` 与 `[»]`；点击 `[»]` 向右弹簧展开为大一圈（48px）的 Liquid Glass 异材质悬浮弹窗托盘，内部每个 `[List X]` 均为独立外壳胶囊，而展开符号本身及按钮尺寸保持恒定。
3. **查词页（图8 全面重塑）**：
   - 未查词/正在输入时自动隐藏 `词典 | 妙记 | 纠音` 三栏，提供全量词库浏览器级实时猜测联想下拉候选（前缀高亮 + 容错纠错 + 最近查词）；修复二级词源胶囊文字裁切。
   - **「妙记」栏**：由统一 AI 自动生成词根结构拆解、联想谐音秒记、同族易混串记与金句，支持一键收藏与重写。
   - **「纠音」栏**：统一用 `expo-audio` 对同一份真人原声 MP3 做保调同音量无级变速（`0.50x ~ 1.50x` 可拖动倍速滑块），并直接内嵌 **方案 A 对讲机式 AI 口语纠音对话**（原生录音对比 + STT 语音转文字 + AI 外教语音回复 + 盲听折叠字幕）。
4. **统一 AI 接口中心（[settings.tsx](file:///c:/Users/www/.gemini/antigravity/scratch/tantan-miraa-vocab/app/settings.tsx)）**：
   - 全软件所有 AI 调用（查词、妙记、对讲机语音识别 STT、Miraa 图片 OCR、可选云端 TTS）收口到单一接口配置（内置硅基流动一号全通、DeepSeek、阿里云百炼、OpenAI 等预设）；云端 TTS 不支持或失败时自动无感回退 Expo 本地免费 TTS，彻底消除“远程 TTS 失败”。
5. **Miraa 原版风格精听阅读器（[MiraaStudioScreen.tsx](file:///c:/Users/www/.gemini/antigravity/scratch/tantan-miraa-vocab/src/features/ext-miraa-studio/MiraaStudioScreen.tsx) & [MiraaReaderScreen.tsx](file:///c:/Users/www/.gemini/antigravity/scratch/tantan-miraa-vocab/src/features/ext-miraa-studio/MiraaReaderScreen.tsx)）**：
   - 1:1 复刻原版 Miraa 布局与草木浅绿/森林深黑双主题：大字号 `Miraa` 标题与 `+` 导入圆钮、按日期分组的时间轴视频封面卡/音频声波暗纹卡、底部居中悬浮三图标胶囊坞；精听页无边框高行距双语段落、正在朗读单词**圆角绿框描边高亮**、底部悬浮大圆角播放控制卡（进度拖动条 + `📌/💬/⇄/倍速/▶` + 右下亮绿圆角方块 `🗣🎙` 回声跟读）。
6. **「我的内容」（[my-content.tsx](file:///c:/Users/www/.gemini/antigravity/scratch/tantan-miraa-vocab/app/my-content.tsx)）**：
   - 第一组卡片三行合一：`本书已学` / `本书待学` / `明日额外单词`（支持直接批量输入加词、查看原句与移除）。

---

## 4. 正在开发 / 待决策的功能
- **真·AI 语音音频对话模块**（原纯文字版 AI 口语陪练入口已按用户要求移除）：
  - **方案 A（推荐优先落地）**：对讲机式口语对话（按住说话录音 → Web Speech API / Whisper 语音转文字 → 现有 DeepSeek/千问大模型结合今日薄弱词回复 → 自动语音朗读回复 + 可折叠盲听字幕）。
  - **方案 B**：端到端实时双向语音流（Gemini Live / 阿里云百炼 Qwen-Omni-Realtime WebSocket，安卓端需独立打包 Development Build APK）。

---

## 5. 关键技术栈
- **框架**：Expo SDK `^58.1.1`、React `19.3.0`、React Native `0.88.1`、TypeScript `~6.0.3`、Expo Router（文件路由）
- **状态与存储**：`zustand` + `expo-sqlite`（核心 7 表 + Web `wa-sqlite.wasm` 兼容 + `PluginKVStore`）
- **媒体与交互**：`expo-audio` + `expo-video` + `expo-speech`（**注意：SDK 58 已废弃 `expo-av`，严禁引入 `expo-av`**）、`react-native-gesture-handler`（`ReanimatedSwipeable`）、`react-native-reanimated@4.7.1` + `react-native-worklets`
- **环境**：Windows PowerShell 5.1（不支持 `&&` 链式语法，需用 `;`），Node.js `v24.18.0`

---

## 6. 重要文件说明
- `ARCHITECTURE_RULES.md`：微内核开发铁律文档，新增任何插件前必读。
- `src/core/contracts/types.ts`：全局冻结类型契约（严禁破坏已有字段，新增字段须向后兼容）。
- `src/core/database/schema.ts` & `repositories.ts`：当前 `SCHEMA_VERSION = 2`（含 `unfamiliar_count` 迁移）；所有写操作统一走 `withExclusiveTransaction` FIFO 队列并自动写入 `sync_oplog`。
- `src/core/theme/theme.ts`：全局唯一配色入口（`darkTheme` / `lightTheme` / `getUnfamiliarStripColors`）。
- `src/features/registerAllPlugins.ts`：所有扩展插件的唯一注册入口。

---

## 7. 已知问题与环境注意事项
1. **手机局域网直连注意事项**：开发机存在多虚拟网卡（`vEthernet`、`vgate0`）与本地代理端口，若手机 Expo Go 扫局域网码连不上，直接用根目录 `双击穿透预览(局域网连不上点我).bat`（走 `@expo/ngrok` 隧道）或先用 `双击电脑浏览器秒开预览.bat` 在浏览器毫秒级调试 UI。
2. **Web 端 SQLite 事务差异**：`expo-sqlite` 在 Web 端不支持 `withExclusiveTransactionAsync` 和 `PRAGMA journal_mode = WAL`，已在 `schema.ts` 和 `PluginKVStore.ts` 按 `Platform.OS === 'web'` 分支兼容，后续写 DB 代码务必直接调用 `withExclusiveTransaction` 封装，勿裸调底层 API。
3. **内置离线词典包体积**：当前 `ecdictPack.ts` 内置高频核心离线词包 + 联网自动抓公开词典并永久写入 `plugin_kv` 缓存；若后续需要数万词全量纯离线大词库，可按需导入扩展 SQLite 词包。

---

## 8. 下一步要做什么
1. 根据用户选择的语音方案（方案 A 对讲机式免费语音对话 或 方案 B 实时语音流），开发全新的 **AI 音频口语对话插件** 并挂回个人中心。
2. 扩充正式词书资源（如完整四级 / 六级 / 考研词库 JSON 一键内置或文件批量导入体验打磨）。
3. 实机走查 Miraa 阅读器（PDF / Word / 图片 OCR / 音视频字幕）与汉→英闪卡在深/浅双主题下的细节手感，按需打包独立 Android `.apk` 安装包（EAS Build 或本地 Android Studio 预构建）。

---

## 9. 不能改动 / 需要注意的约束
1. **严禁硬编码白底**：任何新页面、弹窗、WebView/词典卡片必须 100% 使用 `useAppTheme()` 动态颜色，绝不允许出现 `#fff` / `'white'` 硬编码导致暗色模式下闪白屏。
2. **严禁破坏微内核隔离**：新功能一律在 `src/features/ext-<name>/` 下按 `FeaturePlugin` 接口开发，私有数据一律存 `PluginKVStore`，核心 7 张 SQLite 表结构非必要不乱改。
3. **严禁触碰参考包加密资源（Clean-room 铁律）**：绝不提取、解密外部参考 APK 的 `libsqlcipher.so` 或加密数据库，所有代码与词库保持 100% 纯净原创/开源合规；绝不索要用户明文账号密码。
4. **协作与额度习惯**：用户为编程零基础，沟通请用简明中文 + 可点击文件链接；遇到大段纯编码任务前可先对齐方案，提醒用户按需手动切换高性价比编码模型（如 Neon）再开写，每次完工必跑 `npm.cmd run typecheck` 确保 0 报错。
