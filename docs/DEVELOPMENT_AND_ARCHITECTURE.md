# Parro v4.0.0 完整开发流程与系统架构全景文档

> 本文档面向人类开发者与协作 AI 编程助手，完整记录 **Parro** 从需求抽象、分层架构、核心算法实现到自动化打包发布的端到端工程实践与硬性技术规范。

---

## 1. 产品定位与四阶段开发演进历程

**Parro** 致力于解决传统语言学习软件「背词与听说割裂、云端强依赖、广告弹窗臃肿、生词/熟词状态混乱」四大痛点，历经四个大版本阶段迭代定型至 `v4.0.0`：

| 阶段 | 版本区间 | 核心工程目标与交付成果 |
| :--- | :--- | :--- |
| **第一阶段：微内核奠基** | `v1.0` | 确立冻结类型契约 `src/core/contracts/types.ts`、7 张固定 SQLite 核心表（带 FIFO 独占事务队列与 `sync_oplog` 增量日志）、艾宾浩斯调度器、`FeatureRegistry` + `SlotRenderer` 插件插槽体系及 WebDAV LWW 毫秒级双机同步底座。 |
| **第二阶段：多媒介精听与 AI 融合** | `v2.0` | 构建 Miraa 风格双语精听阅读工作室（支持音视频、SRT/VTT、PDF/DOCX/图片 OCR），收口全站统一 OpenAI 兼容 AI 接口，打通五维 AI 查词与学习者画像 `SKILL.md` 自动导出闭环。 |
| **第三阶段：冰川奶蓝重塑与万词离线化** | `v3.0 ~ v3.05` | 落地「冰川奶蓝马卡龙」设计系统与实时色彩推导算法；词库扩充至 **10,963+** 去重词条并支持 Excel 导入、单元词量/随机序自定义、自定义复习周期；上线有道美/英双音标离线预缓存、3D 双向随机闪卡、70+ 枚 `24×24` 几何 SVG 图标引擎、可拖拽滑动胶囊底栏、`.parro.json` 全量备份及 GitHub Releases 应用内自动检测更新推送。 |
| **第四阶段：原生音视频字幕引擎与全闭环定型** | `v4.0.0` | 自研 Android 原生硬件解码抽轨模块 `parro-audio-extractor` + 本地 20ms RMS 自适应声学 VAD 切片 + 3 路流式并发 ASR/LLM 双语字幕直出；重构「熟知词 vs 已学单词（不熟度阶梯）」严格互斥词汇模型；升级拼写测验原位音节比对/单键合并与选择测验即时绿 `✓` 红 `✕` 判分及每轮错词循环重测；补齐 `devices.json` 多设备身份协同、AI/网盘防误删保护锁及全站统一 `ParroDialog` 弹窗系统。 |

---

## 2. 端到端标准工程开发流程（Development Workflow）

```mermaid
flowchart TD
    A["1. 需求拆解与契约评审\n核对 src/core/contracts/types.ts\n与 docs/DESIGN_SYSTEM.md"] --> B["2. 存储与状态设计\n核心共享数据走 repositories + sync_oplog\n插件私有配置走 PluginKVStore"]
    B --> C["3. 模块化编码实现\n内核能力落 src/core/*\n业务插件落 src/features/ext-*"]
    C --> D["4. 双端同源验证与静态门禁\nWeb 端 localhost:8081 热重载联调\n+ npm run typecheck 零报错"]
    D --> E["5. 跨版本数据安全审计\n验证旧库无损迁移、自定义词书排版不覆写\n与 com.personal.tanmiraa 覆盖安装兼容"]
    E --> F["6. Git Tag 驱动云端 CI/CD 发版\n推送 v* 标签 -> GitHub Actions prebuild & Gradle\n-> 自动产出 Release APK 并推送至客户端"]
```

### 2.1 不可触碰的工程铁律（Hard Constraints）
1. **Expo SDK 58 严格对齐**：锁定 `expo@^58.1.1`、React `19.3.0`、React Native `0.88.1`、TypeScript `6.0.x`，必须保留 `expo-asset`；**严禁引入已废弃的 `expo-av`**（统一使用 `expo-audio`、`expo-video`、`expo-speech`）。
2. **核心 SQLite 7 表只增不删**：核心表严格固定为 `word_books`、`words`、`study_lists`、`word_progress`、`extra_scheduled_words`、`plugin_kv`、`sync_oplog`。任何扩展模块私有状态必须通过 `PluginKVStore` 读写 `plugin_kv`，严禁插件自行建表或破坏既有列。
3. **跨设备 LWW 记账铁律**：凡修改单词学习进度、不熟度、熟知状态或明日额外加餐词，必须刷新毫秒级 `updatedAt = Date.now()` 并在同一事务写入 `sync_oplog`，保证多台设备通过 WebDAV 按 Last-Write-Wins 无损合并。
4. **UI 与交互一致性铁律**：
   - 全站禁止调用原生 `Alert.alert`、`window.alert` 或 `window.confirm`，一律使用 `@core/ui` 导出的 `parroAlert` / `parroConfirm`（由根布局 `<ParroDialogHost />` 统一渲染马卡龙圆角弹窗）。
   - 所有透明遮罩 `<Modal>` 统一使用 `animationType="fade"` 原地渐暗背景，禁止从屏幕底部上抬黑色半透明遮罩模板。
   - 全站图标统一使用 `LineIcon`（`24×24` 几何 SVG 矢量绘制，光学笔画补偿），**零廉价 Emoji**。
   - 二级页面（`books.tsx`、`my-content.tsx`、`settings.tsx`、`vocab-browser.tsx`、`skill-viewer.tsx`）一律作为顶层 Stack 路由置于 `app/` 根目录，绝不放入 `app/(tabs)/` 内用 `href: null` 隐藏。

