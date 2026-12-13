import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalize, namesMatch, titlesMatch, checkIdentity, decideTrack, artistReason, remainingBudget, summarize, NYP_ZERO_MIN_USD,
  nameOnlyAllowed, releasesFromLinks, isTrackUrl,
  type TrackOffer,
} from "@/lib/artist/decide";
import { loadCandidates } from "@/lib/artist/spotify";

const offer = (o: Partial<TrackOffer>): TrackOffer => ({ title: "Song", url: "https://x.bandcamp.com/track/song", sellsTrackSeparately: true, currency: "USD", price: 1, ...o });

describe("artist names", () => {
  it("ignores case, accents, punctuation and a leading 'The'", () => {
    expect(namesMatch("The Velvet Underground", "velvet underground")).toBe(true);
    expect(namesMatch("Sigur Rós", "Sigur Ros")).toBe(true);
    expect(namesMatch("Simon & Garfunkel", "Simon and Garfunkel")).toBe(true);
  });
  it("does not match a different band", () => {
    expect(namesMatch("Beach House", "Beach Fossils")).toBe(false);
    expect(namesMatch("", "")).toBe(false);
  });
  it("normalizes", () => expect(normalize("  The  B-52's ")).toBe("b 52 s"));
});

describe("titles", () => {
  it("matches across Spotify/Bandcamp decorations", () => {
    expect(titlesMatch("Space Song (Remastered 2015)", "Space Song")).toBe(true);
    expect(titlesMatch("Myth - Single", "Myth")).toBe(true);
    expect(titlesMatch("Dance Yrself Clean feat. Someone", "Dance Yrself Clean")).toBe(true);
  });
  it("doesn't match short titles by substring", () => expect(titlesMatch("Run", "Running Up That Hill")).toBe(false));
});

describe("identity: same band or just the same name?", () => {
  it("confirms when a title I play is on the page", () =>
    expect(checkIdentity(["Myth", "Teen Dream"], ["Bloom", "Teen Dream"])).toBe("confirmed by title"));
  it("rejects a same-name band whose releases I don't know", () =>
    expect(checkIdentity(["Myth", "Teen Dream"], ["Heavy Riffs Vol. 1"])).toBe("not confirmed"));
  it("falls back to name only when Spotify gives no titles", () => expect(checkIdentity([], ["Anything"])).toBe("name only"));
  it("strict mode refuses name-only matches", () => expect(checkIdentity([], ["Anything"], true)).toBe("not confirmed"));
});

describe("track decision against the $3 budget", () => {
  it("picks a $1 USD single", () => expect(decideTrack(offer({ price: 1 }), 3)).toEqual({ pick: true, amountUsd: 1 }));
  it("picks exactly at the budget", () => expect(decideTrack(offer({ price: 3 }), 3)).toEqual({ pick: true, amountUsd: 3 }));
  it("skips over budget", () => expect(decideTrack(offer({ price: 3.5 }), 3)).toEqual({ pick: false, reason: "over budget" }));
  it("skips album-only tracks", () => expect(decideTrack(offer({ sellsTrackSeparately: false }), 3)).toEqual({ pick: false, reason: "album only" }));
  it("skips non-USD prices instead of guessing a rate", () =>
    expect(decideTrack(offer({ currency: "EUR", price: 1 }), 3)).toEqual({ pick: false, reason: "not priced in USD" }));
  it("pays the name-your-price minimum", () =>
    expect(decideTrack(offer({ nameYourPrice: true, minimumPrice: 2, price: null }), 3)).toEqual({ pick: true, amountUsd: 2 }));
  it(`pays $${NYP_ZERO_MIN_USD} when name-your-price has no minimum`, () =>
    expect(decideTrack(offer({ nameYourPrice: true, minimumPrice: 0, price: null }), 3)).toEqual({ pick: true, amountUsd: NYP_ZERO_MIN_USD }));
  it("skips a name-your-price minimum above the budget", () =>
    expect(decideTrack(offer({ nameYourPrice: true, minimumPrice: 5 }), 3)).toEqual({ pick: false, reason: "over budget" }));
  it("never guesses an unreadable price", () => expect(decideTrack(offer({ price: null }), 3).pick).toBe(false));
  it("treats a missing currency as not USD", () => expect(decideTrack(offer({ currency: null, price: 1 }), 3).pick).toBe(false));
  it("respects a smaller remaining budget", () => expect(decideTrack(offer({ price: 2 }), 1).pick).toBe(false));
});

