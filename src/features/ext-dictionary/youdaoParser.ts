/**
 * 插件 · ext-dictionary · 文件 ③ —— src/features/ext-dictionary/youdaoParser.ts
 * --------------------------------------------------------
 * 有道公开 JSON 接口（https://dict.youdao.com/jsonapi?q=${word}）解析器。
 *
 * 实测字段结构（2026-12 校验）：
 *   ec.word[0].usphone / ukphone / trs[].tr[].l.i[]        音标 + 中文释义
 *   ec.exam_type[]                                        考试标签
 *   expand_ec.word[].wfs[]                                 词态变化（复数/过去式/比较级…）
 *   expand_ec.word[].transList[].content.sents[]           权威双语例句
 *   collins.collins_entries[].entries.entry[].tran_entry[] 柯林斯释义 + exam_sents
 *   ee.word.trs[]                                          WordNet 英英释义 + similar-words
 *   blng_sents_part.sentence-pair[]                        双语例句
 *   auth_sents_part.sent[]                                 权威英文例句（无译文）
 *   web_trans.web-translation[].key                        短语词组
 *   rel_word.rels[].rel.words[]                            同根词
 *   syno.synos[].syno.ws[]                                 同义词
 *   etym.etyms.zh[].value                                  词源
 *   aiDefinition.words[].content / suggest[]               AI 释义 + 追问建议
 *
 * 字段位置会漂移，所以关键节点同时用「固定路径 + deepCollect 兜底」双保险。
 */

import {
  asArray,
  asNumber,
  asRecord,
  asString,
  deepCollect,
  readPath,
  readStringList,
  splitPosLine,
  stripHtml,
  uniqueBy,
  type JsonRecord,
} from './jsonWalk';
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

function firstRecord(value: unknown): JsonRecord | null {
  const list = asArray(value);
  return list.length > 0 ? asRecord(list[0]) : null;
}

function clampStars(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value);
  if (rounded < 0) return 0;
  if (rounded > 5) return 5;
  return rounded;
}

