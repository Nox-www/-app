/**
 * 插件 · ext-ai-coach · AiCoachSettingsSection.tsx
 * --------------------------------------------------------
 * 设置页插槽组件（settings.section）：
 *   1. 多模型 API 配置：服务商预设 / BaseURL / Model / API Key（眼睛切换明文）
 *   2. 生成风格：稳健 / 均衡 / 灵动（temperature）
 *   3. 自动化开关：自动生成词卡 / 自动刷新外部 Skill
 *   4. 外部 Skill：输出目录、最近生成时间、今日汇总、立即刷新、系统分享
 *   5. 缓存管理：词卡数量、一键清空（词卡 / 词卡 + 追问笔记）
 *
 * 所有配置写入 plugin_kv（ext-ai-coach / ai_coach_settings_v1），自动双机同步。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Sharing from 'expo-sharing';

import { LineIcon } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';
import { parroAlert, parroConfirm } from '@core/ui';

import { describeAiError } from './AiClient';
import {
  AI_PROVIDER_PRESETS,
  DEFAULT_AI_COACH_SETTINGS,
  TTS_MODEL_PRESETS,
  TTS_VOICE_PRESETS,
  buildVoiceForModel,
  createAiClientFromSettings,
  loadAiCoachSettings,
  maskApiKey,
  saveAiCoachSettings,
  useAiCoachSettingsStore,
} from './aiSettings';
import {
  AI_SKILL_DIR_NAME,
  buildRichSkillLearningState,
  buildSkillMarkdown,
  exportSkillNow,
  getSkillFileUris,
  importExternalAiBackflowToTomorrow,
  readSkillExportMeta,
} from './SkillAutoExporter';
import type { AiCoachSettings, SkillExportMeta, TtsReadingStyle } from './types';

const TTS_STYLE_OPTIONS: ReadonlyArray<{
  value: TtsReadingStyle;
  label: string;
  hint: string;
}> = [
  { value: 'natural', label: '自然连读', hint: '标准地道语流，高频时间轴同步高亮' },
  { value: 'clear_no_liaison', label: '清晰不连读', hint: '词间加入轻停顿与清晰吐字，减少弱读吞音' },
  { value: 'word_by_word', label: '逐词精听', hint: '逐词独立朗读，100% 绝对精准同步高亮' },
];
import {
  clearAllFollowUpHistories,
  clearAllWordCardCaches,
  countCachedWordCards,
} from './wordCardCache';

const TEMPERATURE_OPTIONS: ReadonlyArray<{ label: string; value: number; hint: string }> = [
  { label: '稳健', value: 0.3, hint: '更贴模板，适合查词卡片' },
  { label: '均衡', value: 0.6, hint: '默认，兼顾稳定与灵活' },
  { label: '灵动', value: 0.9, hint: '更像真人外教，偶尔跑偏' },
];

type BusyKind = 'save' | 'test' | 'export' | 'cache' | null;

interface StatusMessage {
  kind: 'ok' | 'error' | 'info';
  text: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    String(date.getFullYear()) +
    '-' +
    pad(date.getMonth() + 1) +
    '-' +
    pad(date.getDate()) +
    ' ' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes())
  );
}

/** 各主流服务商的极速查词对话模型建议（1~3 秒极速模型优先） */
const FAST_CHAT_MODEL_PRESETS: Record<string, ReadonlyArray<{ model: string; label: string }>> = {
  qwen: [
    { model: 'qwen-flash', label: 'qwen-flash（极速 1~2s）' },
    { model: 'qwen-turbo', label: 'qwen-turbo（极速）' },
    { model: 'qwen-plus', label: 'qwen-plus（均衡）' },
  ],
  siliconflow: [
    { model: 'Qwen/Qwen3-8B', label: 'Qwen3-8B（极速 1~2s）' },
    { model: 'Qwen/Qwen2.5-7B-Instruct', label: 'Qwen2.5-7B（极速）' },
    { model: 'deepseek-ai/DeepSeek-V3', label: 'DeepSeek-V3（均衡）' },
  ],
  deepseek: [{ model: 'deepseek-chat', label: 'deepseek-chat（非思考·更快）' }],
  openai: [
    { model: 'gpt-4o-mini', label: 'gpt-4o-mini（极速）' },
    { model: 'gpt-4.1-mini', label: 'gpt-4.1-mini（均衡）' },
  ],
  glm: [{ model: 'glm-4-flash', label: 'glm-4-flash（极速免费）' }],
};

export interface AiCoachSettingsSectionProps {
  /** 'api_only' = 仅统一 AI 接口与 TTS；'skill_only' = 仅外部 AI Skill 栏目；默认 'all' */
  mode?: 'all' | 'api_only' | 'skill_only';
}

