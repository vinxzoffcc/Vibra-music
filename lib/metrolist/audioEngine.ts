/**
 * HTMLAudioElement-backed playback engine.
 *
 * The whole app is written against the classic YouTube IFrame player shape
 * (loadVideoById / playVideo / pauseVideo / seekTo / getPlayerState ...).
 * This engine implements that exact surface but streams a plain audio file
 * through a native <audio> element, so playback keeps running in the
 * background and on the Android lockscreen (the OS treats it as real media).
 */

export const YT_PLAYER_STATE = {
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
} as const;

export interface PlayerEngineEvents {
  onReady?: (ev: { target: AudioPlayerEngine }) => void;
  onStateChange?: (ev: { data: number; target: AudioPlayerEngine }) => void;
  onError?: (ev: { target: AudioPlayerEngine }) => void;
}

export interface AudioPlayerEngineOptions {
  events?: PlayerEngineEvents;
  volume?: number; // 0..100
  muted?: boolean;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(1, value));
}

export class AudioPlayerEngine {
  private audio: HTMLAudioElement;
  private events: PlayerEngineEvents;
  private videoId: string | null = null;
  private destroyed = false;
  private lastState: number = YT_PLAYER_STATE.UNSTARTED;

  constructor(opts: AudioPlayerEngineOptions = {}) {
    this.events = opts.events ?? {};
    const audio = new Audio();
    audio.preload = 'auto';
    audio.autoplay = false;
    if (typeof opts.volume === 'number') audio.volume = clamp01(opts.volume / 100);
    if (typeof opts.muted === 'boolean') audio.muted = opts.muted;
    this.audio = audio;

    audio.addEventListener('playing', this.handlePlaying);
    audio.addEventListener('pause', this.handlePause);
    audio.addEventListener('waiting', this.handleWaiting);
    audio.addEventListener('stalled', this.handleWaiting);
    audio.addEventListener('ended', this.handleEnded);
    audio.addEventListener('error', this.handleError);

    queueMicrotask(() => {
      if (!this.destroyed) this.events.onReady?.({ target: this });
    });
  }

  private emit(state: number) {
    if (this.destroyed || this.lastState === state) return;
    this.lastState = state;
    this.events.onStateChange?.({ data: state, target: this });
  }

  private handlePlaying = () => this.emit(YT_PLAYER_STATE.PLAYING);

  private handlePause = () => {
    if (this.audio.ended) return;
    this.emit(YT_PLAYER_STATE.PAUSED);
  };

  private handleWaiting = () => this.emit(YT_PLAYER_STATE.BUFFERING);

  private handleEnded = () => this.emit(YT_PLAYER_STATE.ENDED);

  private handleError = () => this.events.onError?.({ target: this });

  loadVideoById(videoId: string) {
    if (this.destroyed) return;
    if (this.videoId === videoId && this.audio.src) {
      void this.audio.play().catch(() => {});
      return;
    }
    this.videoId = videoId;
    this.audio.src = `/api/music/stream?videoId=${encodeURIComponent(videoId)}`;
    this.emit(YT_PLAYER_STATE.BUFFERING);
    try {
      this.audio.load();
    } catch {
      // ignore
    }
    void this.audio.play().catch(() => {
      this.emit(YT_PLAYER_STATE.PAUSED);
    });
  }

  cueVideoById(videoId: string) {
    if (this.destroyed) return;
    this.videoId = videoId;
    this.audio.src = `/api/music/stream?videoId=${encodeURIComponent(videoId)}`;
    try {
      this.audio.load();
    } catch {
      // ignore
    }
    this.emit(YT_PLAYER_STATE.CUED);
  }

  playVideo() {
    if (this.destroyed) return;
    void this.audio.play().catch(() => {});
  }

  pauseVideo() {
    if (this.destroyed) return;
    this.audio.pause();
  }

  seekTo(seconds: number) {
    if (this.destroyed) return;
    try {
      this.audio.currentTime = Math.max(0, seconds);
    } catch {
      // seeking before metadata is ready may throw — ignore
    }
  }

  setVolume(volume: number) {
    if (this.destroyed) return;
    this.audio.volume = clamp01(volume / 100);
  }

  mute() {
    if (this.destroyed) return;
    this.audio.muted = true;
  }

  unMute() {
    if (this.destroyed) return;
    this.audio.muted = false;
  }

  setPlaybackRate(rate: number) {
    if (this.destroyed) return;
    if (Number.isFinite(rate) && rate > 0 && rate <= 4) {
      this.audio.playbackRate = rate;
    }
  }

  getCurrentTime(): number {
    return this.audio.currentTime || 0;
  }

  getDuration(): number {
    const d = this.audio.duration;
    return Number.isFinite(d) && d > 0 ? d : 0;
  }

  getPlayerState(): number {
    return this.lastState;
  }

  getIframe(): HTMLIFrameElement | null {
    return null;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    const audio = this.audio;
    audio.removeEventListener('playing', this.handlePlaying);
    audio.removeEventListener('pause', this.handlePause);
    audio.removeEventListener('waiting', this.handleWaiting);
    audio.removeEventListener('stalled', this.handleWaiting);
    audio.removeEventListener('ended', this.handleEnded);
    audio.removeEventListener('error', this.handleError);
    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    } catch {
      // ignore
    }
  }
}

interface YouTubeIframeApi {
  Player: new (
    el: string | HTMLElement,
    opts: Record<string, unknown>
  ) => { destroy?: () => void };
}

/**
 * Lazily loads the official YouTube IFrame API script. Only used by the
 * optional foreground "Video Stage" — audio playback never depends on it.
 */
export function ensureYouTubeIframeApi(): Promise<void> {
  if (typeof window === 'undefined') return Promise.reject(new Error('no window'));
  const w = window as unknown as {
    YT?: YouTubeIframeApi;
    onYouTubeIframeAPIReady?: () => void;
  };
  if (w.YT?.Player) return Promise.resolve();

  return new Promise((resolve) => {
    const previous = w.onYouTubeIframeAPIReady;
    w.onYouTubeIframeAPIReady = () => {
      previous?.();
      resolve();
    };
    const existing = document.querySelector(
      'script[src="https://www.youtube.com/iframe_api"]'
    );
    if (!existing) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.async = true;
      document.head.appendChild(tag);
    }
  });
}
