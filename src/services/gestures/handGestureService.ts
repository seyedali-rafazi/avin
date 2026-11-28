import { Platform } from 'react-native';
import {
  addHandGestureErrorListener,
  addHandGestureListener,
  addHandGestureStateListener,
  getCameraPermissionStatusAsync,
  isNativeHandGestureAvailable,
  requestCameraPermissionAsync,
  startHandGestureTrackingAsync,
  stopHandGestureTrackingAsync,
  type CameraPermissionResponse,
  type HandGestureErrorEvent,
  type HandGestureEvent,
  type HandGestureStatus,
  type HandGestureStateEvent,
  type HandGestureType,
} from '../../../modules/hand-gesture-control';

export type {
  CameraPermissionResponse,
  HandGestureErrorEvent,
  HandGestureEvent,
  HandGestureStateEvent,
  HandGestureStatus,
  HandGestureType,
};

export interface HandGestureSubscriptionSet {
  remove: () => void;
}

export const HAND_GESTURE_GUIDE_ITEMS: readonly {
  type: HandGestureType;
  title: string;
  description: string;
}[] = [
  {
    type: 'next',
    title: 'حرکت دست به راست',
    description: 'رفتن به آهنگ بعدی',
  },
  {
    type: 'previous',
    title: 'حرکت دست به چپ',
    description: 'بازگشت به آهنگ قبلی',
  },
  {
    type: 'volume_up',
    title: 'بالا بردن انگشت اشاره (☝️)',
    description: 'افزایش بلندی صدای دستگاه (با ۱ یا ۲ انگشت یا مشت)',
  },
  {
    type: 'volume_down',
    title: 'پایین آوردن انگشت اشاره (☝️)',
    description: 'کاهش بلندی صدای دستگاه (بدون تداخل با کف دست)',
  },
  {
    type: 'toggle_play',
    title: 'نگه‌داشتن کف دست باز (✋)',
    description: 'توقف یا ادامه پخش موسیقی (صدا قفل می‌ماند)',
  },
];

export function formatGestureFeedbackLabel(
  gesture: HandGestureType,
  options?: { isPlayingAfterToggle?: boolean; volume?: number }
): string {
  switch (gesture) {
    case 'next':
      return 'آهنگ بعدی';
    case 'previous':
      return 'آهنگ قبلی';
    case 'volume_up':
      return typeof options?.volume === 'number'
        ? `افزایش صدا • ${Math.round(options.volume * 100)}٪`
        : 'افزایش صدا';
    case 'volume_down':
      return typeof options?.volume === 'number'
        ? `کاهش صدا • ${Math.round(options.volume * 100)}٪`
        : 'کاهش صدا';
    case 'toggle_play':
      return options?.isPlayingAfterToggle ? 'ادامه پخش' : 'توقف پخش';
  }
}

class HandGestureService {
  isAndroid(): boolean {
    return Platform.OS === 'android';
  }

  isAvailable(): boolean {
    if (!this.isAndroid()) return false;
    return isNativeHandGestureAvailable();
  }

  async ensureCameraPermission(): Promise<CameraPermissionResponse> {
    if (!this.isAvailable()) {
      return { status: 'denied', granted: false };
    }
    const current = await getCameraPermissionStatusAsync();
    if (current.granted) return current;
    return requestCameraPermissionAsync();
  }

  async start(): Promise<boolean> {
    if (!this.isAvailable()) return false;
    return startHandGestureTrackingAsync();
  }

  async stop(): Promise<void> {
    if (!this.isAndroid()) return;
    await stopHandGestureTrackingAsync();
  }

  subscribe(handlers: {
    onGesture: (event: HandGestureEvent) => void;
    onStateChange: (event: HandGestureStateEvent) => void;
    onError: (event: HandGestureErrorEvent) => void;
  }): HandGestureSubscriptionSet {
    const gestureSub = addHandGestureListener(handlers.onGesture);
    const stateSub = addHandGestureStateListener(handlers.onStateChange);
    const errorSub = addHandGestureErrorListener(handlers.onError);

    return {
      remove: () => {
        gestureSub?.remove();
        stateSub?.remove();
        errorSub?.remove();
      },
    };
  }
}

export const handGestureService = new HandGestureService();
