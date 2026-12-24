import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import Animated, { Extrapolation, interpolate, useAnimatedStyle, useSharedValue, withSpring, type SharedValue } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { buzz } from '@/lib/haptics';
import { Text } from './AppText';
import { Icon } from './ui';

type Guard = (fn: () => void) => () => void;

/** A press this soon after a drag is the end of the swipe, not a tap. */
const TAP_AFTER_DRAG_MS = 350;
/** Sideways travel before a swipe starts: a scroll with a slanted thumb stays a scroll. */
const START_X = 22;
/** Up/down travel that cancels the swipe and lets the list scroll. */
const FAIL_Y = 10;

const SPRING = { damping: 22, stiffness: 260, mass: 0.7 };

export type SwipeAction = { key: string; label: string; icon: string; color: string; onPress: () => void };

const ACTION_W = 70;
const GAP = 8;

type Row = { close: () => void };

/** Only one row stays open: opening another (or scrolling the list) closes it. */
let openRow: Row | null = null;

function markOpen(row: Row) {
  if (openRow && openRow !== row) openRow.close();
  openRow = row;
}

function markClosed(row: Row) {
  if (openRow === row) openRow = null;
}

/** Close whichever row is open. Put on the list's onScrollBeginDrag. */
export function closeOpenRow() {
  openRow?.close();
  openRow = null;
}

/**
 * Swipe a row left to show action buttons (Edit / Delete…).
 * Buttons never act on the swipe alone: the user still taps one.
 */
export function SwipeRow({
  actions,
  children,
  radius = 18,
  style,
  onOpen,
}: {
  actions: SwipeAction[];
  /** Wrap the row's onPress / onLongPress in guard(): no tap fires right after a swipe, and a tap on an open row just closes it. */
  children: (guard: Guard) => React.ReactNode;
  radius?: number;
  style?: StyleProp<ViewStyle>;
  onOpen?: () => void;
}) {
  const width = actions.length * (ACTION_W + GAP);
  const x = useSharedValue(0);
  const start = useSharedValue(0);
  const state = useRef({ open: false, movedAt: 0 });
  // The buttons are only built once the row is first dragged: a long list stays light.
  const [armed, setArmed] = useState(false);

  const [self] = useState<Row>(() => ({
    close: () => {
      x.set(withSpring(0, SPRING));
      state.current.open = false;
    },
  }));

  const closeSelf = () => {
    self.close();
    markClosed(self);
  };

  // The gesture is built once; this ref lets it call the latest props.
  const cb = useRef({ onDragStart: () => {}, onSettled: (_open: boolean) => {} });
  useLayoutEffect(() => {
    cb.current.onDragStart = () => {
      state.current.movedAt = Date.now();
      setArmed(true);
    };
    cb.current.onSettled = (open: boolean) => {
      state.current.movedAt = Date.now();
      if (open === state.current.open) return;
      state.current.open = open;
      if (open) {
        markOpen(self);
        buzz.select();
        onOpen?.();
      } else {
        markClosed(self);
      }
    };
  });
  const [jsDragStart] = useState(() => () => cb.current.onDragStart());
  const [jsSettled] = useState(() => (open: boolean) => cb.current.onSettled(open));

  const pan = usePanGesture(
    useMemo(
      () => ({
        activeOffsetX: [-START_X, START_X] as [number, number],
        failOffsetY: [-FAIL_Y, FAIL_Y] as [number, number],
        onActivate: () => {
          'worklet';
          start.set(x.get());
          scheduleOnRN(jsDragStart);
        },
        onUpdate: (e: { translationX: number }) => {
          'worklet';
          const next = start.get() + e.translationX;
          // rubber-band past fully open, and no dragging to the right of closed
          x.set(next > 0 ? 0 : next < -width ? -width + (next + width) * 0.25 : next);
        },
        onDeactivate: (e: { velocityX: number }) => {
          'worklet';
          const open = x.get() + e.velocityX * 0.05 < -width / 2;
          x.set(withSpring(open ? -width : 0, { ...SPRING, velocity: e.velocityX }));
          scheduleOnRN(jsSettled, open);
        },
      }),
      [width, x, start, jsDragStart, jsSettled],
    ),
  );

  const guard: Guard = (fn) => () => {
    if (Date.now() - state.current.movedAt < TAP_AFTER_DRAG_MS) return;
    if (state.current.open) {
      closeSelf();
      return;
    }
    fn();
  };

  const rowStyle = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }] }));

  return (
    <View style={style}>
      {armed ? <Actions x={x} width={width} actions={actions} radius={radius} close={closeSelf} /> : null}
      <GestureDetector gesture={pan} touchAction="pan-y">
        <Animated.View style={rowStyle}>{children(guard)}</Animated.View>
      </GestureDetector>
    </View>
  );
}

function Actions({ x, width, actions, radius, close }: { x: SharedValue<number>; width: number; actions: SwipeAction[]; radius: number; close: () => void }) {
  const anim = useAnimatedStyle(() => {
    const p = -x.get() / width;
    return {
      opacity: interpolate(p, [0, 0.5, 1], [0, 0.7, 1], Extrapolation.CLAMP),
      transform: [{ scale: interpolate(p, [0, 1], [0.6, 1], Extrapolation.CLAMP) }],
    };
  });
  return (
    <Animated.View style={[StyleSheet.absoluteFill, { left: undefined, width, flexDirection: 'row', gap: GAP, paddingLeft: GAP }, anim]}>
      {actions.map((a) => (
        <Pressable
          key={a.key}
          accessibilityRole="button"
          accessibilityLabel={a.label}
          onPress={() => {
            close();
            a.onPress();
          }}
          style={({ pressed }) => ({
            width: ACTION_W,
            borderRadius: radius,
            backgroundColor: a.color,
            alignItems: 'center',
            justifyContent: 'center',
            gap: 4,
            opacity: pressed ? 0.75 : 1,
          })}
        >
          <Icon name={a.icon} size={22} color="#fff" />
          <Text style={{ color: '#fff', fontSize: 12, fontWeight: '700' }}>{a.label}</Text>
        </Pressable>
      ))}
    </Animated.View>
  );
}
