/**
 * 插件 · ext-dictionary · 文件 ⑤ —— src/features/ext-dictionary/entryOps.ts
 * --------------------------------------------------------
 * 词条结构的清洗、合并与「是否值得联网」的判定（纯函数）。
 */

import { asArray, asNumber, asRecord, asString, uniqueBy } from './jsonWalk';
import {
  createEmptyEntry,
  type DictDefinition,
  type DictEntry,
  type DictExample,
  type DictMeaning,
  type DictPhrase,
  type DictRootGroup,
  type DictSynonymGroup,
  type DictWordForm,
} from './types';

function stringList(value: unknown): string[] {
  const result: string[] = [];
  for (const item of asArray(value)) {
    const text = asString(item);
    if (text !== null) result.push(text);
  }
  return result;
}

function meaningList(value: unknown): DictMeaning[] {
  const result: DictMeaning[] = [];
  for (const item of asArray(value)) {
    const record = asRecord(item);
    if (record === null) continue;
    const pos = asString(record.pos) ?? '';
    const zh = asString(record.zh);
    if (zh !== null) result.push({ pos, zh });
  }
  return result;
}

function formList(value: unknown): DictWordForm[] {
  const result: DictWordForm[] = [];
  for (const item of asArray(value)) {
    const record = asRecord(item);
    if (record === null) continue;
    const label = asString(record.label);
    const formValue = asString(record.value);
    if (label !== null && formValue !== null) result.push({ label, value: formValue });
  }
  return result;
}

function definitionList(value: unknown): DictDefinition[] {
  const result: DictDefinition[] = [];
  for (const item of asArray(value)) {
    const record = asRecord(item);
    if (record === null) continue;
    const text = asString(record.text);
    if (text === null) continue;
    result.push({
      pos: asString(record.pos) ?? '',
      text,
      note: asString(record.note),
      source: asString(record.source) ?? '',
      example: asString(record.example),
    });
  }
  return result;
}

function phraseList(value: unknown): DictPhrase[] {
  const result: DictPhrase[] = [];
  for (const item of asArray(value)) {
    const record = asRecord(item);
    if (record === null) continue;
    const en = asString(record.en);
    if (en === null) continue;
    result.push({ en, zh: asString(record.zh) ?? '' });
  }
  return result;
}

function exampleList(value: unknown): DictExample[] {
  const result: DictExample[] = [];
  for (const item of asArray(value)) {
    const record = asRecord(item);
    if (record === null) continue;
    const en = asString(record.en);
    if (en === null) continue;
    result.push({ en, zh: asString(record.zh) ?? '', source: asString(record.source) });
  }
  return result;
}

function synonymList(value: unknown): DictSynonymGroup[] {
  const result: DictSynonymGroup[] = [];
  for (const item of asArray(value)) {
    const record = asRecord(item);
    if (record === null) continue;
    const words = stringList(record.words);
    if (words.length === 0) continue;
    result.push({ pos: asString(record.pos) ?? '', words, zh: asString(record.zh) ?? '' });
  }
  return result;
}

function rootList(value: unknown): DictRootGroup[] {
  const result: DictRootGroup[] = [];
  for (const item of asArray(value)) {
    const record = asRecord(item);
    if (record === null) continue;
    const words: Array<{ word: string; zh: string }> = [];
    for (const wordItem of asArray(record.words)) {
      const wordRecord = asRecord(wordItem);
      if (wordRecord === null) continue;
      const related = asString(wordRecord.word);
      if (related !== null) words.push({ word: related, zh: asString(wordRecord.zh) ?? '' });
    }
    if (words.length > 0) result.push({ pos: asString(record.pos) ?? '', words });
  }
  return result;
}

