import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';

export type HandGestureType =
  | 'next'
  | 'previous'
  | 'volume_up'
  | 'volume_down'
  | 'toggle_play';

export type HandGestureStatus =
  | 'idle'
  | 'starting'
  | 'active'
  | 'paused'
  | 'error';

export interface HandGestureEvent {
  gesture: HandGestureType;
  volume?: number;
  timestamp: number;
}

export interface HandGestureStateEvent {
  status: HandGestureStatus;
  handDetected: boolean;
}

export interface HandGestureErrorEvent {
  code: string;
  message: string;
}

export interface CameraPermissionResponse {
  status: 'granted' | 'denied' | 'undetermined';
  granted: boolean;
  canAskAgain?: boolean;
}

interface HandGestureNativeModule {
  isSupported(): boolean;
  getPermissionStatusAsync(): Promise<CameraPermissionResponse>;
  requestPermissionAsync(): Promise<CameraPermissionResponse>;
  startAsync(): Promise<boolean>;
  stopAsync(): Promise<void>;
  addListener(
    eventName: 'onGesture',
    listener: (event: HandGestureEvent) => void
  ): EventSubscription;
  addListener(
    eventName: 'onStateChange',
    listener: (event: HandGestureStateEvent) => void
  ): EventSubscription;
  addListener(
    eventName: 'onError',
    listener: (event: HandGestureErrorEvent) => void
  ): EventSubscription;
}

const nativeModule =
  requireOptionalNativeModule<HandGestureNativeModule>('HandGestureControl');

export function isNativeHandGestureAvailable(): boolean {
  if (!nativeModule) return false;
  try {
    return nativeModule.isSupported();
  } catch {
    return false;
  }
}

export async function getCameraPermissionStatusAsync(): Promise<CameraPermissionResponse> {
  if (!nativeModule) {
    return { status: 'denied', granted: false };
  }
  return nativeModule.getPermissionStatusAsync();
}

export async function requestCameraPermissionAsync(): Promise<CameraPermissionResponse> {
  if (!nativeModule) {
    return { status: 'denied', granted: false };
  }
  return nativeModule.requestPermissionAsync();
}

export async function startHandGestureTrackingAsync(): Promise<boolean> {
  if (!nativeModule) {
    return false;
  }
  return nativeModule.startAsync();
}

export async function stopHandGestureTrackingAsync(): Promise<void> {
  if (!nativeModule) return;
  await nativeModule.stopAsync();
}

export function addHandGestureListener(
  listener: (event: HandGestureEvent) => void
): EventSubscription | null {
  return nativeModule ? nativeModule.addListener('onGesture', listener) : null;
}

export function addHandGestureStateListener(
  listener: (event: HandGestureStateEvent) => void
): EventSubscription | null {
  return nativeModule ? nativeModule.addListener('onStateChange', listener) : null;
}

export function addHandGestureErrorListener(
  listener: (event: HandGestureErrorEvent) => void
): EventSubscription | null {
  return nativeModule ? nativeModule.addListener('onError', listener) : null;
}
