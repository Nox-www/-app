# Parro 架构与设计思路全景文档（v3.02）

> 本文档面向接手本项目的**人类工程师与其他 AI 编程助手**，系统阐述 **Parro**（离线优先的背词 × 精听阅读 × AI 教练一体化学习 App）的整体分层架构、数据模型、设计系统、已验证落地的核心交互物理规范、已知工程红线与后续优化路线图。

---

## 1. 产品定位与核心设计理念

**Parro** 融合了「炭炭式极简高效刷词」、「Miraa 式沉浸双语精听与文档阅读」以及「上下文感知的 AI 深度助记与口语陪练」，围绕以下 5 条核心产品哲学演进至今（当前版本 `v3.02` / `3.0.2` / `versionCode: 5`）：

1. **离线优先（Local-First）**：所有词库（内置四级 / 六级 / 考研 / 基础日常 / 雅思全库，总计 **10,963** 去重词条）、艾宾浩斯进度、生词本、收藏夹、自定义词书均落在本地 SQLite，无网亦可完整学习；联网能力（在线词典、AI 助记/陪练、WebDAV 同步）全部采用渐进增强与降级兜底。
2. **极简日系文具感 + 动态马卡龙主题**：以「冰川奶蓝马卡龙（`#A8CFF0`）」为默认视觉基准，支持 6 套马卡龙预设与自由调色盘，全软件强制统一 `LineIcon`（Feather 细线条图标），**零廉价 Emoji、常规卡片无重阴影、大圆角留白呼吸感**。
3. **单一真相源与零冗余界面**：
   - 全局只有一套查词底抽屉（`UnifiedWordSheet`），无论从背词列表、闪卡、精听字幕、全库浏览还是词典点击，体验完全统一。
   - 严控信息密度：闪卡正反严格等大（背面仅保留最少 1 行补充信息），深度解析通过「放大卡片」按需展开。
4. **物理直觉优先的微交互**：列表侧滑与圆角无缝衔接且严格单行互斥；闪卡 3D 翻转以「手机屏幕水平朝上」为统一空间坐标系，点击左右半区分别对应逆时针/顺时针连续旋转，洗牌与语言切换均有连贯物理过渡。
5. **微内核 + 插件化扩展（Micro-Kernel + Plugin Slots）**：核心背词与数据库内核保持精简稳定，7 大扩展能力全部封装在 `src/features/ext-*`，通过 `FeatureRegistry` 与 `SlotRenderer` 解耦挂载。

---

## 2. 技术栈与硬性工程红线

### 2.1 技术栈清单

| 层级 | 技术选型 | 说明 |
| --- | --- | --- |
| 框架与运行时 | **Expo SDK 58** (`expo@^58.1.1`)、React 19.3、React Native 0.88.1 | 跨 Android / iOS / Web（Metro） |
| 语言与路由 | TypeScript 6（严格模式）、`expo-router` (`~58.0.34`) | 文件系统路由 + Stack/Tabs 混合导航 |
| 本地存储 | `expo-sqlite` (`~58.0.18`) + `PluginKVStore` | 7 张固定核心表 + 唯一事务锁 |
| 状态管理 | `zustand` (`^5.0.0`) | `appStore`、`userContentStore`、`useWordSheetStore` 等 |
| 动画与手势 | `react-native-reanimated` (`4.7.1`)、`PanResponder` | 60fps UI 线程动画 + Web/Native 统一手势 |
| 音视频与语音 | `expo-audio`、`expo-video`、`expo-speech`、`expo-haptics` | 单词发音、随身听、精听播放与触觉反馈 |
| 文件与导出 | `expo-document-picker`、`expo-file-system`、`expo-print`、`expo-sharing` | Excel/CSV/DOCX/PDF 导入与 A4 PDF 导出 |
| 云端构建 | GitHub Actions (`.github/workflows/release-apk.yml`) | 推 `v*`/`V*` Tag 自动出 Android Release APK |

### 2.2 不可触碰的工程红线（Hard Constraints）

