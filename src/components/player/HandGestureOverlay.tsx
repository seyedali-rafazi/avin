import React from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';
import Animated, { FadeIn, FadeOut, ZoomIn } from 'react-native-reanimated';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Hand,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
} from 'lucide-react-native';
import { BottomSheet } from '@/components/ui/BottomSheet';
import {
  HAND_GESTURE_GUIDE_ITEMS,
  type HandGestureType,
} from '@/services/gestures/handGestureService';
import { useHandGestureStore } from '@/stores/handGestureStore';
import { Colors, Fonts, Radii, Spacing } from '@/theme';

function renderFeedbackIcon(type: HandGestureType) {
  switch (type) {
    case 'next':
      return <SkipForward size={18} color={Colors.textPrimary} />;
    case 'previous':
      return <SkipBack size={18} color={Colors.textPrimary} />;
    case 'volume_up':
      return <Volume2 size={18} color={Colors.textPrimary} />;
    case 'volume_down':
      return <Volume1 size={18} color={Colors.textPrimary} />;
    case 'toggle_play':
      return <Hand size={18} color={Colors.textPrimary} />;
  }
}

function renderGuideIcon(type: HandGestureType) {
  switch (type) {
    case 'next':
      return <ArrowRight size={18} color={Colors.accentSecondary} />;
    case 'previous':
      return <ArrowLeft size={18} color={Colors.accentSecondary} />;
    case 'volume_up':
      return <ArrowUp size={18} color={Colors.accentSecondary} />;
    case 'volume_down':
      return <ArrowDown size={18} color={Colors.accentSecondary} />;
    case 'toggle_play':
      return <Hand size={18} color={Colors.accentSecondary} />;
  }
}

/**
 * Floating feedback pill displayed briefly over the player stage when a hand
 * gesture is recognized.
 */
export function HandGestureFeedback() {
  const lastGesture = useHandGestureStore((s) => s.lastGesture);

  if (!lastGesture) return null;

  return (
    <Animated.View
      key={lastGesture.timestamp}
      entering={ZoomIn.duration(160)}
      exiting={FadeOut.duration(180)}
      pointerEvents="none"
      style={styles.feedbackWrap}
    >
      <View style={styles.feedbackPill}>
        {renderFeedbackIcon(lastGesture.type)}
        <Text style={styles.feedbackText}>{lastGesture.label}</Text>
      </View>
    </Animated.View>
  );
}

interface HandGestureGuideSheetProps {
  visible: boolean;
  onClose: () => void;
}

/**
 * Quick status & gesture cheat-sheet bottom sheet for Android hand control.
 */
