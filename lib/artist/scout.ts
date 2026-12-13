// Bandcamp scout: read-only. Opens pages in a Notte browser, the model extracts what's on them,
// and lib/artist/decide.ts decides. It never clicks buy, add to cart or checkout: it only navigates and reads.
import { generateText, Output } from "ai";
import { z } from "zod";
import { model } from "../llm";
import { notte } from "../notte";
import { observe as traced, updateCurrentSpan } from "../tracing";
import { read, update, now } from "../store";
import type { Candidate } from "./spotify";
import { checkIdentity, decideTrack, namesMatch, titlesMatch, artistReason, type SkipReason, type TrackOffer, type Identity } from "./decide";

export type Pick = {
  artistId: string;
  artist: string;
  bandcampUrl: string;
  track: string;
  trackUrl: string;
  amountUsd: number;
  nameYourPrice: boolean;
  identity: Identity;
  location?: string;
  bio?: string;
};
export type ArtistResult = { artist: string; artistId: string; pick?: Pick; reason?: SkipReason; detail?: string };

const MAX_TRACK_PAGES = Number(process.env.ARTIST_MAX_TRACK_PAGES ?? 2);
/** Require a known Spotify title on the Bandcamp page. Off = a matching name alone is enough. */
export const strictIdentity = () => process.env.ARTIST_STRICT_IDENTITY === "true";

const SearchSchema = z.object({
  results: z
    .array(z.object({ name: z.string(), url: z.string(), location: z.string().nullable(), genre: z.string().nullable() }))
    .describe("ARTIST results only (not albums, tracks, labels or fans), in page order, at most 5"),
});
const ArtistPageSchema = z.object({
  releases: z.array(z.object({ title: z.string(), url: z.string(), kind: z.enum(["album", "track"]) })).describe("releases listed on the page, at most 30"),
  location: z.string().nullable(),
  bio: z.string().nullable().describe("the artist's own short bio, if shown, max 400 characters"),
});
const AlbumSchema = z.object({ tracks: z.array(z.object({ title: z.string(), url: z.string().nullable() })) });
const TrackSchema = z.object({
  isTrackPage: z.boolean(),
  sellsTrackSeparately: z.boolean().describe("true only if THIS single track can be bought on its own (e.g. 'Buy Digital Track')"),
  currency: z.string().nullable().describe("ISO code shown with the price, e.g. USD, EUR, GBP"),
  price: z.number().nullable().describe("fixed price of the single track"),
  nameYourPrice: z.boolean().describe("true if the track is 'name your price'"),
  minimumPrice: z.number().nullable().describe("minimum for name-your-price, 0 if none"),
});

async function readPage<T>(sessionId: string, url: string, schema: z.ZodType<T>, instruction: string): Promise<T> {
  return traced({ name: "scout.read_page", type: "tool" }, async () => {
    updateCurrentSpan({ metadata: { url } });
    const go = await notte().sessions.execute(sessionId, { type: "goto", url });
    if (!go.success) throw new Error(`Could not open ${url}: ${go.message}`);
    const page = await notte().sessions.scrape(sessionId, { only_main_content: true });
    const markdown = String((page as { markdown?: string }).markdown ?? "").slice(0, 16_000);
    const { output } = await generateText({
      model: model(),
      output: Output.object({ schema }),
      prompt: `${instruction}\nOnly report what is on the page. Use absolute URLs (the page is ${url}).\n\nPAGE:\n${markdown}`,
    });
    return output as T;
  });
}

const abs = (u: string, base: string) => {
  try {
    return new URL(u, base).toString();
  } catch {
    return u;
  }
};

