import * as Haptics from 'expo-haptics';
import { create } from 'zustand';
import {
  formatGestureFeedbackLabel,
  handGestureService,
  type HandGestureEvent,
  type HandGestureStatus,
  type HandGestureSubscriptionSet,
  type HandGestureType,
} from '@/services/gestures/handGestureService';
import { usePlayerStore } from '@/stores/playerStore';

export interface HandGestureFeedbackState {
  type: HandGestureType;
  label: string;
  timestamp: number;
}

interface HandGestureStoreState {
  enabled: boolean;
  status: HandGestureStatus;
  handDetected: boolean;
  lastGesture: HandGestureFeedbackState | null;
  error: string | null;

  enable: () => Promise<boolean>;
  disable: () => Promise<void>;
  toggle: () => Promise<boolean>;
  clearError: () => void;
  _handleGestureEvent: (event: HandGestureEvent) => void;
}

const FEEDBACK_VISIBLE_MS = 1600;

let activeSubscriptions: HandGestureSubscriptionSet | null = null;
let feedbackTimer: ReturnType<typeof setTimeout> | null = null;

function clearFeedbackTimer() {
  if (feedbackTimer !== null) {
    clearTimeout(feedbackTimer);
    feedbackTimer = null;
  }
}

function detachSubscriptions() {
  activeSubscriptions?.remove();
  activeSubscriptions = null;
}

export const useHandGestureStore = create<HandGestureStoreState>((set, get) => ({
  enabled: false,
  status: 'idle',
  handDetected: false,
  lastGesture: null,
  error: null,

  clearError: () => set({ error: null }),

  _handleGestureEvent: (event: HandGestureEvent) => {
    const player = usePlayerStore.getState();
    let isPlayingAfterToggle: boolean | undefined;

    switch (event.gesture) {
      case 'next':
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
        void player.nextTrack(false);
        break;
      case 'previous':
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
        void player.previousTrack();
        break;
      case 'toggle_play':
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
        isPlayingAfterToggle = !player.isPlaying;
        player.togglePlayPause();
        break;
      case 'volume_up':
        void Haptics.selectionAsync().catch(() => {});
        if (player.volume < 0.25) {
          player.setVolume(1.0);
        }
        break;
      case 'volume_down':
        void Haptics.selectionAsync().catch(() => {});
        break;
    }

    const label = formatGestureFeedbackLabel(event.gesture, {
      isPlayingAfterToggle,
      volume: event.volume,
    });

    clearFeedbackTimer();
    set({
      lastGesture: {
        type: event.gesture,
        label,
        timestamp: event.timestamp || Date.now(),
      },
      error: null,
    });

    feedbackTimer = setTimeout(() => {
      feedbackTimer = null;
      set({ lastGesture: null });
    }, FEEDBACK_VISIBLE_MS);
  },

  enable: async () => {
    if (get().enabled && (get().status === 'active' || get().status === 'starting')) {
      return true;
    }

    if (!handGestureService.isAndroid()) {
      set({
        enabled: false,
        status: 'error',
        error: 'کنترل حرکتی با دست فعلاً فقط روی اندروید پشتیبانی می‌شود.',
      });
      return false;
    }

    if (!handGestureService.isAvailable()) {
      set({
        enabled: false,
        status: 'error',
        error:
          'ماژول نیتیو کنترل حرکتی در این نسخه نصب نشده است. لطفاً یک بیلد جدید اندروید (APK / Dev Build) بگیرید.',
      });
      return false;
    }

    set({ status: 'starting', error: null });

    try {
      const permission = await handGestureService.ensureCameraPermission();
      if (!permission.granted) {
        set({
          enabled: false,
          status: 'error',
          handDetected: false,
          error: 'برای کنترل پخش با حرکت دست، اجازه دسترسی به دوربین لازم است.',
        });
        return false;
      }

      detachSubscriptions();
      activeSubscriptions = handGestureService.subscribe({
        onGesture: (event) => get()._handleGestureEvent(event),
        onStateChange: (stateEvent) => {
          if (stateEvent.status === 'idle') {
            detachSubscriptions();
            set({
              enabled: false,
              status: 'idle',
              handDetected: false,
            });
            return;
          }
          set((prev) => ({
            status: stateEvent.status,
            handDetected: stateEvent.handDetected,
            enabled:
              stateEvent.status === 'error'
                ? false
                : prev.enabled || stateEvent.status === 'active',
          }));
        },
        onError: (errEvent) => {
          set({
            status: 'error',
            handDetected: false,
            error: errEvent.message || 'خطا در کنترل حرکتی با دست.',
          });
        },
      });

      const started = await handGestureService.start();
      if (!started) {
        detachSubscriptions();
        set((prev) => ({
          enabled: false,
          status: 'error',
          handDetected: false,
          error: prev.error ?? 'امکان فعال‌سازی کنترل حرکتی وجود نداشت.',
        }));
        return false;
      }

      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
        () => {}
      );
      set({
        enabled: true,
        status: 'active',
        error: null,
      });
      return true;
    } catch (err) {
      detachSubscriptions();
      const message =
        err instanceof Error && err.message
          ? err.message
          : 'خطای غیرمنتظره هنگام فعال‌سازی کنترل حرکتی.';
      set({
        enabled: false,
        status: 'error',
        handDetected: false,
        error: message,
      });
      return false;
    }
  },

  disable: async () => {
    clearFeedbackTimer();
    detachSubscriptions();
    try {
      await handGestureService.stop();
    } catch {
      // Ignore stop errors during teardown
    }
    set({
      enabled: false,
      status: 'idle',
      handDetected: false,
      lastGesture: null,
      error: null,
    });
  },

  toggle: async () => {
    if (get().enabled || get().status === 'starting') {
      await get().disable();
      return false;
    }
    return get().enable();
  },
}));
