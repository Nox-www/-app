/**
 * 工单 #08 · 文件 ⑥  ——  src/features/ext-quiz-spelling/HintSlots.tsx
 * --------------------------------------------------------
 * 「炭炭式音节拆分提示」格子渲染：
 *
 *   abandon + first_letter  ->  a | b _ _ | d _ _
 *   absorb  + first_syllable->  ab | s _ _ _
 *   ice cream               ->  i _ | ␣ | c _ _ _ _   （空格单独成组，不占默写负担）
 *
 * 格子同时承担「输入回显」职责：
 *   - 已敲入的字母按顺序回填（字母投影对齐，短语里的空格不会错位）
 *   - 判定后逐格标红 / 标绿，一眼看出错在第几个字母
 *   - 未被揭示且尚未输入的格子显示下划线
 */

import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { fontSize, radius, spacing, type AppTheme } from '@core/theme/theme';

import { inputLetterSequence } from './spellingUtils';
import type { HintGroup } from './types';

export interface HintSlotsProps {
  theme: AppTheme;
  groups: readonly HintGroup[];
  /** 当前输入原文（内部按字母投影对齐到格子） */
  input: string;
  /** 判定后的逐字母标记；未判定时传 null */
  letterMarks: ReadonlyArray<'match' | 'mismatch'> | null;
  /** 是否已进入揭示态（揭示后所有格子直接显示答案字母） */
  revealed: boolean;
  large?: boolean;
}

export function HintSlots({
  theme,
  groups,
  input,
  letterMarks,
  revealed,
  large = false,
}: HintSlotsProps) {
  const typed = inputLetterSequence(input);
  let ordinal = -1;

  const cellSize = large
    ? { minWidth: 34, height: 46, marginHorizontal: 3 }
    : { minWidth: 26, height: 38, marginHorizontal: 2 };
  const cellFont = large ? fontSize.headline : fontSize.title;

  return (
    <View style={styles.wrap}>
      {groups.map((group, groupIndex) => {
        const previous = groupIndex > 0 ? groups[groupIndex - 1] : null;
        const showPipe =
          previous !== null && !previous.isGapGroup && !group.isGapGroup;

        return (
          <View key={'g' + String(groupIndex)} style={styles.groupWrap}>
            {showPipe ? (
              <Text style={[styles.pipe, { color: theme.textTertiary }]}>|</Text>
            ) : null}
            <View style={styles.group}>
              {group.cells.map((cell) => {
                if (cell.kind === 'gap') {
                  return (
                    <Text
                      key={'c' + String(cell.index)}
                      style={[styles.gapChar, { color: theme.textTertiary }]}
                    >
                      {cell.char === ' ' ? '\u2423' : cell.char}
                    </Text>
                  );
                }

                ordinal += 1;
                const position = ordinal;
                const typedChar = position < typed.length ? typed[position] : null;
                const mark =
                  letterMarks !== null && position < letterMarks.length
                    ? letterMarks[position]
                    : null;

                let text: string;
                let color: string;
                let background: string;
                let border: string;

                if (typedChar !== null && !revealed) {
                  text = typedChar;
                  color =
                    mark === 'mismatch'
                      ? theme.danger
                      : mark === 'match'
                        ? theme.success
                        : theme.textPrimary;
                  background =
                    mark === 'mismatch'
                      ? theme.mastery.unfamiliar_red.bg
                      : mark === 'match'
                        ? theme.mastery.mastered_green.bg
                        : theme.card;
                  border =
                    mark === 'mismatch'
                      ? theme.mastery.unfamiliar_red.border
                      : mark === 'match'
                        ? theme.mastery.mastered_green.border
                        : theme.cardBorder;
                } else if (revealed || cell.revealed) {
                  text = cell.char.toLowerCase();
                  color = revealed ? theme.textPrimary : theme.accent;
                  background = revealed ? theme.accentSoft : theme.accentSoft;
                  border = revealed ? theme.accent : theme.cardBorder;
                } else {
                  text = '_';
                  color = theme.textTertiary;
                  background = theme.sunken;
                  border = theme.cardBorder;
                }

                return (
                  <View
                    key={'c' + String(cell.index)}
                    style={[
                      styles.cell,
                      cellSize,
                      { backgroundColor: background, borderColor: border },
                    ]}
                  >
                    <Text
                      style={[
                        styles.cellText,
                        { color, fontSize: cellFont },
                        text === '_' ? styles.underscore : null,
                      ]}
                    >
                      {text}
                    </Text>
                  </View>
                );
              })}
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
  },
  groupWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: spacing.xs,
  },
  group: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  pipe: {
    fontSize: fontSize.title,
    marginHorizontal: spacing.sm,
    fontWeight: '300',
  },
  gapChar: {
    fontSize: fontSize.body,
    marginHorizontal: spacing.xs,
  },
  cell: {
    borderWidth: 1,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 2,
  },
  cellText: {
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  underscore: {
    fontWeight: '400',
    marginTop: -6,
  },
});
