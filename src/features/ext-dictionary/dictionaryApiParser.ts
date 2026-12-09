/**
 * 插件 · ext-dictionary · 文件 ④ —— src/features/ext-dictionary/dictionaryApiParser.ts
 * --------------------------------------------------------
 * 兜底数据源：https://api.dictionaryapi.dev/api/v2/entries/en/${word}
 * 结构稳定（数组 -> { word, phonetic, phonetics[], meanings[].definitions[] }），
 * 只提供英英释义与英文例句，用于有道接口不可用时补齐「柯林斯/英英」分页。
 */

import { asArray, asRecord, asString, readStringList, stripHtml, uniqueBy } from './jsonWalk';
import {
  createEmptyEntry,
  type DictDefinition,
  type DictEntry,
  type DictExample,
  type DictSynonymGroup,
} from './types';

export function parseDictionaryApiJson(raw: unknown, word: string, key: string): DictEntry | null {
  const entries = asArray(raw);
  if (entries.length === 0) return null;

  const entry = createEmptyEntry(word, key);

  let phonetic: string | null = null;
  const englishDefs: DictDefinition[] = [];
  const examples: DictExample[] = [];
  const synonyms: DictSynonymGroup[] = [];

  for (const rawEntry of entries) {
    const rec = asRecord(rawEntry);
    if (rec === null) continue;

    if (phonetic === null) {
      phonetic = asString(rec.phonetic);
    }
    for (const phoneticItem of asArray(rec.phonetics)) {
      const text = asString(asRecord(phoneticItem)?.text);
      if (text !== null && phonetic === null) phonetic = text;
    }

    for (const meaning of asArray(rec.meanings)) {
      const meaningRecord = asRecord(meaning);
      if (meaningRecord === null) continue;
      const pos = asString(meaningRecord.partOfSpeech) ?? '';

      for (const definitionItem of asArray(meaningRecord.definitions)) {
        const definitionRecord = asRecord(definitionItem);
        if (definitionRecord === null) continue;
        const text = asString(definitionRecord.definition);
        const example = asString(definitionRecord.example);
        if (text !== null) {
          englishDefs.push({
            pos,
            text: stripHtml(text),
            note: null,
            source: 'dictionaryapi',
            example,
          });
        }
        if (example !== null) {
          examples.push({ en: stripHtml(example), zh: '', source: 'dictionaryapi' });
        }

        const definitionSynonyms = readStringList(definitionRecord.synonyms);
        if (definitionSynonyms.length > 0) {
          synonyms.push({ pos, words: definitionSynonyms, zh: '' });
        }
      }

      const meaningSynonyms = readStringList(meaningRecord.synonyms);
      if (meaningSynonyms.length > 0) {
        synonyms.push({ pos, words: meaningSynonyms, zh: '' });
      }
    }
  }

  entry.phoneticUs = phonetic;
  entry.phoneticUk = null;
  entry.englishDefs = uniqueBy(englishDefs, (item) => item.pos + '|' + item.text);
  entry.examples = uniqueBy(examples, (item) => item.en);
  entry.synonyms = uniqueBy(synonyms, (item) => item.pos + '|' + item.words.join(','));
  entry.sources = ['dictionaryapi'];
  entry.fetchedAt = Date.now();

  return entry.englishDefs.length > 0 || entry.examples.length > 0 ? entry : null;
}
