jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
}));

jest.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: jest.fn(() => null),
}));

jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(() => Promise.resolve()),
  selectionAsync: jest.fn(() => Promise.resolve()),
  notificationAsync: jest.fn(() => Promise.resolve()),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium' },
  NotificationFeedbackType: { Success: 'success' },
}));

const mockNextTrack = jest.fn(() => Promise.resolve());
const mockPreviousTrack = jest.fn(() => Promise.resolve());
const mockTogglePlayPause = jest.fn();
const mockSetVolume = jest.fn();

const mockPlayerState = {
  isPlaying: true,
  volume: 1.0,
  nextTrack: mockNextTrack,
  previousTrack: mockPreviousTrack,
  togglePlayPause: mockTogglePlayPause,
  setVolume: mockSetVolume,
};

jest.mock('@/stores/playerStore', () => ({
  usePlayerStore: {
    getState: () => mockPlayerState,
  },
}));

const mockRemove = jest.fn();
let capturedHandlers: {
  onGesture: (e: { gesture: string; volume?: number; timestamp: number }) => void;
  onStateChange: (e: { status: string; handDetected: boolean }) => void;
  onError: (e: { code: string; message: string }) => void;
} | null = null;

const mockService = {
  isAndroid: jest.fn(() => true),
  isAvailable: jest.fn(() => true),
  ensureCameraPermission: jest.fn(() =>
    Promise.resolve({ status: 'granted', granted: true })
  ),
  start: jest.fn(() => Promise.resolve(true)),
  stop: jest.fn(() => Promise.resolve()),
  subscribe: jest.fn((handlers) => {
    capturedHandlers = handlers;
    return { remove: mockRemove };
  }),
};

jest.mock('@/services/gestures/handGestureService', () => {
  const actual = jest.requireActual('@/services/gestures/handGestureService');
  return {
    ...actual,
    handGestureService: mockService,
  };
});

import { useHandGestureStore } from '@/stores/handGestureStore';

describe('useHandGestureStore', () => {
  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    capturedHandlers = null;
    mockPlayerState.isPlaying = true;
    mockPlayerState.volume = 1.0;
    mockService.isAndroid.mockReturnValue(true);
    mockService.isAvailable.mockReturnValue(true);
    mockService.ensureCameraPermission.mockResolvedValue({
      status: 'granted',
      granted: true,
    });
    mockService.start.mockResolvedValue(true);
    await useHandGestureStore.getState().disable();
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('enables tracking on Android when permission is granted and disables cleanly', async () => {
    const ok = await useHandGestureStore.getState().toggle();
    expect(ok).toBe(true);
    expect(useHandGestureStore.getState().enabled).toBe(true);
    expect(useHandGestureStore.getState().status).toBe('active');
    expect(mockService.start).toHaveBeenCalledTimes(1);

    const afterOff = await useHandGestureStore.getState().toggle();
    expect(afterOff).toBe(false);
    expect(useHandGestureStore.getState().enabled).toBe(false);
    expect(useHandGestureStore.getState().status).toBe('idle');
    expect(mockRemove).toHaveBeenCalledTimes(1);
    expect(mockService.stop).toHaveBeenCalledTimes(1);
  });

  it('dispatches next, previous, toggle_play, and volume gestures to player store', async () => {
    await useHandGestureStore.getState().enable();
    expect(capturedHandlers).not.toBeNull();

    capturedHandlers!.onGesture({ gesture: 'next', timestamp: 100 });
    expect(mockNextTrack).toHaveBeenCalledWith(false);
    expect(useHandGestureStore.getState().lastGesture?.label).toBe('آهنگ بعدی');

    capturedHandlers!.onGesture({ gesture: 'previous', timestamp: 200 });
    expect(mockPreviousTrack).toHaveBeenCalledTimes(1);
    expect(useHandGestureStore.getState().lastGesture?.label).toBe('آهنگ قبلی');

    capturedHandlers!.onGesture({ gesture: 'toggle_play', timestamp: 300 });
    expect(mockTogglePlayPause).toHaveBeenCalledTimes(1);
    expect(useHandGestureStore.getState().lastGesture?.label).toBe('توقف پخش');

    mockPlayerState.volume = 0.1;
    capturedHandlers!.onGesture({ gesture: 'volume_up', volume: 0.75, timestamp: 400 });
    expect(mockSetVolume).toHaveBeenCalledWith(1.0);
    expect(useHandGestureStore.getState().lastGesture?.label).toBe('افزایش صدا • 75٪');

    capturedHandlers!.onGesture({ gesture: 'volume_down', volume: 0.5, timestamp: 500 });
    expect(useHandGestureStore.getState().lastGesture?.label).toBe('کاهش صدا • 50٪');

    // Feedback pill auto-clears after timeout
    jest.advanceTimersByTime(1700);
    expect(useHandGestureStore.getState().lastGesture).toBeNull();
  });

  it('reports a friendly error when camera permission is denied', async () => {
    mockService.ensureCameraPermission.mockResolvedValue({
      status: 'denied',
      granted: false,
    });

    const ok = await useHandGestureStore.getState().enable();
    expect(ok).toBe(false);
    expect(useHandGestureStore.getState().enabled).toBe(false);
    expect(useHandGestureStore.getState().status).toBe('error');
    expect(useHandGestureStore.getState().error).toContain('دوربین');
  });

  it('syncs toggle off when stopped externally from the Android notification', async () => {
    await useHandGestureStore.getState().enable();
    expect(useHandGestureStore.getState().enabled).toBe(true);

    capturedHandlers!.onStateChange({ status: 'idle', handDetected: false });
    expect(useHandGestureStore.getState().enabled).toBe(false);
    expect(useHandGestureStore.getState().status).toBe('idle');
    expect(mockRemove).toHaveBeenCalledTimes(1);
  });

  it('reports a friendly error when native module is not yet bundled in the APK', async () => {
    mockService.isAvailable.mockReturnValue(false);

    const ok = await useHandGestureStore.getState().enable();
    expect(ok).toBe(false);
    expect(useHandGestureStore.getState().error).toContain('بیلد جدید اندروید');
  });
});
