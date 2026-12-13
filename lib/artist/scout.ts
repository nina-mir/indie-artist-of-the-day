// Bandcamp scout: read-only. Opens pages in a Notte browser, the model extracts what's on them,
// and lib/artist/decide.ts decides. It never clicks buy, add to cart or checkout: it only navigates and reads.
import { generateText, Output } from "ai";
import { z } from "zod";
import { model } from "../llm";
import { notte } from "../notte";
import { observe as traced, updateCurrentSpan } from "../tracing";
import { read, update, now } from "../store";
import type { Candidate } from "./spotify";
import {
  checkIdentity, decideTrack, namesMatch, titlesMatch, artistReason, nameOnlyAllowed, releasesFromLinks, isTrackUrl,
  type SkipReason, type TrackOffer, type Identity, type Release,
} from "./decide";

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
const TrackSchema = z.object({
  isTrackPage: z.boolean(),
  sellsTrackSeparately: z.boolean().describe("true only if THIS single track can be bought on its own (e.g. 'Buy Digital Track')"),
  currency: z.string().nullable().describe("ISO code shown with the price, e.g. USD, EUR, GBP"),
  price: z.number().nullable().describe("fixed price of the single track"),
  nameYourPrice: z.boolean().describe("true if the track is 'name your price'"),
  minimumPrice: z.number().nullable().describe("minimum for name-your-price, 0 if none"),
});

/** Real links on the current page, straight from the DOM. The scraped text doesn't reliably keep them. */
const LINKS_JS = `(() => [...document.querySelectorAll('a[href*="/album/"], a[href*="/track/"]')]
  .slice(0, 200).map((a) => ({ href: a.href, text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 200) })))()`;

