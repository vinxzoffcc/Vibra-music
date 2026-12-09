import { Innertube, Platform } from 'youtubei.js';

/** Minimal shape of a youtubei.js streaming format we rely on. */
interface AudioFormat {
  has_audio: boolean;
  mime_type: string;
  bitrate: number;
  url: string;
  decipher(player: unknown): Promise<string>;
}

/**
 * Server-only helper that resolves a direct, playable audio stream URL for a
 * YouTube videoId. The URL points at Google's CDN (googlevideo) and is handed
 * to the client as a 302 redirect, so the audio bytes never pass through the
 * serverless function (no Vercel maxDuration truncation).
 */

// youtubei.js ships no JavaScript interpreter, so deciphering (signature) URLs
// throws "you must provide your own JavaScript evaluator" without this. We run
// YouTube's extracted player script through the Function constructor.
Platform.shim.eval = (async (data: { output: string }) =>
  new Function(data.output)()) as unknown as typeof Platform.shim.eval;

let innertubePromise: Promise<Innertube> | null = null;

async function getInnertube(): Promise<Innertube> {
  if (!innertubePromise) {
    innertubePromise = Innertube.create({
      lang: 'en',
      location: 'US',
      retrieve_player: true,
    });
  }
  return innertubePromise;
}

export interface ResolvedAudioStream {
  url: string;
  mimeType: string;
  bitrate: number;
}

/** Per-client diagnostic used by the debug endpoint. */
export interface StreamAttempt {
  client: string;
  status?: string;
  reason?: string;
  audioFormats: number;
  error?: string;
}

export interface ResolveResult {
  url: string | null;
  mimeType?: string;
  bitrate?: number;
  attempts: StreamAttempt[];
}

/**
 * The default WEB client now returns SABR-only formats whose URLs are
 * server-side/PO-token gated, so a plain server cannot resolve them. The
 * VISIONOS / IOS / ANDROID_VR clients still hand back ordinary, directly
 * playable URLs, so we ask for those explicitly.
 */
const STREAM_CLIENTS = ['VISIONOS', 'IOS', 'ANDROID_VR'] as const;

function safeUrl(format: AudioFormat): string {
  try {
    return format.url || '';
  } catch {
    return '';
  }
}

function pickAudio(formats: AudioFormat[]): AudioFormat | null {
  const playable = formats.filter(
    (f) => f.has_audio && !!f.mime_type?.startsWith('audio') && !!safeUrl(f)
  );
  if (playable.length === 0) return null;

  // Prefer AAC/m4a (widest codec support, incl. iOS Safari) then highest bitrate.
  const byBitrate = (a: AudioFormat, b: AudioFormat) => (b.bitrate || 0) - (a.bitrate || 0);
  const m4a = playable.filter((f) => f.mime_type.includes('mp4')).sort(byBitrate);
  const chosen = m4a[0] ?? playable.sort(byBitrate)[0];
  return chosen ?? null;
}

function countAudio(formats: AudioFormat[]): number {
  return formats.filter((f) => f.has_audio && (f.mime_type || '').startsWith('audio')).length;
}

/**
 * Resolve the best playable audio stream, trying several clients. Returns the
 * chosen URL plus a per-client log of what happened (used by the debug mode).
 */
export async function resolveAudioStream(videoId: string): Promise<ResolveResult> {
  const attempts: StreamAttempt[] = [];
  let yt: Innertube;
  try {
    yt = await getInnertube();
  } catch (e) {
    return {
      url: null,
      attempts: [{ client: 'init', audioFormats: 0, error: (e as Error).message }],
    };
  }

  for (const client of STREAM_CLIENTS) {
    try {
      const info = await yt.getInfo(videoId, { client });
      const status = info.playability_status?.status;
      const reason = info.playability_status?.reason;
      const data = info.streaming_data;
      const formats = [
        ...(data?.formats || []),
        ...(data?.adaptive_formats || []),
      ] as unknown as AudioFormat[];
      const audioFormats = countAudio(formats);
      attempts.push({ client, status, reason, audioFormats });

      const chosen = pickAudio(formats);
      if (!chosen) continue;

      const url = safeUrl(chosen) || (await chosen.decipher(yt.session.player));
      if (!url) continue;

      return { url, mimeType: chosen.mime_type, bitrate: chosen.bitrate, attempts };
    } catch (e) {
      attempts.push({ client, audioFormats: 0, error: (e as Error).message });
    }
  }

  return { url: null, attempts };
}
