import { NextRequest, NextResponse } from 'next/server';
import { parseLrcLyrics } from '@/lib/metrolist/lyrics';
import type { LyricsPayload } from '@/lib/metrolist/types';
import { getYTMusicClient } from '@/lib/server/ytmusic';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const LRCLIB_HEADERS = {
  'User-Agent': 'SonoraMusicWeb/1.0 (https://github.com)',
};

/**
 * YouTube video titles are messy ("Song by Artist", "Artist - Song",
 * "Song (Official Video)"). Build clean track-name candidates so LRCLIB's
 * exact-match lookup can still hit instead of returning no lyrics.
 */
function buildTitleCandidates(rawTitle: string, rawArtist: string): string[] {
  const strip = (value: string) =>
    value
      .replace(/\s*[([][^)\]]*[)\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const artistLc = rawArtist.split(/,|feat\.|ft\./i)[0].trim().toLowerCase();
  const base = strip(rawTitle);
  const candidates: string[] = [];
  const add = (value: string) => {
    const clean = strip(value);
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };

  add(base);

  // "Song by Artist" -> "Song"
  const byMatch = base.match(/^(.*?)\s+by\s+.+$/i);
  if (byMatch) add(byMatch[1]);

  // "Artist - Song" / "Song - Artist"
  for (const sep of [' - ', ' \u2013 ', ' \u2014 ']) {
    if (!base.includes(sep)) continue;
    const [left, right] = base.split(sep).map((part) => part.trim());
    if (!left || !right) continue;
    if (artistLc && left.toLowerCase().includes(artistLc)) add(right);
    else if (artistLc && right.toLowerCase().includes(artistLc)) add(left);
    else {
      add(left);
      add(right);
    }
  }

  return candidates.slice(0, 5);
}

async function fetchLrclib(
  trackName: string,
  artistName: string,
  duration: number
): Promise<LyricsPayload | null> {
  // Try with the known duration first, then without (video durations often
  // differ slightly from the canonical release and would 404).
  const durations: (number | null)[] = duration > 0 ? [duration, null] : [null];

  for (const dur of durations) {
    try {
      const url = new URL('https://lrclib.net/api/get');
      url.searchParams.set('track_name', trackName);
      if (artistName) url.searchParams.set('artist_name', artistName);
      if (dur) url.searchParams.set('duration', String(Math.round(dur)));

      const res = await fetch(url.toString(), {
        headers: LRCLIB_HEADERS,
        signal: AbortSignal.timeout(4500),
      });
      if (!res.ok) continue;

      const data = (await res.json()) as {
        syncedLyrics?: string;
        plainLyrics?: string;
      };

      if (data.syncedLyrics) {
        const lines = parseLrcLyrics(data.syncedLyrics);
        if (lines.length > 0) {
          return {
            synced: true,
            lines,
            plainText: data.plainLyrics || lines.map((l) => l.text).join('\n'),
            source: 'lrclib',
          };
        }
      }
      if (data.plainLyrics) {
        return {
          synced: false,
          lines: [],
          plainText: data.plainLyrics,
          source: 'lrclib',
        };
      }
    } catch {
      // Try the next duration/attempt
    }
  }

  return null;
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const videoId = (searchParams.get('videoId') || '').trim();
  const title = (searchParams.get('title') || '').trim();
  const artist = (searchParams.get('artist') || '').trim();
  const duration = Number(searchParams.get('duration') || '0');

  if (!videoId) {
    return NextResponse.json<LyricsPayload>({
      synced: false,
      lines: [],
      plainText: null,
      source: 'none',
    });
  }

  // 1. Try YouTube Music timed lyrics first
  try {
    const yt = await getYTMusicClient();
    const timed = await yt.getTimedLyrics(videoId);
    if (timed && timed.length > 0) {
      return NextResponse.json<LyricsPayload>({
        synced: true,
        lines: timed.map((t) => ({
          timeSec: t.startTime / 1000,
          text: t.text,
        })),
        plainText: timed.map((t) => t.text).join('\n'),
        source: 'ytmusic',
      });
    }
  } catch {
    // Fallback to LRCLIB below
  }

  // 2. Try LRCLIB (same synced lyrics source Metrolist uses!)
  if (title) {
    const cleanArtist = artist.split(/,|feat\.|ft\./i)[0].trim();
    for (const candidate of buildTitleCandidates(title, artist)) {
      const match = await fetchLrclib(candidate, cleanArtist, duration);
      if (match) return NextResponse.json<LyricsPayload>(match);
    }
  }

  // 3. Fallback to plain YouTube Music lyrics
  try {
    const yt = await getYTMusicClient();
    const plainLines = await yt.getLyrics(videoId);
    if (plainLines && plainLines.length > 0) {
      return NextResponse.json<LyricsPayload>({
        synced: false,
        lines: [],
        plainText: plainLines.join('\n'),
        source: 'ytmusic',
      });
    }
  } catch {
    // No lyrics found
  }

  return NextResponse.json<LyricsPayload>({
    synced: false,
    lines: [],
    plainText: null,
    source: 'none',
  });
}