1. **Expo SDK 58 版本锁定**：严禁随意降级或混用旧版 SDK 依赖；添加 Expo 包必须使用兼容 SDK 58 的版本并确保 `expo-asset` 存在。
2. **严禁使用已废弃的 `expo-av`**：所有音频/视频能力统一使用 `expo-audio`、`expo-video`、`expo-speech`。
3. **冻结契约不可破坏**：[src/core/contracts/types.ts](./src/core/contracts/types.ts) 为全项目唯一冻结接口契约，禁止私自删除或重命名已有字段；扩展私有数据必须走 `PluginKVStore`。
4. **核心 SQLite 永远只有 7 张表**：禁止插件直接 `ALTER TABLE` 或自行建表，私有状态统一归入 `plugin_kv`。
5. **RN 0.88 / Expo SDK 58 已知兼容规则**：
   - `StyleSheet.absoluteFillObject` 在部分类型定义下不可用，统一显式写 `{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }`。
   - Expo SDK 58 的自定义 `Tabs` `tabBar` 不保证 `navigation.navigate` 可用，需使用 `navigateToTab(route.key)`（见 [app/(tabs)/_layout.tsx](./app/(tabs)/_layout.tsx)）。
   - 不需要出现在底部 TabBar 的二级页（如 `books.tsx`、`settings.tsx`、`vocab-browser.tsx`、`my-content.tsx`）**必须作为顶层 Stack 路由放在 `app/` 根目录**，绝不要放在 `app/(tabs)/` 下用 `href: null` 隐藏（Expo SDK 58 会错误重定向）。
   - 列表行侧滑在 HTTP Web 端使用 `Gesture.Pan()` 容易触发浏览器文本选中导致失效，统一采用 `PanResponder` 驱动 Reanimated `SharedValue` 并在 Web 端设置 `userSelect: 'none'`。

---

## 3. 全局分层架构与目录拓扑

### 3.1 分层架构图

```mermaid
flowchart TD
    subgraph UI["表现层 app/ (Expo Router)"]
        Tabs["主 Tab 壳层: 首页背词 / 精听 / AI教练 / 我的"]
        Stack["顶层 Stack 页面: 词书计划 / 闪卡 / 测验 / 设置 / 全词库 / 我的内容 / 插件容器"]
    end

    subgraph CoreUI["共享 UI 与主题内核 src/core/"]
        Theme["动态主题引擎 theme.ts (WCAG AA 自动守卫)"]
        UIKit["UI 套件: PortalHost / CapsuleExpand / UnifiedWordSheet / primitives / haptics"]
        Stores["全局状态: appStore / userContentStore"]
        Bus["事件总线 EventBus & 插件注册中心 FeatureRegistry / SlotRenderer"]
    end

    subgraph Domain["调度、音频与数据内核 src/core/"]
        Sched["EbbinghausScheduler & DailyTaskService"]
        Repo["repositories.ts & excelWordbookImporter.ts"]
        DB["SQLite 7 核心表 schema.ts & PluginKVStore"]
        Sync["WebDavSyncEngine (LWW 毫秒级双机同步)"]
        Audio["AudioService (TTS / 词典在线音 / 随身听)"]
    end

    subgraph Plugins["可插拔业务层 src/features/"]
        CoreStudy["core-study: 炭炭列表遮挡 & 3D 双向闪卡"]
        ExtDict["ext-dictionary: 离线 ECDICT + 在线词典缓存"]
        ExtMiraa["ext-miraa-studio: 精听字幕 & PDF/DOCX/图 OCR 阅读"]
        ExtAI["ext-ai-coach: AI 5维助记卡片 / 口语对练 / Skill 自动导出"]
        ExtQuiz["ext-quiz-spelling: 拼写默写 & 选择测试"]
        ExtWalk["ext-walkman: 单词随身听"]
        ExtPdf["ext-pdf-export: 双栏 A4 PDF 打印导出"]
        ExtSync["ext-sync-settings: WebDAV 与 .tansync 同步设置"]
    end

    UI --> CoreUI
    UI --> Plugins
    Plugins --> CoreUI
    Plugins --> Domain
    CoreUI --> Domain
    Repo --> DB
    Sync --> DB
    Sched --> Repo
```

### 3.2 目录结构速查

