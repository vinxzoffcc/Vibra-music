import { NextRequest, NextResponse } from 'next/server';
import {
  getYTMusicClient,
  normalizeSong,
  normalizeVideo,
} from '@/lib/server/ytmusic';
import type { Track } from '@/lib/metrolist/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Finds an alternative, embeddable upload of the SAME song.
 *
 * Some YouTube uploads (notably auto-generated topic/"Song" entries) refuse to
 * play inside the IFrame embed player. When that happens the client asks this
 * endpoint for another upload of the same title so playback can continue on the
 * same track instead of silently jumping to a different song.
 */

function normalizeTitle(value: string): string {
  return value
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function titleTokens(value: string): string[] {
  return normalizeTitle(value)
    .split(' ')
    .filter((token) => token.length > 1);
}

function titleSimilarity(a: string, b: string): number {
  const setA = new Set(titleTokens(a));
  const setB = new Set(titleTokens(b));
  if (setA.size === 0 || setB.size === 0) return 0;
  let overlap = 0;
  for (const token of setA) {
    if (setB.has(token)) overlap += 1;
  }
  return overlap / Math.min(setA.size, setB.size);
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const videoId = (searchParams.get('videoId') || '').trim();
  const title = (searchParams.get('title') || '').trim();
  const artist = (searchParams.get('artist') || '').trim();
  const gl = searchParams.get('gl') || 'ID';

  const exclude = new Set(
    (searchParams.get('exclude') || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
  );
  if (videoId) exclude.add(videoId);

  const query = [title, artist].filter(Boolean).join(' ').trim();
  if (!query) {
    return NextResponse.json({ videoId: null });
  }

  try {
    const yt = await getYTMusicClient({ gl, hl: 'en' });
    const [videos, songs] = await Promise.all([
      yt.searchVideos(query).catch(() => []),
      yt.searchSongs(query).catch(() => []),
    ]);

    // Music-video uploads are far more likely to be embeddable than the
    // auto-generated "Song" art tracks, so rank them first.
    const candidates: Track[] = [
      ...videos.map(normalizeVideo),
      ...songs.map(normalizeSong),
    ];

    const seen = new Set<string>();
    const ranked = candidates.filter((candidate) => {
      if (!candidate.videoId || exclude.has(candidate.videoId)) return false;
      if (seen.has(candidate.videoId)) return false;
      seen.add(candidate.videoId);
      return titleSimilarity(candidate.title, title) >= 0.6;
    });

    const next = ranked[0];
    if (next) {
      return NextResponse.json({
        videoId: next.videoId,
        title: next.title,
        artist: next.artist,
      });
    }
  } catch {
    // fall through to the empty response below
  }

  return NextResponse.json({ videoId: null });
}
