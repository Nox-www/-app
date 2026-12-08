/**
 * 插件 · ext-dictionary · 文件 ① —— src/features/ext-dictionary/types.ts
 * --------------------------------------------------------
 * 内置权威词典的「干净结构」：所有在线 JSON 接口的返回都会被解析成这一份结构，
 * 再用我们自己的原生组件渲染（绝不把第三方网页/广告塞进 App）。
 */

export interface DictMeaning {
  pos: string;
  zh: string;
}

/** 词态变化：复数 / 过去式 / 过去分词 / 现在分词 / 比较级 / 最高级 … */
export interface DictWordForm {
  label: string;
  value: string;
}

/** 柯林斯 / 英英（WordNet）释义 */
export interface DictDefinition {
  pos: string;
  text: string;
  /** 语域/备注，如「正式」 */
  note: string | null;
  /** 'collins' | 'wordnet' | 'dictionaryapi' */
  source: string;
  example: string | null;
}

export interface DictPhrase {
  en: string;
  zh: string;
}

export interface DictExample {
  en: string;
  zh: string;
  source: string | null;
}

export interface DictSynonymGroup {
  pos: string;
  words: string[];
  zh: string;
}

export interface DictRootGroup {
  pos: string;
  words: Array<{ word: string; zh: string }>;
}

/** 一次查词的最终结果（本地 + 离线包 + 在线抓取合并后） */
export interface DictEntry {
  word: string;
  /** 归一化拼写键（小写、去零宽、折叠空白） */
  key: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  meanings: DictMeaning[];
  forms: DictWordForm[];
  /** 词频星级 0~5（优先取柯林斯 star，缺失时按考试标签估算） */
  stars: number;
  examTags: string[];
  collins: DictDefinition[];
  englishDefs: DictDefinition[];
  phrases: DictPhrase[];
  examples: DictExample[];
  synonyms: DictSynonymGroup[];
  roots: DictRootGroup[];
  etymology: string | null;
  syllables: string[];
  rootAffix: string | null;
  /** 在线接口自带的 AI 释义（作为 AI 插槽无插件时的兜底内容） */
  aiExplanation: string | null;
  aiSuggestions: string[];
  /** 参与合并的数据来源：local / ecdict / youdao / dictionaryapi */
  sources: string[];
  fetchedAt: number;
}

/** 查词流程的可观测结果 */
export interface DictLookupResult {
  entry: DictEntry;
  /** 是否直接命中本地缓存（0.01 秒瞬开） */
  fromCache: boolean;
  /** 本次是否尝试过联网 */
  onlineAttempted: boolean;
  /** 联网是否失败（用于界面提示「离线，仅本地数据」） */
  onlineFailed: boolean;
}

export function createEmptyEntry(word: string, key: string): DictEntry {
  return {
    word,
    key,
    phoneticUs: null,
    phoneticUk: null,
    meanings: [],
    forms: [],
    stars: 0,
    examTags: [],
    collins: [],
    englishDefs: [],
    phrases: [],
    examples: [],
    synonyms: [],
    roots: [],
    etymology: null,
    syllables: [],
    rootAffix: null,
    aiExplanation: null,
    aiSuggestions: [],
    sources: [],
    fetchedAt: 0,
  };
}