describe("budget and report", () => {
  it("is the smaller of per-payment and what's left today", () => {
    expect(remainingBudget(3, 3, 0)).toBe(3);
    expect(remainingBudget(3, 3, 2)).toBe(1);
    expect(remainingBudget(3, 3, 3)).toBe(0);
    expect(remainingBudget(3, 3, 42.5)).toBe(0);
  });
  it("prefers 'over budget' as the artist-level reason", () => expect(artistReason(["album only", "over budget"])).toBe("over budget"));
  it("summarizes the run", () => {
    const s = summarize(
      [{ artist: "A", reason: "not on Bandcamp" }, { artist: "B", reason: "not on Bandcamp" }, { artist: "C", reason: "over budget" }],
      { artist: "D", track: "Song", amountUsd: 1 },
    );
    expect(s).toBe('Checked 4 artists: 2 not on Bandcamp, 1 over budget. Picked D, "Song", $1.00.');
    expect(summarize([{ artist: "A", reason: "over budget" }])).toMatch(/nothing was paid/);
  });
});

describe("Spotify export", () => {
  it("loads artists in rank order with the titles I play", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spotify-"));
    fs.writeFileSync(path.join(dir, "artists_short_term.json"), JSON.stringify({ metadata: {}, artists: [{ id: "a1", name: "Beach House", genres: ["dream pop"] }, { id: "a2", name: "Nobody Known" }] }));
    fs.writeFileSync(path.join(dir, "tracks_short_term.json"), JSON.stringify({ metadata: {}, tracks: [{ name: "Myth", album: { name: "Bloom" }, artists: [{ id: "a1", name: "Beach House" }] }] }));
    process.env.SPOTIFY_DATA_DIR = dir;
    const c = loadCandidates();
    delete process.env.SPOTIFY_DATA_DIR;
    expect(c.map((x) => [x.name, x.rank])).toEqual([["Beach House", 1], ["Nobody Known", 2]]);
    expect(c[0].knownTitles.sort()).toEqual(["Bloom", "Myth"]);
    expect(c[1].knownTitles).toEqual([]);
  });
});

describe("after the first live runs", () => {
  it("reports an unreadable price as such, not as album only", () =>
    expect(decideTrack(offer({ price: null }), 3)).toEqual({ pick: false, reason: "price unreadable" }));

  it("refuses name-only when two Bandcamp artists share the name", () => {
    expect(nameOnlyAllowed(2, [])).toBe(false); // two "La Femme"s, nothing to tell them apart
    expect(nameOnlyAllowed(1, [])).toBe(true);
    expect(nameOnlyAllowed(2, ["Sur la planche"])).toBe(true); // titles decide instead
  });

  it("reads real release links and ignores the page's own address", () => {
    const home = "https://kidfrancescoli.bandcamp.com";
    const links = [
      { href: "https://kidfrancescoli.bandcamp.com/music", text: "music" },
      { href: "https://kidfrancescoli.bandcamp.com/album/lovers?from=grid", text: "Lovers\nKid Francescoli" },
      { href: "/track/sunset-blue", text: "Sunset Blue" },
      { href: "https://kidfrancescoli.bandcamp.com/track/sunset-blue", text: "" },
      { href: "https://otherartist.bandcamp.com/track/x", text: "Not theirs" },
      { href: "https://kidfrancescoli.bandcamp.com/track/summer-is-gone", text: "" },
    ];
    expect(releasesFromLinks(links, home)).toEqual([
      { title: "Lovers", url: "https://kidfrancescoli.bandcamp.com/album/lovers", kind: "album" },
      { title: "Sunset Blue", url: "https://kidfrancescoli.bandcamp.com/track/sunset-blue", kind: "track" },
      { title: "summer is gone", url: "https://kidfrancescoli.bandcamp.com/track/summer-is-gone", kind: "track" },
    ]);
    expect(isTrackUrl("https://x.bandcamp.com/music")).toBe(false);
    expect(isTrackUrl("https://x.bandcamp.com/track/a-song")).toBe(true);
  });
});
