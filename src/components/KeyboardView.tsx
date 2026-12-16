import { forwardRef, useEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  View,
  type KeyboardEvent,
  type ScrollViewProps,
  type ViewStyle,
} from 'react-native';

type NativeBox = ComponentRef<typeof View>;
type NativeScroll = ComponentRef<typeof ScrollView>;

/**
 * Measures how many pixels of `containerRef` sit behind the software keyboard (works on both
 * Android edge-to-edge and legacy resize without double-padding when the OS already resizes).
 */
export function useKeyboardOverlap(containerRef: { current: NativeBox | null }): number {
  const [overlap, setOverlap] = useState(0);

  useEffect(() => {
    const onShow = (e: KeyboardEvent) => {
      const kbTop = e.endCoordinates?.screenY;
      const kbHeight = e.endCoordinates?.height ?? 0;
      const node = containerRef.current as
        | (NativeBox & { measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void })
        | null;
      if (!node || typeof node.measureInWindow !== 'function') {
        if (Platform.OS === 'android' && kbHeight > 0) setOverlap(Math.round(kbHeight));
        return;
      }
      node.measureInWindow((_x, y, _w, h) => {
        if (kbTop && h > 0) {
          const bottom = y + h;
          const hidden = Math.max(0, Math.round(bottom - kbTop));
          setOverlap(hidden);
        } else {
          setOverlap(Platform.OS === 'android' ? Math.round(kbHeight) : 0);
        }
      });
    };
    const onHide = () => setOverlap(0);
    const s1 = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow', onShow);
    const s2 = Keyboard.addListener(Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide', onHide);
    return () => {
      s1.remove();
      s2.remove();
    };
  }, [containerRef]);

  return overlap;
}

/** Wraps a form screen so inputs stay visible above the software keyboard on Android & iOS. */
export function KeyboardView({
  children,
  style,
}: {
  children: ReactNode;
  style?: ViewStyle | ViewStyle[];
}) {
  const boxRef = useRef<NativeBox | null>(null);
  const overlap = useKeyboardOverlap(boxRef);

  return (
    <View ref={boxRef} style={[{ flex: 1 }, style, Platform.OS === 'android' && overlap > 0 ? { paddingBottom: overlap } : null]}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 64 : 0}
      >
        {children}
      </KeyboardAvoidingView>
    </View>
  );
}

/** Drop-in ScrollView replacement that clears the software keyboard cleanly across all platforms. */
export const KeyboardScrollView = forwardRef<NativeScroll, ScrollViewProps>(function KeyboardScrollView(
  { children, contentContainerStyle, style, ...rest },
  ref,
) {
  const boxRef = useRef<NativeBox | null>(null);
  const overlap = useKeyboardOverlap(boxRef);

  return (
    <View ref={boxRef} style={{ flex: 1 }}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 64 : 0}
      >
        <ScrollView
          ref={ref}
          style={style}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
          contentContainerStyle={[
            contentContainerStyle,
            Platform.OS === 'android' && overlap > 0 ? { paddingBottom: overlap + 48 } : null,
          ]}
          {...rest}
        >
          {children}
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
});
