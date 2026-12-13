// "Support an independent artist I listen to", end to end, as ONE traced run:
//   Spotify top artists (my export) -> Bandcamp scout in a Notte browser (read-only, decisions in code)
//   -> story -> simulated payment on ParaBank by the normal agent loop, behind the trust gate.
// Real money never moves: Bandcamp is only read; the payment happens in ParaBank's demo bank.
import { generateText } from "ai";
import { model } from "../llm";
import { startScoutSession, stopSession } from "../notte";
import { initTracing, observe, updateCurrentTrace, getCurrentTraceId, flushTraces } from "../tracing";
import { read, update, id, now, type Run } from "../store";
import { config } from "../config";
import { notify } from "../adapters/notify";
import { spentTodayUsd } from "../trust/approvals";
import { getChore, setRuntimeChore, type Chore } from "./chores";
import { runChoreWith, type RunOptions } from "./run";
import { loadCandidates } from "../artist/spotify";
import { scoutArtist, type Pick } from "../artist/scout";
import { remainingBudget, summarize, type SkipReason } from "../artist/decide";

export const ARTIST_CHORE_ID = "pay-artist-of-the-day";
/** Stable id for the payment step, so lessons from earlier payments carry over to the next artist. */
export const PAY_CHORE_ID = "pay-artist-parabank";

const PARABANK_LOGIN = "https://parabank.parasoft.com/parabank/index.htm";
const PARABANK_BILLPAY = "https://parabank.parasoft.com/parabank/billpay.htm";

/** 2–3 playful sentences, using only facts we actually read. */
async function tellStory(p: Pick, genres: string[]): Promise<string> {
  const facts = {
    artist: p.artist,
    track: p.track,
    location: p.location ?? null,
    bio: p.bio ?? null,
    spotifyGenres: genres,
    priceUsd: p.amountUsd,
    nameYourPrice: p.nameYourPrice,
  };
  const { text } = await generateText({
    model: model(),
    prompt: `Write 2-3 short, playful sentences introducing today's independent artist to their listener.
Use ONLY these facts; if a fact is null, don't mention it and don't invent one. No hashtags.
${JSON.stringify(facts)}`,
  });
  return text.trim();
}

function buildPayChore(p: Pick, story: string): Chore {
  const amount = p.amountUsd.toFixed(2);
  const reason = `"${p.track}" on Bandcamp${p.nameYourPrice ? " (name your price)" : ""}. ${story}`.replace(/\s+/g, " ").slice(0, 280);
  return {
    id: PAY_CHORE_ID,
    title: `Pay ${p.artist} for "${p.track}" (ParaBank demo)`,
    loginUrl: PARABANK_LOGIN,
    startUrl: PARABANK_BILLPAY,
    task: [
      `Send a small support payment to the independent artist ${p.artist} for their track "${p.track}", using the Bill Pay form.`,
      `Payee: ${p.artist}, 1 Indie Way, San Francisco, CA 94110, phone 4155550123, account number 556677.`,
      `Amount: ${amount}. Pay from my first account.`,
      `When you call request_approval, use action "artist support payment", payee exactly "${p.artist}", amountUsd ${amount}, and this reason: ${JSON.stringify(reason)}`,
      "If you see a login form instead of Bill Pay, stop and tell me to reconnect the site. Never guess credentials.",
    ].join("\n"),
    payment: { payee: p.artist, amountUsd: p.amountUsd },
    successCheck: `Does the page confirm that the bill payment to ${p.artist} was completed?`,
  };
}

