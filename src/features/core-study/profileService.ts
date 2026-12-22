/**
 * 工单 #05 · 文件 ④  ——  src/features/core-study/profileService.ts
 * --------------------------------------------------------
 * 用户能力画像（UserProficiencyProfile）实时构建：
 *   - 目标层级：跟随当前词书分类（四级 / 六级 / 考研）
 *   - 已掌握代表词：熟词 + 认识（最近优先）
 *   - 最近薄弱词：生词 + 模糊（最近优先）
 *   - 估算词汇量：熟词 + 认识的进度条数
 *
 * 该画像会作为 context 传给 <SlotRenderer name="wordDetail.bottomSection" />，
 * 供 AI 妙记 / i+1 个性化例句插件按用户真实水平生成内容。
 * 任何外部覆盖（目标层级 / 词汇量 / AI 供应商）都只写在 plugin_kv，不动核心表。
 */

import type { BookCategory, UserProficiencyProfile } from '@core/contracts/types';
import { PluginKVStore } from '@core/database/PluginKVStore';
import { getWordBookById, getWordsByIds, listProgressByColorTag } from '@core/database/repositories';
import { useAppStore } from '@core/state/appStore';

import { CORE_STUDY_PLUGIN_ID } from './studyPrefs';

const PROFILE_OVERRIDE_KEY = 'proficiency_profile_override';

const DEFAULT_AI_PROVIDER = 'deepseek';

export const DEFAULT_USER_PROFILE: UserProficiencyProfile = {
  targetLevel: 'cet4',
  estimatedVocabSize: 0,
  masteredSampleWords: [],
  recentWeakWords: [],
  preferredAiProvider: DEFAULT_AI_PROVIDER,
};

function levelOfCategory(category: BookCategory | undefined): UserProficiencyProfile['targetLevel'] {
  if (category === 'cet6') return 'cet6';
  if (category === 'kaoyan') return 'kaoyan';
  return 'cet4';
}

function isValidLevel(value: unknown): value is UserProficiencyProfile['targetLevel'] {
  return value === 'cet4' || value === 'cet6' || value === 'kaoyan' || value === 'ielts_toefl';
}

const PROFILE_CACHE_TTL_MS = 30_000;
let cachedProfile: { value: UserProficiencyProfile; bookId: string | null; at: number } | null = null;

/** 同步读取最近一次构建好的学习者画像（供 UnifiedWordSheet 首帧直用，避免先按默认 cet4 发起后又打断重发） */
export function getCachedUserProficiencyProfile(): UserProficiencyProfile {
  return cachedProfile?.value ?? DEFAULT_USER_PROFILE;
}

export async function buildUserProficiencyProfile(forceRefresh = false): Promise<UserProficiencyProfile> {
  const settings = useAppStore.getState().settings;
  if (
    !forceRefresh &&
    cachedProfile !== null &&
    cachedProfile.bookId === settings.activeBookId &&
    Date.now() - cachedProfile.at < PROFILE_CACHE_TTL_MS
  ) {
    return cachedProfile.value;
  }

  const override = await PluginKVStore.get<Partial<UserProficiencyProfile>>(
    CORE_STUDY_PLUGIN_ID,
    PROFILE_OVERRIDE_KEY
  );

  const book =
    settings.activeBookId !== null ? await getWordBookById(settings.activeBookId) : null;

  const [mastered, known, unfamiliar, fuzzy] = await Promise.all([
    listProgressByColorTag('mastered_green', 300),
    listProgressByColorTag('known_blue', 300),
    listProgressByColorTag('unfamiliar_red', 100),
    listProgressByColorTag('fuzzy_yellow', 100),
  ]);

  const masteredIds = mastered.concat(known).slice(0, 24).map((progress) => progress.wordId);
  const weakIds = unfamiliar.concat(fuzzy).slice(0, 24).map((progress) => progress.wordId);

  const [masteredWords, weakWords] = await Promise.all([
    getWordsByIds(masteredIds),
    getWordsByIds(weakIds),
  ]);

  const overrideVocab =
    override !== null && typeof override.estimatedVocabSize === 'number'
      ? override.estimatedVocabSize
      : null;

  const built: UserProficiencyProfile = {
    targetLevel:
      override !== null && isValidLevel(override.targetLevel)
        ? override.targetLevel
        : levelOfCategory(book !== null ? book.category : undefined),
    estimatedVocabSize: overrideVocab !== null ? overrideVocab : mastered.length + known.length,
    masteredSampleWords: masteredWords.map((word) => word.spelling).slice(0, 12),
    recentWeakWords: weakWords.map((word) => word.spelling).slice(0, 12),
    preferredAiProvider:
      override !== null &&
      typeof override.preferredAiProvider === 'string' &&
      override.preferredAiProvider.trim().length > 0
        ? override.preferredAiProvider
        : DEFAULT_AI_PROVIDER,
  };
  cachedProfile = { value: built, bookId: settings.activeBookId, at: Date.now() };
  return built;
}