- **`app/`（页面路由层）**
  - [app/_layout.tsx](./app/_layout.tsx)：根容器，挂载 `GestureHandlerRootView`、`SafeAreaProvider`、`PortalHost`、`UnifiedWordSheet`，负责启动 `appStore.initialize()`。
  - [app/(tabs)/_layout.tsx](./app/(tabs)/_layout.tsx)：悬浮胶囊 TabBar（4 Tab：背词 / 精听 / 教练 / 我的）。
  - [app/(tabs)/index.tsx](./app/(tabs)/index.tsx)：主背词界面（日期下拉、今日单元切换、功能展开胶囊、单行互斥侧滑词表、熟词重排、搜索查词）。
  - [app/(tabs)/listen.tsx](./app/(tabs)/listen.tsx)：Miraa 精听与文档阅读入口。
  - [app/(tabs)/coach.tsx](./app/(tabs)/coach.tsx)：AI 口语与学习教练入口。
  - [app/(tabs)/profile.tsx](./app/(tabs)/profile.tsx)：个人进度页（12 点逆时针动态进度圆环、目标词汇长按弹窗、词书计划/我的内容/设置入口）。
  - [app/books.tsx](./app/books.tsx)：词书计划（连续不跳日矩阵、固定 4 词书滚动切换器、自定义复习节奏 + 实时推算、Excel/CSV 词书导入）。
  - [app/study/session.tsx](./app/study/session.tsx)：3D 双向旋转随机闪卡页。
  - [app/study/quiz.tsx](./app/study/quiz.tsx)：测验/听写聚合入口。
  - [app/settings.tsx](./app/settings.tsx)：动态配色盘（预设 + 3 胶囊调色）、多组提醒时间、AI 配置、WebDAV 同步、底部全词库入口。
  - [app/vocab-browser.tsx](./app/vocab-browser.tsx)：全量词库 A–Z 小字号高速浏览页（`FlatList` + `getItemLayout`）。
  - [app/my-content.tsx](./app/my-content.tsx)：生词本、明日额外加词池、我的收藏管理。
  - [app/plugin/[route].tsx](./app/plugin/[route].tsx)：动态插件路由宿主。
- **`src/core/`（应用内核层）**
  - `contracts/types.ts`：全局冻结类型契约。
  - `database/schema.ts`、`repositories.ts`、`PluginKVStore.ts`、`excelWordbookImporter.ts`。
  - `scheduler/EbbinghausScheduler.ts`、`DailyTaskService.ts`。
  - `state/appStore.ts`、`userContentStore.ts`。
  - `theme/theme.ts`：动态主题引擎 v3.2。
  - `ui/`：`PortalHost.tsx`、`CapsuleExpand.tsx`、`UnifiedWordSheet.tsx`、`primitives.tsx`、`haptics.ts`。
  - `audio/AudioService.ts`、`sync/WebDavSyncEngine.ts`、`event-bus/EventBus.ts`、`plugin-system/`。
- **`src/features/`（核心学习 + 7 大插件）**
  - `registerAllPlugins.ts`：全量插件注册总闸门（注释一行即可无侵入下线任意插件）。
  - `core-study/`、`ext-dictionary/`、`ext-miraa-studio/`、`ext-ai-coach/`、`ext-quiz-spelling/`、`ext-walkman/`、`ext-pdf-export/`、`ext-sync-settings/`。
- **`assets/wordbooks/`（内置离线词库）**
  - `cet4_core.json`、`cet6_core.json`、`kaoyan_core.json`、`essential_base.json`、`ielts_8000.json`（合计 **10,963** 去重词条，约 1.9 MB JSON）。

---

## 4. 数据存储、内置词库与同步架构

### 4.1 SQLite 7 核心表设计（`tantan_miraa_vocab.db`）

```mermaid
erDiagram
    word_books ||--o{ study_lists : "book_id (logical)"
    words ||--o| word_progress : "word_id"
    words ||--o{ extra_scheduled_words : "word_id"

    word_books {
        TEXT id PK
        TEXT title
        TEXT category
        INTEGER total_words
        INTEGER words_per_list
        INTEGER is_shuffle
        INTEGER created_at
        INTEGER updated_at
    }
    words {
        TEXT id PK
        TEXT spelling
        TEXT spelling_key UK
        TEXT phonetic_us
        TEXT phonetic_uk
        TEXT meanings "JSON WordMeaning[]"
        TEXT syllables "JSON string[]"
        TEXT root_affix
        TEXT tags "JSON string[]"
        INTEGER updated_at
    }
    study_lists {
        TEXT id PK
        TEXT book_id
        INTEGER list_index
        TEXT title
        TEXT word_ids "JSON string[]"
        TEXT first_studied_date
        TEXT completed_review_stages "JSON number[]"
        INTEGER updated_at
    }
    word_progress {
        TEXT word_id PK
        TEXT color_tag
        INTEGER in_vocab_notebook
        INTEGER ebbinghaus_stage
        TEXT next_review_date
        INTEGER total_review_count
        INTEGER wrong_count
        INTEGER spelling_wrong_count
        INTEGER unfamiliar_count
        INTEGER last_studied_at
        TEXT last_practice_mode
        TEXT device_id
        INTEGER updated_at
    }
    extra_scheduled_words {
        TEXT id PK
        TEXT word_id
        TEXT target_date
        TEXT source
        TEXT context_sentence
        TEXT context_translation
        INTEGER is_consumed
        INTEGER created_at
        INTEGER updated_at
    }
    plugin_kv {
        TEXT plugin_id PK
        TEXT key PK
        TEXT value "JSON"
        INTEGER updated_at
    }
    sync_oplog {
        INTEGER seq PK
        TEXT entity_type
        TEXT entity_id
        TEXT op
        TEXT payload "JSON"
        INTEGER updated_at
        TEXT device_id
    }
```