/** Scout one artist. Returns a pick or the reason to skip. Cached per Spotify artist id. */
export async function scoutArtist(sessionId: string, c: Candidate, budgetUsd: number, log: (tool: string, input: unknown, output: unknown) => void): Promise<ArtistResult> {
  const cached = read().scoutCache?.[c.id]?.result as ArtistResult | undefined;
  // Budget-dependent results are re-decided; everything else (not on Bandcamp, wrong band) is reused.
  if (cached && cached.reason && !["over budget", "error"].includes(cached.reason)) {
    log("scout.cache", { artist: c.name }, cached);
    return cached;
  }
  if (cached?.pick && cached.pick.amountUsd <= budgetUsd) {
    log("scout.cache", { artist: c.name }, cached);
    return cached;
  }

  const result = await traced({ name: "scout.artist", type: "agent" }, async (): Promise<ArtistResult> => {
    updateCurrentSpan({ metadata: { artist: c.name, spotifyId: c.id, knownTitles: c.knownTitles.slice(0, 10) } });
    const base = { artist: c.name, artistId: c.id };

    // 1. Is there an artist with this exact name on Bandcamp?
    const search = await readPage(sessionId, `https://bandcamp.com/search?q=${encodeURIComponent(c.name)}&item_type=b`, SearchSchema,
      "This is a Bandcamp search results page. List the ARTIST results.");
    const matches = search.results.filter((r) => namesMatch(r.name, c.name)).slice(0, 2);
    log("scout.search", { artist: c.name }, { results: search.results.map((r) => r.name), matches: matches.map((m) => m.url) });
    if (!matches.length) return { ...base, reason: "not on Bandcamp" };

    // 2. Same band? Check its releases against the titles I actually play on Spotify.
    let confirmed: { url: string; page: z.infer<typeof ArtistPageSchema>; identity: Identity } | undefined;
    for (const m of matches) {
      const home = new URL(abs(m.url, "https://bandcamp.com")).origin;
      const page = await readPage(sessionId, `${home}/music`, ArtistPageSchema, "This is a Bandcamp artist's page. List their releases, location and short bio.");
      const identity = checkIdentity(c.knownTitles, page.releases.map((r) => r.title), strictIdentity());
      log("scout.identity", { artist: c.name, url: home }, { identity, releases: page.releases.length });
      if (identity !== "not confirmed") {
        confirmed = { url: home, page, identity };
        break;
      }
    }
    if (!confirmed) return { ...base, reason: "unsure it's the same band" };

    // 3. Find a single track I can buy within today's budget. Prefer songs I actually listen to.
    const { page, url: home } = confirmed;
    const releases = page.releases.map((r) => ({ ...r, url: abs(r.url, home) }));
    const known = (t: string) => c.knownTitles.some((k) => titlesMatch(k, t));
    let trackLinks = releases.filter((r) => r.kind === "track").sort((a, b) => Number(known(b.title)) - Number(known(a.title)));
    if (!trackLinks.length) {
      const album = releases.find((r) => r.kind === "album" && known(r.title)) ?? releases.find((r) => r.kind === "album");
      if (!album) return { ...base, reason: "album only" };
      const al = await readPage(sessionId, album.url, AlbumSchema, "This is a Bandcamp album page. List its tracks with the link to each track page.");
      trackLinks = al.tracks
        .filter((t) => t.url)
        .map((t) => ({ title: t.title, url: abs(t.url!, home), kind: "track" as const }))
        .sort((a, b) => Number(known(b.title)) - Number(known(a.title)));
      if (!trackLinks.length) return { ...base, reason: "album only" };
    }

    const reasons: SkipReason[] = [];
    for (const t of trackLinks.slice(0, MAX_TRACK_PAGES)) {
      const info = await readPage(sessionId, t.url, TrackSchema, "This is a Bandcamp track page. How can this single track be bought, and for how much?");
      const offer: TrackOffer = { title: t.title, url: t.url, ...info, sellsTrackSeparately: info.isTrackPage && info.sellsTrackSeparately };
      const d = decideTrack(offer, budgetUsd);
      log("scout.track", { artist: c.name, track: t.title, url: t.url, budgetUsd }, { offer, decision: d });
      if (d.pick) {
        return {
          ...base,
          pick: {
            artistId: c.id, artist: c.name, bandcampUrl: home, track: t.title, trackUrl: t.url, amountUsd: d.amountUsd,
            nameYourPrice: Boolean(info.nameYourPrice), identity: confirmed.identity,
            location: page.location ?? undefined, bio: page.bio ?? undefined,
          },
        };
      }
      reasons.push(d.reason);
    }
    return { ...base, reason: artistReason(reasons) };
  }).catch((e): ArtistResult => ({ artist: c.name, artistId: c.id, reason: "error", detail: e instanceof Error ? e.message : String(e) }));

  update((db) => {
    db.scoutCache ??= {};
    db.scoutCache[c.id] = { at: now(), result };
  });
  return result;
}
