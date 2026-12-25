/**
 * src/features/ext-quiz-center/ErrorRateTrendChart.tsx
 * --------------------------------------------------------
 * 「测验错误百分比」趋势曲线图（基于 react-native-svg）：
 *   - 横坐标：时间（按先后时间排列的各次测验）
 *   - 纵坐标：百分比（0% - 100%，采用方案 A 综合加权错误率）
 *   - 支持点击任意节点查看该次测验数据，并一键跳转至对应分析报告页
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import Svg, {
  Circle,
  Defs,
  Line,
  LinearGradient,
  Path,
  Stop,
  Text as SvgText,
} from 'react-native-svg';

import { LineIcon } from '@core/components/LineIcon';
import { useAppTheme } from '@core/state/appStore';
import { radius } from '@core/theme/theme';
import { hapticSelection } from '@core/ui';
import {
  formatQuizSessionTitle,
  formatQuizShortDate,
  type QuizSessionRecord,
} from './quizAnalytics';

export interface ErrorRateTrendChartProps {
  records: readonly QuizSessionRecord[];
  onOpenReport?: (recordId: string) => void;
}

const CHART_HEIGHT = 178;
const PAD_LEFT = 36;
const PAD_RIGHT = 16;
const PAD_TOP = 16;
const PAD_BOTTOM = 26;
const MAX_POINTS = 24;

interface PlotPoint {
  x: number;
  y: number;
  record: QuizSessionRecord;
}

/** 单调平滑三次贝塞尔路径（控制点严格钳制在相邻两点 Y 之间，绝不越界到 <0% 或 >100%） */
function buildSmoothPath(points: readonly PlotPoint[]): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const midX = (p0.x + p1.x) / 2;
    d += ` C ${midX.toFixed(1)} ${p0.y.toFixed(1)}, ${midX.toFixed(1)} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

export function ErrorRateTrendChart({ records, onOpenReport }: ErrorRateTrendChartProps) {
  const theme = useAppTheme();
  const [chartWidth, setChartWidth] = useState(312);

  // 按时间正序取最近 MAX_POINTS 场测验（横轴从左到右严格按时间推进）
  const series = useMemo(() => {
    const chrono = records
      .slice()
      .sort((a, b) => a.finishedAt - b.finishedAt || a.startedAt - b.startedAt);
    return chrono.length > MAX_POINTS ? chrono.slice(chrono.length - MAX_POINTS) : chrono;
  }, [records]);

  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    if (series.length === 0) {
      setSelectedId(null);
      return;
    }
    setSelectedId((prev) =>
      prev && series.some((r) => r.id === prev) ? prev : series[series.length - 1].id
    );
  }, [series]);

  const plotW = Math.max(120, chartWidth - PAD_LEFT - PAD_RIGHT);
  const plotH = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;

  const points = useMemo<PlotPoint[]>(() => {
    if (series.length === 0) return [];
    const count = series.length;
    return series.map((record, idx) => {
      const ratioX = count === 1 ? 0.5 : idx / (count - 1);
      const pct = Math.max(0, Math.min(100, record.metrics.weightedErrorPct));
      const x = PAD_LEFT + ratioX * plotW;
      const y = PAD_TOP + ((100 - pct) / 100) * plotH;
      return { x, y, record };
    });
  }, [plotH, plotW, series]);

  const linePath = useMemo(() => buildSmoothPath(points), [points]);
  const areaPath = useMemo(() => {
    if (points.length === 0) return '';
    const baseY = PAD_TOP + plotH;
    if (points.length === 1) {
      const p = points[0];
      return `M ${(p.x - 16).toFixed(1)} ${baseY} L ${p.x.toFixed(1)} ${p.y.toFixed(1)} L ${(p.x + 16).toFixed(1)} ${baseY} Z`;
    }
    const first = points[0];
    const last = points[points.length - 1];
    return `${linePath} L ${last.x.toFixed(1)} ${baseY.toFixed(1)} L ${first.x.toFixed(1)} ${baseY.toFixed(1)} Z`;
  }, [linePath, plotH, points]);

  const xTicks = useMemo(() => {
    if (points.length === 0) return [] as PlotPoint[];
    if (points.length <= 5) return points;
    const indices = new Set<number>([0, points.length - 1]);
    const step = (points.length - 1) / 4;
    for (let k = 1; k <= 3; k += 1) {
      indices.add(Math.round(step * k));
    }
    return Array.from(indices)
      .sort((a, b) => a - b)
      .map((i) => points[i]);
  }, [points]);

  const selectedPoint = useMemo(
    () => points.find((p) => p.record.id === selectedId) ?? points[points.length - 1] ?? null,
    [points, selectedId]
  );

  const avgPct = useMemo(() => {
    if (series.length === 0) return null;
    const sum = series.reduce((acc, r) => acc + r.metrics.weightedErrorPct, 0);
    return Math.round((sum / series.length) * 10) / 10;
  }, [series]);

  const handleLayout = (e: LayoutChangeEvent) => {
    const w = Math.floor(e.nativeEvent.layout.width);
    if (w > 160 && Math.abs(w - chartWidth) > 2) {
      setChartWidth(w);
    }
  };

  const yLevels = [0, 25, 50, 75, 100];
  const gridColor = theme.mode === 'dark' ? 'rgba(255,255,255,0.09)' : 'rgba(15,23,42,0.08)';
  const labelColor = theme.textTertiary;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.card,
          borderColor: theme.cardBorder,
        },
      ]}
    >
      <View style={styles.header}>
        <View>
          <Text style={[styles.title, { color: theme.textPrimary }]}>测验错误百分比</Text>
          <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
            方案 A 多轮加权综合错误率 · 横轴时间 / 纵轴百分比
          </Text>
        </View>
        {avgPct !== null ? (
          <View style={[styles.avgPill, { backgroundColor: theme.sunken }]}>
            <Text style={[styles.avgPillText, { color: theme.accent }]}>均值 {avgPct}%</Text>
          </View>
        ) : null}
      </View>

      {series.length === 0 ? (
        <View style={[styles.emptyBox, { backgroundColor: theme.sunken }]}>
          <LineIcon name="clock" size={20} color={theme.textTertiary} />
          <Text style={[styles.emptyTitle, { color: theme.textSecondary }]}>
            完成首次测验后自动绘制错误率趋势曲线
          </Text>
          <Text style={[styles.emptyDesc, { color: theme.textTertiary }]}>
            每次拼写、选择测验与综合诊断考结果均会自动采集并同步
          </Text>
        </View>
      ) : (
        <>
          <View style={styles.svgWrap} onLayout={handleLayout}>
            <Svg width={chartWidth} height={CHART_HEIGHT}>
              <Defs>
                <LinearGradient id="parroErrAreaGrad" x1="0" y1="0" x2="0" y2="1">
                  <Stop offset="0%" stopColor={theme.accent} stopOpacity={theme.mode === 'dark' ? 0.34 : 0.24} />
                  <Stop offset="100%" stopColor={theme.accent} stopOpacity={0.01} />
                </LinearGradient>
              </Defs>

              {/* Y 轴网格线与百分比刻度 */}
              {yLevels.map((lvl) => {
                const y = PAD_TOP + ((100 - lvl) / 100) * plotH;
                return (
                  <React.Fragment key={lvl}>
                    <Line
                      x1={PAD_LEFT}
                      y1={y}
                      x2={chartWidth - PAD_RIGHT}
                      y2={y}
                      stroke={gridColor}
                      strokeWidth={1}
                      strokeDasharray={lvl === 0 ? undefined : '3,3'}
                    />
                    <SvgText
                      x={PAD_LEFT - 6}
                      y={y + 3.5}
                      fontSize={9.5}
                      fill={labelColor}
                      textAnchor="end"
                    >
                      {lvl}%
                    </SvgText>
                  </React.Fragment>
                );
              })}

              {/* 面积渐变 + 平滑曲线 */}
              {areaPath ? <Path d={areaPath} fill="url(#parroErrAreaGrad)" /> : null}
              {linePath ? (
                <Path
                  d={linePath}
                  fill="none"
                  stroke={theme.accent}
                  strokeWidth={2.4}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              ) : null}

              {/* 选中节点垂直参考线 */}
              {selectedPoint ? (
                <Line
                  x1={selectedPoint.x}
                  y1={PAD_TOP}
                  x2={selectedPoint.x}
                  y2={PAD_TOP + plotH}
                  stroke={theme.accent}
                  strokeOpacity={0.35}
                  strokeWidth={1}
                  strokeDasharray="3,3"
                />
              ) : null}

              {/* 数据节点（综合诊断考使用双环醒目标记） */}
              {points.map((pt) => {
                const isSelected = selectedPoint?.record.id === pt.record.id;
                const isDiag = pt.record.quizKind === 'diagnostic';
                const nodeColor = isDiag ? theme.swipeStar : theme.accent;
                return (
                  <React.Fragment key={pt.record.id}>
                    {isSelected || isDiag ? (
                      <Circle
                        cx={pt.x}
                        cy={pt.y}
                        r={isSelected ? 7.5 : 6}
                        fill={nodeColor}
                        fillOpacity={isSelected ? 0.22 : 0.16}
                      />
                    ) : null}
                    <Circle
                      cx={pt.x}
                      cy={pt.y}
                      r={isSelected ? 4.5 : 3.4}
                      fill={theme.card}
                      stroke={nodeColor}
                      strokeWidth={2.2}
                    />
                  </React.Fragment>
                );
              })}

              {/* X 轴时间刻度 */}
              {xTicks.map((pt) => (
                <SvgText
                  key={`tick_${pt.record.id}`}
                  x={pt.x}
                  y={CHART_HEIGHT - 7}
                  fontSize={9.5}
                  fill={labelColor}
                  textAnchor="middle"
                >
                  {formatQuizShortDate(pt.record.dateKey)}
                </SvgText>
              ))}
            </Svg>

            {/* 透明热区覆盖在每个节点上方，支持手机端与 Web 端轻松点选 */}
            <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
              {points.map((pt) => (
                <Pressable
                  key={`hit_${pt.record.id}`}
                  accessibilityLabel={`查看${formatQuizSessionTitle(pt.record)}错误率`}
                  onPress={() => {
                    hapticSelection();
                    setSelectedId(pt.record.id);
                  }}
                  style={{
                    position: 'absolute',
                    left: pt.x - 18,
                    top: Math.max(0, pt.y - 22),
                    width: 36,
                    height: 44,
                  }}
                />
              ))}
            </View>
          </View>

          {selectedPoint ? (
            <Pressable
              onPress={() => {
                hapticSelection();
                onOpenReport?.(selectedPoint.record.id);
              }}
              style={({ pressed }) => [
                styles.selectedBar,
                {
                  backgroundColor: theme.sunken,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Text
                    style={{ color: theme.textPrimary, fontSize: 12.5, fontWeight: '700' }}
                    numberOfLines={1}
                  >
                    {formatQuizSessionTitle(selectedPoint.record)}
                  </Text>
                  {selectedPoint.record.quizKind === 'diagnostic' ? (
                    <View
                      style={[
                        styles.diagTag,
                        { backgroundColor: theme.semantic.lemon.bg },
                      ]}
                    >
                      <Text style={{ color: theme.semantic.lemon.fg, fontSize: 10, fontWeight: '700' }}>
                        综合诊断考
                      </Text>
                    </View>
                  ) : null}
                </View>
                <Text style={{ color: theme.textSecondary, fontSize: 11.5 }} numberOfLines={1}>
                  {selectedPoint.record.sourceLabel} · 综合错误率{' '}
                  <Text style={{ color: theme.accent, fontWeight: '700' }}>
                    {selectedPoint.record.metrics.weightedErrorPct}%
                  </Text>{' '}
                  （首轮 {selectedPoint.record.metrics.firstRoundWrong}/{selectedPoint.record.metrics.totalWords}）
                </Text>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
                <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '700' }}>报告</Text>
                <LineIcon name="chevron-right" size={14} color={theme.accent} />
              </View>
            </Pressable>
          ) : null}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 10,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
  },
  title: {
    fontSize: 15,
    fontWeight: '800',
  },
  subtitle: {
    fontSize: 11.5,
    marginTop: 2,
  },
  avgPill: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
  },
  avgPillText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  emptyBox: {
    borderRadius: radius.md,
    paddingVertical: 24,
    paddingHorizontal: 16,
    alignItems: 'center',
    gap: 6,
  },
  emptyTitle: {
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
  emptyDesc: {
    fontSize: 11.5,
    textAlign: 'center',
    lineHeight: 17,
  },
  svgWrap: {
    width: '100%',
    height: CHART_HEIGHT,
    position: 'relative',
  },
  selectedBar: {
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 9,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  diagTag: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: radius.pill,
  },
});