async function readLinks(sessionId: string): Promise<Array<{ href: string; text: string }>> {
  const r = await notte().sessions.execute(sessionId, { type: "evaluate_js", code: LINKS_JS }).catch(() => undefined);
  const raw = (r?.data as { markdown?: string } | undefined)?.markdown;
  try {
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** All visible text of the current page. Unlike the "main content" scrape, it keeps Bandcamp's buy box. */
async function visibleText(sessionId: string): Promise<string> {
  const r = await notte().sessions.execute(sessionId, { type: "evaluate_js", code: "document.body.innerText" }).catch(() => undefined);
  const raw = (r?.data as { markdown?: string } | undefined)?.markdown ?? "";
  try {
    const v = JSON.parse(raw);
    return typeof v === "string" ? v : raw;
  } catch {
    return raw;
  }
}

/**
 * Open a page and let the model extract `schema` from it.
 * mode "main": Notte's main-content scrape (keeps links, drops sidebars); fine for search and artist pages.
 * mode "full": all visible text; needed for track pages, whose buy box sits outside the main content.
 */
async function readPage<T>(sessionId: string, url: string, schema: z.ZodType<T>, instruction: string, mode: "main" | "full" = "main"): Promise<T> {
  return traced({ name: "scout.read_page", type: "tool" }, async () => {
    updateCurrentSpan({ metadata: { url, mode } });
    const go = await notte().sessions.execute(sessionId, { type: "goto", url });
    if (!go.success) throw new Error(`Could not open ${url}: ${go.message}`);
    let markdown: string;
    if (mode === "full") {
      markdown = (await visibleText(sessionId)).slice(0, 16_000);
      // Evidence in the trace: the lines the price decision is based on.
      const buyLines = markdown.split("\n").filter((l) => /buy|name your price|or more|USD|EUR|GBP|€|£|\$/i.test(l)).slice(0, 12);
      updateCurrentSpan({ metadata: { url, mode, buyLines } });
    } else {
      const page = await notte().sessions.scrape(sessionId, { only_main_content: true });
      markdown = String((page as { markdown?: string }).markdown ?? "").slice(0, 16_000);
    }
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
export type ScoutOptions = { useCache?: boolean; saveCache?: boolean };

export async function scoutArtist(
  sessionId: string,
  c: Candidate,
  budgetUsd: number,
  log: (tool: string, input: unknown, output: unknown) => void,
  opts: ScoutOptions = {},
): Promise<ArtistResult> {
  const { useCache = true, saveCache = true } = opts;
  const cached = useCache ? (read().scoutCache?.[c.id]?.result as ArtistResult | undefined) : undefined;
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
    const exact = search.results.filter((r) => namesMatch(r.name, c.name));
    const matches = exact.slice(0, 2);
    log("scout.search", { artist: c.name }, { results: search.results.map((r) => r.name), matches: exact.map((m) => m.url) });
    if (!matches.length) return { ...base, reason: "not on Bandcamp" };
    if (!nameOnlyAllowed(exact.length, c.knownTitles))
      return { ...base, reason: "unsure it's the same band", detail: `${exact.length} Bandcamp artists are named "${c.name}" and none of my Spotify titles tell them apart` };

    // 2. Same band? Check its releases against the titles I actually play on Spotify.
    let confirmed: { url: string; page: z.infer<typeof ArtistPageSchema>; releases: Release[]; identity: Identity } | undefined;
    for (const m of matches) {
      const home = new URL(abs(m.url, "https://bandcamp.com")).origin;
      const page = await readPage(sessionId, `${home}/music`, ArtistPageSchema, "This is a Bandcamp artist's page. List their releases, location and short bio.");
      // Real links from the DOM; the model's URLs are only a fallback, and never the page's own address.
      let releases = releasesFromLinks(await readLinks(sessionId), home);
      if (!releases.length) releases = releasesFromLinks(page.releases.map((r) => ({ href: r.url, text: r.title })), home);
      const titles = [...releases.map((r) => r.title), ...page.releases.map((r) => r.title)];
      const identity = checkIdentity(c.knownTitles, titles, strictIdentity());
      log("scout.identity", { artist: c.name, url: home }, { identity, releases: releases.length, sample: releases.slice(0, 5) });
      if (identity !== "not confirmed") {
        confirmed = { url: home, page, releases, identity };
        break;
      }
    }
    if (!confirmed) return { ...base, reason: "unsure it's the same band" };

    // 3. Find a single track I can buy within today's budget. Prefer songs I actually listen to.
    const { page, url: home, releases } = confirmed;
    const known = (t: string) => c.knownTitles.some((k) => titlesMatch(k, t));
    let trackLinks: Release[] = releases.filter((r) => r.kind === "track").sort((a, b) => Number(known(b.title)) - Number(known(a.title)));
    if (!trackLinks.length) {
      const album = releases.find((r) => r.kind === "album" && known(r.title)) ?? releases.find((r) => r.kind === "album");
      if (!album) return { ...base, reason: "no track pages found" };
      const go = await notte().sessions.execute(sessionId, { type: "goto", url: album.url });
      if (!go.success) throw new Error(`Could not open ${album.url}: ${go.message}`);
      trackLinks = releasesFromLinks(await readLinks(sessionId), home)
        .filter((r) => r.kind === "track")
        .sort((a, b) => Number(known(b.title)) - Number(known(a.title)));
      log("scout.album", { artist: c.name, album: album.url }, { tracks: trackLinks.length, sample: trackLinks.slice(0, 5) });
      if (!trackLinks.length) return { ...base, reason: "no track pages found" };
    }

    const reasons: SkipReason[] = [];
    for (const t of trackLinks.slice(0, MAX_TRACK_PAGES)) {
      const info = await readPage(
        sessionId,
        t.url,
        TrackSchema,
        `This is a Bandcamp track page. How can this single track be bought, and for how much?
On Bandcamp a track sold on its own shows "Buy Digital Track" followed by a price, for example "$1.29 USD",
or "€1 EUR or more" / "name your price" (then the number is the minimum). The currency code or symbol is next to the price.
If the page only offers the album ("Buy Digital Album") for this track, sellsTrackSeparately is false.`,
        "full",
      );
      const offer: TrackOffer = { title: t.title, url: t.url, ...info, sellsTrackSeparately: isTrackUrl(t.url) && info.sellsTrackSeparately };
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

  if (saveCache)
    update((db) => {
      db.scoutCache ??= {};
      db.scoutCache[c.id] = { at: now(), result };
    });
  return result;
}
