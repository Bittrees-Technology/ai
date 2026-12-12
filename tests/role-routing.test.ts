import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentProfiles, type TaskKind } from "../modules/agents/profiles.js";
import { RoleModels } from "../modules/agents/role-models.js";
import { ProjectWork } from "../modules/research/project-work.js";
import { SupplierReview } from "../modules/research/supplier-review.js";
import { VendorReview } from "../modules/research/vendor-review.js";
import { Vault } from "../modules/storage/vault.js";
const vault = () => new Vault(randomBytes(32));
const model = (id: string) => ({
  id,
  runtime: "ollama",
  model: id + ":local",
  contextTokens: 16384,
  maxOutputTokens: 3000,
  temperature: 0.2,
});
const names = {
  vendor: "vendor-verifier",
  supplier: "evidence-reviewer",
  draft: "research-analyst",
  review: "reviewer",
};
function role(kind: TaskKind) {
  return {
    slug: names[kind],
    name: names[kind],
    provider: "local" as const,
    modelProfileId: kind,
    taskKinds: [kind],
    workflow: "crm-project-work",
    enabled: true,
    revision: 1,
  };
}
test("strict role cap, revisions, project precedence and task binding fallback", () => {
  const profiles = new AgentProfiles(":memory:", vault());
  try {
    const base = {
      id: randomUUID(),
      name: "base",
      role: "review",
      methodology: "quote",
      knowledge: [],
      provider: "local",
      modelProfileId: "base",
    };
    const specific = { ...base, id: randomUUID(), modelProfileId: "specific" };
    profiles.save(base);
    profiles.save(specific);
    profiles.bind({ workflow: "crm-project-work", profile: base.id });
    profiles.bind({
      workflow: "crm-project-work",
      taskKind: "vendor",
      profile: specific.id,
    });
    assert.equal(profiles.resolve("crm-project-work").id, base.id);
    assert.equal(
      profiles.resolve("crm-project-work", undefined, "vendor").id,
      specific.id,
    );
    assert.equal(
      profiles.resolve("crm-project-work", undefined, "draft").id,
      base.id,
    );
    assert.equal(
      profiles.resolve("crm-project-work", base.id, "vendor").id,
      base.id,
    );
    assert.deepEqual(profiles.bindings()[0], {
      workflow: "crm-project-work",
      profile: base.id,
    });
    for (const invalid of [
      { ...role("draft"), slug: "Bad" },
      { ...role("draft"), secret: "hidden" },
      { ...role("draft"), taskKinds: ["email"] },
      { ...role("draft"), taskKinds: ["draft", "draft"] },
    ])
      assert.throws(() => profiles.saveRole(invalid));
    const draft = profiles.saveRole(role("draft")),
      projectId = randomUUID();
    assert.throws(() => profiles.saveRole(draft), /revision/);
    profiles.saveRole({
      ...draft,
      slug: "project-analyst",
      workflow: "other-workflow",
      projectId,
    });
    assert.equal(
      profiles.resolveRole("crm-project-work", "draft", projectId).slug,
      "project-analyst",
    );
    profiles.enableRole("project-analyst", false);
    assert.throws(
      () => profiles.resolveRole("crm-project-work", "draft", projectId),
      /disabled/,
    );
    assert.equal(
      profiles.resolveRole("crm-project-work", "draft", randomUUID()).slug,
      names.draft,
    );
    for (let i = 0; i < 30; i++)
      profiles.saveRole({ ...role("review"), slug: "extra-" + i });
    assert.throws(
      () => profiles.saveRole({ ...role("draft"), slug: "overflow" }),
      /32/,
    );
    profiles.enableRole(names.draft, false); // Updates at cap still work.
    profiles.removeRole("extra-0");
    assert.equal(profiles.roles().length, 31);
  } finally {
    profiles.close();
  }
});
test("roles are sealed with slug-specific authenticated encryption", () => {
  const v = vault(),
    profiles = new AgentProfiles(":memory:", v);
  try {
    profiles.saveRole(role("draft"));
    const db = (profiles as unknown as { db: Database.Database }).db;
    const row = db.prepare("SELECT value FROM roles").get() as {
      value: Buffer;
    };
    assert.ok(!row.value.includes(Buffer.from("research-analyst")));
    assert.deepEqual(
      v.open(row.value, "agent-role:research-analyst"),
      role("draft"),
    );
    assert.throws(() => v.open(row.value, "agent-role:reviewer"));
    assert.equal(db.prepare("PRAGMA table_info(bindings)").all().length, 2);
  } finally {
    profiles.close();
  }
});

