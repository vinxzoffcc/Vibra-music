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

/**
 * The default WEB client now returns SABR-only formats whose URLs are
 * server-side/PO-token gated, so a plain server cannot resolve them. The
 * VISIONOS (and IOS) clients still hand back ordinary, directly playable URLs,
 * so we ask for those explicitly.
 */
const STREAM_CLIENTS = ['VISIONOS', 'IOS'] as const;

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

export async function resolveAudioStream(
  videoId: string
): Promise<ResolvedAudioStream | null> {
  const yt = await getInnertube();

  for (const client of STREAM_CLIENTS) {
    try {
      const info = await yt.getInfo(videoId, { client });
      const data = info.streaming_data;
      if (!data) continue;

      const formats = [
        ...(data.formats || []),
        ...(data.adaptive_formats || []),
      ] as unknown as AudioFormat[];
      const chosen = pickAudio(formats);
      if (!chosen) continue;

      const url = safeUrl(chosen) || (await chosen.decipher(yt.session.player));
      if (!url) continue;

      return {
        url,
        mimeType: chosen.mime_type,
        bitrate: chosen.bitrate,
      };
    } catch {
      // Try the next client before giving up.
    }
  }

  return null;
}
