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
            ? [{ ...vendor, id: "22222222-2222-4222-8222-222222222222" }]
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
      return JSON.stringify({
        excerpts: [
          {
            field: "productIdentity",
            sourceId: "vendor-2",
            quote: "Example Miner 200TH",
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
  const review = new VendorReview(async (url) => {
    fetches++;
    return {
      url,
      text: url.endsWith("/")
        ? "Home"
        : options.missing
          ? "Other product"
          : "Example Miner 200TH. Price USD 100.",
      links: ["https://vendor.example/products/miner"],
    };
  });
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
    if (options.resumeIssue) {
      // Synthetic operator reconciliation: retain issue evidence, release the
      // held local claim, then ensure the same failed version is not retried.
      const job = (worker as any).list()[0];
      delete job.claim;
      (worker as any).save(job);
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
  assert.equal(f.generations, 1);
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
  assert.equal(f.generations, 1);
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
test("substituted claim, missing product and invented quote remain Open with a durable held issue", async () => {
  for (const options of [
    { wrongClaim: true },
    { missing: true },
    { invented: true },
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
  assert.equal(f.generations, 1);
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