async function fixture(
  kinds: TaskKind[],
  options: {
    routing?: boolean;
    mutate?: (p: AgentProfiles) => void;
    during?: (p: AgentProfiles) => void;
    changeDigest?: boolean;
    claimKind?: TaskKind;
    finishFailure?: boolean;
    changeDigestOnResume?: boolean;
    afterClaim?: (p: AgentProfiles) => void;
  } = {},
) {
  const v = vault(),
    profiles = new AgentProfiles(":memory:", v);
  for (const kind of Object.keys(names) as TaskKind[])
    profiles.saveRole(role(kind));
  options.mutate?.(profiles);
  const projectId = randomUUID(),
    datasetId = randomUUID(),
    org = randomUUID();
  const vendor = {
    kind: "vendor-verification",
    version: 1,
    organizationId: org,
    vendorName: "Example",
    productName: "Example Miner",
    homepage: "https://vendor.example/",
    approvedHosts: ["vendor.example"],
    unresolved: [],
    acceptance: ["Quote price"],
  };
  const tasks = kinds.map((kind) => ({
    id: randomUUID(),
    version: 1,
    data: {
      name: kind,
      description: "Draft or review only",
      category: kind === "draft" ? "AI draft" : "AI review",
      status: "Open",
      organizationId: org,
      ...(kind === "vendor"
        ? { vendorResearch: vendor }
        : kind === "supplier"
          ? {
              supplierResearch: {
                version: 1,
                urls: ["https://vendor.example/"],
              },
            }
          : {}),
    },
  }));
  let i = 0,
    digest = "a".repeat(64),
    generations = 0,
    claims = 0;
  const events: string[] = [],
    outputs: string[] = [];
  const connector: any = {
    status: async () => ({ datasetId }),
    project: async (name: string, args: any) => {
      events.push(name);
      if (name === "projects.list")
        return { projects: [{ id: projectId, tasks: true }] };
      if (name === "tasks.vendor")
        return {
          tasks: tasks
            .filter((t) => t.data.name === "vendor")
            .map((t) => ({
              id: t.id,
              version: t.version,
              updatedAt: new Date().toISOString(),
              ...t.data,
            })),
          truncated: false,
          nextAfterId: null,
          checkedAt: new Date().toISOString(),
        };
      if (name === "tasks.claim") {
        claims++;
        options.afterClaim?.(profiles);
        return { task: tasks[i] ?? null };
      }
      if (name === "project.read")
        return {
          records: [{ id: projectId, data: { name: "Project facts" } }],
        };
      if (name === "tasks.finish") {
        if (options.finishFailure) throw Error("SOURCE_UNAVAILABLE");
        outputs.push(args.result);
        i++;
        return { taskId: tasks[i - 1]!.id, noteId: randomUUID() };
      }
      throw Error("Unexpected tool " + name);
    },
  };
  const runtime: any = {
    pin: async (raw: any) => {
      events.push("legacy-pin");
      return { profile: raw, digest };
    },
    pinForRole: async (raw: any) => {
      events.push("role-pin:" + raw.id);
      return { profile: raw, digest };
    },
    generate: async (p: any, prompt: string) => {
      generations++;
      events.push("generate:" + p.profile.id);
      if (options.routing !== false) assert.equal(p.profile.id, kinds[i]);
      options.during?.(profiles);
      if (options.changeDigest) digest = "b".repeat(64);
      const kind = options.claimKind ?? kinds[i];
      return JSON.stringify(
        kind === "vendor"
          ? {
              excerpts: [
                {
                  field: "productIdentity",
                  sourceId: "vendor-2",
                  quote: "Example Miner",
                },
                {
                  field: "price",
                  sourceId: "vendor-2",
                  quote: "Price USD 100.",
                },
              ],
            }
          : kind === "supplier"
            ? { excerpts: [{ sourceId: "source-1", quote: "Price USD 100." }] }
            : kind === "review"
              ? { canComplete: true, excerpts: [] }
              : { canComplete: true, result: "Reviewed draft." },
      );
    },
  };
  const page = async (url: string) => ({
    url,
    text:
      kinds[0] === "vendor" && url.endsWith("/")
        ? "Home"
        : "Example Miner. Price USD 100.",
    links: ["https://vendor.example/products/miner"],
  });
  const worker = new ProjectWork(
    ":memory:",
    v,
    connector,
    runtime,
    (id) => model(id),
    () => ({ reason: "ready", seconds: 10 }),
    undefined,
    new SupplierReview(page),
    new VendorReview(page, () => 1_800_000_000_000, { wait: async () => {} }),
    () => profiles,
  );
  const wait = async () => {
    for (let n = 0; worker.isRunning && n < 1000; n++)
      await new Promise((r) => setTimeout(r, 2));
    assert.equal(worker.isRunning, false);
  };
  try {
    await worker.create({
      confirmed: true,
      projectId,
      profileId: "legacy",
      mode: "work",
      ...(kinds[0] === "vendor" ? { vendorResearch: true } : {}),
      ...(options.routing === false ? {} : { roleRouting: true }),
    });
    await wait();
    if (options.changeDigestOnResume) {
      digest = "b".repeat(64);
      await worker.resume(worker.status()[0].id);
      await wait();
    }
    return { status: worker.status()[0], events, outputs, generations, claims };
  } finally {
    await worker.close();
    profiles.close();
  }
}
for (const kind of Object.keys(names) as TaskKind[])
  test(`${kind} task selects ${names[kind]} only after claim`, async () => {
    const f = await fixture([kind]);
    assert.equal(f.outputs.length, 1);
    assert.ok(
      f.events.indexOf("tasks.claim") < f.events.indexOf("role-pin:" + kind),
    );
    assert.equal(f.events.includes("legacy-pin"), false);
    assert.equal(f.status.roleSelection.slug, names[kind]);
  });
