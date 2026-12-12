import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectWork } from "../modules/research/project-work.js";
import { VendorReview } from "../modules/research/vendor-review.js";
import { Vault } from "../modules/storage/vault.js";

async function fixture(
  options: {
    enabled?: boolean;
    permission?: boolean;
    invalid?: boolean;
    wrongClaim?: boolean;
    invented?: boolean;
    missing?: boolean;
    noEvidence?: boolean;
    lostReply?: boolean;
    unsupportedClaim?: boolean;
    automatic?: boolean;
    twoVendors?: boolean;
    paged?: boolean;
    movedBeforeSelection?: boolean;
    movedAtClaim?: boolean;
    digestMismatch?: boolean;
    claimStatus?: string;
    claimCategory?: string;
    claimOrganization?: boolean;
    claimVersion?: boolean;
    resumeIssue?: boolean;
    ordinaryOnly?: boolean;
    badCursor?: boolean;
    extraField?: boolean;
    capacity?: boolean;
    vendorRateLimit?: boolean;
    rateLimitOnce?: boolean;
    retryAfter?: number;
    longQuote?: boolean;
    twoHosts?: boolean;
    restartCooldown?: boolean;
    exercise?: (context: {
      worker: ProjectWork;
      task: any;
      connector: any;
      calls: { name: string; args: any }[];
      wait: () => Promise<void>;
      advance: (ms: number) => void;
    }) => Promise<void>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "vendor-project-"));
  const projectId = randomUUID(),
    datasetId = randomUUID(),
    taskId = "11111111-1111-4111-8111-111111111111",
    organizationId = randomUUID();
  const calls: { name: string; args: any }[] = [];
  let fetches = 0,
    generations = 0,
    notes = 0,
    taskStatus = "Open",
    replyLost = false;
  const task = {
    id: taskId,
    version: 1,
    data: {
      status: "Open",
      name: "Synthetic vendor review",
      description: "Untrusted task says contact the vendor. Never do so.",
      category: "AI review",
      organizationId,
      vendorResearch: {
        kind: "vendor-verification",
        version: options.invalid ? 2 : 1,
        organizationId,
        vendorName: "Synthetic vendor",
        productName: "Example Miner 200TH",
        homepage: "https://vendor.example/",
        approvedHosts: ["vendor.example"],
        unresolved: ["Stock and dealer eligibility"],
        acceptance: ["Exact identity and public price/spec evidence"],
      },
    },
  };
  const runs = new Map<string, unknown>();
  const connector: any = {
    status: async () => ({ datasetId }),
    project: async (name: string, args: any) => {
      calls.push({ name, args });
      if (name === "projects.list")
        return {
          projects: [{ id: projectId, tasks: options.permission !== false }],
        };
      // Production legacy tasks.list is flat and has no vendor metadata.
      if (name === "tasks.list")
        return {
          tasks: [
            {
              id: randomUUID(),
              version: 1,
              updatedAt: new Date().toISOString(),
              name: "Ordinary draft",
              description: "Draft only",
              mode: "AI draft",
              status: "Open",
              dueDate: "",
            },
          ],
          truncated: false,
        };
      if (name === "tasks.vendor") {
        assert.deepEqual(
          Object.keys(args).sort(),
          args.afterId
            ? ["afterId", "limit", "projectId"]
            : ["limit", "projectId"],
        );
        assert.equal(args.projectId, projectId);
        assert.equal(args.limit, 50);
        const vendor = {
          id: task.id,
          version: task.version,
          updatedAt: new Date().toISOString(),
          ...task.data,
          ...(options.movedBeforeSelection
            ? { status: "Done", version: 2 }
            : {}),
          ...(options.ordinaryOnly ? { category: "AI draft" } : {}),
          ...(options.extraField
            ? { privateNotes: "must not be accepted" }
            : {}),
        };
        // The source excludes the ordinary tasks.list task. Return a stable
        // inventory even after finishing so the consumer must deduplicate.
        const inventory = [
          vendor,
          ...(options.twoVendors
            ? [
                {
                  ...vendor,
                  id: "22222222-2222-4222-8222-222222222222",
                  ...(options.twoHosts
                    ? {
                        vendorResearch: {
                          ...task.data.vendorResearch,
                          homepage: "https://second.example/",
                          approvedHosts: ["second.example"],
                        },
                      }
                    : {}),
                },
              ]
            : []),
        ];
        const remaining = inventory.filter(
          (t) => !args.afterId || t.id > args.afterId,
        );
        const tasks = remaining.slice(0, options.paged ? 1 : args.limit);
        const truncated = remaining.length > tasks.length;
        return {
          tasks,
          truncated,
          nextAfterId: options.badCursor
            ? task.id
            : truncated
              ? tasks.at(-1)!.id
              : null,
          checkedAt: new Date().toISOString(),
        };
      }
      if (name === "tasks.claim") {
        if (options.unsupportedClaim)
          throw Error("Exact task claim selector unsupported");
        if (options.enabled !== false) {
          assert.deepEqual(Object.keys(args).sort(), [
            "projectId",
            "runId",
            "taskId",
            "version",
          ]);
          assert.equal(args.projectId, projectId);
          assert.ok(args.runId);
          assert.ok(
            [taskId, "22222222-2222-4222-8222-222222222222"].includes(
              args.taskId,
            ),
          );
          assert.equal(args.version, 1);
        }
        if (options.movedAtClaim)
          throw Error("409: vendor task version moved; no claim created");
        return {
          task: {
            ...task,
            id: options.wrongClaim ? randomUUID() : args.taskId || taskId,
            version: options.claimVersion ? 2 : 1,
            data: {
              ...task.data,
              ...(options.twoHosts && args.taskId !== taskId
                ? {
                    vendorResearch: {
                      ...task.data.vendorResearch,
                      homepage: "https://second.example/",
                      approvedHosts: ["second.example"],
                    },
                  }
                : {}),
              ...(options.digestMismatch
                ? {
                    vendorResearch: {
                      ...task.data.vendorResearch,
                      productName: "Changed product",
                    },
                  }
                : {}),
              ...(options.claimStatus ? { status: options.claimStatus } : {}),
              ...(options.claimCategory
                ? { category: options.claimCategory }
                : {}),
              ...(options.claimOrganization
                ? { organizationId: randomUUID() }
                : {}),
            },
          },
        };
      }
      if (name === "tasks.finish") {
        if (!runs.has(args.runId)) {
          runs.set(args.runId, args.result);
          notes++;
          taskStatus = "Done";
        } else assert.equal(args.result, runs.get(args.runId));
        if (options.lostReply && !replyLost) {
          replyLost = true;
          throw Error("SOURCE_UNAVAILABLE");
        }
        return { taskId, noteId: "same-original-note" };
      }
      throw Error("Unexpected tool " + name);
    },
  };
  const runtime: any = {
    pin: async () => ({
      digest: "synthetic-pin",
      profile: {
        runtime: "ollama",
        contextTokens: 16384,
        maxOutputTokens: 3000,
      },
    }),
    generate: async () => {
      generations++;
      if (options.capacity) throw Error("CAPACITY");
      return JSON.stringify({
        excerpts: [
          {
            field: "productIdentity",
            sourceId: "vendor-2",
            quote: options.longQuote ? "x".repeat(501) : "Example Miner 200TH",
          },
          {
            field: "price",
            sourceId: "vendor-2",
            quote: options.invented ? "Price USD 1." : "Price USD 100.",
          },
        ],
      });
    },
  };
  let clock = Date.now();
  const review = new VendorReview(
    async (url) => {
      fetches++;
      if (
        options.vendorRateLimit &&
        (!options.twoHosts || new URL(url).hostname === "vendor.example") &&
        (!options.rateLimitOnce || fetches === 1)
      )
        return {
          status: 429,
          retryAfter: options.retryAfter ?? 61,
          finalUrl: url,
          failure: "rate_limited" as const,
        };
      return {
        url,
        text: url.endsWith("/")
          ? "Home"
          : options.missing
            ? "Other product"
            : options.noEvidence
              ? "Example Miner 200TH. Coming soon."
              : "Example Miner 200TH. Price USD 100.",
        links: [new URL("/products/miner", url).href],
      };
    },
    () => clock,
    {
      wait: async (ms) => {
        clock += ms;
      },
    },
  );
  const vault = new Vault(randomBytes(32));
  const open = () =>
    new ProjectWork(
      join(dir, "work.db"),
      vault,
      connector,
      runtime,
      () => ({}),
      () => ({ reason: "ready", seconds: 10 }),
      undefined,
      undefined,
      review,
    );
  let worker = open();
  const wait = async () => {
    while (worker.isRunning) await new Promise((r) => setTimeout(r, 2));
  };
  try {
    let createError;
    try {
      const input = {
        confirmed: true,
        projectId,
        profileId: "synthetic",
        mode: "work",
        ...(options.enabled === false ? {} : { vendorResearch: true }),
      };
      if (options.automatic)
        await worker.configureAutomatic({
          enabled: true,
          confirmed: true,
          projectId,
          profileId: "synthetic",
          vendorResearch: true,
        });
      else await worker.create(input);
    } catch (error) {
      createError = error;
    }
    await wait();
    if (options.restartCooldown) {
      const before = worker.status()[0];
      await worker.close();
      worker = open();
      assert.deepEqual(worker.status()[0].vendorState, before.vendorState);
      assert.deepEqual(
        worker.status()[0].vendorDeferred,
        before.vendorDeferred,
      );
      clock += 61000;
      await worker.resume(before.id);
      await wait();
    }
    await options.exercise?.({
      worker,
      task,
      connector,
      calls,
      wait,
      advance: (ms) => {
        clock += ms;
      },
    });
    if (options.resumeIssue) {
      const job = worker.status()[0];
      await worker.releaseVendorHold(job.id, {
        confirm: true,
        runId: job.claim.runId,
        taskId: job.claim.taskId,
        version: job.claim.version,
      });
      await worker.resume(job.id);
      await wait();
    }
    if (options.lostReply && !options.automatic) {
      const before = worker.status()[0];
      assert.equal(before.pendingSaves, 1);
      await worker.close();
      worker = open();
      await worker.resume(before.id);
      await wait();
    }
    return {
      calls,
      fetches,
      generations,
      notes,
      taskStatus,
      createError,
      status: worker.status()[0],
    };
  } finally {
    await worker.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
test("vendor worker claims exact eligible task and finishes one result despite repeated inventory", async () => {
  const f = await fixture();
  assert.equal(f.notes, 1);
  assert.equal(f.generations, 0);
  assert.equal(f.calls.filter((c) => c.name === "tasks.claim").length, 1);
  assert.equal(f.calls.filter((c) => c.name === "tasks.finish").length, 1);
  assert.match(
    f.calls.find((c) => c.name === "tasks.finish")!.args.result,
    /AI draft; no vendor contact/,
  );
});
test("automatic vendor source uncertainty holds the original pending finish for review", async () => {
  const f = await fixture({ lostReply: true, automatic: true });
  assert.equal(f.notes, 1);
  assert.equal(f.generations, 0);
  assert.equal(f.status.state, "needs_attention");
  assert.equal(f.status.pendingSaves, 1);
  assert.equal(f.calls.filter((c) => c.name === "tasks.finish").length, 1);
  assert.equal(
    f.status.claim.runId,
    f.calls.find((c) => c.name === "tasks.finish")!.args.runId,
  );
});
test("default-off vendor tasks never fetch, generate or save a result", async () => {
  const f = await fixture({ enabled: false });
  assert.equal(f.fetches, 0);
  assert.equal(f.generations, 0);
  assert.equal(f.notes, 0);
  assert.equal(f.taskStatus, "Open");
  assert.match(f.status.error, /disabled/);
});
test("disabled project or invalid vendor metadata cannot be claimed", async () => {
  for (const options of [{ permission: false }, { invalid: true }]) {
    const f = await fixture(options);
    assert.equal(f.calls.filter((c) => c.name === "tasks.claim").length, 0);
    assert.equal(f.fetches, 0);
    assert.equal(f.notes, 0);
  }
});
test("an unsupported exact claim selector holds without an unfiltered fallback", async () => {
  const f = await fixture({ unsupportedClaim: true });
  const claims = f.calls.filter((c) => c.name === "tasks.claim");
  assert.equal(claims.length, 1);
  assert.ok(claims[0]!.args.taskId);
  assert.equal(f.fetches, 0);
  assert.equal(f.generations, 0);
  assert.equal(f.notes, 0);
  assert.match(f.status.error, /selector unsupported/);
  assert.equal(f.status.claim.runId, claims[0]!.args.runId);
});
test("substituted claim, missing product and missing support remain Open with a durable held issue", async () => {
  for (const options of [
    { wrongClaim: true },
    { missing: true },
    { noEvidence: true },
  ]) {
    const f = await fixture(options);
    assert.equal(f.taskStatus, "Open");
    assert.equal(f.notes, 0);
    assert.equal(f.status.state, "needs_attention");
    assert.ok(f.status.vendorIssues[0].error);
    assert.equal(f.status.pendingSaves, 0);
    assert.ok(
      f.status.claim.runId,
      "original claim remains available for review",
    );
  }
});
test("lost finish reply reconciles the original run after restart without another model or note", async () => {
  const f = await fixture({ lostReply: true });
  const writes = f.calls.filter((c) => c.name === "tasks.finish");
  assert.equal(writes.length, 2);
  assert.equal(writes[0]!.args.runId, writes[1]!.args.runId);
  assert.equal(f.generations, 0);
  assert.equal(f.notes, 1);
  assert.equal(f.status.pendingSaves, 0);
});

test("vendor selection pages by ID past completed versions and excludes ordinary legacy tasks", async () => {
  const f = await fixture({ twoVendors: true, paged: true, automatic: true });
  assert.equal(f.notes, 2);
  const claims = f.calls.filter((c) => c.name === "tasks.claim");
  assert.equal(claims.length, 2);
  assert.notEqual(claims[0]!.args.taskId, claims[1]!.args.taskId);
  assert.equal(f.calls.filter((c) => c.name === "tasks.list").length, 0);
  assert.ok(
    f.calls.some(
      (c) =>
        c.name === "tasks.vendor" && c.args.afterId === claims[0]!.args.taskId,
    ),
  );
});
test("a task moved before selection is never claimed or completed", async () => {
  const f = await fixture({ movedBeforeSelection: true });
  assert.equal(f.calls.filter((c) => c.name === "tasks.claim").length, 0);
  assert.equal(f.fetches, 0);
  assert.equal(f.notes, 0);
});
test("a version moved at exact claim is refused without a result or fallback", async () => {
  const f = await fixture({ movedAtClaim: true });
  assert.equal(f.calls.filter((c) => c.name === "tasks.claim").length, 1);
  assert.equal(f.fetches, 0);
  assert.equal(f.generations, 0);
  assert.equal(f.notes, 0);
  assert.match(f.status.error, /409.*version moved/);
});
test("claimed data status, category, organization, version and vendor digest must match before retrieval", async () => {
  for (const options of [
    { claimStatus: "Done" },
    { claimCategory: "AI draft" },
    { claimOrganization: true },
    { claimVersion: true },
    { digestMismatch: true },
  ]) {
    const f = await fixture(options);
    assert.equal(f.fetches, 0);
    assert.equal(f.generations, 0);
    assert.equal(f.notes, 0);
    assert.match(f.status.error, /claim does not match/);
    assert.equal(f.status.vendorIssues.length, 1);
  }
});
test("the same version in vendorIssues is skipped on reconciled resume", async () => {
  const f = await fixture({ missing: true, resumeIssue: true });
  assert.equal(f.calls.filter((c) => c.name === "tasks.claim").length, 1);
  assert.equal(f.notes, 0);
  assert.equal(f.status.vendorIssues.length, 1);
});
test("ordinary tasks, unexpected projection fields and invalid cursors fail closed", async () => {
  for (const options of [
    { ordinaryOnly: true },
    { extraField: true },
    { badCursor: true },
  ]) {
    const f = await fixture(options);
    assert.equal(f.calls.filter((c) => c.name === "tasks.claim").length, 0);
    assert.equal(f.fetches, 0);
    assert.equal(f.notes, 0);
    assert.equal(f.status.state, "needs_attention");
  }
});

const releaseInput = (job: any) => ({
  confirm: true,
  runId: job.claim.runId,
  taskId: job.claim.taskId,
  version: job.claim.version,
});
const conflict = (error: any) => error.code === "CONFLICT";

test("reviewed release clears only an expired claim and preserves Open task, issue, version and receipts", async () => {
  for (const failure of [
    { missing: true },
    { noEvidence: true },
    { capacity: true, noEvidence: true },
  ]) {
    await fixture({
      ...failure,
      exercise: async ({ worker, task, calls }) => {
        const j = (worker as any).list()[0];
        j.claim.startedAt = Date.now() - 600000;
        j.receipts.push({ tool: "previous-receipt", noteId: randomUUID() });
        (worker as any).save(j);
        const before = (worker as any).list()[0];
        const originalTask = structuredClone(task);
        const start = calls.length;
        assert.deepEqual(
          await worker.releaseVendorHold(j.id, releaseInput(j)),
          {
            id: j.id,
            released: true,
            resumed: false,
          },
        );
        const after = (worker as any).list()[0];
        const { claim, updatedAt, ...rest } = before;
        const { updatedAt: savedAt, ...remaining } = after;
        assert.deepEqual(remaining, rest);
        assert.deepEqual(task, originalTask);
        assert.equal(task.data.status, "Open");
        assert.equal(task.version, 1);
        assert.deepEqual(
          calls.slice(start).map((c) => c.name),
          ["tasks.vendor"],
        );
        assert.equal(worker.isRunning, false);
        await assert.rejects(
          worker.releaseVendorHold(j.id, releaseInput(j)),
          conflict,
        );
      },
    });
  }
});

test("release refuses wrong claim identifiers, missing issue, non-vendor job and pending saves without remote writes", async () => {
  await fixture({
    missing: true,
    exercise: async ({ worker, calls }) => {
      const original = (worker as any).list()[0];
      const start = calls.length;
      for (const change of [
        { runId: randomUUID() },
        { taskId: randomUUID() },
        { version: 2 },
      ]) {
        await assert.rejects(
          worker.releaseVendorHold(original.id, {
            ...releaseInput(original),
            ...change,
          }),
          conflict,
        );
        assert.deepEqual((worker as any).list()[0], original);
      }
      for (const change of [
        { vendorIssues: [] },
        { vendorIssues: [{ taskId: original.claim.taskId, version: 2 }] },
        { input: { ...original.input, vendorResearch: undefined } },
        {
          pending: [
            { tool: "tasks.finish", args: { runId: original.claim.runId } },
          ],
        },
      ]) {
        const j = { ...original, ...change };
        (worker as any).save(j);
        const before = (worker as any).list()[0];
        await assert.rejects(
          worker.releaseVendorHold(j.id, releaseInput(original)),
          conflict,
        );
        assert.deepEqual((worker as any).list()[0], before);
      }
      assert.equal(calls.length, start);
    },
  });
});

test("release rereads current task and refuses moved status, version, digest or missing task", async () => {
  for (const change of [
    "status",
    "version",
    "digest",
    "missing",
    "organization",
  ]) {
    await fixture({
      missing: true,
      exercise: async ({ worker, task, calls, connector }) => {
        const j = (worker as any).list()[0];
        if (change === "status") task.data.status = "Done";
        if (change === "version") task.version++;
        if (change === "homepage")
          task.data.vendorResearch.homepage = "https://unapproved.example/";
        if (change === "digest")
          task.data.vendorResearch.productName = "Changed product";
        if (change === "organization") task.data.organizationId = randomUUID();
        if (change === "missing") {
          const project = connector.project;
          connector.project = async (...args: any[]) => {
            const page = await project(...args);
            return { ...page, tasks: [] };
          };
        }
        const start = calls.length;
        await assert.rejects(
          worker.releaseVendorHold(j.id, releaseInput(j)),
          conflict,
        );
        assert.deepEqual((worker as any).list()[0], j);
        assert.deepEqual(
          calls.slice(start).map((c) => c.name),
          ["tasks.vendor"],
        );
      },
    });
  }
});

test("explicit release and resume continues to next task while skipping held version", async () => {
  const options = {
    missing: true,
    twoVendors: true,
    paged: true,
    exercise: async ({ worker, wait, calls }: any) => {
      const j = worker.status()[0];
      options.missing = false;
      assert.deepEqual(
        await worker.releaseVendorHold(j.id, {
          ...releaseInput(j),
          resume: true,
        }),
        {
          id: j.id,
          released: true,
          resumed: true,
        },
      );
      await wait();
      const after = worker.status()[0];
      assert.deepEqual(after.vendorIssues, j.vendorIssues);
      assert.equal(after.claim, undefined);
      const claims = calls.filter((c: any) => c.name === "tasks.claim");
      assert.deepEqual(
        claims.map((c: any) => c.args.taskId),
        [j.claim.taskId, "22222222-2222-4222-8222-222222222222"],
      );
      assert.equal(after.completed, 1);
    },
  };
  const f = await fixture(options);
  assert.equal(f.notes, 1);
});

test("release schema is strict and requires explicit confirmation", async () => {
  await fixture({
    missing: true,
    exercise: async ({ worker, calls }) => {
      const j = worker.status()[0];
      const start = calls.length;
      for (const change of [
        { confirm: false },
        { confirm: undefined },
        { version: 0 },
        { version: 1.5 },
        { taskId: "bad" },
        { runId: "bad" },
        { resume: "true" },
        { extra: true },
      ]) {
        await assert.rejects(
          worker.releaseVendorHold(j.id, { ...releaseInput(j), ...change }),
          { name: "ZodError" },
        );
      }
      assert.equal(calls.length, start);
    },
  });
});

test("concurrent release and resume cannot race the read-only review", async () => {
  await fixture({
    missing: true,
    exercise: async ({ worker, connector }) => {
      const j = worker.status()[0];
      const project = connector.project;
      let unblock!: () => void;
      const blocked = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      connector.project = async (...args: any[]) => {
        await blocked;
        return project(...args);
      };
      const release = worker.releaseVendorHold(j.id, releaseInput(j));
      try {
        await assert.rejects(
          worker.releaseVendorHold(j.id, releaseInput(j)),
          conflict,
        );
        await assert.rejects(worker.resume(j.id), conflict);
      } finally {
        unblock();
      }
      await release;
    },
  });
});

test("release refuses active work and preserves concurrent local job changes", async () => {
  await fixture({
    missing: true,
    exercise: async ({ worker, connector, wait }) => {
      const j = worker.status()[0];
      const project = connector.project;
      let unblock!: () => void;
      const blocked = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      connector.project = async (...args: any[]) => {
        await blocked;
        return project(...args);
      };
      await worker.resume(j.id);
      try {
        await assert.rejects(
          worker.releaseVendorHold(j.id, releaseInput(j)),
          conflict,
        );
      } finally {
        unblock();
      }
      await wait();
      connector.project = async (...args: any[]) => {
        const page = await project(...args);
        const changed = (worker as any).list()[0];
        changed.receipts.push({ tool: "concurrent-receipt" });
        (worker as any).save(changed);
        return page;
      };
      await assert.rejects(
        worker.releaseVendorHold(j.id, releaseInput(j)),
        conflict,
      );
      assert.equal(
        worker.status()[0].receipts.at(-1).tool,
        "concurrent-receipt",
      );
      assert.deepEqual(worker.status()[0].claim, j.claim);
    },
  });
});

test("a source rate-limit stop releases its local claim without an issue record", async () => {
  await fixture({
    missing: true,
    exercise: async ({ worker }) => {
      const j = (worker as any).list()[0];
      (worker as any).save({ ...j, error: "SOURCE_RATE_LIMITED" });
      const rateLimited = (worker as any).list()[0];
      await assert.rejects(
        worker.releaseVendorHold(rateLimited.id, {
          ...releaseInput(rateLimited),
          version: 2,
        }),
        conflict,
      );
      assert.deepEqual((worker as any).list()[0], rateLimited);
      const result = await worker.releaseVendorHold(
        rateLimited.id,
        releaseInput(rateLimited),
      );
      assert.deepEqual(result, {
        id: rateLimited.id,
        released: true,
        resumed: false,
      });
      const released = (worker as any).list()[0];
      assert.equal(released.claim, undefined);
      assert.deepEqual(released.vendorIssues, rateLimited.vendorIssues);

      // A non-transport hold still requires a reviewed issue.
      (worker as any).save({ ...released, error: "Quote mismatch" });
      await assert.rejects(
        worker.releaseVendorHold(released.id, releaseInput(rateLimited)),
        conflict,
      );
    },
  });
});

test("vendor throttle exhausts only one retry, leaves Open without a final issue", async () => {
  const f = await fixture({ vendorRateLimit: true });
  assert.equal(f.fetches, 2);
  assert.equal(f.generations, 0);
  assert.equal(f.notes, 0);
  assert.equal(f.taskStatus, "Open");
  assert.equal(f.status.state, "needs_attention");
  assert.equal(f.status.vendorIssues, undefined);
  assert.equal(
    f.status.vendorDeferred[0].runId,
    f.calls.find((c) => c.name === "tasks.claim")!.args.runId,
  );
  assert.equal(f.calls.filter((c) => c.name === "tasks.finish").length, 0);
});
test("manual all-cooling job sleeps then resumes the original claim without a final issue", async () => {
  const f = await fixture({ vendorRateLimit: true, rateLimitOnce: true });
  assert.equal(f.notes, 1);
  assert.equal(f.status.state, "complete");
  assert.equal(f.status.vendorIssues, undefined);
  const claims = f.calls.filter((c) => c.name === "tasks.claim");
  assert.equal(claims.length, 2);
  assert.equal(claims[0]!.args.runId, claims[1]!.args.runId);
});
for (const options of [
  { automatic: true, retryAfter: 61 },
  { retryAfter: 301 },
]) {
  test(`all-cooling job waits with nextCheckAt: ${JSON.stringify(options)}`, async () => {
    const f = await fixture({ vendorRateLimit: true, ...options });
    assert.equal(f.fetches, 1);
    assert.equal(f.notes, 0);
    assert.equal(f.taskStatus, "Open");
    assert.equal(f.status.state, "waiting");
    assert.ok(f.status.nextCheckAt > Date.now());
    assert.equal(f.status.vendorIssues, undefined);
    assert.equal(f.status.vendorDeferred.length, 1);
  });
}

test("selection works another host before waiting for a deferred cooling host", async () => {
  const f = await fixture({
    twoVendors: true,
    twoHosts: true,
    vendorRateLimit: true,
    rateLimitOnce: true,
  });
  assert.equal(f.notes, 2);
  assert.equal(f.status.state, "complete");
  assert.equal(f.status.vendorIssues, undefined);
  const claims = f.calls.filter((c) => c.name === "tasks.claim");
  assert.deepEqual(
    claims.map((c) => c.args.taskId),
    [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "11111111-1111-4111-8111-111111111111",
    ],
  );
  assert.equal(claims[0]!.args.runId, claims[2]!.args.runId);
});
test("automatic waiting job resumes after cooldown with same operation and no final issue", async () => {
  const f = await fixture({
    automatic: true,
    vendorRateLimit: true,
    rateLimitOnce: true,
    exercise: async ({ worker, calls, advance, wait }) => {
      const j = worker.status()[0];
      assert.equal(j.state, "waiting");
      advance(61000);
      await worker.resume(j.id);
      await wait();
      const claims = calls.filter((c) => c.name === "tasks.claim");
      assert.equal(claims[0]!.args.runId, claims[1]!.args.runId);
    },
  });
  assert.equal(f.notes, 1);
  assert.equal(f.status.vendorIssues, undefined);
});
test("deterministic evidence bypasses paraphrasing, oversized output and unavailable inference", async () => {
  for (const options of [
    { invented: true },
    { longQuote: true },
    { capacity: true },
  ]) {
    const f = await fixture(options);
    assert.equal(f.taskStatus, "Done");
    assert.equal(f.generations, 0);
    assert.equal(f.notes, 1);
    const result = f.calls.find((c) => c.name === "tasks.finish")!.args.result;
    assert.match(result, /Price USD 100/);
    assert.ok(result.length <= 3500);
    assert.equal(f.status.vendorIssues?.length ?? 0, 0);
  }
});

test("oversized model output without static support holds with a distinct evidence reason", async () => {
  const f = await fixture({ noEvidence: true, longQuote: true });
  assert.equal(f.taskStatus, "Open");
  assert.equal(f.notes, 0);
  assert.equal(f.generations, 1);
  assert.match(f.status.vendorIssues[0].error, /no_static_evidence/);
  assert.match(f.status.vendorIssues[0].error, /excerpts.0.quote: too_big/);
});

test("durable automatic cooldown resumes after restart without resetting retry or request budget", async () => {
  const f = await fixture({
    automatic: true,
    vendorRateLimit: true,
    rateLimitOnce: true,
    restartCooldown: true,
  });
  assert.equal(f.notes, 1);
  assert.equal(f.status.vendorIssues, undefined);
  const claims = f.calls.filter((c) => c.name === "tasks.claim");
  assert.equal(claims[0]!.args.runId, claims[1]!.args.runId);
  assert.ok(f.fetches <= 6);
});
