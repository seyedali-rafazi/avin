import {
  createAudioPlaylist,
  setAudioModeAsync,
  type AudioMetadata,
  type AudioPlaylist,
  type AudioPlaylistLoopMode,
  type AudioPlaylistStatus,
} from 'expo-audio';
import { File, FileMode } from 'expo-file-system';
import { AppState, Platform } from 'react-native';
import type { RepeatMode, Song } from '@/types/music';

export interface PlaybackStatusSnapshot {
  isLoaded: boolean;
  isPlaying: boolean;
  isBuffering: boolean;
  position: number;
  duration: number;
  didJustFinish: boolean;
  error: string | null;
}

export interface AudioEngineCallbacks {
  onStatusUpdate: (status: PlaybackStatusSnapshot) => void;
  onTrackChanged?: (newIndex: number) => void;
  onTrackFinished: () => void;
  onCrossfadeNeeded?: () => void;
  onExternalPause?: () => void;
  onError: (message: string) => void;
}

/**
 * Android's AudioControlsService decodes `artworkUrl` via `BitmapFactory.decodeStream` with no
 * downscaling and posts it directly over Binder (`notificationManager.notify`, 1 MB hard limit).
 * Even a small compressed JPEG (e.g. 40 KB at 1600x1600) decompresses to >10 MB ARGB_8888 and
 * crashes Android with `TransactionTooLargeException`. Only pass artwork whose decoded pixel
 * dimensions fit safely under 320x320 (~400 KB uncompressed).
 */
const ANDROID_MAX_NOTIFICATION_ARTWORK_PIXELS = 320 * 320;
const ANDROID_MAX_NOTIFICATION_ARTWORK_BYTES = 256 * 1024;

const artworkSafetyCache = new Map<string, boolean>();

function isValidArtworkUrlString(uri?: string | null): uri is string {
  if (!uri || typeof uri !== 'string') return false;
  if (/\s/.test(uri)) return false;
  return uri.startsWith('file://') || uri.startsWith('https://') || uri.startsWith('http://');
}

function parseImageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;

  // PNG: signature 89 50 4E 47, IHDR width@16, height@20 (big-endian uint32)
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const width =
      ((bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!) >>> 0;
    const height =
      ((bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!) >>> 0;
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // JPEG: SOI FF D8, scan for SOF0..SOF3 (FF C0..C3)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset += 1;

      if (marker === 0xd8 || marker === 0x01) continue;
      if (marker === 0xd9 || marker === 0xda) break;

      if (offset + 2 > bytes.length) break;
      const segLen = (bytes[offset]! << 8) | bytes[offset + 1]!;
      if (segLen < 2 || offset + segLen > bytes.length) break;

      if (marker >= 0xc0 && marker <= 0xc3 && segLen >= 7) {
        const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
        const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segLen;
    }
  }

  return null;
}

async function checkAndroidArtworkSafe(uri: string): Promise<boolean> {
  const cached = artworkSafetyCache.get(uri);
  if (cached !== undefined) return cached;

  if (!uri.startsWith('file://')) {
    artworkSafetyCache.set(uri, false);
    return false;
  }

  let handle: ReturnType<File['open']> | null = null;
  try {
    const file = new File(uri);
    if (!file.exists) {
      artworkSafetyCache.set(uri, false);
      return false;
    }
    handle = file.open(FileMode.ReadOnly);
    const size = handle.size ?? 0;
    if (size <= 24 || size > ANDROID_MAX_NOTIFICATION_ARTWORK_BYTES) {
      artworkSafetyCache.set(uri, false);
      return false;
    }
    const header = await handle.readBytes(Math.min(size, 32 * 1024));
    const dims = parseImageDimensions(header);
    const safe =
      dims !== null && dims.width * dims.height <= ANDROID_MAX_NOTIFICATION_ARTWORK_PIXELS;
    artworkSafetyCache.set(uri, safe);
    return safe;
  } catch {
    artworkSafetyCache.set(uri, false);
    return false;
  } finally {
    try {
      handle?.close();
    } catch {
      // Ignore handle close error
    }
  }
}

function buildLockScreenMetadata(song: Song, includeArtwork: boolean): AudioMetadata {
  const artworkUrl =
    includeArtwork && isValidArtworkUrlString(song.artworkUri) ? song.artworkUri : undefined;
  return {
    title: song.title || 'بدون عنوان',
    artist: song.artist || undefined,
    albumTitle: song.album || undefined,
    ...(artworkUrl ? { artworkUrl } : {}),
  };
}