test("one serial job keeps separate role/model pins across supplier, draft and review", async () => {
  const f = await fixture(["supplier", "draft", "review"]);
  assert.equal(f.outputs.length, 3);
  assert.equal(Object.keys(f.status.rolePins).length, 3);
});
test("legacy work ignores registry and preserves model, prompt and source calls", async () => {
  const f = await fixture(["draft"], {
    routing: false,
    mutate: (p) => p.removeRole(names.draft),
  });
  assert.equal(f.outputs[0], "Reviewed draft.");
  assert.equal(f.status.input.roleRouting, undefined);
  assert.equal(f.events[1], "legacy-pin");
  assert.ok(f.events.includes("legacy-pin"));
  assert.ok(!f.events.some((e) => e.startsWith("role-pin")));
  assert.equal(f.status.rolePins, undefined);
});
for (const problem of [
  "missing",
  "disabled",
  "scope",
  "workflow",
  "project",
  "remote",
] as const)
  test(`${problem} role holds before any generic claim`, async () => {
    const f = await fixture(["supplier"], {
      mutate: (p) => {
        const r = role("supplier");
        if (problem === "missing") p.removeRole(r.slug);
        else
          p.saveRole({
            ...r,
            revision: 2,
            ...(problem === "disabled"
              ? { enabled: false }
              : problem === "scope"
                ? { taskKinds: ["review"] }
                : problem === "workflow"
                  ? { workflow: "other" }
                  : problem === "project"
                    ? { projectId: randomUUID() }
                    : { provider: "openrouter" }),
          });
      },
    });
    assert.equal(f.claims, 0);
    assert.equal(f.generations, 0);
    assert.equal(f.status.roleIssue.state, "held");
    assert.match(f.status.error, /Role routing held/);
  });
test("model digest change during generation holds without source completion", async () => {
  const f = await fixture(["draft"], { changeDigest: true });
  assert.equal(f.outputs.length, 0);
  assert.equal(f.generations, 1);
  assert.match(f.status.error, /digest changed mid-job/);
});
test("disabled or edited role during generation fences late output", async () => {
  for (const disable of [true, false]) {
    const f = await fixture(["draft"], {
      during: (p) => {
        if (disable) p.enableRole(names.draft, false);
        else
          p.saveRole({
            ...role("draft"),
            revision: 2,
            modelProfileId: "changed",
          });
      },
    });
    assert.equal(f.outputs.length, 0);
    assert.match(f.status.error, /disabled|changed/);
  }
});
test("role pin rejects model configuration edits with an unchanged model digest", async () => {
  const profiles = new AgentProfiles(":memory:", vault());
  profiles.saveRole(role("draft"));
  let temperature = 0.2;
  const session = new RoleModels(
    profiles,
    { pinForRole: async (raw: any) => ({ profile: raw, digest: "a" }) } as any,
    (id) => ({ ...model(id), temperature }),
    randomUUID(),
    {},
  );
  try {
    await session.pin("draft", new AbortController().signal);
    temperature = 0.4;
    await assert.rejects(
      session.pin("draft", new AbortController().signal),
      /model profile changed/,
    );
  } finally {
    profiles.close();
  }
});

