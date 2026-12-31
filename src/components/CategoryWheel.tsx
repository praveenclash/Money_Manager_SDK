import React from 'react';
import { Pressable, View } from 'react-native';
import Svg, { Circle, Path, Polyline } from 'react-native-svg';
import { useTheme } from '@/theme';
import { T, useLayoutWidth } from './ui';
import { useMoney } from './finance';
import { pct } from '@/lib/format';
import { wheelLayout } from '@/lib/wheelLayout';
import type { CategoryTotal } from '@/db/repo';

export const wheelColors = ['#FF7167', '#FF9D50', '#FFD054', '#C5E562', '#64DCA9', '#61D4F5', '#ACA4F7', '#ED9ACE'];
export function share(value: number, total: number) {
  const n = pct(value, total);
  return n > 0 && n < 0.1 ? '<0.1%' : `${Number(n.toFixed(1))}%`;
}

type Slice = { label: string; value: number; color: string; item?: CategoryTotal };

/** The top `max` categories, the rest as one "More" slice. */
function slicesOf(categories: CategoryTotal[], max: number, categoryColors: boolean): Slice[] {
  const top = categories.slice(0, max).map((c, i) => ({
    label: c.name,
    value: c.total,
    color: categoryColors && c.color ? c.color : wheelColors[i % wheelColors.length],
    item: c,
  }));
  const rest = categories.slice(max).reduce((sum, c) => sum + c.total, 0);
  return rest > 0 ? [...top, { label: 'More', color: '#9AA8BA', value: rest }] : top;
}

/**
 * Pie / donut with each label outside, beside its slice, joined by a callout line (slice → out → elbow → label).
 * Slices under 3% have no outside label (no pile of crossing lines); `legend` lists every slice with its amount.
 */
export function CategoryWheel({
  categories,
  total,
  donut,
  onPick,
  categoryColors = false,
  max = 7,
  title = 'Total',
  legend = false,
}: {
  categories: CategoryTotal[];
  total: number;
  donut: boolean;
  onPick: (item?: CategoryTotal) => void;
  /** use each category's own colour (Home), else the wheel palette (Reports) */
  categoryColors?: boolean;
  max?: number;
  title?: string;
  legend?: boolean;
}) {
  const t = useTheme();
  const { compact, fmt } = useMoney();
  const [width, onLayout] = useLayoutWidth();
  const slices = slicesOf(categories, max, categoryColors);
  const { cx, cy, radius, side, height, arcs } = wheelLayout(slices, Math.max(width, 1));
  const point = (a: number, r = radius) => `${cx + Math.cos(a) * r},${cy + Math.sin(a) * r}`;
  return (
    <View style={{ alignSelf: 'stretch', gap: 10 }}>
      <View onLayout={onLayout} style={{ height, alignSelf: 'stretch' }}>
        {width > 0 && (
          <>
            <Svg width={width} height={height}>
              {arcs.map((a, i) =>
                arcs.length === 1 ? (
                  <Circle key={i} cx={cx} cy={cy} r={radius} fill={a.color} onPress={() => onPick(a.item)} />
                ) : (
                  <Path
                    key={i}
                    d={`M${cx},${cy} L${point(a.start)} A${radius},${radius} 0 ${a.angle > Math.PI ? 1 : 0} 1 ${point(a.end)} Z`}
                    stroke={t.card}
                    strokeWidth={1.2}
                    fill={a.color}
                    onPress={() => onPick(a.item)}
                  />
                ),
              )}
              {arcs.map((a, i) => (a.labelled ? <Polyline key={i} stroke={a.color} strokeWidth={1.5} fill="none" points={a.line.map((p) => p.join(',')).join(' ')} /> : null))}
              {donut && <Circle cx={cx} cy={cy} r={radius * 0.62} fill={t.card} />}
            </Svg>
            {donut && (
              <View pointerEvents="none" style={{ position: 'absolute', left: cx - radius * 0.55, top: cy - 22, width: radius * 1.1, height: 44, alignItems: 'center', justifyContent: 'center' }}>
                <T v="tiny" numberOfLines={1}>
                  {title}
                </T>
                <T v="h2" fit>
                  {compact(total)}
                </T>
              </View>
            )}
            {arcs.map((a, i) =>
              a.labelled ? (
                <Pressable
                  key={i}
                  accessibilityRole="button"
                  accessibilityLabel={`${a.label}, ${share(a.value, total)}`}
                  onPress={() => onPick(a.item)}
                  style={{ position: 'absolute', left: a.left ? 0 : width - side, width: side, top: a.y - 17, height: 34, justifyContent: 'center', alignItems: a.left ? 'flex-end' : 'flex-start' }}
                >
                  <T v="tiny" numberOfLines={1} color={t.text} style={{ fontWeight: '700', maxWidth: '100%' }}>
                    {a.label}
                  </T>
                  <T v="tiny" numberOfLines={1}>
                    {share(a.value, total)}
                  </T>
                </Pressable>
              ) : null,
            )}
          </>
        )}
      </View>
      {legend
        ? slices.map((s, i) => (
            <Pressable key={s.label + i} onPress={() => onPick(s.item)} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }} accessibilityLabel={`${s.label} ${share(s.value, total)}`}>
              <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: s.color }} />
              <T v="label" style={{ flex: 1 }} numberOfLines={1}>
                {s.label}
              </T>
              <T v="small">{share(s.value, total)}</T>
              <T v="label" style={{ minWidth: 80, textAlign: 'right' }}>
                {fmt(s.value)}
              </T>
            </Pressable>
          ))
        : null}
    </View>
  );
}