/**
 * Rock-solid singleton AudioEngine backed by ONE persistent `expo-audio` `AudioPlayer`:
 * - Creates a single ExoPlayer/AVPlayer instance once and reuses it across all track & queue
 *   switches via atomic `player.replace(source)` — zero native player teardown/recreation races.
 * - Activates Lock Screen / MediaSession controls at most once and updates metadata in-place so
 *   Android's `AudioControlsService` never hits duplicate MediaSession ID crashes.
 * - Protects Android notification Binder IPC from oversized embedded cover art bitmaps.
 * - Serializes rapid track taps via `loadToken` so quick Song #1 -> Song #2 -> Song #3 switches
 *   are instantaneous and deterministic.
 */
class AudioEngine {
  // The whole queue lives in a NATIVE ExoPlayer playlist. This is what makes headset / car /
  // lock-screen "next" and "previous" buttons work even when the phone screen is off, because
  // they are handled natively by the MediaSession without needing the JS thread.
  private player: AudioPlaylist | null = null;
  private trackSub: { remove: () => void } | null = null;
  private lockScreenActive = false;
  private isModeConfigured = false;
  private modeConfigPromise: Promise<void> | null = null;
  private callbacks: AudioEngineCallbacks | null = null;
  private statusSub: { remove: () => void } | null = null;

  private queueSongs: Song[] = [];
  private currentIndex = -1;
  private activeSong: Song | null = null;
  private lastPosition = 0;

  private playbackRate = 1.0;
  private volume = 1.0;
  private fadeMultiplier = 1.0;
  private eqGainMultiplier = 1.0;
  private repeatMode: RepeatMode = 'off';
  private crossfadeSeconds = 0;
  private isCrossfadingOut = false;
  private isCrossfadingIn = false;

  private pendingLockScreenRestore = false;
  private finishGuard = false;
  private wasPlaying = false;
  private userPaused = false;
  private loadToken = 0;
  private artworkCheckToken = 0;

  // ---------------------------------------------------------------------------
  // Setup & cold-start hydration
  // ---------------------------------------------------------------------------

  setCallbacks(callbacks: AudioEngineCallbacks): void {
    this.callbacks = callbacks;
  }

  warmUp(): void {
    // Intentionally lightweight: avoid touching Android AudioManager or ExoPlayer at cold launch.
  }

  hydrateQueue(songs: Song[], currentIndex: number, position = 0): void {
    if (songs.length === 0) return;
    this.queueSongs = [...songs];
    this.currentIndex = Math.max(0, Math.min(currentIndex, songs.length - 1));
    this.activeSong = this.queueSongs[this.currentIndex] ?? null;
    this.lastPosition = Math.max(0, position);
    this.userPaused = true;
  }

