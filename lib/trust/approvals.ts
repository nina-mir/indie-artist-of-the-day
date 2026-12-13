// Human-in-the-loop approvals. The agent blocks here until someone approves from the web UI,
// a Photon message ("yes <id>"), or the terminal. Hard spend limits run first.
import { config } from "../config";
import { read, update, id, now, type Approval } from "../store";
import { checkSpend } from "./policy";
import { notify } from "../adapters/notify";

export type ApprovalInput = { runId: string; action: string; payee: string; amountUsd: number; reason: string };

function paymentKey({ runId, payee, amountUsd }: ApprovalInput): string {
  return JSON.stringify([runId, payee.toLowerCase(), amountUsd]);
}

export function spentTodayUsd(exclude?: ApprovalInput): number {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: config.trust.userTimezone });
  const today = day.format(new Date());
  const seen = new Set<string>();
  if (exclude) seen.add(paymentKey(exclude));
  let total = 0;
  for (const a of read().approvals) {
    if (a.status !== "approved" || !a.used || day.format(new Date(a.createdAt)) !== today) continue;
    const key = paymentKey(a);
    if (seen.has(key)) continue;
    seen.add(key);
    total += a.amountUsd;
  }
  return total;
}

export function decide(approvalId: string, approve: boolean, by: string): Approval | undefined {
  return update((db) => {
    const a = db.approvals.find((x) => x.id === approvalId || x.id.endsWith(approvalId));
    if (!a || a.status !== "pending") return a;
    a.status = approve ? "approved" : "denied";
    a.decidedBy = by;
    a.decidedAt = now();
    return a;
  });
}

/** Returns the approved, unused approval for this run (if any) and marks it used. One approval = one commit click. */
export function consumeApproval(runId: string): Approval | undefined {
  return update((db) => {
    const a = db.approvals.find((x) => x.runId === runId && x.status === "approved" && !x.used);
    if (a) a.used = true;
    return a;
  });
}

export async function requestApproval(input: ApprovalInput, opts: { waitMs?: number; pollMs?: number } = {}): Promise<Approval> {
  // checkSpend adds the requested amount, so omit any prior use of this payment.
  const limit = checkSpend(input, spentTodayUsd(input), config.trust);
  const approval: Approval = { id: id("apr"), ...input, status: "pending", createdAt: now() };
  if (!limit.ok) {
    approval.status = "denied";
    approval.decidedBy = `policy: ${limit.reason}`;
    approval.decidedAt = now();
  }
  update((db) => void db.approvals.push(approval));
  if (approval.status === "denied") return approval;

  const short = approval.id.slice(-6);
  await notify(
    `Approve ${input.action}: $${input.amountUsd.toFixed(2)} to ${input.payee}?\n${input.reason}\n` +
      `Reply "yes ${short}" or "no ${short}", or open ${config.appUrl}`,
  );

  const deadline = Date.now() + (opts.waitMs ?? config.trust.approvalTimeoutSec * 1000);
  while (Date.now() < deadline) {
    const a = read().approvals.find((x) => x.id === approval.id)!;
    if (a.status !== "pending") return a;
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 1000));
  }
  return update((db) => {
    const a = db.approvals.find((x) => x.id === approval.id)!;
    if (a.status === "pending") Object.assign(a, { status: "expired", decidedAt: now() });
    return a;
  });
}
