/**
 * 🧠 内置全局「AI 查词助记与 i+1 扩展」标准 Skill (src/core/ai-skills/wordLookupSkill.ts)
 * -----------------------------------------------------------------------------------
 * 用途：全 App 任何位置查单词（汉翻英闪卡背面、列表遮挡长按详情、内置词典面板、
 *       Miraa 阅读器长按查词、首页随手查词）统一调用本 Skill 生成标准化深度解析，
 *       并支持基于当前单词上下文点击「继续提问」进行无限多轮追问！
 */

import type { UserProficiencyProfile, Word } from '../contracts/types';

export interface UnifiedAiWordLookupResult {
  wordId: string;
  spelling: string;
  targetLevel: string;
  detailedMeanings?: Array<{ pos: string; zh: string }>; // 📖 完整多词性详细释义（含常见引申义/熟词僻义）
  /** @deprecated 已移除展示，仅保留可选字段以兼容旧缓存读取 */
  coreNuance?: string;
  aiMnemonic: string;          // 💡 一秒妙记：词根词缀拆解 + 谐音/联想画面助记
  collocations: Array<{ en: string; zh: string }>; // 🔗 2个高频真题/地道搭配
  iPlusOneSentences: Array<{   // 🪜 i+1 自适应例句（不超纲、不幼稚，优先串联刚学过的词）
    en: string;
    zh: string;
    reusedLearnedWords: string[];
  }>;
  confusableCompare: string;   // ⚖️ 形近/近义易混词一句话秒辨（无明显易混词时给词性派生扩展）
  generatedAt: number;
}

export interface WordFollowUpMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
}

/** 快捷追问预设胶囊（用户点一下即可免打字追问） */
export const QUICK_FOLLOW_UP_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  { label: '近义词辨析', prompt: '请用最通俗的例子帮我区分它和最常见的2个近义词的细微差别。' },
  { label: '词根串记一串词', prompt: '请顺着它的词根，帮我串记3~4个同根高频词（控制在我的水平范围内）。' },
  { label: '写作高分替换', prompt: '在四六级/考研英语写作中，我可以用它怎么替换掉平庸的低分表达？给1个实用句型。' },
  { label: '语境怎么翻', prompt: '请结合我当前看到的原句语境，拆解一下这个词在这里最传神的翻译和用法。' },
];

const LEVEL_NAMES: Record<UserProficiencyProfile['targetLevel'], string> = {
  cet4: '大学英语四级（约 4500 词）',
  cet6: '大学英语六级（约 6000 词）',
  kaoyan: '考研英语大纲（约 5500~6500 词，重熟词僻义与书面语）',
  ielts_toefl: '雅思/托福学术英语（约 8000 词）',
};

/**
 * 构建首次查词的统一模板 System + User Prompt（严格输出 JSON 以渲染统一高颜值卡片）
 */
export function buildWordLookupSkillPrompts(
  word: Word,
  profile: UserProficiencyProfile,
  contextSentence?: string
): { systemPrompt: string; userPrompt: string } {
  const levelDesc = LEVEL_NAMES[profile.targetLevel] ?? LEVEL_NAMES.cet6;
  const reusedCandidates = profile.masteredSampleWords.slice(0, 5).join(', ');
  const weakCandidates = profile.recentWeakWords.slice(0, 3).join(', ');
  const reuseHint =
    reusedCandidates.length > 0
      ? '例句若自然可顺带融入1个已学词[' +
        reusedCandidates +
        ']' +
        (weakCandidates.length > 0 ? '或[' + weakCandidates + ']' : '') +
        '。'
      : '';

  // 精简提示词与严格字数上限（~180-230 输出 token），将首次查词耗时压至 2~4 秒内
  const systemPrompt = [
    '英语词汇教练，只输出纯JSON（无markdown围栏、无多余解释），按此5键紧凑返回：',
    '{"detailedMeanings":[{"pos":"词性","zh":"精炼多义/引申义(≤20字)"}],"aiMnemonic":"词根拆解或联想助记(≤38字)","collocations":[{"en":"高频搭配","zh":"简明释义(≤10字)"}],"iPlusOneSentences":[{"en":"自然英文例句(≤16词)","zh":"自然中文","reusedLearnedWords":[]}],"confusableCompare":"易混词一句秒辨或核心派生词族(≤36字)"}',
    '约束：水平=' + levelDesc + '；detailedMeanings 1~3条，collocations 2条，iPlusOneSentences 1~2条；禁止超纲陪衬词与空话；' + reuseHint,
  ].join('\n');

  const baseMeanings = word.meanings.map((m) => (m.pos ? m.pos + ' ' + m.zh : m.zh)).join('；');
  const userPrompt = [
    '词：' + word.spelling,
    baseMeanings.length > 0 ? '基础义：' + baseMeanings : '',
    contextSentence && contextSentence.trim().length > 0
      ? '原句："' + contextSentence.trim().slice(0, 220) + '"'
      : '',
  ]
    .filter((line) => line.length > 0)
    .join('\n');

  return { systemPrompt, userPrompt };
}

/**
 * 构建点击「继续提问」后的多轮追问对话上下文（保持同一词汇教练人设与能力边界）
 */
export function buildWordFollowUpMessages(
  word: Word,
  profile: UserProficiencyProfile,
  initialCard: UnifiedAiWordLookupResult | null,
  history: readonly WordFollowUpMessage[],
  newQuestion: string,
  contextSentence?: string
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const levelDesc = LEVEL_NAMES[profile.targetLevel] ?? LEVEL_NAMES.cet6;
  const systemContent = [
    '你正在协助用户针对单词 "' + word.spelling + '" 进行一对一深度追问解答。',
    '用户当前英语水平：' + levelDesc + '。',
    contextSentence ? '当前阅读原句语境："' + contextSentence + '"' : '',
    initialCard && initialCard.aiMnemonic
      ? '此前已为该词生成的助记摘要：妙记=' + initialCard.aiMnemonic
      : '',
    '回复规范：直奔主题、排版清爽（善用短分点）、举例难度严格适配用户当前水平（i+1），每次回答控制在 150 字以内，清晰好读。',
  ]
    .filter((s) => s.length > 0)
    .join('\n');

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: systemContent },
  ];
  for (const msg of history) {
    messages.push({ role: msg.role, content: msg.content });
  }
  messages.push({ role: 'user', content: newQuestion.trim() });
  return messages;
}