export function AiCoachSettingsSection({ mode = 'all' }: AiCoachSettingsSectionProps) {
  const showApiBlock = mode === 'all' || mode === 'api_only';
  const showSkillBlock = mode === 'all' || mode === 'skill_only';
  const theme = useAppTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const settings = useAiCoachSettingsStore((state) => state.settings);
  const loaded = useAiCoachSettingsStore((state) => state.loaded);

  const [draft, setDraft] = useState<AiCoachSettings>(settings);
  const [showKey, setShowKey] = useState(false);
  const [apiLocked, setApiLocked] = useState<boolean>(() => settings.apiKey.trim().length > 0);
  const hasInitLockRef = useRef(false);
  const [backflowInput, setBackflowInput] = useState('');
  const [backflowBusy, setBackflowBusy] = useState(false);
  const [showAdvancedModels, setShowAdvancedModels] = useState(false);
  const [busy, setBusy] = useState<BusyKind>(null);
  const [status, setStatus] = useState<StatusMessage | null>(null);
  const [meta, setMeta] = useState<SkillExportMeta | null>(null);
  const [cardCount, setCardCount] = useState(0);

  const dirtyRef = useRef(false);

  useEffect(() => {
    if (!loaded || dirtyRef.current) return;
    setDraft(settings);
    if (!hasInitLockRef.current) {
      hasInitLockRef.current = true;
      setApiLocked(settings.apiKey.trim().length > 0);
    }
  }, [loaded, settings]);

  const refreshFacts = useCallback(async () => {
    const [nextMeta, count] = await Promise.all([
      readSkillExportMeta(),
      countCachedWordCards(),
    ]);
    setMeta(nextMeta);
    setCardCount(count);
  }, []);

  useEffect(() => {
    void refreshFacts();
    void loadAiCoachSettings();
  }, [refreshFacts]);

  const update = useCallback((patch: Partial<AiCoachSettings>) => {
    dirtyRef.current = true;
    setDraft((previous) => ({ ...previous, ...patch }));
  }, []);

  const activePreset = AI_PROVIDER_PRESETS.find((preset) => preset.id === draft.providerId);

  const applyPreset = useCallback((presetId: string) => {
    const preset = AI_PROVIDER_PRESETS.find((item) => item.id === presetId);
    if (preset === undefined) return;
    dirtyRef.current = true;
    setDraft((previous) => ({
      ...previous,
      providerId: preset.id,
      baseUrl: preset.baseUrl.length > 0 ? preset.baseUrl : previous.baseUrl,
      model: preset.model.length > 0 ? preset.model : previous.model,
      visionModel: preset.visionModel ?? (preset.model.length > 0 ? preset.model : previous.visionModel),
      sttModel: preset.sttModel ?? previous.sttModel,
      ttsModel: preset.ttsModel ?? previous.ttsModel,
      ttsVoice: preset.ttsVoice ?? previous.ttsVoice,
    }));
    setStatus({ kind: 'info', text: '已填入「' + preset.label + '」全套接口预设，记得点保存。' });
  }, []);

  const handleSave = useCallback(async () => {
    if (apiLocked) {
      setStatus({ kind: 'info', text: '接口配置当前已锁定，请先点击「解锁编辑」后再修改保存。' });
      return;
    }
    const hadKey = settings.apiKey.trim().length > 0;
    const willEraseKey = hadKey && draft.apiKey.trim().length === 0;
    if (willEraseKey) {
      const confirmed = await parroConfirm({
        title: '防误删确认',
        message: '当前 API Key 为空，保存将清空已存储的密钥。确定要继续清空吗？',
        confirmText: '确认清空',
        cancelText: '取消',
        destructive: true,
      });
      if (!confirmed) return;
    }

    setBusy('save');
    setStatus(null);
    try {
      const saved = await saveAiCoachSettings(draft);
      setDraft(saved);
      dirtyRef.current = false;
      if (saved.apiKey.trim().length > 0) {
        setApiLocked(true);
      }
      setStatus({ kind: 'ok', text: '配置已保存并自动开启防误删锁定，查词与精听立即生效。' });
    } catch (error: unknown) {
      setStatus({ kind: 'error', text: '保存失败：' + errorText(error) });
    } finally {
      setBusy(null);
    }
  }, [apiLocked, draft, settings.apiKey]);

  const handleTest = useCallback(async () => {
    setBusy('test');
    setStatus({ kind: 'info', text: '正在连接模型，最多等 20 秒…' });
    try {
      // A failed connection test must not replace saved credentials.
      const saved = draft;
      const client = createAiClientFromSettings(saved);
      try {
        const latency = await client.testConnection();
        setStatus({
          kind: 'ok',
          text: '连接成功 · ' + String(latency) + ' ms · 模型 ' + saved.model + (dirtyRef.current ? '。点击保存配置后生效。' : ''),
        });
        return;
      } catch (firstErr: unknown) {
        // 通义千问（阿里云百炼）智能区域/套餐探活：自动适配北京/新加坡国际站/Coding Plan 及 qwen-turbo 降级
        const isQwen = saved.providerId === 'qwen' || /dashscope|qwen/i.test(saved.baseUrl + saved.model);
        if (!isQwen || !saved.apiKey) throw firstErr;

        const candidates: Array<{ baseUrl: string; model: string; tag: string }> = [];
        if (saved.apiKey.startsWith('sk-sp-')) {
          candidates.push(
            { baseUrl: 'https://coding.dashscope.aliyuncs.com/v1', model: 'qwen3.5-plus', tag: '百炼 Coding Plan' },
            { baseUrl: 'https://coding.dashscope.aliyuncs.com/v1', model: 'qwen-plus', tag: '百炼 Coding Plan' }
          );
        }
        candidates.push(
          { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-turbo', tag: '百炼中国站(turbo)' },
          { baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', model: saved.model || 'qwen-plus', tag: '百炼国际站' },
          { baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', model: 'qwen-turbo', tag: '百炼国际站(turbo)' },
          { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', tag: '百炼中国站(plus)' }
        );

        for (const cand of candidates) {
          if (cand.baseUrl === saved.baseUrl && cand.model === saved.model) continue;
          try {
            const probeSettings: AiCoachSettings = {
              ...saved,
              baseUrl: cand.baseUrl,
              model: cand.model,
            };
            const probeClient = createAiClientFromSettings(probeSettings);
            const latency = await probeClient.testConnection();
            dirtyRef.current = true;
            setDraft(probeSettings);
            setStatus({
              kind: 'ok',
              text: `已自动适配 ${cand.tag} · ${latency} ms · 模型 ${probeSettings.model}，保存配置后生效`,
            });
            return;
          } catch {
            // 继续尝试下一个区域/模型
          }
        }
        throw firstErr;
      }
    } catch (error: unknown) {
      setStatus({ kind: 'error', text: describeAiError(error) });
    } finally {
      setBusy(null);
    }
  }, [draft]);

  const handleExport = useCallback(async () => {
    setBusy('export');
    setStatus({ kind: 'info', text: '正在生成 SKILL.md 与 learning_state.json…' });
    try {
      const next = await exportSkillNow({ trigger: 'manual' });
      setMeta(next);
      setCardCount(await countCachedWordCards());
      if (next === null) {
        setStatus({ kind: 'error', text: '生成失败：导出器没有返回结果。' });
      } else {
        setStatus({
          kind: 'ok',
          text:
            '已刷新：' +
            String(next.counts.plannedNewWords) +
            ' 个今日新学词 / ' +
            String(next.counts.quizWords) +
            ' 个重点考察词。',
        });
      }
    } catch (error: unknown) {
      setStatus({ kind: 'error', text: '生成失败：' + errorText(error) });
    } finally {
      setBusy(null);
    }
  }, []);

  const handleShare = useCallback(async () => {
    try {
      const available = await Sharing.isAvailableAsync();
      if (!available) {
        const state = await buildRichSkillLearningState();
        const md = buildSkillMarkdown(state);
        if (
          Platform.OS === 'web' &&
          typeof navigator !== 'undefined' &&
          navigator.clipboard &&
          typeof navigator.clipboard.writeText === 'function'
        ) {
          await navigator.clipboard.writeText(md);
          setStatus({
            kind: 'ok',
            text: `已复制完整学习者画像 SKILL.md（${md.length} 字），可直接发给豆包 / ChatGPT / Gemini / Claude。`,
          });
        } else {
          await Share.share({ title: 'SKILL.md', message: md });
          setStatus({
            kind: 'ok',
            text: `已调起分享完整学习者画像（${md.length} 字）。`,
          });
        }
        return;
      }
      let current = meta;
      if (current === null) {
        current = await readSkillExportMeta();
      }
      if (current === null) {
        current = await exportSkillNow({ trigger: 'manual' });
        setMeta(current);
      }
      if (current === null) {
        setStatus({ kind: 'error', text: '还没有生成 Skill 文件，请先点「立即刷新」。' });
        return;
      }
      await Sharing.shareAsync(current.skillMdUri, {
        mimeType: 'text/markdown',
        dialogTitle: '发送 SKILL.md 给外部 AI',
        UTI: 'net.daringfireball.markdown',
      });
    } catch (error: unknown) {
      setStatus({ kind: 'error', text: '分享失败：' + errorText(error) });
    }
  }, [meta]);

  const handleImportBackflow = useCallback(async () => {
    if (!backflowInput.trim()) return;
    setBackflowBusy(true);
    try {
      const res = await importExternalAiBackflowToTomorrow(backflowInput);
      if (res.added.length === 0) {
        setStatus({
          kind: 'error',
          text: '未识别到有效英文单词，请粘贴 PARRO_TOMORROW: word1, word2 或英文词表。',
        });
      } else {
        setBackflowInput('');
        setStatus({
          kind: 'ok',
          text: `已加入明日背词计划（${res.targetDate}）共 ${res.added.length} 词：${res.added.join(', ')}`,
        });
      }
    } catch (error: unknown) {
      setStatus({ kind: 'error', text: '导入失败：' + errorText(error) });
    } finally {
      setBackflowBusy(false);
    }
  }, [backflowInput]);

  const handleClearCache = useCallback(() => {
    parroAlert(
      '清空 AI 词卡缓存？',
      '下次查词会重新请求模型。可以只清词卡，也可以连同每个单词的追问笔记一起清空。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '只清词卡',
          onPress: () => {
            void (async () => {
              setBusy('cache');
              const removed = await clearAllWordCardCaches();
              setCardCount(await countCachedWordCards());
              setBusy(null);
              setStatus({ kind: 'ok', text: '已清空 ' + String(removed) + ' 张 AI 词卡。' });
            })();
          },
        },
        {
          text: '词卡 + 追问',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              setBusy('cache');
              const removedCards = await clearAllWordCardCaches();
              const removedNotes = await clearAllFollowUpHistories();
              setCardCount(0);
              setBusy(null);
              setStatus({
                kind: 'ok',
                text:
                  '已清空 ' +
                  String(removedCards) +
                  ' 张词卡、' +
                  String(removedNotes) +
                  ' 个单词的追问笔记。',
              });
            })();
          },
        },
      ]
    );
  }, []);

  const handleResetDefaults = useCallback(() => {
    dirtyRef.current = true;
    setDraft((previous) => ({
      ...DEFAULT_AI_COACH_SETTINGS,
      apiKey: previous.apiKey,
    }));
    setStatus({ kind: 'info', text: '已填回 DeepSeek 默认地址（API Key 保留），记得保存。' });
  }, []);

  const statusColor =
    status === null
      ? theme.textSecondary
      : status.kind === 'ok'
        ? theme.success
        : status.kind === 'error'
          ? theme.danger
          : theme.textSecondary;

  const presetHint =
    activePreset !== undefined
      ? activePreset.hint
      : '任何兼容 OpenAI /chat/completions 的地址都可以：OneAPI、Ollama、vLLM、自建中转。';

  const modelPresets =
    TTS_MODEL_PRESETS[draft.providerId] ?? TTS_MODEL_PRESETS.siliconflow;
  const voicePresets =
    TTS_VOICE_PRESETS[draft.providerId] ?? TTS_VOICE_PRESETS.siliconflow;

  return (
    <View style={styles.card}>
      {showApiBlock && (
        <>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
              <LineIcon name="cpu" size={18} color={theme.accent} />
              <Text style={styles.cardTitle}>统一 AI 接口中心（全软件一号通用）</Text>
            </View>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setApiLocked((v) => !v);
                setStatus({
                  kind: 'info',
                  text: apiLocked
                    ? '已解锁编辑，修改完成后请点击「保存配置」自动重新锁定。'
                    : '已锁定防误删保护，输入框与预设均处于只读状态。',
                });
              }}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 999,
                backgroundColor: apiLocked ? theme.semantic.mintGreen.bg : theme.semantic.lemon.bg,
              }}
            >
              <LineIcon
                name={apiLocked ? 'key' : 'edit-3'}
                size={12}
                color={apiLocked ? theme.semantic.mintGreen.fg : theme.semantic.lemon.fg}
              />
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: '700',
                  color: apiLocked ? theme.semantic.mintGreen.fg : theme.semantic.lemon.fg,
                }}
              >
                {apiLocked ? '已防误删锁定 · 解锁' : '编辑中 · 锁定'}
              </Text>
            </Pressable>
          </View>
      <Text style={styles.cardDesc}>
        只需在这里填一次 API Key，全软件所有 AI 功能自动打通：查词解析、AI 妙记、汉翻英闪卡、Miraa 截图 OCR 与云端朗读。
      </Text>

      <Text style={styles.label}>服务商预设</Text>
      <View style={styles.presetsWrap}>
        {AI_PROVIDER_PRESETS.map((preset) => {
          const active = draft.providerId === preset.id;
          return (
            <Pressable
              key={preset.id}
              accessibilityRole="button"
              disabled={apiLocked}
              onPress={() => {
                applyPreset(preset.id);
              }}
              style={[
                styles.presetChip,
                active ? styles.presetChipActive : null,
                apiLocked ? { opacity: 0.65 } : null,
              ]}
            >
              <Text style={[styles.presetText, active ? styles.presetTextActive : null]}>
                {preset.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={styles.hint}>{presetHint}</Text>

      <Text style={styles.label}>API BaseURL</Text>
      <TextInput
        value={draft.baseUrl}
        onChangeText={(value) => {
          update({ baseUrl: value });
        }}
        placeholder="https://api.deepseek.com/v1"
        placeholderTextColor={theme.textTertiary}
        editable={!apiLocked}
        style={[styles.input, apiLocked ? { opacity: 0.72 } : null]}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
      />

      <Text style={styles.label}>Model</Text>
      {FAST_CHAT_MODEL_PRESETS[draft.providerId] ? (
        <View style={[styles.presetsWrap, { marginBottom: 6 }]}>
          {FAST_CHAT_MODEL_PRESETS[draft.providerId].map((opt) => {
            const active = draft.model.trim() === opt.model;
            return (
              <Pressable
                key={opt.model}
                accessibilityRole="button"
                disabled={apiLocked}
                onPress={() => update({ model: opt.model })}
                style={[
                  styles.presetChip,
                  active ? styles.presetChipActive : null,
                  apiLocked ? { opacity: 0.65 } : null,
                ]}
              >
                <Text style={[styles.presetText, active ? styles.presetTextActive : null]}>
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      <TextInput
        value={draft.model}
        onChangeText={(value) => {
          update({ model: value });
        }}
        placeholder="deepseek-chat"
        placeholderTextColor={theme.textTertiary}
        editable={!apiLocked}
        style={[styles.input, apiLocked ? { opacity: 0.72 } : null]}
        autoCapitalize="none"
        autoCorrect={false}
      />

      <View style={styles.labelRow}>
        <Text style={styles.label}>API Key</Text>
        <Text style={styles.maskText}>{maskApiKey(draft.apiKey)}</Text>
      </View>
      <View style={styles.keyRow}>
        <TextInput
          value={draft.apiKey}
          onChangeText={(value) => {
            update({ apiKey: value });
          }}
          placeholder="sk-..."
          placeholderTextColor={theme.textTertiary}
          editable={!apiLocked}
          style={[styles.keyInput, apiLocked ? { opacity: 0.72 } : null]}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry={!showKey}
        />
        <Pressable
          accessibilityRole="button"
          style={styles.eyeButton}
          onPress={() => {
            setShowKey((visible) => !visible);
          }}
        >
          <Text style={styles.eyeText}>{showKey ? '隐藏' : '显示'}</Text>
        </Pressable>
      </View>
      <Text style={styles.hint}>
        API Key 留在本机，不随双机同步上传。手动导出的全量备份含密钥，请妥善保管。
      </Text>

      <Pressable
        accessibilityRole="button"
        onPress={() => setShowAdvancedModels((v) => !v)}
        style={{ marginTop: spacing.md, paddingVertical: 6, flexDirection: 'row', alignItems: 'center', gap: 6 }}
      >
        <Text style={{ color: theme.accent, fontSize: fontSize.small, fontWeight: '600' }}>
          {showAdvancedModels
            ? '收起多模态子模型（OCR / 语音识别 / 云端 TTS）'
            : '展开多模态子模型（已随服务商自动匹配，无需手改）'}
        </Text>
        <LineIcon
          name={showAdvancedModels ? 'chevron-up' : 'chevron-down'}
          size={15}
          color={theme.accent}
        />
      </Pressable>

      {showAdvancedModels && (
        <View style={{ marginTop: 4 }}>
          <Text style={styles.label}>图片 OCR 视觉模型（Miraa 截图识文）</Text>
          <TextInput
            value={draft.visionModel}
            onChangeText={(value) => update({ visionModel: value })}
            placeholder="Qwen/Qwen2.5-VL-72B-Instruct"
            placeholderTextColor={theme.textTertiary}
            style={styles.input}
            autoCapitalize="none"
            autoCorrect={false}
          />

          <Text style={styles.label}>语音识别 STT 模型（对讲机口语转文字）</Text>
          <TextInput
            value={draft.sttModel}
            onChangeText={(value) => update({ sttModel: value })}
            placeholder="FunAudioLLM/SenseVoiceSmall"
            placeholderTextColor={theme.textTertiary}
            style={styles.input}
            autoCapitalize="none"
            autoCorrect={false}
          />

          <View style={styles.toggleRow}>
            <View style={styles.toggleText}>
              <Text style={styles.toggleTitle}>启用云端流式 TTS（可选）</Text>
              <Text style={styles.toggleHint}>
                {draft.providerId === 'deepseek' || draft.providerId === 'kimi' || draft.providerId === 'glm'
                  ? '当前服务商官方接口暂不支持云端 TTS，请改用阿里云百炼（千问）、硅基流动或 OpenAI 兼容中转站；日常播放自动使用免费本地朗读。'
                  : draft.providerId === 'qwen'
                    ? '已接入阿里云百炼原生 HTTP 语音合成（qwen3-tts-flash / qwen-tts），使用当前百炼 Key 即可直接生成并缓存精听本地音轨。'
                    : '默认关闭（直接用有道真人发音 + Expo 本地免费朗读，零报错）。若开启且接口不支持，也会自动无感回退本地朗读。'}
              </Text>
            </View>
            <View style={styles.toggleGroup}>
              <Pressable
                style={[styles.toggleChip, draft.remoteTtsEnabled ? styles.toggleChipActive : null]}
                onPress={() => update({ remoteTtsEnabled: true })}
              >
                <Text style={[styles.toggleChipText, draft.remoteTtsEnabled ? styles.toggleChipTextActive : null]}>
                  开
                </Text>
              </Pressable>
              <Pressable
                style={[styles.toggleChip, !draft.remoteTtsEnabled ? styles.toggleChipActive : null]}
                onPress={() => update({ remoteTtsEnabled: false })}
              >
                <Text style={[styles.toggleChipText, !draft.remoteTtsEnabled ? styles.toggleChipTextActive : null]}>
                  关
                </Text>
              </Pressable>
            </View>
          </View>

          {draft.remoteTtsEnabled && (
            <>
              <Text style={styles.label}>云端 TTS 模型（公开自然人声，私有模型会自动回退）</Text>
              <View style={styles.presetsWrap}>
                {modelPresets.map((mp) => {
                  const active = draft.ttsModel === mp.model;
                  return (
                    <Pressable
                      key={mp.id}
                      accessibilityRole="button"
                      onPress={() => {
                        const nextVoice = buildVoiceForModel(
                          draft.providerId,
                          mp.model,
                          draft.ttsVoice || mp.defaultVoiceSuffix
                        );
                        update({ ttsModel: mp.model, ttsVoice: nextVoice });
                      }}
                      style={[styles.presetChip, active ? styles.presetChipActive : null]}
                    >
                      <Text style={[styles.presetText, active ? styles.presetTextActive : null]}>
                        {mp.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <TextInput
                value={draft.ttsModel}
                onChangeText={(value) => update({ ttsModel: value })}
                placeholder="FunAudioLLM/CosyVoice2-0.5B"
                placeholderTextColor={theme.textTertiary}
                style={styles.input}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <Text style={styles.label}>云端 TTS 音色（一键切换或下方自定义）</Text>
              <View style={styles.presetsWrap}>
                {voicePresets.map((vp) => {
                  const resolvedVoice = buildVoiceForModel(
                    draft.providerId,
                    draft.ttsModel,
                    vp.voice
                  );
                  const active = draft.ttsVoice === resolvedVoice || draft.ttsVoice === vp.voice;
                  return (
                    <Pressable
                      key={vp.id}
                      accessibilityRole="button"
                      onPress={() => update({ ttsVoice: resolvedVoice })}
                      style={[styles.presetChip, active ? styles.presetChipActive : null]}
                    >
                      <Text style={[styles.presetText, active ? styles.presetTextActive : null]}>
                        {vp.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <TextInput
                value={draft.ttsVoice}
                onChangeText={(value) => update({ ttsVoice: value })}
                placeholder="FunAudioLLM/CosyVoice2-0.5B:alex"
                placeholderTextColor={theme.textTertiary}
                style={styles.input}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </>
          )}

          <Text style={styles.label}>精听朗读风格（连读 / 不连读 / 逐词同步）</Text>
          <View style={styles.segment}>
            {TTS_STYLE_OPTIONS.map((opt) => {
              const active = (draft.ttsStyle ?? 'natural') === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  style={[styles.segmentItem, active ? styles.segmentItemActive : null]}
                  onPress={() => update({ ttsStyle: opt.value })}
                >
                  <Text style={[styles.segmentText, active ? styles.segmentTextActive : null]}>
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={styles.hint}>
            {TTS_STYLE_OPTIONS.find((o) => o.value === (draft.ttsStyle ?? 'natural'))?.hint}
          </Text>
        </View>
      )}

      <Text style={styles.label}>生成风格（temperature）</Text>
      <View style={styles.segment}>
        {TEMPERATURE_OPTIONS.map((option) => {
          const active = Math.abs(draft.temperature - option.value) < 0.001;
          return (
            <Pressable
              key={option.label}
              style={[styles.segmentItem, active ? styles.segmentItemActive : null]}
              onPress={() => {
                update({ temperature: option.value });
              }}
            >
              <Text
                style={[styles.segmentText, active ? styles.segmentTextActive : null]}
              >
                {option.label}
              </Text>
              <Text style={styles.segmentValue}>{option.value.toFixed(1)}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={styles.hint}>
        {TEMPERATURE_OPTIONS.find(
          (option) => Math.abs(draft.temperature - option.value) < 0.001
        )?.hint ?? '当前为自定义温度：' + draft.temperature.toFixed(2)}
      </Text>

      <View style={styles.toggleRow}>
        <View style={styles.toggleText}>
          <Text style={styles.toggleTitle}>自动生成查词卡片</Text>
          <Text style={styles.toggleHint}>
            未命中缓存时自动请求模型；关闭后改为手动点「生成」。
          </Text>
        </View>
        <View style={styles.toggleGroup}>
          <Pressable
            style={[styles.toggleChip, draft.autoGenerateCard ? styles.toggleChipActive : null]}
            onPress={() => {
              update({ autoGenerateCard: true });
            }}
          >
            <Text
              style={[
                styles.toggleChipText,
                draft.autoGenerateCard ? styles.toggleChipTextActive : null,
              ]}
            >
              开
            </Text>
          </Pressable>
          <Pressable
            style={[styles.toggleChip, !draft.autoGenerateCard ? styles.toggleChipActive : null]}
            onPress={() => {
              update({ autoGenerateCard: false });
            }}
          >
            <Text
              style={[
                styles.toggleChipText,
                !draft.autoGenerateCard ? styles.toggleChipTextActive : null,
              ]}
            >
              关
            </Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.toggleRow}>
        <View style={styles.toggleText}>
          <Text style={styles.toggleTitle}>自动刷新外部 Skill</Text>
          <Text style={styles.toggleHint}>
            背词结束或拼写出错后生成 Skill。已启用坚果云 WebDAV 时会自动上传，无需重复设置。
          </Text>
        </View>
        <View style={styles.toggleGroup}>
          <Pressable
            style={[styles.toggleChip, draft.autoExportSkill ? styles.toggleChipActive : null]}
            onPress={() => {
              update({ autoExportSkill: true });
            }}
          >
            <Text
              style={[
                styles.toggleChipText,
                draft.autoExportSkill ? styles.toggleChipTextActive : null,
              ]}
            >
              开
            </Text>
          </Pressable>
          <Pressable
            style={[styles.toggleChip, !draft.autoExportSkill ? styles.toggleChipActive : null]}
            onPress={() => {
              update({ autoExportSkill: false });
            }}
          >
            <Text
              style={[
                styles.toggleChipText,
                !draft.autoExportSkill ? styles.toggleChipTextActive : null,
              ]}
            >
              关
            </Text>
          </Pressable>
        </View>
      </View>

      {status !== null ? (
        <Text style={[styles.statusText, { color: statusColor }]}>{status.text}</Text>
      ) : null}

      <View style={styles.buttonRow}>
        <Pressable
          accessibilityRole="button"
          disabled={busy !== null}
          style={[styles.primaryButton, busy !== null ? styles.buttonDisabled : null]}
          onPress={() => {
            void handleSave();
          }}
        >
          {busy === 'save' ? (
            <ActivityIndicator size="small" color={theme.onAccent} />
          ) : (
            <Text style={styles.primaryButtonText}>保存配置</Text>
          )}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={busy !== null}
          style={[styles.secondaryButton, busy !== null ? styles.buttonDisabled : null]}
          onPress={() => {
            void handleTest();
          }}
        >
          {busy === 'test' ? (
            <ActivityIndicator size="small" color={theme.accent} />
          ) : (
            <Text style={styles.secondaryButtonText}>测试连接</Text>
          )}
        </Pressable>
      </View>
      </>
      )}

      {mode === 'all' && <View style={styles.divider} />}

      {showSkillBlock && (
        <>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <LineIcon name="package" size={17} color={theme.accent} />
        <Text style={styles.subTitle}>外部 AI Skill（vocab-memory-coach）</Text>
      </View>
      <Text style={styles.cardDesc}>
        外部 AI（Antigravity / Claude / Kimi / DeepSeek / 豆包）读取这个文件夹，就能围绕你今天刚背的词、
        加餐词、模糊词与拼错词，进行全英文对话考察。已启用 WebDAV 时，SKILL.md 和 learning_state.json 自动上传至坚果云等网盘的同步目录下 vocab-memory-coach/，无需再填自定义云地址。
      </Text>

      <View style={styles.infoRow}>
        <Text style={styles.infoLabel}>输出目录</Text>
        <Text style={styles.infoValue} numberOfLines={3}>
          {(meta !== null ? meta.directoryUri : getSkillFileUris().directoryUri) ||
            '浏览器本地仓库（支持一键复制或自动上传云端）'}
        </Text>
      </View>
      <View style={styles.infoRow}>
        <Text style={styles.infoLabel}>最近生成</Text>
        <Text style={styles.infoValue}>
          {meta !== null ? formatDateTime(meta.generatedAtIso) : '尚未生成'}
        </Text>
      </View>
      <View style={styles.infoRow}>
        <Text style={styles.infoLabel}>今日汇总</Text>
        <Text style={styles.infoValue}>
          {meta !== null
            ? String(meta.counts.plannedNewWords) +
              ' 新学 · ' +
              String(meta.counts.extraAddedWords) +
              ' 加餐 · ' +
              String(meta.counts.quizWords) +
              ' 重点'
            : '—'}
        </Text>
      </View>
      <View style={styles.infoRow}>
        <Text style={styles.infoLabel}>同步状态</Text>
        <Text style={styles.infoValue}>
          {meta?.syncStatus ?? '请刷新 Skill 查看上传结果'}
        </Text>
      </View>

      <View style={styles.buttonRow}>
        <Pressable
          accessibilityRole="button"
          disabled={busy !== null}
          style={[styles.primaryButton, busy !== null ? styles.buttonDisabled : null]}
          onPress={() => {
            void handleExport();
          }}
        >
          {busy === 'export' ? (
            <ActivityIndicator size="small" color={theme.onAccent} />
          ) : (
            <Text style={styles.primaryButtonText}>立即刷新画像</Text>
          )}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={busy !== null}
          style={[styles.secondaryButton, busy !== null ? styles.buttonDisabled : null]}
          onPress={() => {
            void handleShare();
          }}
        >
          <Text style={styles.secondaryButtonText}>分享 / 复制画像</Text>
        </Pressable>
      </View>

      <Text style={styles.label}>导入外部 AI 推荐词 → 明日背词计划</Text>
      <Text style={styles.hint}>
        和豆包 / ChatGPT / Gemini 聊完后，粘贴它输出的 PARRO_TOMORROW: word1, word2 或任意英文词表，一键加入明天加餐池。
      </Text>
      <TextInput
        value={backflowInput}
        onChangeText={setBackflowInput}
        placeholder="粘贴 PARRO_TOMORROW: ubiquitous, mitigate..."
        placeholderTextColor={theme.textTertiary}
        style={[styles.input, { minHeight: 56, textAlignVertical: 'top' }]}
        multiline
        autoCapitalize="none"
        autoCorrect={false}
      />
      <View style={styles.buttonRow}>
        <Pressable
          accessibilityRole="button"
          disabled={backflowBusy || !backflowInput.trim()}
          style={[
            styles.primaryButton,
            backflowBusy || !backflowInput.trim() ? styles.buttonDisabled : null,
          ]}
          onPress={() => {
            void handleImportBackflow();
          }}
        >
          {backflowBusy ? (
            <ActivityIndicator size="small" color={theme.onAccent} />
          ) : (
            <Text style={styles.primaryButtonText}>一键加入明日计划</Text>
          )}
        </Pressable>
      </View>

      {mode === 'skill_only' && status !== null ? (
        <Text style={[styles.statusText, { color: statusColor }]}>{status.text}</Text>
      ) : null}

      <View style={styles.divider} />

      <View style={styles.infoRow}>
        <Text style={styles.infoLabel}>AI 词卡缓存</Text>
        <Text style={styles.infoValue}>{String(cardCount)} 张</Text>
      </View>
      <View style={styles.buttonRow}>
        <Pressable
          accessibilityRole="button"
          disabled={busy !== null}
          style={[styles.secondaryButton, busy !== null ? styles.buttonDisabled : null]}
          onPress={handleClearCache}
        >
          <Text style={styles.secondaryButtonText}>清空词卡缓存…</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          style={styles.ghostButton}
          onPress={handleResetDefaults}
        >
          <Text style={styles.ghostButtonText}>恢复默认服务商</Text>
        </Pressable>
      </View>

      <Text style={styles.footnote}>
        输出目录固定为 document/{AI_SKILL_DIR_NAME}/，App 每次背词结束都会覆盖写入，外部 AI 无需重新配置。
      </Text>
      </>
      )}
    </View>
  );
}

// ==========================================================
// 样式
// ==========================================================

function createStyles(theme: AppTheme) {
  return StyleSheet.create({
    card: {
      marginTop: spacing.lg,
      padding: spacing.lg,
      borderRadius: radius.lg,
      backgroundColor: theme.card,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
    },
    cardTitle: {
      fontSize: fontSize.subhead,
      fontWeight: '700',
      color: theme.textPrimary,
    },
    cardDesc: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
      lineHeight: 19,
      marginTop: spacing.xs,
    },
    label: {
      fontSize: fontSize.small,
      fontWeight: '700',
      color: theme.textPrimary,
      marginTop: spacing.md,
      marginBottom: spacing.xs,
    },
    labelRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginTop: spacing.md,
      marginBottom: spacing.xs,
    },
    maskText: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
    },
    presetsWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      marginTop: spacing.xs,
    },
    presetChip: {
      paddingHorizontal: spacing.md,
      paddingVertical: 6,
      borderRadius: radius.pill,
      backgroundColor: theme.sunken,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      marginRight: 6,
      marginBottom: 6,
    },
    presetChipActive: {
      backgroundColor: theme.accentSoft,
      borderColor: theme.accent,
    },
    presetText: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
      fontWeight: '600',
    },
    presetTextActive: {
      color: theme.accent,
      fontWeight: '700',
    },
    hint: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      lineHeight: 16,
      marginTop: 4,
    },
    input: {
      minHeight: 42,
      paddingHorizontal: spacing.md,
      paddingVertical: 10,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      color: theme.textPrimary,
      fontSize: fontSize.body,
    },
    keyRow: {
      flexDirection: 'row',
      alignItems: 'center',
    },
    keyInput: {
      flex: 1,
      minHeight: 42,
      paddingHorizontal: spacing.md,
      paddingVertical: 10,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      color: theme.textPrimary,
      fontSize: fontSize.body,
    },
    eyeButton: {
      marginLeft: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: 10,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
    },
    eyeText: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
      fontWeight: '600',
    },
    segment: {
      flexDirection: 'row',
      backgroundColor: theme.sunken,
      borderRadius: radius.md,
      padding: spacing.xs,
      marginTop: spacing.xs,
    },
    segmentItem: {
      flex: 1,
      paddingVertical: 6,
      borderRadius: radius.sm,
      alignItems: 'center',
      borderWidth: 1,
      borderColor: 'transparent',
    },
    segmentItemActive: {
      backgroundColor: theme.card,
      borderColor: theme.cardBorder,
    },
    segmentText: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
    },
    segmentTextActive: {
      color: theme.textPrimary,
      fontWeight: '700',
    },
    segmentValue: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      marginTop: 1,
    },
    toggleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginTop: spacing.md,
    },
    toggleText: {
      flex: 1,
      paddingRight: spacing.md,
    },
    toggleTitle: {
      fontSize: fontSize.body,
      color: theme.textPrimary,
    },
    toggleHint: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      lineHeight: 16,
      marginTop: 2,
    },
    toggleGroup: {
      flexDirection: 'row',
      backgroundColor: theme.sunken,
      borderRadius: radius.sm,
      padding: 3,
    },
    toggleChip: {
      paddingHorizontal: spacing.md,
      paddingVertical: 5,
      borderRadius: radius.sm - 2,
      borderWidth: 1,
      borderColor: 'transparent',
    },
    toggleChipActive: {
      backgroundColor: theme.card,
      borderColor: theme.cardBorder,
    },
    toggleChipText: {
      fontSize: fontSize.small,
      color: theme.textSecondary,
    },
    toggleChipTextActive: {
      color: theme.textPrimary,
      fontWeight: '700',
    },
    statusText: {
      fontSize: fontSize.small,
      lineHeight: 19,
      marginTop: spacing.md,
    },
    buttonRow: {
      flexDirection: 'row',
      alignItems: 'center',
      marginTop: spacing.md,
    },
    primaryButton: {
      minHeight: 42,
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
      borderRadius: radius.pill,
      backgroundColor: theme.accent,
      marginRight: spacing.sm,
    },
    primaryButtonText: {
      fontSize: fontSize.small,
      fontWeight: '700',
      color: theme.onAccent,
    },
    secondaryButton: {
      minHeight: 42,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: spacing.md,
      borderRadius: radius.pill,
      backgroundColor: theme.sunken,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
    },
    secondaryButtonText: {
      fontSize: fontSize.small,
      fontWeight: '600',
      color: theme.textSecondary,
    },
    ghostButton: {
      marginLeft: spacing.md,
      paddingVertical: 6,
    },
    ghostButtonText: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      textDecorationLine: 'underline',
    },
    buttonDisabled: { opacity: 0.5 },
    divider: {
      marginTop: spacing.lg,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.divider,
    },
    subTitle: {
      fontSize: fontSize.body,
      fontWeight: '700',
      color: theme.textPrimary,
      marginTop: spacing.lg,
    },
    infoRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      marginTop: spacing.sm,
    },
    infoLabel: {
      fontSize: fontSize.small,
      color: theme.textTertiary,
      flexShrink: 0,
    },
    infoValue: {
      flexShrink: 1,
      marginLeft: spacing.md,
      fontSize: fontSize.small,
      color: theme.textPrimary,
      fontWeight: '600',
      textAlign: 'right',
      lineHeight: 18,
    },
    footnote: {
      fontSize: fontSize.caption,
      color: theme.textTertiary,
      lineHeight: 16,
      marginTop: spacing.md,
    },
  });
}

export default AiCoachSettingsSection;
