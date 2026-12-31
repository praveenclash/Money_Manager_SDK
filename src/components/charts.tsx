import React, { useState } from 'react';
import { Pressable, View } from 'react-native';
import { Text } from './AppText';
import { BarChart, LineChart, PieChart } from 'react-native-gifted-charts';
import { useTheme, withAlpha } from '@/theme';
import { pct } from '@/lib/format';
import { useMoney } from './finance';
import { Icon, T, useLayoutWidth } from './ui';

/** Shown instead of an axis chart when every value is 0 (avoids "₹1, ₹1, ₹0" axes). */
function NoChartData({ height, text = 'No spending in this period yet' }: { height: number; text?: string }) {
  const t = useTheme();
  return (
    <View style={{ height, alignItems: 'center', justifyContent: 'center', gap: 6, borderRadius: 16, backgroundColor: t.cardAlt }}>
      <Icon name="chart-bar" size={28} color={t.textFaint} />
      <T v="small">{text}</T>
    </View>
  );
}

/** y-axis label column used by every axis chart. */
const Y_LABEL = 44;

export type Slice = { label: string; value: number; color: string; icon?: string };

/** Donut with tap-to-focus slice and a legend with % share. */
export function DonutChart({ data, title = 'Total', maxLegend = 6, onSlicePress }: { data: Slice[]; title?: string; maxLegend?: number; onSlicePress?: (s: Slice) => void }) {
  const t = useTheme();
  const { fmt, compact } = useMoney();
  const [focus, setFocus] = useState<number | null>(null);
  const total = data.reduce((s, d) => s + d.value, 0);
  if (!total) return <T v="muted">No data for this period</T>;

  // Group the tail into "Others" so the donut stays readable.
  const top = data.slice(0, maxLegend);
  const rest = data.slice(maxLegend).reduce((s, d) => s + d.value, 0);
  const slices = rest > 0 ? [...top, { label: 'Others', value: rest, color: '#94A3B8', icon: 'dots-horizontal' }] : top;
  const focused = focus != null ? slices[focus] : null;

  return (
    <View style={{ alignItems: 'center', gap: 14 }}>
      <PieChart
        data={slices.map((s, i) => ({
          value: s.value,
          color: s.color,
          focused: i === focus,
          onPress: () => setFocus(i === focus ? null : i),
        }))}
        donut
        radius={96}
        innerRadius={64}
        innerCircleColor={t.card}
        strokeWidth={2}
        strokeColor={t.card}
        focusOnPress
        isAnimated
        centerLabelComponent={() => (
          <View style={{ alignItems: 'center', maxWidth: 110 }}>
            <Text style={{ color: t.textMuted, fontSize: 12 }} numberOfLines={1}>
              {focused ? focused.label : title}
            </Text>
            <Text style={{ color: t.text, fontSize: 18, fontWeight: '800' }} numberOfLines={1} adjustsFontSizeToFit>
              {compact(focused ? focused.value : total)}
            </Text>
            {focused ? <Text style={{ color: focused.color, fontSize: 12, fontWeight: '700' }}>{pct(focused.value, total).toFixed(1)}%</Text> : null}
          </View>
        )}
      />
      <View style={{ alignSelf: 'stretch', gap: 8 }}>
        {slices.map((s, i) => (
          <Pressable key={s.label + i} onPress={() => (onSlicePress ? onSlicePress(s) : setFocus(i))} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: s.color }} />
            <T v="label" style={{ flex: 1 }} numberOfLines={1}>
              {s.label}
            </T>
            <T v="small">{pct(s.value, total).toFixed(0)}%</T>
            <T v="label" style={{ minWidth: 80, textAlign: 'right' }}>
              {fmt(s.value)}
            </T>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

/** Gradient area lines: income vs expense trend. */
export function TrendChart({ points, height = 190, showIncome = true, labels = ['Expense', 'Income'], lineColor }: { points: { label: string; income: number; expense: number }[]; height?: number; showIncome?: boolean; labels?: readonly [string, string]; lineColor?: string }) {
  const t = useTheme();
  const primaryLine = lineColor ?? t.expense;
  const [width, onLayout] = useLayoutWidth();
  const { compact } = useMoney();
  if (!points.some((p) => p.expense > 0 || (showIncome && p.income > 0))) return <NoChartData height={height} text="No data for this period yet" />;
  const chartWidth = Math.max(0, width - Y_LABEL - 4);
  const spacing = points.length > 1 ? Math.max(6, (chartWidth - 16) / (points.length - 1)) : 40;
  const max = Math.max(1, ...points.map((p) => Math.max(showIncome ? p.income : 0, p.expense)));
  const lbl = { color: t.textFaint, fontSize: 10 };
  return (
    <View onLayout={onLayout} style={{ minHeight: height + 50 }}>
      {width > 0 ? (
      <LineChart
        areaChart
        isAnimated
        data={points.map((p, i) => ({ value: p.expense, label: spacing < 30 && i % 2 ? '' : p.label }))}
        data2={showIncome ? points.map((p) => ({ value: p.income })) : undefined}
        height={height}
        width={chartWidth}
        spacing={spacing}
        initialSpacing={8}
        endSpacing={8}
        maxValue={max * 1.15}
        noOfSections={4}
        color1={primaryLine}
        color2={t.income}
        thickness={3}
        startFillColor1={primaryLine}
        endFillColor1={primaryLine}
        startFillColor2={t.income}
        endFillColor2={t.income}
        startOpacity={0.35}
        endOpacity={0.02}
        dataPointsColor1={primaryLine}
        dataPointsColor2={t.income}
        dataPointsRadius={3.5}
        rulesColor={t.chartGrid}
        rulesType="dashed"
        xAxisColor={t.chartGrid}
        yAxisColor="transparent"
        yAxisThickness={0}
        yAxisTextStyle={lbl}
        xAxisLabelTextStyle={lbl}
        yAxisLabelWidth={44}
        formatYLabel={(v: string) => compact(Number(v)).replace(/\.0(?=[KLC])/, '')}
        pointerConfig={{
          pointerStripColor: t.textFaint,
          pointerStripWidth: 1,
          pointerColor: t.primary,
          radius: 5,
          pointerLabelWidth: 160,
          pointerLabelHeight: 70,
          activatePointersOnLongPress: true,
          autoAdjustPointerLabelPosition: true,
          pointerLabelComponent: (items: { value: number }[], _s: unknown, index: number) => (
            <View style={{ backgroundColor: t.card, borderRadius: 10, padding: 8, borderWidth: 1, borderColor: t.border, gap: 2 }}>
              <Text style={{ color: t.textMuted, fontSize: 11 }}>{points[index]?.label}</Text>
              <Text style={{ color: primaryLine, fontSize: 12, fontWeight: '700' }}>{labels[0]} {compact(points[index]?.expense ?? items[0]?.value ?? 0)}</Text>
              {showIncome ? <Text style={{ color: t.income, fontSize: 12, fontWeight: '700' }}>{labels[1]} {compact(points[index]?.income ?? items[1]?.value ?? 0)}</Text> : null}
            </View>
          ),
        }}
      />
      ) : null}
      <View style={{ flexDirection: 'row', gap: 16, justifyContent: 'center', marginTop: 8 }}>
        <Legend color={primaryLine} label={labels[0]} />
        {showIncome ? <Legend color={t.income} label={labels[1]} /> : null}
      </View>
    </View>
  );
}

export function Legend({ color, label }: { color: string; label: string }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
      <View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: color }} />
      <T v="small">{label}</T>
    </View>
  );
}