**关键数据不变式（Invariants）**：
- **确定性跨设备 ID**：单词 ID 由 `wordIdForSpelling(spelling)` 生成 `w_<slug>_<hash>`，同一单词在两台安卓设备上生成完全一致的 ID，避免跨端合并重复。
- **单事务写锁**：所有写操作通过 `withExclusiveTransaction` 执行，并在同一事务内追加 `sync_oplog`（内置词库批量灌库 `seedBuiltinWordBooks` 例外，不污染 `sync_oplog`）。
- **无外键约束的容错设计**：跨设备增量同步时可能出现 `study_lists` 早于 `word_books` 落地的情况，因此引用完整性由 `repositories.ts` 保障，DB 层不做刚性外键阻断。
- **不熟度跨词书持久化**：`word_progress.unfamiliar_count` 记录全局点击不熟累计次数（支持 20+ 级渐变红度），跨词书共享。

### 4.2 内置 10,963 词无损灌库机制

- [src/core/state/appStore.ts](./src/core/state/appStore.ts) 在启动引导阶段校验 `PluginKVStore` 中的 `builtin_vocab_seed_version`（当前 `'v3_ielts_10963'`）与 `countWords()`。
- 当版本升级时，按 `[cet4, cet6, kaoyan, essential, ielts_8000]` 顺序调用 `seedBuiltinWordBooks`：
  - 先合并去重（靠前词书的精简人工释义优先保留，同时合并 `tags` 与音标）。
  - 每 75 词一批多行 `INSERT ... VALUES ... ON CONFLICT(id) DO UPDATE`（严格控制在 SQLite 999 参数上限以内）。
  - 更新 `study_lists` 时通过 `prevMap` **无损保留**已有的 `first_studied_date` 与 `completed_review_stages`，永不丢失用户进度。

### 4.3 纯离线 Excel / CSV 词书导入器

- 实现文件：[src/core/database/excelWordbookImporter.ts](./src/core/database/excelWordbookImporter.ts)
- **零第三方依赖**：复用 [src/features/ext-miraa-studio/inflate.ts](./src/features/ext-miraa-studio/inflate.ts) 的纯 TS `inflateRaw`，直接解析 `.xlsx` 的 ZIP 中央目录 → `xl/sharedStrings.xml` → `xl/worksheets/sheet1.xml`（按 `r="A1"` 列号对齐，空列不移位）。
- 同时支持 `.csv` / `.tsv` / `.txt`（兼容引号转义与 BOM）；若检测到老式二进制 `.xls`（魔数 `D0 CF 11 E0`），友好提示另存为 `.xlsx` 或 `.csv`。
- **列约定**：第 1 列为英文单词（兼容首列纯序号自动右移一列），第 2 列为中文释义（可选）。当第 2 列留空时，`importParsedWordBook` 自动通过 `mergeWordEntry` 复用本地 10,963 词 SQLite 词库的精简释义、音标与音节，并在导入后反馈自动补全数量。

### 4.4 WebDAV 双机同步引擎

- 实现文件：[src/core/sync/WebDavSyncEngine.ts](./src/core/sync/WebDavSyncEngine.ts)
- 采用基于毫秒时间戳 `updated_at` 的 **LWW（Last-Write-Wins）** 增量合并策略，支持坚果云/任意 WebDAV 服务与离线 `.tansync` 文件互传；同时桥接 `SkillAutoExporter`，自动同步外部 AI `SKILL.md` 与 `state.json`。

---

## 5. 视觉设计系统与动态主题引擎（v3.2）

