import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Isolated store + mocked channels for each test.
beforeEach(() => {
  vi.resetModules();
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "hb-"));
  process.env.MAX_PER_PAYMENT_USD = "100";
  process.env.MAX_DAILY_USD = "120";
  process.env.PHOTON_MOCK = "1";
  process.env.PRIMITIVE_MOCK = "1";
});

const load = async () => ({ ...(await import("@/lib/trust/approvals")), ...(await import("@/lib/store")) });

describe("approvals", () => {
  it("denies over-limit requests without asking anyone", async () => {
    const { requestApproval } = await load();
    const a = await requestApproval({ runId: "r1", action: "bill payment", payee: "X", amountUsd: 500, reason: "" }, { waitMs: 50 });
    expect(a.status).toBe("denied");
    expect(a.decidedBy).toMatch(/per-payment limit/);
  });

  it("waits for a human, then the approval can be used exactly once", async () => {
    const { requestApproval, decide, consumeApproval, read } = await load();
    const pending = requestApproval({ runId: "r2", action: "bill payment", payee: "X", amountUsd: 40, reason: "" }, { waitMs: 5000, pollMs: 20 });
    await new Promise((r) => setTimeout(r, 100));
    const id = read().approvals[0].id;
    decide(id.slice(-6), true, "test");
    expect((await pending).status).toBe("approved");
    expect(consumeApproval("r2")?.id).toBe(id);
    expect(consumeApproval("r2")).toBeUndefined();
  });

  it("expires when nobody answers", async () => {
    const { requestApproval } = await load();
    const a = await requestApproval({ runId: "r3", action: "x", payee: "X", amountUsd: 1, reason: "" }, { waitMs: 60, pollMs: 20 });
    expect(a.status).toBe("expired");
  });

  it("counts used approvals against the daily limit", async () => {
    const { requestApproval, decide, consumeApproval, read } = await load();
    const p = requestApproval({ runId: "r4", action: "x", payee: "X", amountUsd: 90, reason: "" }, { waitMs: 5000, pollMs: 20 });
    await new Promise((r) => setTimeout(r, 100));
    decide(read().approvals[0].id, true, "test");
    await p;
    consumeApproval("r4");
    const second = await requestApproval({ runId: "r5", action: "x", payee: "X", amountUsd: 40, reason: "" }, { waitMs: 50 });
    expect(second.status).toBe("denied");
    expect(second.decidedBy).toMatch(/daily limit/);
  });
});

describe("spentTodayUsd", () => {
  const payment = {
    runId: "r1", action: "payment", payee: "Artist", amountUsd: 1.29,
    reason: "", status: "approved", used: true,
  } as const;

  it("counts retries once but keeps distinct payees, amounts and runs", async () => {
    const { update, spentTodayUsd, now } = await load();
    const base = { ...payment, createdAt: now() };
    update((db) => db.approvals.push(
      { ...base, id: "1" },
      { ...base, id: "2", payee: "ARTIST" },
    ));
    expect(spentTodayUsd()).toBe(1.29);
    update((db) => db.approvals.push(
      { ...base, id: "3", payee: "Other" },
      { ...base, id: "4", amountUsd: 2 },
      { ...base, id: "5", runId: "r2" },
    ));
    expect(spentTodayUsd()).toBeCloseTo(5.87);
  });

  it("counts 15:55 and 16:05 Pacific together until local midnight", async () => {
    vi.stubEnv("USER_TIMEZONE", "America/Los_Angeles");
    try {
      const { update, spentTodayUsd } = await load();
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-10T16:10:00-08:00"));
      update((db) => db.approvals.push(
        { ...payment, id: "1", createdAt: "2026-01-10T23:55:00Z" },
        { ...payment, id: "2", runId: "r2", createdAt: "2026-01-11T00:05:00Z" },
      ));
      expect(spentTodayUsd()).toBe(2.58);
      vi.setSystemTime(new Date("2026-01-11T00:00:00-08:00"));
      expect(spentTodayUsd()).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});

it("allows a retry under a $3 cap but charges a different amount separately", async () => {
  process.env.MAX_DAILY_USD = "3";
  const { requestApproval, update, now, read, decide, consumeApproval, spentTodayUsd } = await load();
  const input = { runId: "r1", action: "payment", payee: "Artist", amountUsd: 1.29, reason: "" };
  update((db) => db.approvals.push({
    ...input, id: "prior", runId: "other", payee: "Store", amountUsd: 1,
    status: "approved", used: true, createdAt: now(),
  }));

  for (const payee of ["Artist", "ARTIST"]) {
    const pending = requestApproval({ ...input, payee }, { waitMs: 1000, pollMs: 10 });
    const approval = read().approvals.at(-1)!;
    expect(approval.status).toBe("pending");
    decide(approval.id, true, "test");
    expect((await pending).status).toBe("approved");
    expect(consumeApproval(input.runId)?.id).toBe(approval.id);
    expect(spentTodayUsd()).toBeCloseTo(2.29);
  }

  const different = await requestApproval({ ...input, amountUsd: 1.30 }, { waitMs: 0 });
  expect(different.status).toBe("denied");
  expect(different.decidedBy).toMatch(/daily limit/);
});
