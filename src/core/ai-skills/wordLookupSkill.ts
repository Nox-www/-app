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
  coreNuance: string;          // 🎯 核心神韵：一句话大白话讲透这个词的画面感与地道语感
  aiMnemonic: string;          // 💡 一秒妙记：词根词缀拆解 + 谐音/联想画面助记
  collocations: Array<{ en: string; zh: string }>; // 🔗 2~3个高频真题/地道搭配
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
  const reusedCandidates = profile.masteredSampleWords.slice(0, 8).join(', ');
  const weakCandidates = profile.recentWeakWords.slice(0, 5).join(', ');

  const systemPrompt = [
    '你是一位精通认知记忆学与二语习得「i+1 可理解性输入」理论的顶级英语词汇教练。',
    '无论用户查询哪个单词，你必须严格按照统一的 6 维助记模板输出纯 JSON（不要输出 markdown 代码块包裹符）：',
    '{',
    '  "detailedMeanings": [{ "pos": "词性如 v. / n. / adj.", "zh": "该词性下的详尽中文释义（含常用引申义、语境义或熟词僻义）" }],',
    '  "coreNuance": "用一句生动大白话点透该词的本质画面感/地道语感（35字以内）",',
    '  "aiMnemonic": "词根词缀拆解 + 趣味谐音或联想记忆钩子，好记不生硬",',
    '  "collocations": [{ "en": "高频短语搭配", "zh": "精准释义" }],',
    '  "iPlusOneSentences": [{ "en": "英文例句", "zh": "自然中文译文", "reusedLearnedWords": ["句中顺带复现的已学词"] }],',
    '  "confusableCompare": "与最易混淆的形近词或近义词的一句话秒辨；若无易混词则列出核心派生词族"',
    '}',
    '【硬性难度红线（i+1 原则）】：',
    '1. 用户当前主攻阶段为：' + levelDesc + '。',
    '2. 例句和搭配中的陪衬词汇严禁出现超出该阶段的生僻难词，但也绝不能写成小学生式的无营养短句（如 I have a...）。',
    reusedCandidates.length > 0
      ? '3. 若语义自然，请优先在例句中巧妙融入 1~2 个用户最近学过的词帮助串记：[' + reusedCandidates + ']' +
        (weakCandidates.length > 0 ? ' 或薄弱词 [' + weakCandidates + ']' : '') + '。'
      : '3. 例句需贴近真题阅读或真实生活高频场景。',
  ].join('\n');

  const baseMeanings = word.meanings.map((m) => (m.pos ? m.pos + ' ' + m.zh : m.zh)).join('；');
  const userPrompt = [
    '目标查询单词：' + word.spelling,
    baseMeanings.length > 0 ? '基础词库释义：' + baseMeanings : '',
    contextSentence && contextSentence.trim().length > 0
      ? '用户遇到该词的真实原句语境："' + contextSentence.trim() + '"（请在解析中呼应此语境用法）'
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
    initialCard
      ? '此前已为该词生成的助记摘要：神韵=' + initialCard.coreNuance + '；妙记=' + initialCard.aiMnemonic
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
