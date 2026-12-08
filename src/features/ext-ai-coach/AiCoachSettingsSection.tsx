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
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Sharing from 'expo-sharing';

import { LineIcon } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

import { describeAiError } from './AiClient';
import {
  AI_PROVIDER_PRESETS,
  DEFAULT_AI_COACH_SETTINGS,
  createAiClientFromSettings,
  loadAiCoachSettings,
  maskApiKey,
  saveAiCoachSettings,
  useAiCoachSettingsStore,
} from './aiSettings';
import {
  AI_SKILL_DIR_NAME,
  exportSkillNow,
  getSkillFileUris,
  readSkillExportMeta,
} from './SkillAutoExporter';
import type { AiCoachSettings, SkillExportMeta } from './types';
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

export function AiCoachSettingsSection(_props: Record<string, never>) {
  const theme = useAppTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const settings = useAiCoachSettingsStore((state) => state.settings);
  const loaded = useAiCoachSettingsStore((state) => state.loaded);

  const [draft, setDraft] = useState<AiCoachSettings>(settings);
  const [showKey, setShowKey] = useState(false);
  const [showAdvancedModels, setShowAdvancedModels] = useState(false);
  const [busy, setBusy] = useState<BusyKind>(null);
  const [status, setStatus] = useState<StatusMessage | null>(null);
  const [meta, setMeta] = useState<SkillExportMeta | null>(null);
  const [cardCount, setCardCount] = useState(0);

  const dirtyRef = useRef(false);

  useEffect(() => {
    if (!loaded || dirtyRef.current) return;
    setDraft(settings);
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
    setBusy('save');
    setStatus(null);
    try {
      const saved = await saveAiCoachSettings(draft);
      setDraft(saved);
      dirtyRef.current = false;
      setStatus({ kind: 'ok', text: '配置已保存，查词与陪练立即生效。' });
    } catch (error: unknown) {
      setStatus({ kind: 'error', text: '保存失败：' + errorText(error) });
    } finally {
      setBusy(null);
    }
  }, [draft]);

  const handleTest = useCallback(async () => {
    setBusy('test');
    setStatus({ kind: 'info', text: '正在连接模型，最多等 20 秒…' });
    try {
      const saved = await saveAiCoachSettings(draft);
      setDraft(saved);
      dirtyRef.current = false;
      const client = createAiClientFromSettings(saved);
      const latency = await client.testConnection();
      setStatus({
        kind: 'ok',
        text: '连接成功 · ' + String(latency) + ' ms · 模型 ' + saved.model,
      });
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
        setStatus({ kind: 'error', text: '当前设备不支持系统分享，请用文件管理器打开输出目录。' });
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

  const handleClearCache = useCallback(() => {
    Alert.alert(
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

  return (
    <View style={styles.card}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <LineIcon name="cpu" size={18} color={theme.accent} />
        <Text style={styles.cardTitle}>统一 AI 接口中心（全软件一号通用）</Text>
      </View>
      <Text style={styles.cardDesc}>
        只需在这里填一次 API Key，全软件所有 AI 功能自动打通：查词解析、AI 妙记、纠音对讲机（语音识别+口语对话）、汉翻英闪卡、Miraa 截图 OCR 与朗读。
      </Text>

      <Text style={styles.label}>服务商预设</Text>
      <View style={styles.presetsWrap}>
        {AI_PROVIDER_PRESETS.map((preset) => {
          const active = draft.providerId === preset.id;
          return (
            <Pressable
              key={preset.id}
              accessibilityRole="button"
              onPress={() => {
                applyPreset(preset.id);
              }}
              style={[styles.presetChip, active ? styles.presetChipActive : null]}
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
        style={styles.input}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
      />

      <Text style={styles.label}>Model</Text>
      <TextInput
        value={draft.model}
        onChangeText={(value) => {
          update({ model: value });
        }}
        placeholder="deepseek-chat"
        placeholderTextColor={theme.textTertiary}
        style={styles.input}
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
          style={styles.keyInput}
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
        Key 只写入本机 plugin_kv。若开启 WebDAV 同步，只会上传到你自己的私有网盘。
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
                默认关闭（直接用有道真人发音 + Expo 本地免费朗读，零报错）。若开启且接口不支持，也会自动无感回退本地朗读。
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
              <Text style={styles.label}>云端 TTS 模型</Text>
              <TextInput
                value={draft.ttsModel}
                onChangeText={(value) => update({ ttsModel: value })}
                placeholder="FunAudioLLM/CosyVoice2-0.5B"
                placeholderTextColor={theme.textTertiary}
                style={styles.input}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <Text style={styles.label}>云端 TTS 音色（Voice）</Text>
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
            背词结束 / 拼写出错后，自动重写 SKILL.md 与 learning_state.json。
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

      <View style={styles.divider} />

      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <LineIcon name="package" size={17} color={theme.accent} />
        <Text style={styles.subTitle}>外部 AI Skill（vocab-memory-coach）</Text>
      </View>
      <Text style={styles.cardDesc}>
        外部 AI（Antigravity / Claude / Kimi / DeepSeek / 豆包）读取这个文件夹，就能围绕你今天刚背的词、
        加餐词、模糊词与拼错词，进行全英文对话考察。只需把整个文件夹拷进它的 Skills 目录。
      </Text>

      <View style={styles.infoRow}>
        <Text style={styles.infoLabel}>输出目录</Text>
        <Text style={styles.infoValue} numberOfLines={3}>
          {meta !== null ? meta.directoryUri : getSkillFileUris().directoryUri}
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
          {meta === null
            ? '—'
            : meta.synced
              ? '已推送到同步适配器'
              : '已落盘，等待同步适配器补发'}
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
            <Text style={styles.primaryButtonText}>立即刷新 SKILL.md</Text>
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
          <Text style={styles.secondaryButtonText}>分享 SKILL.md</Text>
        </Pressable>
      </View>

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
