import React, { useRef } from 'react';
import { Pressable, type StyleProp, type ViewStyle } from 'react-native';
import Swipeable, { type SwipeableMethods } from 'react-native-gesture-handler/ReanimatedSwipeable';
import Animated, { Extrapolation, interpolate, useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import * as Haptics from 'expo-haptics';
import { Text } from './AppText';
import { Icon } from './ui';

type Guard = (fn: () => void) => () => void;

/** A press this soon after a drag is the end of the swipe, not a tap. */
const TAP_AFTER_DRAG_MS = 350;

export type SwipeAction = { key: string; label: string; icon: string; color: string; onPress: () => void };

const ACTION_W = 70;
const GAP = 8;

/** Only one row stays open: opening another closes this one. */
let openRow: SwipeableMethods | null = null;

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
  const ref = useRef<SwipeableMethods>(null);
  const state = useRef({ open: false, movedAt: 0 });
  const moved = () => {
    state.current.movedAt = Date.now();
  };
  const guard: Guard = (fn) => () => {
    if (Date.now() - state.current.movedAt < TAP_AFTER_DRAG_MS) return;
    if (state.current.open) {
      ref.current?.close();
      return;
    }
    fn();
  };
  return (
    <Swipeable
      ref={ref}
      friction={1.6}
      rightThreshold={36}
      overshootRight={false}
      // needs a clear sideways drag, so vertical scroll and pull-to-refresh are not hijacked
      dragOffsetFromRight={-12}
      containerStyle={style}
      onSwipeableOpenStartDrag={moved}
      onSwipeableCloseStartDrag={moved}
      onSwipeableWillClose={moved}
      onSwipeableWillOpen={() => {
        moved();
        state.current.open = true;
        if (openRow && openRow !== ref.current) openRow.close();
        openRow = ref.current;
        Haptics.selectionAsync().catch(() => {});
        onOpen?.();
      }}
      onSwipeableClose={() => {
        state.current.open = false;
        if (openRow === ref.current) openRow = null;
      }}
      renderRightActions={(progress, _translation, methods) => <Actions progress={progress} actions={actions} methods={methods} radius={radius} />}
    >
      {children(guard)}
    </Swipeable>
  );
}

function Actions({ progress, actions, methods, radius }: { progress: SharedValue<number>; actions: SwipeAction[]; methods: SwipeableMethods; radius: number }) {
  const anim = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0, 0.5, 1], [0, 0.7, 1], Extrapolation.CLAMP),
    transform: [{ scale: interpolate(progress.value, [0, 1], [0.6, 1], Extrapolation.CLAMP) }],
  }));
  return (
    <Animated.View style={[{ flexDirection: 'row', gap: GAP, paddingLeft: GAP, width: actions.length * (ACTION_W + GAP) }, anim]}>
      {actions.map((a) => (
        <Pressable
          key={a.key}
          accessibilityRole="button"
          accessibilityLabel={a.label}
          onPress={() => {
            methods.close();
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
