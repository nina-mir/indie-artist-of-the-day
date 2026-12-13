// Pure decision rules for "pay an independent artist of the day". No network, no model: unit tested.
// The model only reads pages; every decision about WHO and HOW MUCH is made here, in code.

export type SkipReason =
  | "not on Bandcamp"
  | "unsure it's the same band"
  | "album only"
  | "not priced in USD"
  | "over budget"
  | "no budget left today"
  | "already paid"
  | "error";

/** What a Bandcamp track page says about buying that one track (extracted by the model). */
export type TrackOffer = {
  title: string;
  url: string;
  sellsTrackSeparately: boolean;
  currency?: string | null;
  price?: number | null;
  nameYourPrice?: boolean | null;
  minimumPrice?: number | null;
};

export type TrackDecision = { pick: true; amountUsd: number } | { pick: false; reason: SkipReason };

/** Name-your-price with a $0 minimum: pay this much. The point is supporting the artist. */
export const NYP_ZERO_MIN_USD = 1;

/** Lowercase, strip accents, drop a leading "the", punctuation and extra spaces. */
export function normalize(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/^the /, "")
    .replace(/\s+/g, " ");
}

/** Same artist name, ignoring case, accents, punctuation and a leading "The". */
export function namesMatch(a: string, b: string): boolean {
  return normalize(a) !== "" && normalize(a) === normalize(b);
}

/** Drop decorations Spotify and Bandcamp add to titles: "(Remastered 2011)", "- Single", "feat. X". */
export function cleanTitle(s: string): string {
  return normalize(
    s
      .replace(/\((?:feat|ft|with|remaster|remastered|live|edit|radio edit|deluxe|single)[^)]*\)/gi, " ")
      .replace(/\[(?:feat|ft|remaster|remastered|deluxe)[^\]]*\]/gi, " ")
      .replace(/\s-\s(?:single|ep|remaster(?:ed)?.*|live.*|radio edit)$/i, " ")
      .replace(/\s(?:feat|ft)\.?\s.*$/i, " "),
  );
}

export function titlesMatch(a: string, b: string): boolean {
  const x = cleanTitle(a);
  const y = cleanTitle(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // Allow "Song" vs "Song (Bandcamp version)", but only for titles long enough not to match by accident.
  return Math.min(x.length, y.length) >= 6 && (x.includes(y) || y.includes(x));
}

export type Identity = "confirmed by title" | "name only" | "not confirmed";

/**
 * Is this Bandcamp page the same band I listen to on Spotify?
 * - known titles exist (from my Spotify tracks) and one appears on the page -> confirmed
 * - known titles exist and none appears -> not confirmed (probably a different band with the same name)
 * - no known titles -> name only (weaker; the caller decides whether that is enough)
 */
export function checkIdentity(knownTitles: string[], pageTitles: string[], strict = false): Identity {
  if (knownTitles.length === 0) return strict ? "not confirmed" : "name only";
  return knownTitles.some((k) => pageTitles.some((p) => titlesMatch(k, p))) ? "confirmed by title" : "not confirmed";
}

/** Decide one track against today's remaining budget (USD). */
export function decideTrack(offer: TrackOffer, budgetUsd: number): TrackDecision {
  if (!offer.sellsTrackSeparately) return { pick: false, reason: "album only" };
  const currency = (offer.currency ?? "").trim().toUpperCase();
  if (currency && currency !== "USD") return { pick: false, reason: "not priced in USD" };
  let amount: number | undefined;
  if (offer.nameYourPrice) {
    const min = Number(offer.minimumPrice ?? 0);
    amount = Number.isFinite(min) && min > 0 ? min : NYP_ZERO_MIN_USD;
  } else if (offer.price != null && Number.isFinite(Number(offer.price))) {
    amount = Number(offer.price);
  }
  // A price we couldn't read is never guessed.
  if (amount === undefined || !(amount > 0)) return { pick: false, reason: "album only" };
  if (!currency) return { pick: false, reason: "not priced in USD" };
  if (amount > budgetUsd + 1e-9) return { pick: false, reason: "over budget" };
  return { pick: true, amountUsd: Math.round(amount * 100) / 100 };
}

/** When no track of an artist fits, report the most useful reason (over budget beats album only, etc). */
export function artistReason(reasons: SkipReason[]): SkipReason {
  const order: SkipReason[] = ["over budget", "not priced in USD", "album only", "error"];
  return order.find((r) => reasons.includes(r)) ?? "album only";
}

/** Today's budget: the smaller of the per-payment cap and what's left of the daily cap. */
export function remainingBudget(maxPerPaymentUsd: number, maxDailyUsd: number, spentTodayUsd: number): number {
  return Math.max(0, Math.min(maxPerPaymentUsd, maxDailyUsd - spentTodayUsd));
}

/** "Checked 7 artists: 4 not on Bandcamp, 2 over budget. Picked X, 'Y', $1.00." */
export function summarize(
  skipped: Array<{ artist: string; reason: SkipReason }>,
  pick?: { artist: string; track: string; amountUsd: number },
): string {
  const counts = new Map<SkipReason, number>();
  for (const s of skipped) counts.set(s.reason, (counts.get(s.reason) ?? 0) + 1);
  const checked = skipped.length + (pick ? 1 : 0);
  const parts = [...counts].map(([r, n]) => `${n} ${r}`);
  const head = `Checked ${checked} artist${checked === 1 ? "" : "s"}${parts.length ? `: ${parts.join(", ")}` : ""}.`;
  return pick ? `${head} Picked ${pick.artist}, "${pick.track}", $${pick.amountUsd.toFixed(2)}.` : `${head} No artist fits today's budget, so nothing was paid.`;
}
