# Spotify Humanizer × Support an Indie Artist

**Personal Agents Hackathon, Dec 13 2026.** Built on the [Notte hackathon boilerplate](https://github.com/nottelabs/hackathon-boilerplate).

Every day my agent picks an independent artist I've actually been listening to, finds a single track of theirs on Bandcamp that fits my **$3/day** music budget, tells me a short story about them, and, after I approve, pays them. The payment is **simulated** on ParaBank, a public demo bank: Bandcamp is only read, and no real money moves.

## One run

```
Spotify top artists (my export)
  → Bandcamp scout in a Notte browser (read-only)
      the model reads each page; code decides: same band? single track? USD? within budget?
  → story (facts from the Bandcamp page only)
  → ParaBank Bill Pay by the agent loop, behind the trust gate ($3/payment, $3/day, approval before "Send Payment")
  → report: "Checked 6 artists: 4 album only, 1 not on Bandcamp. Picked Hot Chip, 'Losing My Head (Superpitcher Dub)', $1.29. Paid: …"
```

Everything above is one traceroot trace. Scout steps are `scout.*` spans; the payment is the boilerplate's `chore.*` span with its tool calls.

## Run it

```bash
npm install && cp .env.example .env     # NOTTE_API_KEY, OPENAI_API_KEY, TRACEROOT_API_KEY, MAX_PER_PAYMENT_USD=3, MAX_DAILY_USD=3
npm run dev                             # connect ParaBank once: Connect → log in → "I'm logged in, save it"
npm run chore -- pay-artist-of-the-day  # or pick it in the web app
./smol/run.sh pay-artist-of-the-day     # same run inside a smol microVM (keys stay on the host)
npm run eval-artists -- before          # scout eval against hand-labeled cases (eval/cases.json)
```

Spotify data: `data/spotify/` holds an export from my earlier project, [spotify-humanizer](https://github.com/nina-mir/spotify-humanizer) (top artists and top tracks).

## Trust

- **Code decides who and how much; the model only reads pages.** `lib/artist/decide.ts` is pure and unit tested.
- **Same band, not just the same name:** an artist only counts if one of my Spotify song or album titles appears on their Bandcamp page.
- **No guessing:** prices in other currencies, unreadable prices and album-only tracks are skipped, never converted or assumed.
- **Hard caps before any human is asked:** the boilerplate's trust gate ($3/payment, $3/day), approval before the pay button, and a check that the payee and amount are really on the page.
- **Found and fixed in the boilerplate's spend limit (all with regression tests):** (1) one payment could use two approvals when the agent retried, so a $1.29 payment counted as $2.58; (2) "today" was computed in UTC, so in San Francisco the daily cap reset at 4 pm; (3) a retry of the same payment in the same run was added to the cap a second time.
- **Seen in traces:** the budget shrinking $3.00 → $2.00 → $0.71 after paying Jahan $1.00 and Apparat $1.29, then a run that checked 10 artists and paid nothing (trace `d364fc2d4528477a79fc37df7c9a2e80`); a refusal because the amount wasn't on the bank page yet (`1e78c1671a4ffc4d65b766c306fa62f2`); and, when the bank returned an error, the agent reporting that it could **not** confirm the payment instead of claiming success.

## Evaluation

`npm run eval-artists -- before|after` runs the scout on hand-labeled cases (each checked by hand on Bandcamp) with the cache off and a fixed $3 budget. It reports correct decisions, wrong-band picks and over-budget picks, and writes one traceroot trace per run (tagged `eval` + label, one `eval.case` span per artist with expected / actual / correct).

11 cases, hand-checked on Bandcamp: 5 pick, 5 not priced in USD, 1 not on Bandcamp.

| Run | Change | Correct | Wrong-band picks | Over-budget picks | Trace |
|---|---|---|---|---|---|
| before | first version | **1/11** | 0 | 0 | `a0625bcbf45fbbcc842601a050bc8c41` |
| after 1 | read real `/track/` links from the page; no name-only guess between same-name bands | 2/11 | 0 | 0 | `8ea4d24d6ed044355fc0677fe7d903ad` |
| after 2 | read track pages' full text (the buy box) + load my Spotify song titles for the identity check | **8/11** | 0 | 0 | `aa134be4221f4f6a1e1b8f2c6d60faa2` |

**What the traces showed:** in "before", every "track page" the scout opened was really the artist's `/music` page (the scraped text had no real links, so the model reused the page's own address), so 10 of 11 artists looked "album only". In "after 1" it opened real track pages, but the main-content scrape dropped Bandcamp's buy box, and without my Spotify song titles it couldn't tell same-name artists apart (Bandcamp has 2–4 artists named STRFKR, Apparat, KOMPROMAT…), so it refused to guess.

**The 3 remaining misses are safe misses:** Hot Chip and Cristobal Tapia De Veer → "unsure it's the same band" (none of my Spotify titles appear on their Bandcamp page), La Femme → "album only". In every run, wrong-band picks and over-budget picks stayed at **0**: when the agent is unsure, it skips instead of paying.

**Self-learning, honestly:** the boilerplate writes lessons from each trace into the next run. It helped at first (after a refused approval, the next run filled the amount before asking). Later it learned speed shortcuts ("submit without re-checking") and memorized a one-time element ID from the bank's form. Lessons should describe *how* to do a task, never page-specific IDs or account numbers. That's the next fix.

**Traces:** paid runs `920579af870c62730490aa23138a9d20` (Jahan $1.00) and `194222e6e8fa01968d6af2f9052ee4c1` (Apparat $1.29); full run inside smol `bcff7c478b87044698f7915f2a90f273`.

**Known limitation:** the payment uses ParaBank's shared public demo bank, which wipes users and was returning internal errors late in the day. The agent's behavior there is the honest one: no confirmation, no claim of success.

Proposed benchmark task: [`docs/task-proposal-support-indie-artist.md`](docs/task-proposal-support-indie-artist.md).

## What's mine and what's the boilerplate's

- **Boilerplate (Notte):** web app, Notte profiles and sessions, agent loop, trust gate, approvals, smol script, tracing, lessons.
- **Built today:** `lib/artist/` (Spotify loader, decision rules, Bandcamp scout), `lib/agent/artistOfTheDay.ts` (the chore as one traced run), runtime chores, `scripts/eval-artists.ts`, the spend-limit fixes, tests.
