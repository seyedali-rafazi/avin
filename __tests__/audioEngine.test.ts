import type { Song } from '@/types/music';

interface MockPlayer {
  currentSource: { uri?: string; name?: string } | null;
  playing: boolean;
  volume: number;
  loop: boolean;
  addListener: jest.Mock;
  replace: jest.Mock;
  play: jest.Mock;
  pause: jest.Mock;
  seekTo: jest.Mock;
  setPlaybackRate: jest.Mock;
  setActiveForLockScreen: jest.Mock;
  updateLockScreenMetadata: jest.Mock;
  clearLockScreenControls: jest.Mock;
  remove: jest.Mock;
  emitStatus: (status: Partial<{
    isLoaded: boolean;
    playing: boolean;
    isBuffering: boolean;
    currentTime: number;
    duration: number;
    didJustFinish: boolean;
    error: string | null;
  }>) => void;
}

const createdPlayers: MockPlayer[] = [];
let mockFileBytes: Uint8Array | null = null;
let mockFileSize = 0;
let mockFileExists = true;

jest.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: {
    currentState: 'active',
    addEventListener: jest.fn(() => ({ remove: jest.fn() })),
  },
}));

jest.mock('expo-file-system', () => ({
  FileMode: { ReadOnly: 'r' },
  File: class MockFile {
    get exists() {
      return mockFileExists;
    }
    open() {
      return {
        get size() {
          return mockFileSize;
        },
        readBytes: async () => mockFileBytes ?? new Uint8Array(0),
        close: () => undefined,
      };
    }
  },
}));

jest.mock('expo-audio', () => ({
  setAudioModeAsync: jest.fn().mockResolvedValue(undefined),
  createAudioPlayer: jest.fn(() => {
    let statusListener: ((status: Record<string, unknown>) => void) | null = null;
    const mock: MockPlayer = {
      currentSource: null,
      playing: false,
      volume: 1,
      loop: false,
      addListener: jest.fn((event: string, cb: (status: Record<string, unknown>) => void) => {
        if (event === 'playbackStatusUpdate') {
          statusListener = cb;
        }
        return { remove: jest.fn() };
      }),
      replace: jest.fn((src: { uri?: string; name?: string } | null) => {
        mock.currentSource = src;
      }),
      play: jest.fn(() => {
        mock.playing = true;
      }),
      pause: jest.fn(() => {
        mock.playing = false;
      }),
      seekTo: jest.fn().mockResolvedValue(undefined),
      setPlaybackRate: jest.fn(),
      setActiveForLockScreen: jest.fn(),
      updateLockScreenMetadata: jest.fn(),
      clearLockScreenControls: jest.fn(),
      remove: jest.fn(),
      emitStatus: (partial) => {
        statusListener?.({
          isLoaded: true,
          playing: mock.playing,
          isBuffering: false,
          currentTime: 0,
          duration: 200,
          didJustFinish: false,
          error: null,
          ...partial,
        });
      },
    };
    createdPlayers.push(mock);
    return mock;
  }),
}));

import { audioEngine } from '@/services/audio/audioEngine';

function makeSong(n: number, artworkUri: string | null = null): Song {
  return {
    id: `song-${n}`,
    title: `Song ${n}`,
    artist: `Artist ${n}`,
    album: `Album ${n}`,
    albumId: `alb-${n}`,
    genre: 'Pop',
    folder: 'Music',
    duration: 200,
    fileUri: `file:///music/song-${n}.mp3`,
    artworkUri,
    fileSize: 3_000_000,
    dateAdded: n * 1000,
    playCount: 0,
    lastPlayedAt: null,
  };
}

function makePngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  return bytes;
}

const library = Array.from({ length: 10 }, (_, i) => makeSong(i));