/** 把任意来源的 JSON 清洗成 DictEntry；结构不对返回 null（缓存损坏时直接丢弃） */
export function normalizeEntry(raw: unknown, word: string, key: string): DictEntry | null {
  const record = asRecord(raw);
  if (record === null) return null;

  const entry = createEmptyEntry(word, key);
  entry.word = asString(record.word) ?? word;
  entry.key = asString(record.key) ?? key;
  entry.phoneticUs = asString(record.phoneticUs);
  entry.phoneticUk = asString(record.phoneticUk);
  entry.meanings = meaningList(record.meanings);
  entry.forms = formList(record.forms);
  entry.stars = asNumber(record.stars) ?? 0;
  entry.examTags = stringList(record.examTags);
  entry.collins = definitionList(record.collins);
  entry.englishDefs = definitionList(record.englishDefs);
  entry.phrases = phraseList(record.phrases);
  entry.examples = exampleList(record.examples);
  entry.synonyms = synonymList(record.synonyms);
  entry.roots = rootList(record.roots);
  entry.etymology = asString(record.etymology);
  entry.syllables = stringList(record.syllables);
  entry.rootAffix = asString(record.rootAffix);
  entry.aiExplanation = asString(record.aiExplanation);
  entry.aiSuggestions = stringList(record.aiSuggestions);
  entry.sources = stringList(record.sources);
  entry.fetchedAt = asNumber(record.fetchedAt) ?? 0;

  const hasAnything =
    entry.meanings.length > 0 ||
    entry.collins.length > 0 ||
    entry.englishDefs.length > 0 ||
    entry.examples.length > 0 ||
    entry.phrases.length > 0;
  return hasAnything ? entry : null;
}

/** 合并两个词条：数组取并集（保序去重），标量取「非空优先」 */
export function mergeEntries(base: DictEntry, patch: DictEntry | null): DictEntry {
  if (patch === null) return base;

  const pickScalar = (left: string | null, right: string | null): string | null =>
    right !== null && right.length > 0 ? right : left;

  return {
    word: patch.word.length > 0 ? patch.word : base.word,
    key: base.key.length > 0 ? base.key : patch.key,
    phoneticUs: pickScalar(base.phoneticUs, patch.phoneticUs),
    phoneticUk: pickScalar(base.phoneticUk, patch.phoneticUk),
    meanings: uniqueBy(base.meanings.concat(patch.meanings), (item) => item.pos + '|' + item.zh),
    forms: uniqueBy(base.forms.concat(patch.forms), (item) => item.label + '|' + item.value),
    stars: Math.max(base.stars, patch.stars),
    examTags: uniqueBy(base.examTags.concat(patch.examTags), (tag) => tag),
    collins: uniqueBy(base.collins.concat(patch.collins), (item) => item.pos + '|' + item.text),
    englishDefs: uniqueBy(
      base.englishDefs.concat(patch.englishDefs),
      (item) => item.pos + '|' + item.text
    ),
    phrases: uniqueBy(base.phrases.concat(patch.phrases), (item) => item.en.toLowerCase()),
    examples: uniqueBy(base.examples.concat(patch.examples), (item) => item.en),
    synonyms: uniqueBy(
      base.synonyms.concat(patch.synonyms),
      (item) => item.pos + '|' + item.words.join(',')
    ),
    roots: uniqueBy(base.roots.concat(patch.roots), (item) => item.pos + '|' + item.words.length),
    etymology: pickScalar(base.etymology, patch.etymology),
    syllables: base.syllables.length > 0 ? base.syllables : patch.syllables,
    rootAffix: pickScalar(base.rootAffix, patch.rootAffix),
    aiExplanation: pickScalar(base.aiExplanation, patch.aiExplanation),
    aiSuggestions: uniqueBy(base.aiSuggestions.concat(patch.aiSuggestions), (item) => item),
    sources: uniqueBy(base.sources.concat(patch.sources), (item) => item),
    fetchedAt: Math.max(base.fetchedAt, patch.fetchedAt),
  };
}

/** 是否已经「足够详尽」（柯林斯 / 英英 / 例句 / 短语任一有货） */
export function isRichEntry(entry: DictEntry): boolean {
  return (
    entry.collins.length > 0 ||
    entry.englishDefs.length > 0 ||
    entry.examples.length > 0 ||
    entry.phrases.length > 0
  );
}

/** 词频星级兜底估算：有道柯林斯 star 缺失时，按考试标签粗略给档（0~5） */
export function deriveStars(entry: DictEntry): number {
  if (entry.stars > 0) return entry.stars;
  const tags = entry.examTags.map((tag) => tag.toUpperCase());
  if (tags.some((tag) => tag === 'GRE' || tag === 'TOEFL' || tag === 'SAT' || tag === 'TEM8')) {
    return 5;
  }
  if (tags.some((tag) => tag === 'CET6' || tag === 'KAOYAN' || tag === 'IELTS' || tag === 'TOEFL')) {
    return 4;
  }
  if (tags.some((tag) => tag === 'CET4')) return 3;
  return entry.meanings.length > 0 ? 2 : 0;
}
