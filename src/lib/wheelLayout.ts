/**
 * Geometry of a pie / donut with labels outside: each label sits beside its slice (at the slice's height on that
 * side), pushed apart only as much as needed so labels never overlap, and is joined to its slice by a callout line:
 * out from the slice edge, an elbow, then level into the label. Pure: no React Native (Node tests use it).
 */

export type WheelInput = { label: string; value: number; color: string };

export type WheelArc<S extends WheelInput> = S & {
  start: number;
  end: number;
  mid: number;
  angle: number;
  left: boolean;
  /** big enough for an outside label (tiny slices are only in the legend, so lines never pile up) */
  labelled: boolean;
  /** label centre */
  y: number;
  /** callout: slice edge → just outside → elbow → label */
  line: [number, number][];
};

/** Least vertical room per label (name + %). */
export const LABEL_GAP = 34;

/** Slices below this share get no outside label (they stay in the legend list). */
export const MIN_LABEL_SHARE = 0.03;

export function wheelLayout<S extends WheelInput>(slices: S[], width: number, maxRadius = 100) {
  const total = slices.reduce((n, s) => n + s.value, 0) || 1;
  const cx = width / 2;
  const radius = Math.max(40, Math.min(maxRadius, Math.floor(width * 0.2)));
  const elbowX = radius + 20;
  // label column: from the elbow to the edge (minus a little padding)
  const side = Math.max(48, cx - elbowX - 6);
  let start = -Math.PI / 2;
  const arcs: WheelArc<S>[] = slices.map((s) => {
    const angle = (s.value / total) * 2 * Math.PI;
    const arc = { ...s, start, end: start + angle, mid: start + angle / 2, angle, left: false, labelled: slices.length <= 2 || s.value / total >= MIN_LABEL_SHARE, y: 0, line: [] as [number, number][] };
    arc.left = Math.cos(arc.mid) < 0;
    start += angle;
    return arc;
  });
  const sides = [arcs.filter((a) => a.labelled && a.left), arcs.filter((a) => a.labelled && !a.left)];
  const height = Math.max(radius * 2 + 56, ...sides.map((list) => list.length * LABEL_GAP + 16));
  const cy = height / 2;
  for (const list of sides) {
    // where each label would like to be: level with its slice, a bit outside the circle
    for (const a of list) a.y = cy + Math.sin(a.mid) * (radius + 14);
    list.sort((a, b) => a.y - b.y);
    // push down to keep the gap, then pull back up from the bottom edge, then keep inside the top
    for (let i = 1; i < list.length; i++) list[i].y = Math.max(list[i].y, list[i - 1].y + LABEL_GAP);
    const bottom = height - LABEL_GAP / 2;
    if (list.length && list[list.length - 1].y > bottom) {
      list[list.length - 1].y = bottom;
      for (let i = list.length - 2; i >= 0; i--) list[i].y = Math.min(list[i].y, list[i + 1].y - LABEL_GAP);
    }
    const top = LABEL_GAP / 2;
    for (let i = 0; i < list.length; i++) list[i].y = Math.max(list[i].y, i ? list[i - 1].y + LABEL_GAP : top);
  }
  for (const a of arcs) {
    if (!a.labelled) continue;
    const dir = a.left ? -1 : 1;
    const at = (r: number): [number, number] => [cx + Math.cos(a.mid) * r, cy + Math.sin(a.mid) * r];
    const out = at(radius + 8);
    a.line = [at(radius - 1), out, [cx + dir * elbowX, a.y], [a.left ? side - 2 : width - side + 2, a.y]];
    // a slice right at the side: the elbow is already past the circle edge, keep the line from bending back
    if (dir * (out[0] - cx) > elbowX) a.line[2] = [out[0], a.y];
  }
  return { cx, cy, radius, height, side, arcs };
}