test("scope revocation during claim holds the claimed task before evidence or model use", async () => {
  const f = await fixture(["supplier"], {
    afterClaim: (p) => p.enableRole(names.supplier, false),
  });
  assert.equal(f.claims, 1);
  assert.equal(f.generations, 0);
  assert.ok(!f.events.some((e) => e.startsWith("role-pin")));
  assert.match(f.status.error, /disabled/);
  assert.equal(f.outputs.length, 0);
});
test("pending source result is retained and cannot replay under a changed model on resume", async () => {
  const f = await fixture(["draft"], {
    finishFailure: true,
    changeDigestOnResume: true,
  });
  assert.equal(f.generations, 1);
  assert.equal(f.status.pendingSaves, 1);
  assert.match(f.status.error, /digest changed mid-job/);
  assert.equal(f.events.filter((e) => e === "tasks.finish").length, 1);
});
test("explicit role pins bypass workflow-wide profile binding and still verify model digest", async () => {
  const { ProfiledOllama } =
    await import("../modules/agents/profiled-runtime.js");
  const profiles = new AgentProfiles(":memory:", vault());
  const bound = profiles.save({
    id: randomUUID(),
    name: "default",
    role: "fallback role",
    methodology: "fallback method",
    knowledge: [],
    provider: "local",
    modelProfileId: "fallback",
  });
  profiles.bind({ workflow: "crm-project-work", profile: bound.id });
  const original = globalThis.fetch;
  let changed = false,
    generated = 0;
  globalThis.fetch = (async (url: any, init: any) => {
    const path = new URL(url).pathname;
    if (path === "/api/tags")
      return Response.json({
        models: [
          {
            name: "vendor:local",
            digest: (changed ? "b" : "a").repeat(64),
            size: 1,
          },
          { name: "fallback:local", digest: "c".repeat(64), size: 1 },
        ],
      });
    if (path === "/api/show") return Response.json({});
    if (path === "/api/generate") {
      generated++;
      assert.equal(JSON.parse(init.body).model, "vendor:local");
      assert.equal(JSON.parse(init.body).prompt, "Fixed workflow rules");
      return Response.json({ response: "draft", done: true });
    }
    throw Error("Unexpected request");
  }) as any;
  try {
    const runtime = new ProfiledOllama(
      "crm-project-work",
      () => profiles,
      model,
    );
    const pin = await runtime.pinForRole(model("vendor"));
    await runtime.generate(pin, "Fixed workflow rules");
    changed = true;
    await assert.rejects(
      runtime.generate(pin, "Fixed workflow rules"),
      /MODEL_CHANGED/,
    );
    assert.equal(generated, 1);
  } finally {
    globalThis.fetch = original;
    profiles.close();
  }
});

test("opening a legacy profiles database preserves profiles and workflow bindings", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-role-upgrade-")),
    path = join(dir, "profiles.db"),
    v = vault();
  const p = {
    id: randomUUID(),
    name: "Legacy",
    role: "legacy",
    methodology: "legacy",
    knowledge: [],
    provider: "local",
    modelProfileId: "legacy",
  };
  const db = new Database(path),
    sealed = v.seal(p, "agent-profile:" + p.id);
  db.exec(
    "CREATE TABLE profiles(id TEXT PRIMARY KEY,value BLOB NOT NULL); CREATE TABLE bindings(workflow TEXT PRIMARY KEY,profile TEXT NOT NULL)",
  );
  db.prepare("INSERT INTO profiles VALUES(?,?)").run(p.id, sealed);
  db.prepare("INSERT INTO bindings VALUES(?,?)").run("crm-project-work", p.id);
  db.close();
  const profiles = new AgentProfiles(path, v);
  try {
    assert.deepEqual(profiles.resolve("crm-project-work"), p);
    assert.deepEqual(profiles.roles(), []);
    profiles.bind({
      workflow: "crm-project-work",
      taskKind: "draft",
      profile: p.id,
    });
    assert.deepEqual(profiles.bindings()[0], {
      workflow: "crm-project-work",
      profile: p.id,
    });
    assert.throws(() => profiles.resolve("crm-project-work", ""));
    const check = new Database(path, { readonly: true });
    try {
      assert.deepEqual(
        (
          check
            .prepare("SELECT value FROM profiles WHERE id=?")
            .get(p.id) as any
        ).value,
        sealed,
      );
    } finally {
      check.close();
    }
  } finally {
    profiles.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("valid constructor slug cannot collide with durable pin object properties", async () => {
  const profiles = new AgentProfiles(":memory:", vault());
  profiles.saveRole({ ...role("draft"), slug: "constructor" });
  const session = new RoleModels(
    profiles,
    { pinForRole: async (raw: any) => ({ profile: raw, digest: "a" }) } as any,
    model,
    randomUUID(),
    {},
  );
  try {
    assert.equal(
      (await session.pin("draft", new AbortController().signal)).role.slug,
      "constructor",
    );
  } finally {
    profiles.close();
  }
});
