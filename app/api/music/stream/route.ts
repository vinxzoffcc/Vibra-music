import { NextRequest, NextResponse } from 'next/server';
import { resolveAudioStream } from '@/lib/server/stream';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Resolves the audio stream for a videoId and 302-redirects the client straight
 * to Google's CDN. Used as the <audio> element source so playback works in the
 * background and on the lockscreen without proxying bytes through Vercel.
 */
export async function GET(req: NextRequest) {
  const videoId = req.nextUrl.searchParams.get('videoId');
  if (!videoId) {
    return NextResponse.json({ error: 'videoId is required' }, { status: 400 });
  }

  try {
    const resolved = await resolveAudioStream(videoId);
    if (!resolved?.url) {
      return NextResponse.json({ error: 'stream unavailable' }, { status: 502 });
    }
    return NextResponse.redirect(resolved.url, {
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
