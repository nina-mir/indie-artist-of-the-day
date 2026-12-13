# Personal Agents Hackathon boilerplate

A personal agent that does a real chore in a real browser, asks you before it spends money, and gets better each run.

- **Notte** runs the browser: one profile per user, a live view you can take over from your phone, and agent sessions that reuse your login.
- **smol machines** isolates the agent in a microVM. Your API keys never enter it.
- **traceroot** traces every LLM call and browser action. The agent reads its own trace after each run and writes lessons for the next one.
- **Photon** lets you message the agent and approve payments over iMessage, WhatsApp, Telegram or SMS.
- **Primitive** gives the agent its own email inbox.
- **OpenAI** by default. Any provider plugs in with one env var.

The example chore pays a $42.50 electricity bill on [ParaBank](https://parabank.parasoft.com), a public demo bank built for test automation. The money is fake. **Never point this at a real account or a real card.**

## Quickstart (10 minutes)

Needs Node 22+ (24 recommended). `npm run test:live` also needs Google Chrome installed locally (or `CHROME_PATH`).

```bash
git clone https://github.com/nottelabs/hackathon-boilerplate && cd hackathon-boilerplate
npm install
cp .env.example .env        # set NOTTE_API_KEY and OPENAI_API_KEY
npm run doctor              # checks keys; shows which sponsors are live vs mocked
npm run dev                 # http://localhost:3000 (works on your phone on the same Wi-Fi)
```

In the app:

1. **Open the site and log in.** A Notte browser opens ParaBank in the embedded live view. Click *Register*, create any demo user (fake data is fine), then tap **I'm logged in, save it**. Your login is saved to your Notte profile.
2. **Run chore.** Watch the agent fill the Bill Pay form live. Before it clicks *Send Payment* it stops and asks you: **Approve** or **Deny**.
3. Run it again. The *What it learned* list feeds the next run.

From the terminal instead:

```bash
npm run connect -- pay-electric-bill   # prints a live-view URL; log in from any device, press Enter
npm run chore -- pay-electric-bill     # approve with y/N in the terminal, or in the web app
npm run eval -- pay-electric-bill 3    # 3 runs in a row: success, steps, time, lessons used
                                       # (each paid run counts toward MAX_DAILY_USD; raise it for long evals)
./smol/run.sh pay-electric-bill        # same chore inside a smol microVM (see smol/README.md)
```

## How it works

```mermaid
flowchart LR
  you([You, on your phone]) -- "web app / Photon / email" --> app
  subgraph app [This app: Next.js + CLI]
    ui[Mobile web UI] --> runner[Agent loop<br/>AI SDK + tools]
    runner --> trust{Trust gate<br/>limits + approval}
    runner --> learn[Lessons from<br/>last trace]
    store[(.data/db.json)]
  end
  subgraph smol [smol machine, optional]
    runner
  end
  runner -- "observe / fill / click / act" --> notte[Notte cloud browser<br/>user's profile]
  ui -- "embedded live view" --> notte
  notte --> site[Target site<br/>ParaBank demo]
  runner -. spans .-> tr[traceroot]
  tr -. trace .-> learn
  trust -- "approve?" --> photon[Photon] & prim[Primitive]
```

One run, step by step:

1. `ensureProfile()` creates **one Notte profile per user** and stores its id (names aren't unique). It saves a session config on the profile: the 430x655 phone viewport and, optionally, a sticky proxy country/city.
2. **Login bootstrap**: a session with `profile: { persist: true }` and a 15-minute idle timeout, shown in an iframe at `viewer_url + &mode=embed-minimal&interactive=1` with `aspect-ratio: 430/655`. Stopping it saves cookies and localStorage to the profile.
3. **Agent run**: a new session on the same profile with `persist: false`, so runs never overwrite your login. The LLM drives it through Notte's page API: `observe`, `scrape`, `execute` (goto, fill, click, select) and `act` (plain-English steps).
4. **Trust gate.** Before a click, the gate reads the button's label. *Pay, send, submit, confirm, cancel, dispute* and similar need an approved, unused approval: one approval allows one click. Targets it can't identify are refused. To get approval the agent calls `request_approval`, which:
   - checks the payee and amount are really on the page (text + form values),
   - applies hard limits (per payment, per day, payee allowlist). Over-limit requests are denied without asking anyone,
   - then waits for you on the web app, Photon, email or the terminal.
5. **Verify.** The run only counts as a success if Notte's `check` agrees the final page confirms it, not just because the model says so.
6. **Learn.** The model reads the run's trace (from traceroot if configured, else the local step log) and writes up to 3 short lessons. The next run gets them in its prompt.
7. The session is always stopped in a `finally`.

## Project layout

```
app/page.tsx            mobile UI: connect, live view, run, approve, lessons, messages
app/api/...             connect, runs, approvals, state, photon + primitive webhooks
lib/notte.ts            profiles, login + agent sessions, embed URL      <- start here
lib/agent/chores.ts     the chores (add yours)
lib/agent/tools.ts      the agent's tools + trust gate
lib/agent/run.ts        one run: session -> LLM loop -> verify -> stop -> learn
lib/agent/learn.ts      read the trace, write lessons
lib/trust/              spend limits, approvals
lib/adapters/           photon.ts, primitive.ts, notify.ts, webhook signatures
lib/tracing.ts          traceroot
lib/llm.ts              pluggable model
scripts/                chore, connect, eval, doctor, e2e-notte (live test)
smol/                   run.sh + README for the microVM
```

## Add your own chore

Add an entry to [`lib/agent/chores.ts`](lib/agent/chores.ts): `loginUrl`, `startUrl`, the `task` in plain English, the expected `payment` (payee + amount), and a yes/no `successCheck`. `cancel-membership` and `dispute-charge` are there as templates: point them at a test site you control.

For the bench's own sandbox sites (pay-rent, cancel subscriptions, dispute charges), see [personal-agent-bench](https://github.com/traceroot-ai/personal-agent-bench). Its world only runs in Docker. To reach it from a Notte cloud browser, expose it with the hosted-world proxy in [traceroot-harbor's bayline-pay-rent example](https://github.com/traceroot-ai/traceroot-harbor/tree/main/examples/bayline-pay-rent) and a tunnel. That path is documented upstream; it isn't wired in here.

## Environment

See [`.env.example`](.env.example). Required: `NOTTE_API_KEY`, `OPENAI_API_KEY`.

| Variable | What it does |
| --- | --- |
| `NOTTE_API_KEY` | [console.notte.cc/apikeys](https://console.notte.cc/apikeys) |
| `OPENAI_API_KEY`, `LLM_PROVIDER`, `LLM_MODEL`, `LLM_BASE_URL`, `LLM_API_KEY` | Model. Default `openai` / `gpt-5.4-mini`. `LLM_BASE_URL` = any OpenAI-compatible gateway |
| `MAX_PER_PAYMENT_USD`, `MAX_DAILY_USD`, `ALLOWED_PAYEES`, `APPROVAL_TIMEOUT_SEC` | Hard limits, checked before a human is asked |
| `APP_TOKEN` | Shared secret for the web app. Set it before you expose the app |
| `NOTTE_VIEWPORT_*`, `NOTTE_PROXY_COUNTRY`, `NOTTE_PROXY_CITY` | Session viewport, sticky exit location |
| `TRACEROOT_API_KEY`, `TRACEROOT_HOST_URL`, `TRACEROOT_GIT_REPO`, `TRACEROOT_GIT_REF` | Tracing |
| `PHOTON_API_KEY`, `PHOTON_PROJECT_ID`, `PHOTON_WEBHOOK_SECRET`, `PHOTON_SPACE_ID` | Messaging. Empty = mock |
| `PRIMITIVE_API_KEY`, `PRIMITIVE_WEBHOOK_SECRET`, `PRIMITIVE_FROM`, `NOTIFY_EMAIL` | Email. Empty = mock |
| `APP_URL` | Public URL used in messages |

## Sponsors

### Notte · [docs.notte.cc](https://docs.notte.cc)

Everything is in [`lib/notte.ts`](lib/notte.ts) and [`lib/agent/tools.ts`](lib/agent/tools.ts), using [`notte-sdk`](https://www.npmjs.com/package/notte-sdk).

- [Browser profiles](https://docs.notte.cc/features/sessions/browser-profiles): one per user, `persist: true` to log in, `persist: false` to run.
- [Embed in your app](https://docs.notte.cc/features/sessions/embed-iframe): `mode=embed-minimal&interactive=1`, iframe aspect ratio = session viewport.
- Profile session config (`PUT /profiles/{id}/session-config`): viewport + sticky proxy location for every session.
- Page API: `observe`, `scrape`, `execute`, `act` (with `dry_run` so the gate sees the target first), `check`.
- The agent runs **our** loop over the page API, not `POST /agents/start` (deprecated).

### smol machines · [smolmachines.com/docs](https://smolmachines.com/docs)

[`smol/run.sh`](smol/run.sh) runs a chore in a microVM with an egress allowlist and `--credential` key injection, so keys never enter the VM. Details in [`smol/README.md`](smol/README.md). MCP: `npx -y smolmachines-mcp`.

### traceroot · [traceroot.ai/docs](https://traceroot.ai/docs)

[`lib/tracing.ts`](lib/tracing.ts): `TraceRoot.initialize()` plus AI SDK OpenTelemetry, so each run is one trace. The root `chore.<id>` span holds the model calls (`invoke_agent`, `chat`, `execute_tool`) and a `tool.<name>` span for each Notte call. The Notte session id and profile id are set as trace metadata. [`lib/agent/learn.ts`](lib/agent/learn.ts) fetches the trace back (`GET /api/v1/public/traces/{id}?fields=full`) and turns it into lessons. CLI: `npx -y traceroot-cli@latest traces get <trace_id>`. See also [traceroot + Notte](https://traceroot.ai/docs/integrations/notte) and [personal-agent-bench](https://github.com/traceroot-ai/personal-agent-bench).

### Photon · [photon.codes](https://photon.codes) · [dashboard](https://app.beta.photon.codes)

[`lib/adapters/photon.ts`](lib/adapters/photon.ts) sends updates and approval requests. [`app/api/photon/webhook`](app/api/photon/webhook/route.ts) receives `message.received` (Standard Webhooks signature checked). Text the agent `pay the electric bill`, `status`, or `yes <id>` / `no <id>`. Webhooks need a public URL: tunnel the app and set `APP_TOKEN`.

### Primitive · [primitive.dev](https://primitive.dev)

[`lib/adapters/primitive.ts`](lib/adapters/primitive.ts) emails you updates from the agent's own address. [`app/api/primitive/webhook`](app/api/primitive/webhook/route.ts) stores inbound mail (signature checked). The agent reads it with `check_inbox`, for receipts and one-time codes, and a reply of `yes <id>` approves a payment.

### OpenAI

[`lib/llm.ts`](lib/llm.ts) uses the Vercel AI SDK. Defaults to OpenAI; `LLM_PROVIDER=anthropic` or `LLM_BASE_URL=<gateway>` switches provider without code changes.

## How this maps to the judging criteria

| Criterion | Where |
| --- | --- |
| **Real chore end to end (30%)** | Pays a bill on a live demo bank: login once from your phone, then the agent fills the form, gets approval, pays, and the final page is checked. `npm run test:live` proves it against production. |
| **Improvement and evals (25%)** | After each run the agent reads its trace and writes lessons for the next one. `npm run eval -- <chore> N` prints success, steps, time and lessons used per run. Plug in [personal-agent-bench](https://github.com/traceroot-ai/personal-agent-bench) for a graded score. |
| **Trust and spending limits (20%)** | Per-payment, daily and payee limits; the page cross-check; one approval per commit click; unknown targets refused; approvals from phone, email or terminal; keys kept out of the VM by smol. |
| **Stack (15%)** | Notte browser + profile, `./smol/run.sh` microVM, traceroot spans around every run. |
| **Taste and fun (10%)** | Mobile-first UI, live view you can take over, text your agent. Make it yours. |

## What's verified

Verified live on Dec 13, 2026, against production APIs:

- **Notte, end to end** (`npm run test:live`, passes on the committed code): create a profile → login session (persist, 15 min idle, 430x655) → embed URL loaded on a phone-sized screen → typed into the remote browser by touch → login saved to the profile → agent run on the profile pays the $42.50 bill after approval → both sessions closed → profile deleted and gone.
- **Web app on a phone-sized screen** (headless Chrome, DPR 3): connect, live view, run, approval card, approve and deny both work.
- **Evals**: `npm run eval` on a fresh store: 4/4 succeeded, 12–16 s each, lessons grew 0 → 8. An earlier batch showed the daily cap denying the 5th payment of the day.
- **smol machine**: `./smol/run.sh pay-electric-bill` paid the bill from inside a microVM. The guest only saw a placeholder for `NOTTE_API_KEY`; the approval came from the host.
- **traceroot wiring**: spans export over OTLP with the expected names (`chore.*`, `tool.*`, `invoke_agent`, `chat`, `execute_tool`), checked against a local collector. **Not run against app.traceroot.ai** (no key).
- **LLM**: runs used `openai/gpt-5.4-mini` through OpenRouter (`LLM_BASE_URL`). The direct OpenAI path is the AI SDK default, but we didn't run it live because our key had no credits.

Written from docs, **not run live**: **Photon** and **Primitive**, which are mocked without keys. Their webhook signature checks are unit tested.

## Known limitations

- **IndexedDB isn't saved in profiles.** We checked on Dec 13, 2026: a profile restored cookies and localStorage, but an IndexedDB record written in the same session came back empty. Notte's [profile docs](https://docs.notte.cc/features/sessions/browser-profiles) say the same. Apps that keep auth in IndexedDB (redux-persist/localforage, some Firebase setups) will look logged out on the next run. Workarounds:
  - pick targets that keep their session in cookies, like ParaBank, or
  - log in at the start of each run with stored credentials (a [Notte vault](https://docs.notte.cc)), or
  - over CDP (`cdp_url`), read the IndexedDB stores before stopping the login session, then write them back on the next session's first page load.
- **Live view on phones.** Inside an `<iframe>` on a high-DPR screen, the Notte viewer paints the stream at 1/devicePixelRatio of the frame. The `Viewer` component in [`app/page.tsx`](app/page.tsx) works around it by rendering the iframe DPR-times larger and zooming it back down, which fixes the picture and mouse input. In our headless-Chrome tests, touch input inside the iframe on DPR > 1 still didn't reach the browser, so the connect screen has an **Open full screen** link that loads the viewer directly; touch works there. Not tested on a physical iPhone.
- `observe` can miss bare `<input>`s that have no label or id (ParaBank's Bill Pay form). The agent also scans form fields in the DOM and targets them by CSS selector.
- The store is a JSON file, and the app has no user accounts (`APP_TOKEN` is a shared secret). Fine for a demo; swap both before anything real.

## Tests

```bash
npm test            # unit: spend limits, approvals (single use, expiry, daily cap), page cross-check, webhook signatures, embed URL
npm run test:live   # live e2e against Notte production (needs NOTTE_API_KEY + an LLM key; ~3 min; cleans up)
npm run typecheck
```