export function parseYoudaoJson(raw: unknown, word: string, key: string): DictEntry | null {
  const entry = createEmptyEntry(word, key);

  const ecWord = firstRecord(readPath(raw, 'ec.word'));
  const simpleWord = firstRecord(readPath(raw, 'simple.word'));

  entry.phoneticUs = asString(ecWord?.usphone) ?? asString(simpleWord?.usphone);
  entry.phoneticUk = asString(ecWord?.ukphone) ?? asString(simpleWord?.ukphone);

  // ---------- 中文释义 ----------
  const meanings: DictMeaning[] = [];
  for (const trs of asArray(ecWord?.trs)) {
    for (const tr of asArray(asRecord(trs)?.tr)) {
      for (const text of readStringList(readPath(tr, 'l.i'))) {
        meanings.push(splitPosLine(stripHtml(text)));
      }
    }
  }
  entry.meanings = uniqueBy(
    meanings.filter((item) => item.zh.length > 0),
    (item) => item.pos + '|' + item.zh
  );

  // ---------- 考试标签 ----------
  const examTags: string[] = readStringList(readPath(raw, 'ec.exam_type'));

  // ---------- 词态变化（wfs 位置可能在 expand_ec.word[] 或 ec.word[]） ----------
  const forms: DictWordForm[] = [];
  for (const wfsValue of deepCollect(raw, 'wfs')) {
    for (const wfItem of asArray(wfsValue)) {
      const record = asRecord(wfItem);
      if (record === null) continue;
      const inner = asRecord(record.wf) ?? record;
      const label = asString(inner.name);
      const value = asString(inner.value);
      if (label !== null && value !== null) {
        forms.push({ label, value });
      }
    }
  }
  entry.forms = uniqueBy(forms, (item) => item.label + '|' + item.value);

  // ---------- 柯林斯 ----------
  const collins: DictDefinition[] = [];
  const examples: DictExample[] = [];
  let collinsStars = 0;

  for (const collinsEntry of asArray(readPath(raw, 'collins.collins_entries'))) {
    const record = asRecord(collinsEntry);
    if (record === null) continue;

    const star = asNumber(record.star);
    if (star !== null) collinsStars = Math.max(collinsStars, clampStars(star));

    for (const entryItem of asArray(readPath(record, 'entries.entry'))) {
      for (const tranEntry of asArray(readPath(entryItem, 'tran_entry'))) {
        const tranRecord = asRecord(tranEntry);
        if (tranRecord === null) continue;

        const pos = asString(readPath(tranRecord, 'pos_entry.pos')) ?? '';
        const tran = asString(tranRecord.tran);
        const registr = asString(tranRecord.registr);

        if (tran !== null) {
          collins.push({
            pos,
            text: stripHtml(tran),
            note: registr,
            source: 'collins',
            example: null,
          });
        }

        for (const sent of asArray(readPath(tranRecord, 'exam_sents.sent'))) {
          const sentRecord = asRecord(sent);
          if (sentRecord === null) continue;
          const en = asString(sentRecord.eng_sent);
          const zh = asString(sentRecord.chn_sent);
          if (en !== null) {
            examples.push({
              en: stripHtml(en),
              zh: zh !== null ? stripHtml(zh) : '',
              source: '柯林斯',
            });
          }
        }
      }
    }

    for (const basicEntry of asArray(readPath(record, 'basic_entries.basic_entry'))) {
      const cet = asString(asRecord(basicEntry)?.cet);
      if (cet !== null) examTags.push(cet);
    }
  }

  // ---------- WordNet 英英 ----------
  const englishDefs: DictDefinition[] = [];
  const synonyms: DictSynonymGroup[] = [];

  for (const trsItem of asArray(readPath(raw, 'ee.word.trs'))) {
    const record = asRecord(trsItem);
    if (record === null) continue;

    const pos = asString(record.pos) ?? '';
    const trList = asArray(record.tr);
    const firstTr = asRecord(trList[0]);
    const text = firstTr !== null ? asString(readPath(firstTr, 'l.i')) : null;

    if (text !== null) {
      englishDefs.push({
        pos,
        text: stripHtml(text),
        note: null,
        source: 'wordnet',
        example: null,
      });
    }

    for (const tr of trList) {
      for (const examLine of asArray(readPath(tr, 'exam.i.f.l'))) {
        const line = asString(readPath(examLine, 'i'));
        if (line !== null) {
          englishDefs.push({
            pos,
            text: stripHtml(line),
            note: null,
            source: 'wordnet',
            example: null,
          });
        }
      }
    }

    const similarWords: string[] = [];
    for (const similar of asArray(record['similar-words'])) {
      const similarWord = asString(asRecord(similar)?.similar);
      if (similarWord !== null) similarWords.push(similarWord);
    }
    if (similarWords.length > 0) {
      synonyms.push({ pos, words: similarWords, zh: '' });
    }
  }

  entry.collins = uniqueBy(collins, (item) => item.pos + '|' + item.text);
  entry.englishDefs = uniqueBy(englishDefs, (item) => item.pos + '|' + item.text);

  // ---------- 短语词组 ----------
  const phrases: DictPhrase[] = [];
  for (const webTranslation of asArray(readPath(raw, 'web_trans.web-translation'))) {
    const record = asRecord(webTranslation);
    if (record === null) continue;
    const phrase = asString(record.key);
    if (phrase === null || phrase.indexOf(' ') < 0) continue;
    const firstTrans = asRecord(asArray(record.trans)[0]);
    const zh = firstTrans !== null ? asString(firstTrans.value) : null;
    if (zh !== null) phrases.push({ en: phrase, zh: stripHtml(zh) });
  }
  for (const phrValue of deepCollect(raw, 'phr')) {
    const record = asRecord(phrValue);
    if (record === null) continue;
    const headword = asString(readPath(record, 'phrHeadword.l.i'));
    if (headword === null) continue;
    const zh = asString(readPath(record, 'trs.0.tr.0.l.i'));
    phrases.push({ en: stripHtml(headword), zh: zh !== null ? stripHtml(zh) : '' });
  }
  entry.phrases = uniqueBy(phrases, (item) => item.en.toLowerCase());

  // ---------- 双语例句 ----------
  for (const pair of asArray(readPath(raw, 'blng_sents_part.sentence-pair'))) {
    const record = asRecord(pair);
    if (record === null) continue;
    const en = asString(record.sentence) ?? asString(record['sentence-eng']);
    const zh = asString(record['sentence-translation']);
    const source = asString(record.source);
    if (en !== null) {
      examples.push({
        en: stripHtml(en),
        zh: zh !== null ? stripHtml(zh) : '',
        source,
      });
    }
  }

  for (const expandWord of asArray(readPath(raw, 'expand_ec.word'))) {
    for (const transList of asArray(readPath(expandWord, 'transList'))) {
      for (const sent of asArray(readPath(transList, 'content.sents'))) {
        const record = asRecord(sent);
        if (record === null) continue;
        const en = asString(record.sentOrig) ?? asString(record.sentSpeech);
        const zh = asString(record.sentTrans);
        const source = asString(record.source);
        const sourceType = asString(record.sourceType);
        if (en !== null) {
          const label = [sourceType, source].filter((item) => item !== null).join(' · ');
          examples.push({
            en: stripHtml(en),
            zh: zh !== null ? stripHtml(zh) : '',
            source: label.length > 0 ? label : null,
          });
        }
      }
    }
  }

  const bilingual = uniqueBy(
    examples.filter((item) => item.zh.length > 0),
    (item) => item.en
  );
  entry.examples = bilingual;

  // 权威英文例句只在双语例句不足时补充（保证「双语」体验）
  if (entry.examples.length < 3) {
    const authExamples: DictExample[] = [];
    for (const sent of asArray(readPath(raw, 'auth_sents_part.sent'))) {
      const record = asRecord(sent);
      if (record === null) continue;
      const en = asString(record.foreign);
      const source = asString(record.source);
      if (en !== null) {
        authExamples.push({ en: stripHtml(en), zh: '', source });
      }
    }
    entry.examples = entry.examples.concat(
      uniqueBy(authExamples, (item) => item.en).slice(0, Math.max(0, 6 - entry.examples.length))
    );
  }

  // ---------- 同根词 ----------
  const roots: DictRootGroup[] = [];
  for (const rel of asArray(readPath(raw, 'rel_word.rels'))) {
    const inner = asRecord(asRecord(rel)?.rel);
    if (inner === null) continue;
    const pos = asString(inner.pos) ?? '';
    const words: Array<{ word: string; zh: string }> = [];
    for (const wordItem of asArray(inner.words)) {
      const record = asRecord(wordItem);
      if (record === null) continue;
      const relatedWord = asString(record.word);
      if (relatedWord === null) continue;
      const tran = asString(record.tran);
      words.push({ word: relatedWord, zh: tran !== null ? stripHtml(tran) : '' });
    }
    if (words.length > 0) roots.push({ pos, words });
  }
  entry.roots = roots;

  // ---------- 同义词 ----------
  for (const syno of asArray(readPath(raw, 'syno.synos'))) {
    const inner = asRecord(asRecord(syno)?.syno);
    if (inner === null) continue;
    const pos = asString(inner.pos) ?? '';
    const words: string[] = [];
    for (const wordItem of asArray(inner.ws)) {
      const value = asString(asRecord(wordItem)?.w);
      if (value !== null) words.push(value);
    }
    const zh = asString(inner.tran);
    if (words.length > 0) {
      synonyms.push({ pos, words, zh: zh !== null ? stripHtml(zh) : '' });
    }
  }
  entry.synonyms = uniqueBy(synonyms, (item) => item.pos + '|' + item.words.join(','));

  // ---------- 词源 ----------
  const etymFirst = firstRecord(readPath(raw, 'etym.etyms.zh'));
  const etymValue = asString(etymFirst?.value);
  entry.etymology = etymValue !== null ? stripHtml(etymValue) : null;

  // ---------- AI 释义 + 追问建议 ----------
  const aiFirst = firstRecord(readPath(raw, 'aiDefinition.words'));
  const aiContent = asString(aiFirst?.content);
  entry.aiExplanation = aiContent !== null ? stripHtml(aiContent) : null;
  entry.aiSuggestions = readStringList(aiFirst?.suggest).slice(0, 8);

  entry.examTags = uniqueBy(
    examTags.map((tag) => tag.toUpperCase()),
    (tag) => tag
  );
  entry.stars = collinsStars;
  entry.sources = ['youdao'];
  entry.fetchedAt = Date.now();

  const useful =
    entry.meanings.length > 0 ||
    entry.collins.length > 0 ||
    entry.englishDefs.length > 0 ||
    entry.examples.length > 0 ||
    entry.phrases.length > 0;
  return useful ? entry : null;
}