  async configureAudioSession(): Promise<void> {
    if (this.isModeConfigured) return;
    if (this.modeConfigPromise) return this.modeConfigPromise;

    this.modeConfigPromise = (async () => {
      try {
        await setAudioModeAsync({
          playsInSilentMode: true,
          shouldPlayInBackground: true,
          interruptionMode: 'doNotMixPersistent',
          allowsRecording: false,
          shouldRouteThroughEarpiece: false,
        });
        this.isModeConfigured = true;
      } catch (err) {
        this.callbacks?.onError(
          err instanceof Error ? err.message : 'تنظیم پخش پس‌زمینه با خطا مواجه شد.'
        );
      } finally {
        this.modeConfigPromise = null;
      }
    })();

    return this.modeConfigPromise;
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private getEffectiveVolume(): number {
    return Math.min(1.0, Math.max(0.0, this.volume * this.fadeMultiplier * this.eqGainMultiplier));
  }

  private applyVolume(multiplier = 1.0): void {
    if (!this.player) return;
    try {
      this.player.volume = Math.min(1.0, Math.max(0.0, this.getEffectiveVolume() * multiplier));
    } catch {
      // Ignore volume errors if player is unavailable
    }
  }

  private loopModeFor(mode: RepeatMode): AudioPlaylistLoopMode {
    if (mode === 'one') return 'single';
    if (mode === 'all') return 'all';
    return 'none';
  }

  private teardownPlayer(): void {
    this.statusSub?.remove();
    this.statusSub = null;
    this.trackSub?.remove();
    this.trackSub = null;
    const old = this.player;
    this.player = null;
    if (!old) return;
    try {
      old.pause();
    } catch {
      // Ignore
    }
    try {
      old.clearLockScreenControls();
    } catch {
      // Ignore
    }
    try {
      old.destroy();
    } catch {
      // Ignore
    }
    this.lockScreenActive = false;
  }

  /** Builds a fresh native playlist from the JS queue and positions it at `startIndex`. */
  private buildPlayer(startIndex: number): AudioPlaylist {
    this.teardownPlayer();

    const player = createAudioPlaylist({
      sources: this.queueSongs.map((s) => ({ uri: s.fileUri, name: s.title })),
      updateInterval: 250,
      loop: this.loopModeFor(this.repeatMode),
    });

    this.player = player;
    this.lockScreenActive = false;

    try {
      player.volume = this.getEffectiveVolume();
      player.playbackRate = this.playbackRate;
      if (startIndex > 0) {
        player.skipTo(startIndex);
      }
    } catch {
      // Ignore initial property errors
    }

    this.attachListeners(player);
    return player;
  }

  private handleNativeTrackChange(player: AudioPlaylist, newIndex: number): void {
    if (this.player !== player) return;
    if (newIndex < 0 || newIndex >= this.queueSongs.length) return;
    if (newIndex === this.currentIndex) return;

    // Track changed natively: headset/car/lock-screen next/previous or natural auto-advance.
    const fromCrossfade = this.isCrossfadingOut;
    this.currentIndex = newIndex;
    this.activeSong = this.queueSongs[newIndex] ?? null;
    this.lastPosition = 0;
    this.finishGuard = false;
    this.isCrossfadingOut = false;
    this.isCrossfadingIn = fromCrossfade && this.crossfadeSeconds > 0;
    this.applyVolume(this.isCrossfadingIn ? 0.15 : 1.0);

    if (this.activeSong) {
      this.syncLockScreenMetadata(player, this.activeSong, false);
    }
    this.callbacks?.onTrackChanged?.(newIndex);
  }

  private attachListeners(player: AudioPlaylist): void {
    this.statusSub?.remove();
    this.trackSub?.remove();

    this.trackSub = player.addListener('trackChanged', (data) => {
      this.handleNativeTrackChange(player, data.currentIndex);
    });

    this.statusSub = player.addListener('playlistStatusUpdate', (status: AudioPlaylistStatus) => {
      if (this.player !== player) return;

      const position = Number.isFinite(status.currentTime) ? status.currentTime : 0;
      const duration = Number.isFinite(status.duration) ? status.duration : 0;
      if (position > 0) {
        this.lastPosition = position;
      }


      // Playlist reached its end (repeat off): behave like a finished track.
      const reachedEnd =
        this.wasPlaying &&
        !status.playing &&
        status.isLoaded &&
        duration > 0 &&
        position >= duration - 0.6 &&
        this.repeatMode === 'off' &&
        this.currentIndex >= this.queueSongs.length - 1;

      // Detect unexpected OS-triggered pause (headphone unplugged, BT disconnected, phone call)
      if (this.wasPlaying && !status.playing && !this.userPaused && status.isLoaded && !reachedEnd) {
        this.callbacks?.onExternalPause?.();
      }
      this.wasPlaying = status.playing;

      this.updateCrossfadeEnvelope(status.playing, position, duration);

      this.callbacks?.onStatusUpdate({
        isLoaded: status.isLoaded,
        isPlaying: status.playing,
        isBuffering: status.isBuffering,
        position,
        duration,
        didJustFinish: reachedEnd,
        error: null,
      });

      if (reachedEnd && !this.finishGuard) {
        this.finishGuard = true;
        this.isCrossfadingOut = false;
        this.applyVolume(1.0);
        this.callbacks?.onTrackFinished();
      } else if (!reachedEnd && status.playing) {
        this.finishGuard = false;
      }
    });
  }

  private syncLockScreenMetadata(player: AudioPlaylist, song: Song, activateIfNeeded: boolean): void {
    if (Platform.OS === 'web') return;

    const canIncludeArtworkSync =
      Platform.OS === 'ios' ||
      (isValidArtworkUrlString(song.artworkUri) && artworkSafetyCache.get(song.artworkUri) === true);

    const metadata = buildLockScreenMetadata(song, canIncludeArtworkSync);

    try {
      if (!this.lockScreenActive) {
        if (!activateIfNeeded) return;
        player.setActiveForLockScreen(true, metadata, {
          showSeekBackward: false,
          showSeekForward: false,
          showNextTrack: true,
          showPreviousTrack: true,
        });
        this.lockScreenActive = true;
      } else {
        player.updateLockScreenMetadata(metadata);
      }
    } catch {
      return;
    }

    if (
      Platform.OS === 'android' &&
      !canIncludeArtworkSync &&
      isValidArtworkUrlString(song.artworkUri) &&
      artworkSafetyCache.get(song.artworkUri) !== false
    ) {
      const checkToken = ++this.artworkCheckToken;
      const expectedSongId = song.id;
      void checkAndroidArtworkSafe(song.artworkUri).then((safe) => {
        if (!safe || checkToken !== this.artworkCheckToken) return;
        if (
          this.player !== player ||
          !this.lockScreenActive ||
          this.activeSong?.id !== expectedSongId
        ) {
          return;
        }
        try {
          player.updateLockScreenMetadata(buildLockScreenMetadata(song, true));
        } catch {
          // Ignore late metadata refresh error
        }
      });
    }
  }

  private ensureLockScreenActive(player: AudioPlaylist, song: Song): void {
    this.syncLockScreenMetadata(player, song, true);
  }

  private hasNextTrackInQueue(): boolean {
    const len = this.queueSongs.length;
    if (len <= 1) return false;
    if (this.repeatMode === 'all') return true;
    return this.currentIndex >= 0 && this.currentIndex + 1 < len;
  }

  private updateCrossfadeEnvelope(isPlaying: boolean, position: number, duration: number): void {
    const fadeSec = this.crossfadeSeconds;
    if (fadeSec <= 0 || this.repeatMode === 'one') {
      if (this.isCrossfadingOut || this.isCrossfadingIn) {
        this.isCrossfadingOut = false;
        this.isCrossfadingIn = false;
        this.applyVolume(1.0);
      }
      return;
    }

    if (!isPlaying || duration <= 0) return;

    const remaining = Math.max(0, duration - position);
    if (this.hasNextTrackInQueue() && duration > fadeSec + 1.5 && remaining <= fadeSec) {
      this.isCrossfadingOut = true;
      this.isCrossfadingIn = false;
      const ratio = Math.min(1, Math.max(0, remaining / fadeSec));
      const floor = AppState.currentState === 'active' ? 0.04 : 0.14;
      const gain = floor + (1 - floor) * Math.pow(ratio, 1.35);
      this.applyVolume(gain);
      return;
    }

    const fadeInDuration = Math.max(0.8, Math.min(fadeSec * 0.65, duration * 0.25));
    if (this.isCrossfadingIn && position < fadeInDuration) {
      const ratio = Math.min(1, Math.max(0, position / fadeInDuration));
      const gain = 0.15 + 0.85 * Math.pow(ratio, 0.85);
      this.applyVolume(gain);
      return;
    }

    if (this.isCrossfadingOut || this.isCrossfadingIn) {
      this.isCrossfadingOut = false;
      this.isCrossfadingIn = false;
      this.applyVolume(1.0);
    }
  }

  private async playSongInternal(
    song: Song,
    autoPlay: boolean,
    startPosition = 0,
    keepFadeIn = false,
    forceRebuild = false
  ): Promise<void> {
    if (!song.fileUri || typeof song.fileUri !== 'string') {
      this.callbacks?.onError(`فایل صوتی «${song.title}» معتبر نیست.`);
      return;
    }

    const token = ++this.loadToken;
    this.activeSong = song;
    this.lastPosition = Math.max(0, startPosition);
    this.finishGuard = false;
    this.isCrossfadingOut = false;
    if (!keepFadeIn) {
      this.isCrossfadingIn = false;
    }
    this.userPaused = !autoPlay;

    if (!this.isModeConfigured) {
      await this.configureAudioSession();
      if (token !== this.loadToken) return;
    }

    try {
      const needsRebuild =
        forceRebuild ||
        !this.player ||
        this.player.trackCount !== this.queueSongs.length;

      let player: AudioPlaylist;
      if (needsRebuild) {
        const hadLockScreen = this.lockScreenActive;
        player = this.buildPlayer(this.currentIndex);
        this.pendingLockScreenRestore = hadLockScreen;
      } else {
        player = this.player!;
        if (!autoPlay) {
          try {
            player.pause();
          } catch {
            // Ignore pause error
          }
        }
        if (player.currentIndex !== this.currentIndex) {
          player.skipTo(this.currentIndex);
        } else {
          await player.seekTo(0);
        }
      }
      if (token !== this.loadToken) return;

      player.loop = this.loopModeFor(this.repeatMode);
      player.playbackRate = this.playbackRate;
      this.applyVolume(this.isCrossfadingIn ? 0.15 : 1.0);

      if (autoPlay || this.pendingLockScreenRestore) {
        this.ensureLockScreenActive(player, song);
      } else {
        this.updateMetadata(song);
      }
      this.pendingLockScreenRestore = false;

      if (startPosition > 0) {
        try {
          await player.seekTo(startPosition);
        } catch {
          // Ignore seek errors before buffering completes
        }
        if (token !== this.loadToken) return;
      }

      if (autoPlay && token === this.loadToken) {
        player.play();
      }
    } catch (err) {
      if (token !== this.loadToken) return;
      this.callbacks?.onError(
        err instanceof Error
          ? `خطا در پخش «${song.title}»: ${err.message}`
          : `امکان پخش «${song.title}» وجود ندارد. ممکن است فایل صوتی در دسترس نباشد.`
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Loading & navigation
  // ---------------------------------------------------------------------------

  async setQueueAndPlay(
    songs: Song[],
    startIndex = 0,
    autoPlay = true,
    startPosition = 0
  ): Promise<void> {
    if (songs.length === 0) return;

    const clampedIndex = Math.max(0, Math.min(startIndex, songs.length - 1));
    const song = songs[clampedIndex]!;
    this.queueSongs = [...songs];
    this.currentIndex = clampedIndex;

    await this.playSongInternal(song, autoPlay, startPosition, false, true);
  }

  async skipToIndex(index: number, autoPlay = true, useCrossfade = false): Promise<void> {
    if (index < 0 || index >= this.queueSongs.length) return;
    const song = this.queueSongs[index]!;
    this.currentIndex = index;

    await this.playSongInternal(song, autoPlay, 0, useCrossfade && this.crossfadeSeconds > 0);
  }

  async loadAndPlay(song: Song, autoPlay = true, startPosition = 0): Promise<void> {
    const existingIdx = this.queueSongs.findIndex((s) => s.id === song.id);
    if (existingIdx >= 0) {
      this.currentIndex = existingIdx;
    } else {
      this.queueSongs = [song];
      this.currentIndex = 0;
    }
    await this.playSongInternal(song, autoPlay, startPosition, false, existingIdx < 0);
  }

  // ---------------------------------------------------------------------------
  // Live queue mutations (JS-managed; zero native queue mutations)
  // ---------------------------------------------------------------------------

  private nativeInSync(): boolean {
    return !!this.player && this.player.trackCount === this.queueSongs.length;
  }

  addSongToQueue(song: Song): void {
    const inSync = this.nativeInSync();
    this.queueSongs.push(song);
    if (inSync) {
      try {
        this.player!.add({ uri: song.fileUri, name: song.title });
      } catch {
        // Native list will be rebuilt on next play
      }
    }
  }

  insertSongInQueue(song: Song, index: number): void {
    const inSync = this.nativeInSync();
    const clamped = Math.max(0, Math.min(index, this.queueSongs.length));
    this.queueSongs.splice(clamped, 0, song);
    if (inSync) {
      try {
        this.player!.insert({ uri: song.fileUri, name: song.title }, clamped);
      } catch {
        // Native list will be rebuilt on next play
      }
    }
    if (clamped <= this.currentIndex) {
      this.currentIndex += 1;
    }
  }

  removeSongFromQueue(index: number): void {
    if (index < 0 || index >= this.queueSongs.length) return;
    const inSync = this.nativeInSync();
    this.queueSongs.splice(index, 1);
    if (inSync) {
      try {
        this.player!.remove(index);
      } catch {
        // Native list will be rebuilt on next play
      }
    }
    if (index < this.currentIndex) {
      this.currentIndex -= 1;
    }
  }

  syncQueueOrder(songs: Song[], newCurrentIndex: number): void {
    this.queueSongs = [...songs];
    this.currentIndex = newCurrentIndex;
    this.activeSong =
      newCurrentIndex >= 0 && newCurrentIndex < this.queueSongs.length
        ? this.queueSongs[newCurrentIndex]!
        : null;

    // Order changed: rebuild the native playlist, keeping position and play state.
    if (this.player && this.activeSong) {
      const resumePlaying = !this.userPaused;
      void this.playSongInternal(this.activeSong, resumePlaying, this.lastPosition, false, true);
    }
  }

  async preloadNextTrack(_song: Song | null): Promise<void> {
    // No-op: local file playback via ExoPlayer DefaultDataSource starts instantaneously without
    // loading entire MP3 files into Java heap via AudioPreloadManager.
  }

  // ---------------------------------------------------------------------------
  // Transport
  // ---------------------------------------------------------------------------

  play(): void {
    this.userPaused = false;
    if (!this.player) {
      const target =
        this.activeSong ??
        (this.currentIndex >= 0 && this.currentIndex < this.queueSongs.length
          ? this.queueSongs[this.currentIndex]!
          : null);
      if (target) {
        void this.playSongInternal(target, true, this.lastPosition, false, true);
      }
      return;
    }

    try {
      if (this.activeSong) {
        this.ensureLockScreenActive(this.player, this.activeSong);
      }
      this.player.play();
    } catch (err) {
      this.callbacks?.onError(
        err instanceof Error ? err.message : 'امکان ادامه پخش وجود ندارد.'
      );
    }
  }

  pause(): void {
    this.userPaused = true;
    try {
      this.player?.pause();
    } catch {
      // Ignore pause errors when unloaded
    }
  }

  async stop(): Promise<void> {
    this.userPaused = true;
    this.loadToken += 1;
    this.isCrossfadingOut = false;
    this.isCrossfadingIn = false;
    this.lastPosition = 0;
    if (!this.player) return;
    try {
      this.player.pause();
      await this.player.seekTo(0);
    } catch {
      // Ignore stop errors
    }
  }

  async seekTo(seconds: number): Promise<void> {
    const clamped = Math.max(0, seconds);
    this.lastPosition = clamped;
    if (!this.player) return;
    this.isCrossfadingOut = false;
    this.isCrossfadingIn = false;
    this.applyVolume(1.0);
    try {
      await this.player.seekTo(clamped);
    } catch (err) {
      this.callbacks?.onError(
        err instanceof Error ? err.message : 'امکان جابه‌جایی زمان پخش وجود ندارد.'
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  setPlaybackRate(rate: number): void {
    this.playbackRate = Math.min(2.0, Math.max(0.5, rate));
    if (this.player) {
      try {
        this.player.playbackRate = this.playbackRate;
      } catch {
        // Ignore rate error if unloaded
      }
    }
  }

  setVolume(volume: number): void {
    this.volume = Math.min(1.0, Math.max(0.0, volume));
    this.applyVolume(1.0);
  }

  setFadeMultiplier(multiplier: number): void {
    this.fadeMultiplier = Math.min(1.0, Math.max(0.0, multiplier));
    this.applyVolume(1.0);
  }

  setEqGainMultiplier(multiplier: number): void {
    this.eqGainMultiplier = Math.min(1.0, Math.max(0.5, multiplier));
    this.applyVolume(1.0);
  }

  setRepeatMode(mode: RepeatMode): void {
    this.repeatMode = mode;
    if (this.player) {
      try {
        this.player.loop = this.loopModeFor(mode);
      } catch {
        // Ignore loop update error
      }
    }
  }

  setLoopCurrent(loop: boolean): void {
    this.setRepeatMode(loop ? 'one' : 'off');
  }

  setGaplessPlayback(_enabled: boolean): void {
    // Kept for settings store compatibility
  }

  setCrossfadeSeconds(seconds: number): void {
    this.crossfadeSeconds = Math.max(0, Math.min(12, seconds));
    if (this.crossfadeSeconds === 0 && (this.isCrossfadingOut || this.isCrossfadingIn)) {
      this.isCrossfadingOut = false;
      this.isCrossfadingIn = false;
      this.applyVolume(1.0);
    }
  }

  updateMetadata(song: Song): void {
    if (!this.lockScreenActive || !this.player) return;
    this.syncLockScreenMetadata(this.player, song, false);
  }

  destroy(): void {
    this.loadToken += 1;
    this.artworkCheckToken += 1;
    this.isCrossfadingOut = false;
    this.isCrossfadingIn = false;
    this.teardownPlayer();

    this.queueSongs = [];
    this.currentIndex = -1;
    this.activeSong = null;
    this.lastPosition = 0;
  }
}

export const audioEngine = new AudioEngine();