export async function runArtistOfTheDay(opts: RunOptions = {}): Promise<Run> {
  initTracing();
  const userId = opts.userId ?? "me";
  const run: Run = { id: id("run"), userId, choreId: ARTIST_CHORE_ID, status: "running", steps: [], startedAt: now() };
  update((db) => void db.runs.push(run));
  const current = () => read().runs.find((r) => r.id === run.id)!;
  const patch = (p: Partial<Run>) => update((db) => Object.assign(db.runs.find((r) => r.id === run.id)!, p));
  const log = (tool: string, input: unknown, output: unknown) =>
    update((db) => void db.runs.find((r) => r.id === run.id)?.steps.push({ at: now(), tool, input, output }));

  await observe({ name: `chore.${ARTIST_CHORE_ID}`, type: "agent", userId, sessionId: run.id }, async () => {
    patch({ traceId: getCurrentTraceId() });
    try {
      // Budget first: the hard caps decide how much the scout may even look for.
      const spent = spentTodayUsd();
      const budget = remainingBudget(config.trust.maxPerPaymentUsd, config.trust.maxDailyUsd, spent);
      updateCurrentTrace({ tags: [ARTIST_CHORE_ID], metadata: { budgetUsd: budget, spentTodayUsd: spent } });
      log("budget", { maxPerPaymentUsd: config.trust.maxPerPaymentUsd, maxDailyUsd: config.trust.maxDailyUsd, spentTodayUsd: spent }, { budgetUsd: budget });
      if (budget <= 0) {
        const summary = `No budget left today: $${spent.toFixed(2)} of $${config.trust.maxDailyUsd.toFixed(2)} already spent. Nothing was paid.`;
        patch({ status: "failed", summary });
        opts.onStart?.(current());
        return;
      }

      const paid = new Set((read().paidArtists ?? []).map((p) => p.artistId));
      const max = Number(process.env.ARTIST_MAX_CANDIDATES ?? 10);
      const all = loadCandidates();
      const candidates = all.filter((c) => !paid.has(c.id)).slice(0, max);
      log("candidates", { fromSpotify: all.length, alreadyPaid: paid.size, max }, { names: candidates.map((c) => c.name) });

      const { sessionId, viewerUrl } = await startScoutSession();
      patch({ sessionId, viewerUrl });
      updateCurrentTrace({ metadata: { scoutSessionId: sessionId } });
      opts.onStart?.(current());
      await notify(`Looking for today's independent artist on Bandcamp. Budget: $${budget.toFixed(2)}. Watch live: ${config.appUrl}`);

      const skipped: Array<{ artist: string; reason: SkipReason }> = [];
      let pick: Pick | undefined;
      try {
        for (const c of candidates) {
          const r = await scoutArtist(sessionId, c, budget, log);
          if (r.pick) {
            pick = r.pick;
            break;
          }
          skipped.push({ artist: c.name, reason: r.reason ?? "error" });
        }
      } finally {
        await stopSession(sessionId);
      }

      const report = summarize(skipped, pick && { artist: pick.artist, track: pick.track, amountUsd: pick.amountUsd });
      log("report", {}, { report, skipped, pick });
      updateCurrentTrace({ metadata: { report } });
      if (!pick) {
        patch({ status: "failed", summary: report });
        return;
      }

      const genres = all.find((c) => c.id === pick!.artistId)?.genres ?? [];
      const story = await tellStory(pick, genres).catch(() => "");
      log("story", { artist: pick.artist }, { story });
      await notify(`🎵 Artist of the day: ${pick.artist}, "${pick.track}", $${pick.amountUsd.toFixed(2)}.\n${story}\n${pick.trackUrl}`);

      // The payment is the normal agent loop on ParaBank, behind the unchanged trust gate.
      setRuntimeChore(buildPayChore(pick, story));
      const payRun = await runChoreWith(getChore(PAY_CHORE_ID), { ...opts, userId });
      if (payRun.status === "succeeded") {
        update((db) => {
          db.paidArtists ??= [];
          db.paidArtists.push({ artistId: pick!.artistId, name: pick!.artist, track: pick!.track, amountUsd: pick!.amountUsd, runId: payRun.id, at: now() });
        });
      }
      patch({
        status: payRun.status === "succeeded" ? "succeeded" : "failed",
        summary: `${report} ${payRun.status === "succeeded" ? "Paid" : "Payment not completed"}: ${payRun.summary ?? payRun.error ?? ""}`.trim(),
        error: payRun.status === "succeeded" ? undefined : payRun.error,
      });
    } catch (e) {
      patch({ status: "failed", error: e instanceof Error ? e.message : String(e) });
    } finally {
      patch({ endedAt: now() });
    }
  });

  await flushTraces();
  return current();
}
