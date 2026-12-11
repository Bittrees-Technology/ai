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
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "vendor-project-"));
  const projectId = randomUUID(),
    datasetId = randomUUID(),
    taskId = randomUUID(),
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
    status: "Open",
    data: {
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
      // Repeated listings deliberately contain the same task twice and keep showing it after finishing.
      if (name === "tasks.list")
        return {
          tasks: [
            {
              ...task,
              id: randomUUID(),
              data: { ...task.data, category: "AI draft" },
            },
            task,
            task,
          ],
        };
      if (name === "tasks.claim") {
        if (options.unsupportedClaim)
          throw Error("Exact task claim selector unsupported");
        if (options.enabled !== false) {
          assert.equal(args.taskId, taskId);
          assert.equal(args.version, 1);
        }
        return {
          task: options.wrongClaim ? { ...task, id: randomUUID() } : task,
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
test("vendor worker claims exact eligible task and finishes one result despite duplicate inventory", async () => {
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
