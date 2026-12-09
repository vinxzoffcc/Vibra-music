import { NextRequest, NextResponse } from 'next/server';
import { resolveAudioStream } from '@/lib/server/stream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Resolves the audio stream for a videoId and 302-redirects the client straight
 * to Google's CDN. Used as the <audio> element source so playback works in the
 * background and on the lockscreen without proxying bytes through Vercel.
 *
 * Debug mode: append `&debug=1` to get JSON diagnostics instead of a redirect —
 * handy for checking from a phone browser whether resolution works at all.
 */
export async function GET(req: NextRequest) {
  const videoId = req.nextUrl.searchParams.get('videoId');
  const debug = req.nextUrl.searchParams.get('debug') === '1';

  if (!videoId) {
    return NextResponse.json({ error: 'videoId is required' }, { status: 400 });
  }

  try {
    const result = await resolveAudioStream(videoId);

    if (debug) {
      let host = '';
      try {
        host = result.url ? new URL(result.url).host : '';
      } catch {
        host = '';
      }
      return NextResponse.json(
        {
          ok: !!result.url,
          videoId,
          mimeType: result.mimeType,
          bitrate: result.bitrate,
          host,
          urlPreview: result.url ? result.url.slice(0, 120) : null,
          attempts: result.attempts,
        },
        { headers: { 'cache-control': 'no-store' } }
      );
    }

    if (!result.url) {
      return NextResponse.json({ error: 'stream unavailable' }, { status: 502 });
    }
    return NextResponse.redirect(result.url, {
      status: 302,
      headers: { 'cache-control': 'no-store' },
    });
  } catch {
    return NextResponse.json(
      { error: 'stream resolution failed' },
      { status: 502 }
    );
  }
}
