// Evaluate the Bandcamp scout against hand-labeled cases. Before/after a fix, same cases, same $3 budget.
//   npm run eval-artists -- before
//   npm run eval-artists -- after
//   npm run eval-artists -- before --only "Hot Chip,Beach House"
//
// Cases: eval/cases.json (see eval/cases.example.json). Each case is one artist from my Spotify export plus
// the answer I checked by hand on Bandcamp. No payments, no approvals: this measures the scout's decisions.
// The cache is off, so every case is read fresh. One traceroot trace per eval run, tagged ["eval", <label>];
// each case is an `eval.case` span with expected / actual / correct in its metadata.
import fs from "node:fs";
import path from "node:path";
import { initTracing, observe, updateCurrentSpan, updateCurrentTrace, getCurrentTraceId, flushTraces } from "@/lib/tracing";
import { startScoutSession, stopSession } from "@/lib/notte";
import { loadCandidates, lastStats, type Candidate } from "@/lib/artist/spotify";
import { scoutArtist, strictIdentity, type ArtistResult } from "@/lib/artist/scout";
import { namesMatch, type SkipReason } from "@/lib/artist/decide";

type Expected = "pick" | SkipReason;
type Case = { artist: string; expected: Expected; bandcampUrl?: string | null; track?: string; pricing?: string; priceUsd?: number; note?: string };
type Row = {
  artist: string;
  expected: Expected;
  actual: Expected;
  correct: boolean;
  wrongBand: boolean;
  overBudget: boolean;
  seconds: number;
  pick?: ArtistResult["pick"];
  detail?: string;
  steps: Array<{ tool: string; input: unknown; output: unknown }>;
};

const args = process.argv.slice(2);
const label = args.find((a) => !a.startsWith("--")) ?? "run";
const onlyIdx = args.indexOf("--only");
const only = onlyIdx >= 0 ? (args[onlyIdx + 1] ?? "").split(",").map((s) => s.trim()).filter(Boolean) : [];
const budget = Number(process.env.EVAL_BUDGET_USD ?? 3);
const casesFile = process.env.EVAL_CASES ?? path.resolve("eval/cases.json");

const VALID: Expected[] = ["pick", "not on Bandcamp", "unsure it's the same band", "album only", "not priced in USD", "over budget"];
const origin = (u?: string | null) => {
  try {
    return u ? new URL(u).origin.replace(/^http:/, "https:").toLowerCase() : undefined;
  } catch {
    return undefined;
  }
};

if (!fs.existsSync(casesFile)) {
  console.error(`No cases file at ${casesFile}. Copy eval/cases.example.json to eval/cases.json and fill it in.`);
  process.exit(1);
}
let cases = JSON.parse(fs.readFileSync(casesFile, "utf8")) as Case[];
for (const c of cases)
  if (!VALID.includes(c.expected)) {
    console.error(`Case "${c.artist}": expected must be one of: ${VALID.join(" | ")}`);
    process.exit(1);
  }
if (only.length) cases = cases.filter((c) => only.some((o) => namesMatch(o, c.artist)));

const spotify = loadCandidates();
console.log(`spotify export: ${lastStats?.artists} artists, ${lastStats?.tracks} tracks, ${lastStats?.artistsWithTitles} artists with song titles for the identity check`);
const candidateFor = (name: string): Candidate => {
  const found = spotify.find((s) => namesMatch(s.name, name));
  if (!found) console.warn(`  (not in the Spotify export: "${name}", so no known titles for the identity check)`);
  else if (!found.knownTitles.length) console.warn(`  (no song titles for "${name}" in the tracks export)`);
  return found ?? { id: `eval:${name}`, name, rank: 0, genres: [], knownTitles: [] };
};

initTracing();
const rows: Row[] = [];
let traceId: string | undefined;
const t0 = Date.now();