/** Simple gradient bars (daily spend, weekday spend). */
export function SpendBars({ data, color, height = 160, highlightMax = true }: { data: { label: string; value: number }[]; color?: string; height?: number; highlightMax?: boolean }) {
  const t = useTheme();
  const [width, onLayout] = useLayoutWidth();
  const { compact } = useMoney();
  const c = color ?? t.primary;
  const max = Math.max(1, ...data.map((d) => d.value));
  if (!data.some((d) => d.value > 0)) return <NoChartData height={height} />;
  const avail = Math.max(0, width - Y_LABEL - 12);
  const slot = avail / Math.max(1, data.length);
  const barWidth = Math.max(4, Math.min(26, slot * 0.6));
  const spacing = Math.max(2, slot - barWidth);
  const lbl = { color: t.textFaint, fontSize: 10 };
  return (
    <View onLayout={onLayout} style={{ minHeight: height + 30 }}>
      {width > 0 ? (
    <BarChart
      width={avail}
      data={data.map((d) => ({
        value: d.value,
        label: d.label,
        frontColor: highlightMax && d.value === max && d.value > 0 ? t.expense : c,
        gradientColor: withAlpha(highlightMax && d.value === max ? t.expense : c, 0.35),
      }))}
      showGradient
      height={height}
      barWidth={barWidth}
      spacing={spacing}
      initialSpacing={6}
      roundedTop
      isAnimated
      maxValue={max * 1.15}
      noOfSections={3}
      rulesColor={t.chartGrid}
      rulesType="dashed"
      xAxisColor={t.chartGrid}
      yAxisThickness={0}
      yAxisTextStyle={lbl}
      xAxisLabelTextStyle={lbl}
      yAxisLabelWidth={44}
      labelWidth={barWidth + spacing}
      formatYLabel={(v: string) => compact(Number(v))}
      disableScroll={data.length <= 12}
    />
      ) : null}
    </View>
  );
}

