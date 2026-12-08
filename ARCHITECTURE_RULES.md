# 🏛️ 施工 AI 铁律宣言 (`ARCHITECTURE_RULES.md`)

> **使用说明**：当你把任务派发给 DeepSeek、Qwen、Kimi、GLM、MiniMax、MiMo 或 Opus 5.5 时，如果对方需要了解项目规范，直接将本文件内容附在对话开头。

1. **技术栈锁死**：Expo SDK 58 (`react` 19.3 + `react-native` 0.88 + TypeScript 6 Strict) + `expo-sqlite` (`openDatabaseAsync`) + `expo-audio` / `expo-video`（⚠️ **严禁使用已从 Expo Go 移除的旧版 `expo-av`**！）+ `zustand` + `expo-router`。
2. **契约只读铁律**：所有数据类型以 `src/core/contracts/types.ts` 为最高准则。**严禁**私自修改、重命名已有字段。
3. **文件边界隔离**：
   - 你只允许创建或修改**当前工单明确指定的目录和文件**。
   - 开发扩展功能时，所有代码必须收拢在 `src/features/ext-<模块名>/` 内部，最后导出一个符合 `FeaturePlugin` 接口的对象，通过 `SlotRenderer` 插槽和 `eventBus` 与主程序通信，**严禁直接去改核心背词页面代码**。
4. **数据库防崩准则**：
   - 核心表仅包含：`word_books`, `words`, `study_lists`, `word_progress`, `extra_scheduled_words`, `plugin_kv`, `sync_oplog`。
   - 任何插件私有数据（如 AI 生成的妙记缓存、i+1 例句缓存、Miraa 字幕笔记）统一通过 `PluginKVStore.get(pluginId, key)` / `set(pluginId, key, jsonObj)` 存取，禁止插件自行执行 `ALTER TABLE`。
5. **双安卓互通要求**：凡涉及修改学习进度、生词本、明日额外加词的操作，必须更新毫秒时间戳 `updatedAt = Date.now()` 并写入 `sync_oplog` 增量队列，以便 WebDAV 在两台安卓设备间按 LWW（最后写入优先）无损合并。
6. **输出格式要求**：请直接输出完整、无省略号（禁止出现 `// ...其余代码省略`）的可运行 TypeScript 代码，并在开头标明每个代码块的完整相对路径。