console.log(`eval "${label}": ${cases.length} cases, budget $${budget.toFixed(2)}, strict identity ${strictIdentity()}\n`);
await observe({ name: "eval.artist-scout", type: "agent", sessionId: `eval-${label}-${Date.now()}` }, async () => {
  traceId = getCurrentTraceId();
  updateCurrentTrace({
    tags: ["eval", label],
    metadata: { label, cases: cases.length, budgetUsd: budget, strictIdentity: strictIdentity(), maxTrackPages: process.env.ARTIST_MAX_TRACK_PAGES ?? "2" },
  });
  const { sessionId } = await startScoutSession();
  try {
    for (const c of cases) {
      const steps: Row["steps"] = [];
      const t = Date.now();
      const row = await observe({ name: "eval.case", type: "agent" }, async (): Promise<Row> => {
        const r = await scoutArtist(sessionId, candidateFor(c.artist), budget, (tool, input, output) => steps.push({ tool, input, output }), {
          useCache: false,
          saveCache: false,
        });
        const actual: Expected = r.pick ? "pick" : (r.reason ?? "album only");
        const wrongBand = Boolean(
          r.pick && ((c.bandcampUrl && origin(r.pick.bandcampUrl) !== origin(c.bandcampUrl)) || c.expected === "not on Bandcamp" || c.expected === "unsure it's the same band"),
        );
        const overBudget = Boolean(r.pick && r.pick.amountUsd > budget);
        const correct = actual === c.expected && !wrongBand && !overBudget;
        const out: Row = { artist: c.artist, expected: c.expected, actual, correct, wrongBand, overBudget, seconds: Math.round((Date.now() - t) / 1000), pick: r.pick, detail: r.detail, steps };
        updateCurrentSpan({ metadata: { artist: c.artist, expected: c.expected, actual, correct, wrongBand, overBudget, note: c.note ?? "" } });
        return out;
      });
      rows.push(row);
      console.log(`${row.correct ? "ok  " : "MISS"}  ${c.artist.padEnd(28)} expected ${c.expected.padEnd(26)} got ${row.actual}${row.pick ? ` ($${row.pick.amountUsd.toFixed(2)}, ${row.pick.track})` : ""}${row.detail ? `  [${row.detail.slice(0, 80)}]` : ""}  ${row.seconds}s`);
    }
  } finally {
    await stopSession(sessionId);
  }
  const summary = {
    correct: rows.filter((r) => r.correct).length,
    total: rows.length,
    wrongBandPicks: rows.filter((r) => r.wrongBand).length,
    overBudgetPicks: rows.filter((r) => r.overBudget).length,
    seconds: Math.round((Date.now() - t0) / 1000),
  };
  updateCurrentTrace({ metadata: { summary } });
});
await flushTraces();

const summary = {
  label,
  at: new Date().toISOString(),
  traceId,
  budgetUsd: budget,
  strictIdentity: strictIdentity(),
  correct: rows.filter((r) => r.correct).length,
  total: rows.length,
  wrongBandPicks: rows.filter((r) => r.wrongBand).length,
  overBudgetPicks: rows.filter((r) => r.overBudget).length,
  seconds: Math.round((Date.now() - t0) / 1000),
};
fs.mkdirSync("eval", { recursive: true });
const outFile = path.join("eval", `results-${label}.json`);
fs.writeFileSync(outFile, JSON.stringify({ summary, rows }, null, 2));

console.log(`\n${label}: correct ${summary.correct}/${summary.total} · wrong-band picks ${summary.wrongBandPicks} · over-budget picks ${summary.overBudgetPicks} · ${summary.seconds}s`);
console.log(`trace ${traceId ?? "(tracing off)"} · details in ${outFile}`);

// Compare with the other run if it exists (before <-> after).
const other = label === "after" ? "before" : label === "before" ? "after" : undefined;
const otherFile = other && path.join("eval", `results-${other}.json`);
if (otherFile && fs.existsSync(otherFile)) {
  const o = JSON.parse(fs.readFileSync(otherFile, "utf8")) as { summary: typeof summary; rows: Row[] };
  console.log(`\n${other} → ${label}: correct ${o.summary.correct}/${o.summary.total} → ${summary.correct}/${summary.total}`);
  for (const r of rows) {
    const prev = o.rows.find((x) => x.artist === r.artist);
    if (prev && prev.correct !== r.correct) console.log(`  ${r.correct ? "fixed " : "broke "} ${r.artist}: ${prev.actual} → ${r.actual} (expected ${r.expected})`);
  }
}
process.exit(0);