/** Grouped bars: income vs expense per month. */
export function IncomeExpenseBars({ points, height = 170 }: { points: { label: string; income: number; expense: number }[]; height?: number }) {
  const t = useTheme();
  const [width, onLayout] = useLayoutWidth();
  const { compact } = useMoney();
  if (!points.some((p) => p.income > 0 || p.expense > 0)) return <NoChartData height={height} text="No income or expense yet" />;
  const avail = Math.max(0, width - Y_LABEL - 12);
  const group = avail / Math.max(1, points.length);
  const barWidth = Math.max(3, Math.min(18, group * 0.32));
  const gap = Math.min(3, group * 0.12);
  const max = Math.max(1, ...points.flatMap((p) => [p.income, p.expense]));
  const data = points.flatMap((p, i) => [
    { value: p.income, label: group < 30 && i % 2 ? '' : p.label, spacing: gap, frontColor: t.income, gradientColor: withAlpha(t.income, 0.4), labelWidth: Math.max(30, barWidth * 2 + 6) },
    { value: p.expense, frontColor: t.expense, gradientColor: withAlpha(t.expense, 0.4), spacing: Math.max(2, group - barWidth * 2 - gap) },
  ]);
  const lbl = { color: t.textFaint, fontSize: 10 };
  return (
    <View onLayout={onLayout} style={{ minHeight: height + 50 }}>
      {width > 0 ? (
      <BarChart
        width={avail}
        data={data}
        showGradient
        height={height}
        barWidth={barWidth}
        initialSpacing={6}
        roundedTop
        isAnimated
        maxValue={max * 1.15}
        noOfSections={3}
        rulesColor={t.chartGrid}
        rulesType="dashed"
        xAxisColor={t.chartGrid}
        yAxisThickness={0}
        yAxisTextStyle={lbl}
        xAxisLabelTextStyle={lbl}
        yAxisLabelWidth={44}
        formatYLabel={(v: string) => compact(Number(v))}
      />
      ) : null}
      <View style={{ flexDirection: 'row', gap: 16, justifyContent: 'center', marginTop: 8 }}>
        <Legend color={t.income} label="Income" />
        <Legend color={t.expense} label="Expense" />
      </View>
    </View>
  );
}

/** Horizontal ranked bars, e.g. top merchants or category comparison. */
export function RankBars({ items }: { items: { label: string; value: number; color?: string; sub?: string; icon?: string }[] }) {
  const t = useTheme();
  const { fmt } = useMoney();
  const max = Math.max(1, ...items.map((i) => i.value));
  return (
    <View style={{ gap: 12 }}>
      {items.map((i, idx) => (
        <View key={i.label + idx} style={{ gap: 5 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            {i.icon ? <Icon name={i.icon} size={16} color={i.color ?? t.primary} /> : null}
            <T v="label" style={{ flex: 1 }} numberOfLines={1}>
              {i.label}
            </T>
            {i.sub ? <T v="tiny">{i.sub}</T> : null}
            <T v="label">{fmt(i.value)}</T>
          </View>
          <View style={{ height: 8, borderRadius: 4, backgroundColor: t.cardAlt, overflow: 'hidden' }}>
            <View style={{ width: `${(i.value / max) * 100}%`, height: '100%', borderRadius: 4, backgroundColor: i.color ?? t.primary }} />
          </View>
        </View>
      ))}
    </View>
  );
}

/** Month calendar heatmap: darker = more spent that day. */
export function SpendHeatmap({ days, startMs }: { days: Map<string, number>; startMs: number }) {
  const t = useTheme();
  const { compact } = useMoney();
  const start = new Date(startMs);
  const year = start.getFullYear();
  const month = start.getMonth();
  const firstWeekday = new Date(year, month, 1).getDay();
  const count = new Date(year, month + 1, 0).getDate();
  const max = Math.max(1, ...Array.from(days.values()));
  const cells: (number | null)[] = [...Array(firstWeekday).fill(null), ...Array.from({ length: count }, (_, i) => i + 1)];
  const key = (d: number) => `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: 'row' }}>
        {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, i) => (
          <Text key={i} style={{ flex: 1, textAlign: 'center', color: t.textFaint, fontSize: 11 }}>
            {d}
          </Text>
        ))}
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
        {cells.map((d, i) => {
          const v = d ? (days.get(key(d)) ?? 0) : 0;
          const a = v > 0 ? 0.15 + 0.85 * (v / max) : 0;
          return (
            <View key={i} style={{ width: `${100 / 7}%`, aspectRatio: 1, padding: 2 }}>
              {d ? (
                <View style={{ flex: 1, borderRadius: 8, backgroundColor: v > 0 ? withAlpha(t.expense, a) : t.cardAlt, alignItems: 'center', justifyContent: 'center' }}>
                  <Text style={{ fontSize: 11, fontWeight: '600', color: a > 0.55 ? '#fff' : t.textMuted }}>{d}</Text>
                  {v > 0 ? <Text style={{ fontSize: 8, color: a > 0.55 ? '#fff' : t.textMuted }}>{compact(v).replace(/^\D+/, '')}</Text> : null}
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
    </View>
  );
}
