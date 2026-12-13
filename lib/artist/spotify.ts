// Read my Spotify export (saved by my earlier Streamlit app, spotify-humanizer) from data/spotify/.
// artists_short_term.json: { metadata, artists: [Spotify artist objects] }
// tracks_short_term.json:  { metadata, tracks:  [Spotify track objects] }
import fs from "node:fs";
import path from "node:path";

export type Candidate = { id: string; name: string; rank: number; genres: string[]; knownTitles: string[] };

type SpotifyArtist = { id?: string; name?: string; genres?: string[] };
type SpotifyTrack = { name?: string; album?: { name?: string }; artists?: Array<{ id?: string; name?: string }> };

const dir = () => process.env.SPOTIFY_DATA_DIR ?? path.resolve(process.cwd(), "data/spotify");

function readList<T>(file: string, key: string): T[] {
  const p = path.join(dir(), file);
  if (!fs.existsSync(p)) return [];
  const raw = JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
  if (Array.isArray(raw)) return raw as T[];
  const list = (raw as Record<string, unknown>)?.[key];
  return Array.isArray(list) ? (list as T[]) : [];
}

/** Top artists in rank order, each with the track and album titles I actually play (for the identity check). */
export type SpotifyStats = { artists: number; tracks: number; artistsWithTitles: number; tracksFile: string; tracksFileFound: boolean };
export let lastStats: SpotifyStats | undefined;

export function loadCandidates(): Candidate[] {
  const artists = readList<SpotifyArtist>("artists_short_term.json", "artists");
  const tracks = readList<SpotifyTrack>("tracks_short_term.json", "tracks");
  if (!artists.length) throw new Error(`No artists found in ${path.join(dir(), "artists_short_term.json")}`);
  const tracksFile = path.join(dir(), "tracks_short_term.json");
  if (!tracks.length)
    console.warn(`[spotify] no tracks read from ${tracksFile}: the identity check has no song titles, so same-name artists will be skipped`);

  const titles = new Map<string, Set<string>>();
  for (const t of tracks) {
    for (const a of t.artists ?? []) {
      const key = a.id ?? a.name ?? "";
      if (!key) continue;
      const set = titles.get(key) ?? new Set<string>();
      if (t.name) set.add(t.name);
      if (t.album?.name) set.add(t.album.name);
      titles.set(key, set);
    }
  }
  const out = artists
    .filter((a) => a.name)
    .map((a, i) => ({
      id: a.id ?? a.name!,
      name: a.name!,
      rank: i + 1,
      genres: a.genres ?? [],
      knownTitles: [...(titles.get(a.id ?? "") ?? titles.get(a.name!) ?? [])],
    }));
  lastStats = { artists: out.length, tracks: tracks.length, artistsWithTitles: out.filter((c) => c.knownTitles.length).length, tracksFile, tracksFileFound: fs.existsSync(tracksFile) };
  return out;
}