export function HandGestureGuideSheet({
  visible,
  onClose,
}: HandGestureGuideSheetProps) {
  const enabled = useHandGestureStore((s) => s.enabled);
  const status = useHandGestureStore((s) => s.status);
  const handDetected = useHandGestureStore((s) => s.handDetected);
  const error = useHandGestureStore((s) => s.error);
  const toggle = useHandGestureStore((s) => s.toggle);

  const statusText =
    status === 'starting'
      ? 'در حال راه‌اندازی دوربین...'
      : enabled && handDetected
        ? 'دست شناسایی شد • آماده دریافت حرکت'
        : enabled
          ? 'فعال (حالت کم‌مصرف در انتظار دست)'
          : 'خاموش';

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      title="کنترل حرکتی با دست"
      subtitle="کنترل پخش بدون لمس صفحه (اندروید)"
    >
      <View style={styles.sheetContent}>
        <View style={styles.toggleCard}>
          <View style={styles.toggleMeta}>
            <View style={styles.toggleTitleRow}>
              <View
                style={[
                  styles.statusDot,
                  enabled
                    ? handDetected
                      ? styles.statusDotDetected
                      : styles.statusDotActive
                    : styles.statusDotIdle,
                ]}
              />
              <Text style={styles.toggleTitle}>فعال‌سازی کنترل حرکتی</Text>
            </View>
            <Text style={styles.toggleSub}>{statusText}</Text>
          </View>
          <Switch
            value={enabled || status === 'starting'}
            onValueChange={() => void toggle()}
            trackColor={{ false: Colors.switchTrackOff, true: Colors.accent }}
            thumbColor={Colors.switchThumb}
          />
        </View>

        {error ? (
          <Animated.View entering={FadeIn.duration(150)} style={styles.errorBox}>
            <Text style={styles.errorText}>{error}</Text>
          </Animated.View>
        ) : null}

        <View style={styles.guideList}>
          {HAND_GESTURE_GUIDE_ITEMS.map((item, index) => {
            const isLast = index === HAND_GESTURE_GUIDE_ITEMS.length - 1;
            return (
              <View
                key={item.type}
                style={[styles.guideRow, isLast && styles.guideRowLast]}
              >
                <View style={styles.guideIconWrap}>{renderGuideIcon(item.type)}</View>
                <View style={styles.guideTextWrap}>
                  <Text style={styles.guideTitle}>{item.title}</Text>
                  <Text style={styles.guideDesc}>{item.description}</Text>
                </View>
              </View>
            );
          })}
        </View>

        <Text style={styles.noteText}>
          کنترل حرکتی حتی پس از خروج از برنامه نیز از طریق سرویس اعلان اندروید
          فعال می‌ماند و هنگام خاموش شدن صفحه برای صرفه‌جویی در باتری خودکار
          متوقف می‌شود. هر زمان می‌توانید از دکمه «توقف» در اعلان آن را خاموش کنید.
        </Text>
      </View>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  feedbackWrap: {
    position: 'absolute',
    top: Spacing.md,
    alignSelf: 'center',
    zIndex: 20,
  },
  feedbackPill: {
    direction: 'ltr',
    flexDirection: 'row-reverse',
    alignItems: 'center',
    gap: Spacing.sm,
    backgroundColor: 'rgba(27, 21, 38, 0.94)',
    borderWidth: 1,
    borderColor: Colors.accent,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    borderRadius: Radii.full,
    shadowColor: Colors.accent,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 12,
    elevation: 8,
  },
  feedbackText: {
    fontFamily: Fonts.semiBold,
    fontSize: 13.5,
    lineHeight: 21,
    color: Colors.textPrimary,
  },
  sheetContent: {
    direction: 'ltr',
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.lg,
    gap: Spacing.md,
  },
  toggleCard: {
    direction: 'ltr',
    flexDirection: 'row-reverse',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: Spacing.md,
    backgroundColor: Colors.surfaceElevated,
    borderRadius: Radii.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Colors.border,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.md,
  },
  toggleMeta: {
    flex: 1,
    direction: 'ltr',
    alignItems: 'flex-end',
    gap: 2,
  },
  toggleTitleRow: {
    direction: 'ltr',
    flexDirection: 'row-reverse',
    alignItems: 'center',
    gap: Spacing.xs,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  statusDotIdle: {
    backgroundColor: Colors.textMuted,
  },
  statusDotActive: {
    backgroundColor: Colors.accentSecondary,
  },
  statusDotDetected: {
    backgroundColor: Colors.success,
  },
  toggleTitle: {
    fontFamily: Fonts.semiBold,
    fontSize: 14,
    lineHeight: 22,
    color: Colors.textPrimary,
    textAlign: 'right',
    writingDirection: 'rtl',
  },
  toggleSub: {
    alignSelf: 'stretch',
    fontFamily: Fonts.regular,
    fontSize: 12,
    lineHeight: 19,
    color: Colors.textSecondary,
    textAlign: 'right',
    writingDirection: 'rtl',
  },
  errorBox: {
    direction: 'ltr',
    backgroundColor: Colors.dangerMuted,
    borderRadius: Radii.md,
    borderWidth: 1,
    borderColor: Colors.danger,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
  },
  errorText: {
    alignSelf: 'stretch',
    fontFamily: Fonts.regular,
    fontSize: 12,
    lineHeight: 19,
    color: Colors.danger,
    textAlign: 'right',
    writingDirection: 'rtl',
  },
  guideList: {
    direction: 'ltr',
    backgroundColor: Colors.surfaceElevated,
    borderRadius: Radii.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Colors.border,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs,
  },
  guideRow: {
    direction: 'ltr',
    flexDirection: 'row-reverse',
    alignItems: 'center',
    gap: Spacing.md,
    paddingVertical: Spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Colors.divider,
  },
  guideRowLast: {
    borderBottomWidth: 0,
  },
  guideIconWrap: {
    width: 34,
    height: 34,
    borderRadius: Radii.md,
    backgroundColor: Colors.surfaceIconBadge,
    alignItems: 'center',
    justifyContent: 'center',
  },
  guideTextWrap: {
    flex: 1,
    direction: 'ltr',
    alignItems: 'flex-end',
    gap: 1,
  },
  guideTitle: {
    alignSelf: 'stretch',
    fontFamily: Fonts.semiBold,
    fontSize: 13.5,
    lineHeight: 21,
    color: Colors.textPrimary,
    textAlign: 'right',
    writingDirection: 'rtl',
  },
  guideDesc: {
    alignSelf: 'stretch',
    fontFamily: Fonts.regular,
    fontSize: 12,
    lineHeight: 19,
    color: Colors.textSecondary,
    textAlign: 'right',
    writingDirection: 'rtl',
  },
  noteText: {
    alignSelf: 'stretch',
    fontFamily: Fonts.regular,
    fontSize: 11.5,
    lineHeight: 19,
    color: Colors.textMuted,
    textAlign: 'right',
    writingDirection: 'rtl',
  },
});
