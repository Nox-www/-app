/**
 * src/features/ext-quiz-center/BotWebhookSettingsSection.tsx
 * --------------------------------------------------------
 * 设置页「外部 AI 测验助教（通用开放接入）」配置区：
 *   不绑定单一 AI 厂商，同一入口同时支持两种开放模式：
 *     1) Webhook + 网盘（v1.1 通用协议）：接入 Grok Bot、Coze、Dify、n8n、FastGPT、自建 Agent 等任意外部机器人
 *     2) 直连 LLM API（OpenAI 兼容）：一键复用上方「统一 AI 接口中心」或单独填任意模型接口（DeepSeek / 千问 / ChatGPT / Gemini / Claude / Ollama）
 *   内置防误删锁定开关 + 清空二次确认 + 一键复制 v1.1 通用对接协议（发给任意 AI 即可快速配好联调）。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';

import { LineIcon } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { webDavSyncEngine } from '@core/sync/WebDavSyncEngine';
import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';
import { hapticSelection, parroConfirm } from '@core/ui';
import { loadAiCoachSettings } from '@features/ext-ai-coach/aiSettings';
import {
  buildRichSkillLearningState,
  buildSkillMarkdown,
} from '@features/ext-ai-coach/SkillAutoExporter';

import {
  DEFAULT_EXTERNAL_QUIZ_AI_CONFIG,
  EXTERNAL_AI_NAME_PRESETS,
  buildUniversalProtocolSpecText,
  isExternalQuizAiReady,
  loadExternalQuizAiConfig,
  maskWebhookKey,
  normalizeVocabSyncDir,
  resolveExternalQuizAiDisplayName,
  saveExternalQuizAiConfig,
  type ExternalQuizAiConfig,
  type ExternalQuizAiMode,
} from './botWebhookSettings';
import {
  isWebDavReadyForVocabSync,
  uploadProfileToVocabSync,
} from './vocabSyncWebDav';

interface StatusNotice {
  kind: 'ok' | 'error' | 'info';
  text: string;
}

export function ExternalQuizAiSettingsSection() {
  const theme = useAppTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const [savedCfg, setSavedCfg] = useState<ExternalQuizAiConfig>(DEFAULT_EXTERNAL_QUIZ_AI_CONFIG);
  const [draft, setDraft] = useState<ExternalQuizAiConfig>(DEFAULT_EXTERNAL_QUIZ_AI_CONFIG);
  const [locked, setLocked] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [webDavReady, setWebDavReady] = useState(false);
  const [unifiedApiInfo, setUnifiedApiInfo] = useState<{ ready: boolean; label: string }>({
    ready: false,
    label: '尚未在上方配置统一 AI 接口',
  });
  const [busy, setBusy] = useState<'save' | 'sync_profile' | null>(null);
  const [status, setStatus] = useState<StatusNotice | null>(null);
  const initRef = useRef(false);

  const hydrate = useCallback(async () => {
    const [cfg, webdavCfg, unified] = await Promise.all([
      loadExternalQuizAiConfig(true),
      webDavSyncEngine.loadConfig(),
      loadAiCoachSettings().catch(() => null),
    ]);
    setSavedCfg(cfg);
    setDraft(cfg);
    setWebDavReady(isWebDavReadyForVocabSync(webdavCfg));
    const uReady = Boolean(
      unified && unified.baseUrl.trim() && unified.model.trim() && unified.apiKey.trim()
    );
    setUnifiedApiInfo({
      ready: uReady,
      label: uReady && unified
        ? `已就绪：${unified.model.trim()}`
        : '尚未在上方「统一 AI 接口中心」填好 API Key',
    });
    if (!initRef.current) {
      initRef.current = true;
      const hasSecret =
        cfg.webhookUrl.trim().length > 0 ||
        cfg.webhookKey.trim().length > 0 ||
        cfg.directApiKey.trim().length > 0;
      setLocked(hasSecret);
    }
  }, []);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  const updateDraft = useCallback((patch: Partial<ExternalQuizAiConfig>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleSave = useCallback(async () => {
    if (locked) {
      setStatus({ kind: 'info', text: '当前已防误删锁定，请先点击右上角「解锁」再编辑保存。' });
      return;
    }

    const hadWebhookSecret =
      savedCfg.webhookUrl.trim().length > 0 || savedCfg.webhookKey.trim().length > 0;
    const willEraseWebhook =
      draft.connectionMode === 'webhook_webdav' &&
      hadWebhookSecret &&
      (draft.webhookUrl.trim().length === 0 || draft.webhookKey.trim().length === 0);

    const hadDirectSecret = savedCfg.directApiKey.trim().length > 0;
    const willEraseDirect =
      draft.connectionMode === 'direct_openai' &&
      !draft.reuseUnifiedAiApi &&
      hadDirectSecret &&
      draft.directApiKey.trim().length === 0;

    if (willEraseWebhook || willEraseDirect) {
      const ok = await parroConfirm({
        title: '防误删确认',
        message: '接口地址或密钥为空，保存将清空已存储的外部 AI 凭据。确定继续吗？',
        confirmText: '确认保存',
        cancelText: '取消',
        destructive: true,
      });
      if (!ok) return;
    }

    if (draft.connectionMode === 'webhook_webdav') {
      const urlTrim = draft.webhookUrl.trim();
      if (urlTrim.length > 0 && !/^https?:\/\/.+/i.test(urlTrim)) {
        setStatus({ kind: 'error', text: 'Webhook URL 必须以 https:// 或 http:// 开头。' });
        return;
      }
    } else if (!draft.reuseUnifiedAiApi) {
      const baseTrim = draft.directBaseUrl.trim();
      if (baseTrim.length > 0 && !/^https?:\/\/.+/i.test(baseTrim)) {
        setStatus({ kind: 'error', text: 'API BaseURL 必须以 https:// 或 http:// 开头。' });
        return;
      }
    }

    setBusy('save');
    setStatus(null);
    try {
      const next = await saveExternalQuizAiConfig({
        ...draft,
        vocabSyncDir: normalizeVocabSyncDir(draft.vocabSyncDir),
      });
      setSavedCfg(next);
      setDraft(next);
      const hasAnySecret =
        next.webhookUrl.length > 0 ||
        next.webhookKey.length > 0 ||
        next.directApiKey.length > 0;
      if (hasAnySecret) setLocked(true);

      const ready = isExternalQuizAiReady(next, { unifiedApiReady: unifiedApiInfo.ready });
      const label = resolveExternalQuizAiDisplayName(next);
      setStatus({
        kind: 'ok',
        text: ready
          ? next.connectionMode === 'direct_openai'
            ? `已保存「${label}」（直连模式）。测验结束后将直接调用该模型生成深度报告与推荐词。`
            : `已保存「${label}」（Webhook v1.1 模式）并自动锁定。测验结束按 HTTP 200 接单并自动拉取报告。`
          : '配置已保存。补齐对应模式的地址与密钥并开启开关后即可生效。',
      });
    } catch (err: unknown) {
      setStatus({
        kind: 'error',
        text: `保存失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusy(null);
    }
  }, [
    draft,
    locked,
    savedCfg.directApiKey,
    savedCfg.webhookKey,
    savedCfg.webhookUrl,
    unifiedApiInfo.ready,
  ]);

  const handleSyncProfileNow = useCallback(async () => {
    hapticSelection();
    setBusy('sync_profile');
    setStatus({ kind: 'info', text: '正在生成并上传 SKILL.md 与 learning_state.json…' });
    try {
      const webdavCfg = await webDavSyncEngine.loadConfig();
      setWebDavReady(isWebDavReadyForVocabSync(webdavCfg));
      if (!isWebDavReadyForVocabSync(webdavCfg)) {
        setStatus({
          kind: 'error',
          text: '尚未开启 WebDAV 网盘，请先在下方「WebDAV 双机同步与备份」中配置账号与应用密码并启用。',
        });
        return;
      }
      const state = await buildRichSkillLearningState();
      const skillMd = buildSkillMarkdown(state);
      const stateJson = JSON.stringify(state, null, 2);
      const targetDir = normalizeVocabSyncDir(draft.vocabSyncDir);
      await uploadProfileToVocabSync(skillMd, stateJson, {
        webdavConfig: webdavCfg,
        vocabSyncDir: targetDir,
      });
      setStatus({
        kind: 'ok',
        text: `已成功同步最新学习档案（含测验微动作轨迹）至 ${targetDir}/profile/。`,
      });
    } catch (err: unknown) {
      setStatus({
        kind: 'error',
        text: `同步失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusy(null);
    }
  }, [draft.vocabSyncDir]);

  const handleCopyProtocolSpec = useCallback(async () => {
    hapticSelection();
    const spec = buildUniversalProtocolSpecText(draft.vocabSyncDir);
    try {
      if (
        Platform.OS === 'web' &&
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        await navigator.clipboard.writeText(spec);
        setStatus({
          kind: 'ok',
          text: '已复制开放对接协议（v1.1），可直接发给任意外部 AI / Bot 平台按规范配置。',
        });
        return;
      }
      await Share.share({
        title: 'Parro 外部 AI 测验助教开放协议 v1.1',
        message: spec,
      });
      setStatus({
        kind: 'ok',
        text: '已调起分享开放对接协议（v1.1），可发给任意 AI 平台快速接入。',
      });
    } catch (err: unknown) {
      setStatus({
        kind: 'error',
        text: `导出协议失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }, [draft.vocabSyncDir]);

  const statusColor =
    status === null
      ? theme.textSecondary
      : status.kind === 'ok'
        ? theme.success
        : status.kind === 'error'
          ? theme.danger
          : theme.textSecondary;

  return (
    <View style={styles.card}>
      <View style={styles.headRow}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1 }}>
          <LineIcon name="send" size={16} color={theme.accent} />
          <Text style={styles.title}>外部 AI 测验助教（开放通用接入）</Text>
        </View>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            hapticSelection();
            setLocked((v) => !v);
            setStatus({
              kind: 'info',
              text: locked
                ? '已解锁编辑，修改完成后点击「保存配置」将自动重新锁定。'
                : '已开启防误删锁定，输入框已设为只读。',
            });
          }}
          style={[
            styles.lockPill,
            {
              backgroundColor: locked
                ? theme.semantic.mintGreen.bg
                : theme.semantic.lemon.bg,
            },
          ]}
        >
          <LineIcon
            name={locked ? 'lock' : 'unlock'}
            size={11.5}
            color={locked ? theme.semantic.mintGreen.fg : theme.semantic.lemon.fg}
          />
          <Text
            style={{
              fontSize: 11,
              fontWeight: '700',
              color: locked ? theme.semantic.mintGreen.fg : theme.semantic.lemon.fg,
            }}
          >
            {locked ? '已防误删锁定 · 解锁' : '编辑中 · 锁定'}
          </Text>
        </Pressable>
      </View>

      <Text style={styles.desc}>
        不绑定单一平台：任何支持 Webhook 的外部 AI 机器人（Grok Bot、Coze、Dify、n8n、自建 Agent），或任意 OpenAI 兼容大模型接口（DeepSeek、千问、ChatGPT、Gemini、Claude 等），都能通过本入口接入测验深度诊断、微动作复盘与智能推词。
      </Text>

      <View style={styles.switchRow}>
        <View style={{ flex: 1 }}>
          <Text style={styles.switchTitle}>测验结束自动触发外部 AI 报告</Text>
          <Text style={styles.switchSub}>背词页实时秒级查词仍走上方「统一 AI 接口中心」，互不干扰</Text>
        </View>
        <Switch
          value={draft.enabled}
          disabled={locked}
          onValueChange={(v) => updateDraft({ enabled: v })}
          trackColor={{ false: theme.sunken, true: theme.mint }}
          thumbColor={draft.enabled ? theme.accent : '#FFFFFF'}
        />
      </View>

      {/* 通用双接入模式切换 */}
      <Text style={styles.label}>接入模式</Text>
      <View style={styles.modeRow}>
        {(
          [
            { key: 'webhook_webdav', label: 'Webhook + 网盘 (v1.1)', sub: '适合各类 Bot / Agent' },
            { key: 'direct_openai', label: '直连 LLM API', sub: 'OpenAI 兼容接口直出' },
          ] as ReadonlyArray<{ key: ExternalQuizAiMode; label: string; sub: string }>
        ).map((opt) => {
          const active = draft.connectionMode === opt.key;
          return (
            <Pressable
              key={opt.key}
              disabled={locked}
              onPress={() => {
                hapticSelection();
                updateDraft({ connectionMode: opt.key });
              }}
              style={[
                styles.modeCard,
                {
                  backgroundColor: active ? theme.mint : theme.sunken,
                  borderColor: active ? theme.accent : theme.cardBorder,
                  opacity: locked ? 0.72 : 1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.onMint : theme.textPrimary,
                  fontSize: 12.5,
                  fontWeight: '800',
                }}
              >
                {opt.label}
              </Text>
              <Text
                style={{
                  color: active ? theme.onMint : theme.textTertiary,
                  fontSize: 10.5,
                  marginTop: 2,
                }}
              >
                {opt.sub}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <Text style={styles.label}>自定义助教名称（报告页显示）</Text>
      <View style={styles.presetRow}>
        {EXTERNAL_AI_NAME_PRESETS.map((name) => {
          const active = draft.providerName.trim() === name;
          return (
            <Pressable
              key={name}
              disabled={locked}
              onPress={() => {
                hapticSelection();
                updateDraft({ providerName: name });
              }}
              style={[
                styles.presetChip,
                {
                  backgroundColor: active ? theme.accentSoft : theme.sunken,
                  borderColor: active ? theme.accent : theme.cardBorder,
                  opacity: locked ? 0.7 : 1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.accent : theme.textSecondary,
                  fontSize: 11,
                  fontWeight: active ? '700' : '600',
                }}
              >
                {name}
              </Text>
            </Pressable>
          );
        })}
      </View>
      <TextInput
        value={draft.providerName}
        onChangeText={(v) => updateDraft({ providerName: v })}
        placeholder="例如：我的英语助教 / Grok Bot / Coze / DeepSeek"
        placeholderTextColor={theme.textTertiary}
        editable={!locked}
        style={[styles.input, locked ? styles.inputLocked : null]}
      />

      {draft.connectionMode === 'webhook_webdav' ? (
        <>
          <View
            style={[
              styles.prereqPill,
              {
                backgroundColor: webDavReady
                  ? theme.semantic.mintGreen.bg
                  : theme.semantic.peach.bg,
              },
            ]}
          >
            <LineIcon
              name={webDavReady ? 'check-circle' : 'info'}
              size={13}
              color={webDavReady ? theme.semantic.mintGreen.fg : theme.semantic.peach.fg}
            />
            <Text
              style={{
                flex: 1,
                fontSize: 11.5,
                fontWeight: '600',
                color: webDavReady ? theme.semantic.mintGreen.fg : theme.semantic.peach.fg,
              }}
            >
              {webDavReady
                ? 'WebDAV 网盘已就绪，将自动复用凭据读写协作目录（支持任何遵循 v1.1 协议的外部 AI）'
                : '使用 Webhook 异步模式前，请同时在下方启用 WebDAV 网盘用于接收报告与串讲音频'}
            </Text>
          </View>

          <Text style={styles.label}>Webhook URL</Text>
          <TextInput
            value={draft.webhookUrl}
            onChangeText={(v) => updateDraft({ webhookUrl: v })}
            placeholder="https://your-ai-endpoint/webhook"
            placeholderTextColor={theme.textTertiary}
            editable={!locked}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            style={[styles.input, locked ? styles.inputLocked : null]}
          />

          <View style={styles.labelRow}>
            <Text style={styles.label}>Webhook Key（Bearer Token）</Text>
            <Text style={styles.maskHint}>{maskWebhookKey(draft.webhookKey)}</Text>
          </View>
          <View style={styles.keyRow}>
            <TextInput
              value={draft.webhookKey}
              onChangeText={(v) => updateDraft({ webhookKey: v })}
              placeholder="Authorization: Bearer <KEY>"
              placeholderTextColor={theme.textTertiary}
              editable={!locked}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry={!showKey}
              style={[styles.keyInput, locked ? styles.inputLocked : null]}
            />
            <Pressable
              accessibilityRole="button"
              style={styles.eyeBtn}
              onPress={() => setShowKey((v) => !v)}
            >
              <Text style={styles.eyeText}>{showKey ? '隐藏' : '显示'}</Text>
            </Pressable>
          </View>

          <Text style={styles.label}>WebDAV 协作根目录（默认 /VocabSync）</Text>
          <TextInput
            value={draft.vocabSyncDir}
            onChangeText={(v) => updateDraft({ vocabSyncDir: v })}
            placeholder="/VocabSync"
            placeholderTextColor={theme.textTertiary}
            editable={!locked}
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.input, locked ? styles.inputLocked : null]}
          />

          <View style={styles.switchRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.switchTitle}>自动同步学习档案到 /VocabSync/profile/</Text>
              <Text style={styles.switchSub}>
                自动上传 SKILL.md 与 learning_state.json（含最近测验与逐词小动作）
              </Text>
            </View>
            <Switch
              value={draft.syncSkillToProfile}
              disabled={locked}
              onValueChange={(v) => updateDraft({ syncSkillToProfile: v })}
              trackColor={{ false: theme.sunken, true: theme.mint }}
              thumbColor={draft.syncSkillToProfile ? theme.accent : '#FFFFFF'}
            />
          </View>

          <Text style={styles.hint}>
            严格遵循 v1.1 开放协议：仅认 HTTP 200 接单，按 10s / 18s / 30s / 48s / 70s 拉取报告；开考前直接读取 /VocabSync/meta/next_recommend.json 零等待组卷。
          </Text>
        </>
      ) : (
        <>
          <View style={styles.switchRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.switchTitle}>直接复用上方「统一 AI 接口中心」</Text>
              <Text style={styles.switchSub}>{unifiedApiInfo.label}</Text>
            </View>
            <Switch
              value={draft.reuseUnifiedAiApi}
              disabled={locked}
              onValueChange={(v) => updateDraft({ reuseUnifiedAiApi: v })}
              trackColor={{ false: theme.sunken, true: theme.mint }}
              thumbColor={draft.reuseUnifiedAiApi ? theme.accent : '#FFFFFF'}
            />
          </View>

          {!draft.reuseUnifiedAiApi ? (
            <>
              <Text style={styles.label}>独立 API BaseURL（OpenAI 兼容）</Text>
              <TextInput
                value={draft.directBaseUrl}
                onChangeText={(v) => updateDraft({ directBaseUrl: v })}
                placeholder="https://api.deepseek.com/v1"
                placeholderTextColor={theme.textTertiary}
                editable={!locked}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                style={[styles.input, locked ? styles.inputLocked : null]}
              />

              <Text style={styles.label}>独立 Model 名称</Text>
              <TextInput
                value={draft.directModel}
                onChangeText={(v) => updateDraft({ directModel: v })}
                placeholder="例如：deepseek-chat / qwen-plus / gpt-4.1-mini"
                placeholderTextColor={theme.textTertiary}
                editable={!locked}
                autoCapitalize="none"
                autoCorrect={false}
                style={[styles.input, locked ? styles.inputLocked : null]}
              />

              <View style={styles.labelRow}>
                <Text style={styles.label}>独立 API Key</Text>
                <Text style={styles.maskHint}>{maskWebhookKey(draft.directApiKey)}</Text>
              </View>
              <View style={styles.keyRow}>
                <TextInput
                  value={draft.directApiKey}
                  onChangeText={(v) => updateDraft({ directApiKey: v })}
                  placeholder="sk-..."
                  placeholderTextColor={theme.textTertiary}
                  editable={!locked}
                  autoCapitalize="none"
                  autoCorrect={false}
                  secureTextEntry={!showKey}
                  style={[styles.keyInput, locked ? styles.inputLocked : null]}
                />
                <Pressable
                  accessibilityRole="button"
                  style={styles.eyeBtn}
                  onPress={() => setShowKey((v) => !v)}
                >
                  <Text style={styles.eyeText}>{showKey ? '隐藏' : '显示'}</Text>
                </Pressable>
              </View>
            </>
          ) : null}

          <Text style={styles.hint}>
            直连模式无需配置网盘中转：测验结束直接将错拼原样与逐词小动作发给该接口，现场生成总评、逐词助记、串联短文并缓存下次推荐词；所有密钥仅留本机。
          </Text>
        </>
      )}

      <View style={styles.btnRow}>
        <Pressable
          disabled={busy !== null}
          onPress={() => void handleSave()}
          style={({ pressed }) => [
            styles.primaryBtn,
            {
              backgroundColor: theme.mint,
              opacity: pressed || busy !== null ? 0.78 : 1,
            },
          ]}
        >
          {busy === 'save' ? (
            <ActivityIndicator size="small" color={theme.onMint} />
          ) : (
            <LineIcon name="save" size={14} color={theme.onMint} />
          )}
          <Text style={{ color: theme.onMint, fontSize: 13, fontWeight: '700' }}>
            保存配置
          </Text>
        </Pressable>

        {draft.connectionMode === 'webhook_webdav' ? (
          <Pressable
            disabled={busy !== null}
            onPress={() => void handleSyncProfileNow()}
            style={({ pressed }) => [
              styles.secondaryBtn,
              {
                backgroundColor: theme.sunken,
                borderColor: theme.cardBorder,
                opacity: pressed || busy !== null ? 0.78 : 1,
              },
            ]}
          >
            {busy === 'sync_profile' ? (
              <ActivityIndicator size="small" color={theme.accent} />
            ) : (
              <LineIcon name="upload-cloud" size={14} color={theme.accent} />
            )}
            <Text style={{ color: theme.textPrimary, fontSize: 12.5, fontWeight: '700' }}>
              同步学习档案
            </Text>
          </Pressable>
        ) : null}
      </View>

      {draft.connectionMode === 'webhook_webdav' ? (
        <Pressable
          onPress={() => void handleCopyProtocolSpec()}
          style={({ pressed }) => [
            styles.protocolBtn,
            {
              backgroundColor: theme.sunken,
              borderColor: theme.cardBorder,
              opacity: pressed ? 0.78 : 1,
            },
          ]}
        >
          <LineIcon name="file-text" size={13.5} color={theme.accent} />
          <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '700' }}>
            复制 / 分享 v1.1 通用接入协议（发给任意 AI 平台快速对接）
          </Text>
        </Pressable>
      ) : null}

      {status ? (
        <Text style={[styles.statusText, { color: statusColor }]}>{status.text}</Text>
      ) : null}
    </View>
  );
}