核心实现：[src/core/theme/theme.ts](./src/core/theme/theme.ts)

1. **种子色动态推导**：`buildTheme(seed: { hex, softness }, mode: 'light' | 'dark')` 仅需一个十六进制种子色与 3 档柔和度（`soft` / `mid` / `vivid`），即可按 HSL 公式实时生成 `bg`、`card`、`cardBorder`、`sunken`、`mint`、`onMint`、`accent`、`accentSoft`、`glassBg` 等全套浅/深色令牌。
2. **WCAG AA 对比度自动守卫**：内置相对亮度与对比度计算函数，对 `onMint`、`onAccent`、`accent` 文字色自动迭代调暗/调亮，保证正文与主按钮对比度 ≥ 4.5:1，防止用户选浅黄/荧光色时文字不可读。
3. **固定语义色体系**：`semantic`（`mintGreen` / `pink` / `lemon` / `lilac` / `peach`）与 `mastery` 不随主题色漂移；当用户主题色相与语义色相差 `< 25°` 时自动加强描边区分。
4. **3 胶囊浮动调色盘**：在 [app/settings.tsx](./app/settings.tsx) 提供 6 款预设 + 色相/柔和度/HEX 自由配色，带实时微型预览卡。

---

## 6. 核心交互与动画设计规范（防回归指南）

> 以下细节均经过多轮真实设备与 Web 验证，任何后续重构请**严格保留**这些行为约束。

### 6.1 首页背词列表（`app/(tabs)/index.tsx` + `TantanWordRow.tsx`）

- **顶栏弹窗职责（v3.01/v3.02 最终定稿）**：
  - 左侧 **`[List X]` 胶囊**：点击向右滑出**当天的单词列表**（如当日新学 List + 到期复习 List）。触发器宽度在展开前后保持恒定（不动态插入额外图标），避免 `measureInWindow` 定位偏移与首胶囊重叠。
  - 紧邻右侧 **`[»]` 展开胶囊**：点击向右滑出功能胶囊：**闪卡模式 / 测验模式 / 遮挡模式切换**。
  - **遮挡胶囊三态单击循环**：严格按 `遮中文 → 遮单词 → 全不遮` 循环，且按钮文案显示「点击后将切换到的动作或当前状态对应逻辑」（例如初始为遮中文时可一键切换遮单词/全不遮）。
  - 右上角 **日期选择**：向下展开日期滑动列表。
- **横向胶囊滚动修复（[src/core/ui/CapsuleExpand.tsx](./src/core/ui/CapsuleExpand.tsx)）**：
  - `horizontalHost` 必须显式绑定 `width: maxAvailableW`，内部的 `DirectionalSlide` 必须带 `fullWidth`（`{ width: '100%', flex: 1 }`），`<ScrollView horizontal>` 绑定 `style={{ width: '100%' }}` 与 `nestedScrollEnabled`——否则 `ScrollView` 会被子项撑宽到超出屏幕且无法滑动。
- **单行互斥侧滑（[src/features/core-study/components/TantanWordRow.tsx](./src/features/core-study/components/TantanWordRow.tsx)）**：
  - 同一时刻全局仅允许 **1 行**处于侧滑展开态（由父级 `activeSwipeId` 协调自动收起其他行）。
  - **左滑（熟词）**：露出右侧连续填充的薄荷绿「熟」区，与单词卡片同圆角无缝衔接（零缺口）；左滑超过卡片宽度 **1/3** 时自动标记为「熟词」并将该行整行滑出列表、下方列表平滑重排。
  - **右滑（标记 / 编辑 / 生词 / 不熟+1）**：露出左侧无缝填充的操作条（`标记-1 | 编辑 | 生词`）；右滑超过 **1/3** 自动触发「不熟度 +1」。
  - **轻点单词本体**：触发发音并使不熟度 `+1`（红度递进加深）；长按打开 `UnifiedWordSheet`。

### 6.2 双向 3D 旋转随机闪卡（`app/study/session.tsx` + `ZhToEnFlashcardView.tsx`）

- **顶栏与操作栏**：
  - 顶部保留单一细进度条 + `studied/total` + 关闭按钮（已删除 List 下方的重复进度条）。
  - 操作栏：`[List X ›]` + `[中文 | 英文]`（左） | `[🃏 洗牌]`（右）。
  - **`[List X ›]` 展开内容**：严格只包含**已学习的 List（倒序排列）**与最右侧**「全部已学」**，超出宽度可横向滑动。