---

## 3. 全局分层架构与模块职责

```mermaid
flowchart TB
    subgraph Router["表现与路由层 app/ (Expo Router)"]
        Tabs["三栏悬浮滑动底栏: 背词 index / 精听 listen / 我的 profile"]
        Pages["二级 Stack 页: 词书计划 books / 词本 my-content / 设置 settings / 闪卡 session / 测验 quiz"]
    end

    subgraph Core["微内核底座 src/core/"]
        Theme["动态马卡龙主题引擎 theme.ts\n(种子色实时推导 + WCAG AA 对比度守卫)"]
        UI["统一 UI 套件 src/core/ui/\n(ParroDialog / CapsuleExpand / UnifiedWordSheet / PortalHost)"]
        Icons["SVG 几何图标引擎 LineIcon.tsx"]
        Sched["EbbinghausScheduler & DailyTaskService"]
        DB["SQLite 7 表 schema.ts + repositories.ts + userCenterRepository.ts"]
        Sync["WebDavSyncEngine (LWW 增量同步 + devices.json 多设备注册表)"]
        Update["UpdateService + UpdateModal (GitHub Releases 自动检测推送)"]
        Audio["AudioService (本地离线文件 -> 有道美/英原声 -> 系统 TTS 三级兜底)"]
    end

    subgraph Native["原生硬件加速层 modules/"]
        Extractor["parro-audio-extractor (Kotlin)\nMediaExtractor + MediaCodec -> 16kHz 单声道 WAV"]
    end

    subgraph Features["业务与插件层 src/features/"]
        Study["core-study: 单行互斥侧滑词卡 & 3D 双向旋转闪卡"]
        Quiz["ext-quiz-spelling: 原位音节比对拼写 + 四选一判分 + 错词循环重测"]
        Miraa["ext-miraa-studio: 本地声学 VAD 切片 + 3路并发 ASR/LLM 字幕 + 双语精听"]
        AI["ext-ai-coach: 秒级 AI 解析词卡 + 学习者画像 SKILL.md 导出与回流"]
        Dict["ext-dictionary: 本地词典秒查 + 双语例句组装"]
        Walkman["ext-walkman: 随身听循环磨耳朵"]
        Pdf["ext-pdf-export: 双栏记忆词表 PDF 打印导出"]
        SyncUI["ext-sync-settings: 网盘配置与防误删锁面板"]
    end

    Router --> Core
    Router --> Features
    Features --> Core
    Miraa --> Extractor
    Sync --> DB
    Sched --> DB
```

---

## 4. 核心子系统关键设计与算法详解

### 4.1 互斥词汇状态机与不熟度规则（Plan A 模型）
为彻底解决「同一单词既在生词本又在熟知词」的状态冲突，`v4.0.0` 将词汇掌握状态收敛为严格互斥的三类集合：
1. **未学（`unlearned`）**：尚未在刷词、闪卡或测验中产生学习记录且 `unfamiliarCount === 0` 的词条。
2. **已学单词（学习中集合）**：满足 `colorTag !== 'mastered_green'` 且已有复习记录或 `unfamiliarCount > 0` 的全部词条。
   - **陌生程度唯一标尺——不熟度（`unfamiliarCount`）**：
     - 首页列表右滑深滑标记、或单词与中文均已揭开时点击空白复习区（带会话冷却防连点）→ `+1`；
     - 首页列表右滑悬停点 `标记-1`、或测验页左下角点 `-` → `-1`（下限为 `0`）；
     - 拼写测验或选择测验答错/看答案 → **每轮测验内同一单词最多仅 `+1`**（防止单轮反复试错导致不熟度失真暴涨）。
3. **熟知词（`mastered_green`）**：首页列表左滑过 1/3、闪卡标熟或测验顶栏点 `[熟]`。
   - **强制状态清洗**：在 `repositories.ts` 的 `upsertWordProgress` 底层统一拦截——凡 `colorTag === 'mastered_green'`，自动强制置 `unfamiliarCount = 0`、`inVocabNotebook = false`、`nextReviewDate = null`；从熟知词左滑移出则恢复为 `known_blue` 回归「已学单词」。
4. **我的收藏（`favorites`）**：完全独立于掌握度状态机，通过词卡/测验页右上角**书签图标**收藏单词、精选双语例句或 AI 解析片段。

