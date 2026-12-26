import React from 'react';
import { PixelRatio, StyleSheet, View } from 'react-native';
import Animated, {
  useAnimatedProps,
  useAnimatedStyle,
  useDerivedValue,
  type DerivedValue,
  type SharedValue,
} from 'react-native-reanimated';
import Svg, { Path } from 'react-native-svg';

import { FLASHCARD_PERSPECTIVE } from './flashcardPhysics';
import { computeGroundShadow, groundShadowPath, SHADOW_RAYS } from './flashcardShadow';

const AnimatedPath = Animated.createAnimatedComponent(Path);

function ShadowRay({ shadow, dx, dy, color }: {
  shadow: DerivedValue<ReturnType<typeof computeGroundShadow>>;
  dx: number;
  dy: number;
  color: string;
}) {
  const animatedProps = useAnimatedProps(() => ({
    d: groundShadowPath(shadow.value, dx, dy),
  }));
  return <AnimatedPath animatedProps={animatedProps} fill={color} fillOpacity={0.045} />;
}

interface GroundShadowProps {
  width: number;
  height: number;
  dark: boolean;
  angle: SharedValue<number>;
  tiltX: SharedValue<number>;
  rollZ: SharedValue<number>;
  exitRotZ: SharedValue<number>;
  hoverScale: SharedValue<number>;
}

export function FlashcardGroundShadow({
  width, height, dark, angle, tiltX, rollZ, exitRotZ, hoverScale,
}: GroundShadowProps) {
  const shadow = useDerivedValue(() =>
    computeGroundShadow(
      width, height, angle.value, tiltX.value, rollZ.value + exitRotZ.value,
      hoverScale.value, FLASHCARD_PERSPECTIVE
    )
  );
  const shade = useAnimatedStyle(() => ({
    opacity: (dark ? 0.96 : 0.41) * shadow.value.density,
  }));

  // Android SVG 每次重绘都会分配位图。按约 4dp/像素绘制半影，再由 GPU 放大平滑采样。
  const span = Math.ceil(Math.hypot(width, height) * 1.42 + 48);
  const size = Math.ceil(span / (4 * PixelRatio.get()));
  return (
    <View pointerEvents="none" style={styles.board}>
      <Animated.View style={[{ width: size, height: size, transform: [{ scale: span / size }] }, shade]}>
        <Svg width={size} height={size} viewBox={`${-span / 2} ${-span / 2} ${span} ${span}`}>
          {SHADOW_RAYS.map(({ x, y }, i) => (
            <ShadowRay
              key={i}
              shadow={shadow}
              dx={x}
              dy={y}
              color={dark ? '#000000' : '#132B49'}
            />
          ))}
        </Svg>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  board: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