- **3D 旋转物理模型（Reanimated `useSharedValue`）**：
  - 统一空间坐标系：**将手机屏幕水平朝上**（12 点 = 朝上屏幕面，3 点 = 右侧，6 点 = 背面，9 点 = 左侧）。
  - 单一无限连续角度 `angle`（单位：度）：中文面固定在 `rotateY = angle`，英文面固定在 `rotateY = angle + 180°`；两面均附加 `opacity: Math.cos(rad) >= 0 ? 1 : 0`，彻底杜绝 Android/Web 多圈旋转后的 `backfaceVisibility` 穿帮。
  - **点击卡片右侧**：始终 `angle += 180°`（顺时针翻转，右缘压入）。
  - **点击卡片左侧**：始终 `angle -= 180°`（逆时针翻转，左缘压入）。
  - **切换「中文 ↔ 英文」**：顺时针 `angle += 180°` 翻转到目标语言面；英文模式下英文正面**严格隐藏中文释义**防止透题。
  - **点击「洗牌」**：不销毁卡片组件，触发顺时针 `360°` 完整旋转（若当前在英文面则顺时针 `540°`），在动画约 42%（卡片背对用户瞬间）静默替换为洗牌后的新词表第 1 词，旋转结束直接展示新词中文面。

### 6.3 词书计划（`app/books.tsx`）

- **矩阵生成**：每天固定新学 1 个 List，日期连续排列 `Day1 .. DayN`（永不跳日）；点击任意 Day 直达首页对应天数。
- **固定高度词书切换器**：列表视口固定高度 `272px`（`4 × 62px + 3 × 8px`），**严格每次仅显示 4 本词书**，超出部分通过内部垂直 `ScrollView` 滑动浏览。
- **自定义复习节奏与实时推算**：
  - 支持「冲刺 (1/2/3/4天)」、「艾宾浩斯 (1/2/4/7/15天)」与「自定义节奏」（增删 1–180 天任意间隔，持久化到 `PluginKVStore` 的 `study_plan_schedule_v1`）。
  - `computePlanMetrics()` 按实际每个 List 的词数逐日模拟，实时在调整弹窗内展示 **`最高单词日 xxx 个`** 与 **`完成计划所需 xxx 日`**。

### 6.4 个人进度与全词库浏览（`profile.tsx` / `settings.tsx` / `vocab-browser.tsx`）

- **12 点逆时针进度圆环（`AdaptiveProgressRing`）**：基于主题色自动派生高辨识度轨道色与深一度前景弧；通过左右两个半圆裁剪盒精确实现 `12 → 9 → 6 → 3 → 12` 逆时针增长，百分比与弧长严格一致（`< 1%` 保留 1 位小数避免视觉归零）。
- **目标词汇长按弹窗**：长按目标词汇卡触发触觉反馈并从中心缩放弹出目标选择（英语 4 级 4500 / 英语 6 级 6000 / 考研 5500 / 雅思 8000 / 自定义）。
- **设置页**：支持增删改**多组每日提醒时间**（`settings.reminderTimes: string[]`）；最底部「词库总词数量」可点入 [app/vocab-browser.tsx](./app/vocab-browser.tsx) 按 A–Z 小字号高速查阅全部 10,963+ 词条。

---

## 7. 云端 CI/CD 打包流水线

配置文件：[.github/workflows/release-apk.yml](./.github/workflows/release-apk.yml)

- **触发条件**：推送任意 `v*` 或 `V*` 标签（如 `git tag v3.02 && git push origin v3.02`）或手动 `workflow_dispatch`。
- **执行流程**：
  1. 安装 Node 20 + Java 17 + Android SDK（NDK / Build Tools）。
  2. `npm ci` + `npx tsc --noEmit` 强校验。
  3. `npx expo prebuild --platform android --clean` 动态生成原生 Android 工程（图标、包名 `com.personal.tanmiraa`、`versionCode` 均从 `app.json` 读取）。
  4. `./gradlew assembleRelease` 打包签名 Release APK。
  5. 重命名为 `Parro-<tag>.apk` 并自动创建/更新 GitHub Release 挂载下载附件。

---

## 8. 后续优化与改进路线图（供人类开发者与 AI 参考）

以下按工程价值与用户体感排序，列出当前架构下最值得优先推进的改进项：

### P0 · 高价值功能闭环