describe('AudioEngine single persistent AudioPlayer', () => {
  beforeEach(() => {
    audioEngine.destroy();
    createdPlayers.length = 0;
    mockFileBytes = null;
    mockFileSize = 0;
    mockFileExists = true;
  });

  afterEach(() => {
    audioEngine.destroy();
  });

  test('reuses ONE AudioPlayer via replace() across Song 1 -> Song 2 -> different queue without tearing down MediaSession', async () => {
    await audioEngine.setQueueAndPlay(library, 0, true);
    expect(createdPlayers).toHaveLength(1);
    const player = createdPlayers[0]!;
    expect(player.replace).toHaveBeenCalledWith({
      uri: 'file:///music/song-0.mp3',
      name: 'Song 0',
    });
    expect(player.setActiveForLockScreen).toHaveBeenCalledTimes(1);
    expect(player.play).toHaveBeenCalledTimes(1);

    // Select Song 2 in the same list
    await audioEngine.setQueueAndPlay(library, 1, true);
    expect(createdPlayers).toHaveLength(1);
    expect(player.replace).toHaveBeenLastCalledWith({
      uri: 'file:///music/song-1.mp3',
      name: 'Song 1',
    });
    // Lock screen is activated ONCE and updated in-place on subsequent tracks
    expect(player.setActiveForLockScreen).toHaveBeenCalledTimes(1);
    expect(player.updateLockScreenMetadata).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Song 1', artist: 'Artist 1' })
    );
    expect(player.remove).not.toHaveBeenCalled();

    // Switch to a completely different queue
    const otherQueue = [makeSong(99), makeSong(100)];
    await audioEngine.setQueueAndPlay(otherQueue, 0, true);
    expect(createdPlayers).toHaveLength(1);
    expect(player.replace).toHaveBeenLastCalledWith({
      uri: 'file:///music/song-99.mp3',
      name: 'Song 99',
    });
    expect(player.setActiveForLockScreen).toHaveBeenCalledTimes(1);
    expect(player.remove).not.toHaveBeenCalled();
  });

  test('fires onTrackFinished once when a track finishes and supports repeat one', async () => {
    const onTrackFinished = jest.fn();
    audioEngine.setCallbacks({
      onStatusUpdate: jest.fn(),
      onTrackFinished,
      onError: jest.fn(),
    });

    await audioEngine.setQueueAndPlay(library, 0, true);
    const player = createdPlayers[0]!;

    player.emitStatus({ didJustFinish: true, playing: false });
    player.emitStatus({ didJustFinish: true, playing: false });
    expect(onTrackFinished).toHaveBeenCalledTimes(1);

    // Selecting next song resets finish guard
    await audioEngine.skipToIndex(1, true);
    player.emitStatus({ didJustFinish: true, playing: false });
    expect(onTrackFinished).toHaveBeenCalledTimes(2);
  });

  test('hydrates restored queue and loads at saved position when user presses play', async () => {
    audioEngine.hydrateQueue(library, 2, 42);
    expect(createdPlayers).toHaveLength(0);

    audioEngine.play();
    await new Promise<void>((resolve) => setImmediate(() => resolve()));

    expect(createdPlayers).toHaveLength(1);
    const player = createdPlayers[0]!;
    expect(player.replace).toHaveBeenCalledWith({
      uri: 'file:///music/song-2.mp3',
      name: 'Song 2',
    });
    expect(player.seekTo).toHaveBeenCalledWith(42);
    expect(player.play).toHaveBeenCalledTimes(1);
  });

  test('skips oversized Android notification artwork to prevent Binder TransactionTooLargeException', async () => {
    // Huge 1600x1600 PNG should NEVER be sent to Android notification
    mockFileBytes = makePngHeader(1600, 1600);
    mockFileSize = 120_000;

    const songBigArt = makeSong(50, 'file:///cache/artwork/big.png');
    await audioEngine.setQueueAndPlay([songBigArt], 0, true);
    await new Promise<void>((resolve) => setImmediate(() => resolve()));

    const player = createdPlayers[0]!;
    expect(player.setActiveForLockScreen).toHaveBeenCalledWith(
      true,
      expect.not.objectContaining({ artworkUrl: expect.anything() }),
      expect.anything()
    );
    expect(player.updateLockScreenMetadata).not.toHaveBeenCalled();

    // Small 200x200 PNG IS safe and gets applied once verified
    mockFileBytes = makePngHeader(200, 200);
    mockFileSize = 24_000;
    const songSmallArt = makeSong(51, 'file:///cache/artwork/small.png');
    await audioEngine.setQueueAndPlay([songSmallArt], 0, true);
    await new Promise<void>((resolve) => setImmediate(() => resolve()));

    expect(player.updateLockScreenMetadata).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'Song 51',
        artworkUrl: 'file:///cache/artwork/small.png',
      })
    );
  });
});
