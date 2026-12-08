import { Innertube } from 'youtubei.js';

/**
 * Server-only helper that resolves a direct, playable audio stream URL for a
 * YouTube videoId. The URL points at Google's CDN (googlevideo) and is handed
 * to the client as a 302 redirect, so the audio bytes never pass through the
 * serverless function (no Vercel maxDuration truncation).
 */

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

export async function resolveAudioStream(
  videoId: string
): Promise<ResolvedAudioStream | null> {
  const yt = await getInnertube();
  const info = await yt.getInfo(videoId);

  const format = info.chooseFormat({ type: 'audio', quality: 'best' });
  if (!format) return null;

  const url = await format.decipher(yt.session.player);
  if (!url) return null;

  return {
    url,
    mimeType: format.mime_type,
    bitrate: format.bitrate,
  };
}