1. **自定义复习节奏与首页真实调度打通**：
   - 现状：[app/books.tsx](./app/books.tsx) 已将用户自定义复习间隔持久化到 `PluginKVStore('__core__', 'study_plan_schedule_v1')`，但 [src/core/scheduler/EbbinghausScheduler.ts](./src/core/scheduler/EbbinghausScheduler.ts) 仍使用固定间隔常量 `[1, 2, 4, 7, 15, 30]`。
   - 改进方向：让 `EbbinghausScheduler` 与 `DailyTaskService` 读取用户自定义间隔数组，实现「计划表推算」与「首页每日复习队列」100% 同步。
2. **多组每日提醒时间接入系统本地推送**：
   - 现状：`settings.reminderTimes` 已完整支持增删改与持久化，但尚未调用原生通知排程。
   - 改进方向：安装 SDK 58 兼容的 `expo-notifications`，在 `setReminder` / `setReminderTimes` 变更时取消旧日程并按 `reminderTimes` 批量注册每日重复本地通知（需在 Web 端优雅 noop）。
3. **内置超大词库首次启动性能优化**：
   - 现状：`ielts_8000.json`（1.57 MB，10,815 词）通过静态 `import` 打进 JS Bundle，首次启动执行 `seedBuiltinWordBooks` 写入 10,963 词。
   - 改进方向：将 5 本词书拆分为懒加载模块或在 Splash 阶段展示细粒度灌库进度条；进一步可预生成压缩只读 `.db` 随 `expo-asset` 拷贝初始化，使首次冷启动从 ~500ms 降至 `< 50ms`。

### P1 · 体验与能力打磨

4. **自定义词书管理与释义批量补全**：
   - 支持在 `app/books.tsx` 对已导入的自定义词书进行**重命名、删除、查看未匹配释义词条**，并提供一键调用本地 `ecdictPack` / 在线词典 / AI 批量补全缺失释义。
5. **闪卡错词回流与手势增强**：
   - 在 `ZhToEnFlashcardView` 中支持「不认识/模糊」词条在本轮末尾自动重出一次（巩固闭环），并可选支持左右轻滑手势直接触发「认识 / 不认识」。
6. **Web 端本地持久化增强**：
   - `expo-sqlite` Web 在非跨源隔离（无 COOP/COEP 头）环境下可能降级为内存或易失存储；建议排查并完善 Web 端 `PluginKVStore` / 进度的 `IndexedDB` 兜底备份。
7. **大型文件模块化拆分**：
   - 当前 [src/core/database/repositories.ts](./src/core/database/repositories.ts)（~78 KB）、[src/core/sync/WebDavSyncEngine.ts](./src/core/sync/WebDavSyncEngine.ts)（~73 KB）、[src/features/ext-dictionary/DictionaryScreen.tsx](./src/features/ext-dictionary/DictionaryScreen.tsx)（~70 KB）体量偏大，后续可按领域拆分为子模块（保持对外 barrel 导出不变），降低维护与 AI 上下文成本。

### P2 · 质量与工程保障

8. **自动化测试基建**：
   - 为以下纯逻辑核心补充 Jest / Vitest 单元测试并接入 `.github/workflows/release-apk.yml`：
     - `parseXlsxRows` / `parseDelimitedRows` / `buildParsedBookFromRows`（Excel 稀疏列、共享字符串、无释义兜底）
     - `computePlanMetrics`（最高单词日与总天数推算）
     - `EbbinghausScheduler` 与 `WebDavSyncEngine` LWW 冲突合并
     - `buildTheme` WCAG AA 对比度断言
9. **无障碍与大屏适配**：
   - 完善平板横屏分栏布局（左侧词表 + 右侧查词卡/闪卡双栏），补齐所有图标按钮的 `accessibilityLabel` 与动态字号缩放校验。

---

## 9. 协作者快速上手清单

```bash
# 1. 安装依赖（Windows 推荐使用 npm ci）
npm install

# 2. 类型检查（提交前必须 0 报错）
npm run typecheck

# 3. 本地 Web 调试
npx expo start --web --port 8081

# 4. 发版并触发 GitHub Actions 云端打包 Android Release APK
#    （先同步更新 app.json 的 version & android.versionCode、package.json 与 app/settings.tsx）
git add -A
git commit -m "feat(vX.YY): ..."
git tag vX.YY
git push origin main
git push origin vX.YY
```