### 4.2 拼写与选择测验全闭环机制（`ext-quiz-spelling`）
- **随机防背序**：无论从首页当前 List、加餐单元还是词本（本书已学 / 已学单词 / 熟知词）进入测验，每次装载均强制执行 Fisher-Yates 洗牌，且首页单元测验自动过滤已标「熟」的单词。
- **原位音节比对拼写（`SpellingDictationScreen.tsx`）**：
  - 首次展示仅呈现单行底线输入框与中文词义，不自动播音；
  - 按回车或右下角单键 `✓` 提交时，调用 `compareSpelling(answer, input).isCorrect` 严格校验（兼容连字符词与空格等价输入），**无论对错均立即播放标准发音**；
  - 若拼错：输入框原位切换为逐音节差异视图（匹配字母保持主色、错字珊瑚红 `#E6536C`、漏字珊瑚红底线，音节间以青蓝中点 `·` 分隔），横线正下方展示按音节拆分的正确拼写（如 `del·i·cate`），同时右下角单键原地变为 `下一个 ›`；用户一旦敲击任意字母重拼，视图立即恢复最初纯净单行输入态、右下角切回 `✓`。
- **即时判分选择测验（`ChoiceQuizScreen.tsx`）**：
  - 每个选项绑定真实 `wordId`，点选后立即以翠绿边框+`✓` 徽章标出正确项、珊瑚红边框+`✕` 徽章标出误选项，并自动展开对应英文/中文释义；长按任意选项直接唤起底部 `UnifiedWordSheet` 就地查词而不丢失测验现场。
- **每轮错词循环重测**：拼写与选择均维护 `roundWrongRef` 与 `penalizedInRoundRef`；一轮结束若存在错词，弹窗引导开启「第 N+1 轮错词重测」，直至当轮零错词弹出「恭喜全部完成！」。

### 4.3 App 内音视频 AI 双语字幕流水线（`ext-miraa-studio`）
针对无现成字幕的本地 MP4 视频与 MP3/M4A 音频，`v4.0.0` 实现了无需外部电脑工具的全端内闭环流水线（[`vadSubtitlePipeline.ts`](../src/features/ext-miraa-studio/vadSubtitlePipeline.ts)）：
1. **本地极速抽轨**：
   - **Android 端**：调用 [`ParroAudioExtractorModule.kt`](../modules/parro-audio-extractor/android/src/main/java/expo/modules/parroaudioextractor/ParroAudioExtractorModule.kt)，通过系统硬件 `MediaExtractor` 分离音轨并送入 `MediaCodec` 解码 PCM（自动兼容 `PCM_16BIT` 与 `PCM_FLOAT`），边解码边多声道混音并线性插值重采样至 `16,000Hz` 单声道 WAV，长视频仅需数秒且内存占用恒定（32KB 缓冲流式写盘）。
   - **Web 端**：采用 `AudioContext.decodeAudioData` + `OfflineAudioContext` 重采样至 `16,000Hz` 单声道 PCM。
2. **本地 20ms RMS 自适应声学 VAD 切片**：
   - 以 `20ms`（320 采样点）为帧长扫描全轨均方根能量（RMS），自动取第 20 分位能量作为动态环境底噪基线推导起止阈值；
   - 在静音停顿谷底自动切分（目标单段 `3s ~ 16s`，前后各保留 `120ms` 呼吸垫音防吞字），彻底规避整段大文件上传超时与 Whisper 长音频幻觉时间戳漂移。
3. **3 路流式并发 ASR + 双语对齐**：
   - 启动 3 个并发 Worker 将内存 WAV 切片发往用户配置的 OpenAI 兼容 `/audio/transcriptions` 接口（如 `SenseVoiceSmall` / `whisper-large-v3`）；
   - 每完成一批转录即刻流式刷新 UI 进度并批量请求 LLM 补齐自然中文译文，同时结合词长与切片起止时间生成 `WordTimingToken[]` 词级卡拉 OK 同步数据，支持边生成边预览。

### 4.4 多设备协同、防误删与跨版本数据安全
- **多设备身份识别（`devices.json`）**：每台安装实例拥有持久化 `deviceId` 与可编辑昵称/设备名（[`UserCenterSection.tsx`](../src/core/components/UserCenterSection.tsx)）；每次 WebDAV 同步自动读写网盘同目录下的 `devices.json` 设备注册表，清晰展示当前账号下所有关联设备及最近同步时间。
- **配置防误删锁**：在 AI 接口设置与 WebDAV 网盘设置面板内置锁定开关与空值覆盖二次确认弹窗，防止日常滑动误触清空 API Key 或应用密码。
- **零数据丢失升级链**：
  - 同包名（`com.personal.tanmiraa`）+ 递增 `versionCode`（`v4.0.0` 为 `9`）+ GitHub Actions 持久化 `ANDROID_KEYSTORE_*` 签名支持；
  - `seedBuiltinWordBooks` 升级时仅补充新词条，检测到用户已自定义单元词量或随机排序时自动跳过词表重建；
  - 更新弹窗（`UpdateModal.tsx`）在下载新 APK 前自动执行一次静默 WebDAV 同步，配合 `.parro.json` 本地全量快照提供双重兜底。