/** 保持原导出名向后兼容 */
export const BotWebhookSettingsSection = ExternalQuizAiSettingsSection;

function createStyles(theme: AppTheme) {
  return StyleSheet.create({
    card: {
      gap: 10,
    },
    headRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    title: {
      fontSize: 14.5,
      fontWeight: '800',
      color: theme.textPrimary,
    },
    lockPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 9,
      paddingVertical: 4.5,
      borderRadius: radius.pill,
    },
    desc: {
      fontSize: 12,
      lineHeight: 18,
      color: theme.textSecondary,
    },
    modeRow: {
      flexDirection: 'row',
      gap: 8,
    },
    modeCard: {
      flex: 1,
      borderRadius: radius.md,
      borderWidth: 1,
      paddingHorizontal: 10,
      paddingVertical: 9,
    },
    presetRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
    },
    presetChip: {
      paddingHorizontal: 9,
      paddingVertical: 4.5,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
    },
    prereqPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 10,
      paddingVertical: 7,
      borderRadius: radius.md,
    },
    switchRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      paddingVertical: 4,
    },
    switchTitle: {
      fontSize: 13,
      fontWeight: '700',
      color: theme.textPrimary,
    },
    switchSub: {
      fontSize: 11.5,
      color: theme.textTertiary,
      marginTop: 2,
    },
    labelRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    label: {
      fontSize: fontSize.small,
      fontWeight: '700',
      color: theme.textSecondary,
      marginTop: 2,
    },
    maskHint: {
      fontSize: 11,
      color: theme.textTertiary,
    },
    input: {
      height: 40,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      backgroundColor: theme.sunken,
      color: theme.textPrimary,
      paddingHorizontal: 12,
      fontSize: 13,
    },
    inputLocked: {
      opacity: 0.72,
    },
    keyRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    keyInput: {
      flex: 1,
      height: 40,
      borderRadius: radius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      backgroundColor: theme.sunken,
      color: theme.textPrimary,
      paddingHorizontal: 12,
      fontSize: 13,
    },
    eyeBtn: {
      height: 40,
      paddingHorizontal: 12,
      borderRadius: radius.md,
      backgroundColor: theme.sunken,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.cardBorder,
      alignItems: 'center',
      justifyContent: 'center',
    },
    eyeText: {
      fontSize: 12,
      fontWeight: '700',
      color: theme.accent,
    },
    hint: {
      fontSize: 11.5,
      lineHeight: 17,
      color: theme.textTertiary,
    },
    btnRow: {
      flexDirection: 'row',
      gap: spacing.sm,
      marginTop: 4,
    },
    primaryBtn: {
      flex: 1,
      height: 38,
      borderRadius: radius.pill,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
    },
    secondaryBtn: {
      flex: 1,
      height: 38,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
    },
    protocolBtn: {
      height: 36,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingHorizontal: 12,
    },
    statusText: {
      fontSize: 12,
      lineHeight: 18,
      fontWeight: '600',
    },
  });
}
