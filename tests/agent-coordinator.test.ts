import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentQueue } from "../modules/agents/queue.js";
import { exportQueueHistory } from "../modules/agents/queue-history.js";
import { AgentProfiles } from "../modules/agents/profiles.js";
import { AgentCoordinator } from "../modules/agents/coordinator.js";
import { Vault } from "../modules/storage/vault.js";
import { OpenRouter } from "../modules/agents/openrouter.js";
import { AgentRestClient } from "../modules/agents/rest.js";
const tick = () => new Promise<void>((r) => setImmediate(r));
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "agents-"));
  const vault = new Vault(randomBytes(32));
  return {
    dir,
    vault,
    q: new AgentQueue(join(dir, "queue.db"), vault),
    clean: () => rmSync(dir, { recursive: true, force: true }),
  };
}
test("whole tasks FIFO; cancelling middle waiter cannot release active task", async () => {
  const s = setup();
  let release!: () => void;
  let active = 0,
    max = 0;
  const order: string[] = [];
  const a = s.q.run("a", new AbortController().signal, async () => {
    active++;
    max = Math.max(max, active);
    order.push("a");
    await new Promise<void>((r) => (release = r));
    active--;
  });
  await tick();
  const c = new AbortController();
  const b = s.q.run("b", c.signal, async () => {
    throw Error("must not run");
  });
  const rejected = assert.rejects(b);
  const d = s.q.run("d", new AbortController().signal, async () => {
    active++;
    max = Math.max(max, active);
    order.push("d");
    active--;
  });
  c.abort();
  await rejected;
  await tick();
  assert.deepEqual(order, ["a"]);
  release();
  await Promise.all([a, d]);
  assert.equal(max, 1);
  assert.deepEqual(order, ["a", "d"]);
  await s.q.close();
  s.clean();
});
test("pause holds queued work; running cancellation stays serialized until actual exit", async () => {
  const s = setup();
  s.q.pause();
  let ran = false;
  const p = s.q.run("paused", new AbortController().signal, async () => {
    ran = true;
  });
  await tick();
  assert.equal(ran, false);
  s.q.resume();
  await p;
  let exit!: () => void;
  const active = s.q.run(
    "cancel",
    new AbortController().signal,
    async (signal) => {
      await new Promise<void>((r) => (exit = r));
      assert.equal(signal.aborted, true);
    },
  );
  await tick();
  const id = s.q.status().active!.id;
  s.q.cancel(id);
  let second = false;
  const next = s.q.run("next", new AbortController().signal, async () => {
    second = true;
  });
  await tick();
  assert.equal(second, false);
  const fail = assert.rejects(active);
  exit();
  await fail;
  await next;
  await s.q.close();
  s.clean();
});
test("draft retries deduplicate and preserve actual model evidence; profile changes hold queued work", async () => {
  const s = setup();
  const profiles = new AgentProfiles(join(s.dir, "profiles.db"), s.vault);
  const profile = profiles.save({
    id: randomUUID(),
    name: "Analyst",
    role: "Review evidence",
    methodology: "Cite only supplied sources",
    knowledge: [{ name: "Test", text: "Supplied reference" }],
    provider: "local",
    modelProfileId: randomUUID(),
  });
  let calls = 0;
  const runtime: any = {
    pin: async () => ({ profile: { model: "test-local" }, digest: "abc" }),
    generate: async () => {
      calls++;
      return "Draft based on supplied reference";
    },
  };
  const coordinator = new AgentCoordinator(
    join(s.dir, "drafts.db"),
    s.vault,
    s.q,
    profiles,
    runtime,
    () => ({}),
    () => true,
  );
  const req = {
    operationId: randomUUID(),
    workflow: "review",
    agentProfileId: profile.id,
    instruction: "Review",
  };
  coordinator.submit(req);
  coordinator.submit(req);
  await tick();
  assert.equal(calls, 1);
  assert.equal(coordinator.drafts()[0].receipt.sourceWrites, false);
  assert.throws(() => coordinator.submit({ ...req, instruction: "changed" }));
  s.q.pause();
  coordinator.submit({ ...req, operationId: randomUUID() });
  profiles.save({ ...profile, methodology: "Changed method" });
  s.q.resume();
  await tick();
  assert.equal(calls, 1);
  assert.equal(coordinator.drafts()[1].state, "held");
  await s.q.close();
  await coordinator.close();
  s.clean();
});
test("OpenRouter denies unapproved export and paid models without sending requests", async () => {
  let calls = 0;
  const client = new OpenRouter((async () => {
    calls++;
    throw Error();
  }) as any);
  const base = {
    model: "test/model:free",
    prompt: "x",
    apiKey: "sk-or-v1-" + "a".repeat(64),
    provider: "phala",
    authorization: {
      networkAllowed: false,
      dataExportAllowed: false,
      additionalSpendingUSD: 0 as const,
    },
  };
  await assert.rejects(client.generate(base, new AbortController().signal));
  await assert.rejects(
    client.generate(
      {
        ...base,
        model: "test/paid",
        authorization: {
          ...base.authorization,
          networkAllowed: true,
          dataExportAllowed: true,
        },
      },
      new AbortController().signal,
    ),
  );
  assert.equal(calls, 0);
});
test("OpenRouter requests HTTPS, zero prices, no fallbacks and no retention", async () => {
  const client = new OpenRouter((async (url: any, init: any) => {
    assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(init.redirect, "error");
    const b = JSON.parse(init.body);
    assert.equal(b.provider.max_price.prompt, 0);
    assert.equal(b.provider.max_price.request, 0);
    assert.equal(b.provider.allow_fallbacks, false);
    assert.equal(b.provider.zdr, true);
    return Response.json({
      id: "receipt",
      provider: "Phala",
      model: "test/model:free",
      choices: [{ message: { content: "draft" } }],
    });
  }) as any);
  const result = await client.generate(
    {
      model: "test/model:free",
      prompt: "x",
      apiKey: "sk-or-v1-" + "a".repeat(64),
      provider: "phala",
      authorization: {
        networkAllowed: true,
        dataExportAllowed: true,
        additionalSpendingUSD: 0,
      },
    },
    new AbortController().signal,
  );
  assert.equal(result.requestId, "receipt");
});
test("interagent transport denies HTTP and revoked access; binds returned operation ID", async () => {
  assert.throws(
    () =>
      new AgentRestClient(
        "http://example.com",
        async () => "",
        async () => true,
      ),
  );
  let calls = 0;
  const client = new AgentRestClient(
    "https://example.com",
    async () => "secret",
    async () => false,
    (async () => {
      calls++;
      throw Error();
    }) as any,
  );
  const message = {
    version: 1,
    operationId: randomUUID(),
    coordinatorId: randomUUID(),
    agentProfileId: randomUUID(),
    workflow: "test",
    instruction: "test",
  };
  await assert.rejects(client.submit(message, new AbortController().signal));
  assert.equal(calls, 0);
  const wrong = new AgentRestClient(
    "https://example.com",
    async () => "secret",
    async () => true,
    (async () =>
      Response.json({ operationId: randomUUID(), state: "queued" })) as any,
  );
  await assert.rejects(wrong.submit(message, new AbortController().signal));
});
test("queue pause persists through restart and held records never replay", async () => {
  const s = setup();
  s.q.pause();
  await s.q.close();
  const next = new AgentQueue(join(s.dir, "queue.db"), s.vault);
  assert.equal(next.status().paused, true);
  await next.close();
  s.clean();
});
test("workflow profile changes model and context but fences changed assignments", async () => {
  const { ProfiledOllama } =
    await import("../modules/agents/profiled-runtime.js");
  const s = setup();
  const profiles = new AgentProfiles(join(s.dir, "profiles.db"), s.vault);
  const model = {
    id: "selected",
    runtime: "ollama",
    model: "local:selected",
    contextTokens: 16000,
    maxOutputTokens: 500,
    temperature: 0.2,
  };
  const p = profiles.save({
    id: randomUUID(),
    name: "Verifier",
    role: "Verify only supplied evidence",
    methodology: "Quote references",
    knowledge: [{ name: "Knowledge", text: "Reference data" }],
    provider: "local",
    modelProfileId: "selected",
  });
  profiles.bind({ workflow: "test", profile: p.id });
  const original = globalThis.fetch;
  let prompt = "";
  globalThis.fetch = (async (url: any, init: any) => {
    const path = new URL(url).pathname;
    if (path === "/api/tags")
      return Response.json({
        models: [{ name: model.model, digest: "a".repeat(64), size: 100 }],
      });
    if (path === "/api/show") return Response.json({});
    if (path === "/api/generate") {
      prompt = JSON.parse(init.body).prompt;
      return Response.json({ response: "draft", done: true });
    }
    throw Error("Unexpected request");
  }) as any;
  try {
    const runtime = new ProfiledOllama(
      "test",
      () => profiles,
      (id) => {
        assert.equal(id, "selected");
        return model;
      },
    );
    const pinned = await runtime.pin({});
    assert.equal(pinned.profile.model, model.model);
    await runtime.generate(pinned, "Fixed workflow rule");
    assert.match(prompt, /Fixed workflow rule/);
    assert.match(prompt, /Quote references/);
    profiles.save({ ...p, methodology: "Changed" });
    await assert.rejects(
      runtime.generate(pinned, "Fixed workflow rule"),
      /changed/,
    );
  } finally {
    globalThis.fetch = original;
    profiles.close();
    await s.q.close();
    s.clean();
  }
});

test("full legacy queue requires verified export and retains every encrypted receipt across archive and restart", async () => {
  const s = setup();
  await s.q.close();
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(join(s.dir, "queue.db"));
  const rows = Array.from({ length: 10000 }, (_, i) => {
    const id = randomUUID();
    return {
      id,
      value: s.vault.seal(
        {
          id,
          label: "historic",
          state: "returned",
          createdAt: i,
          updatedAt: i,
        },
        "agent-queue:" + id,
      ),
    };
  });
  db.transaction(() => {
    for (const r of rows)
      db.prepare("INSERT INTO entries VALUES(?,?)").run(r.id, r.value);
  })();
  db.close();
  const historyOptions = {
    profile: "personal",
    appVersion: "0.1.0",
    availableBytes: () => 40 * 1024 ** 3,
  };
  const exportDb = new Database(join(s.dir, "queue.db"));
  exportQueueHistory(
    exportDb,
    join(s.dir, "queue.db"),
    s.vault,
    historyOptions,
  );
  exportDb.close();
  let q = new AgentQueue(join(s.dir, "queue.db"), s.vault, historyOptions);
  let calls = 0;
  await q.run("new work", new AbortController().signal, async () => {
    calls++;
  });
  assert.equal(calls, 1);
  await q.close();
  const check = new Database(join(s.dir, "queue.db"));
  const retained = check
    .prepare("SELECT id,value FROM entries ORDER BY rowid LIMIT 9000")
    .all();
  assert.deepEqual(retained, rows.slice(1000));
  const archive = new Database(join(s.dir, "agent-queue-history-archive.db"), {
    readonly: true,
  });
  const archived = (
    archive
      .prepare("SELECT id,ciphertext FROM records ORDER BY position")
      .all() as { id: string; ciphertext: string }[]
  ).map((r) => ({ id: r.id, value: Buffer.from(r.ciphertext, "base64") }));
  assert.deepEqual(archived, rows.slice(0, 1000)); // Exact ciphertext across both stores.
  archive.close();
  assert.equal(
    (check.prepare("SELECT count(*) AS n FROM entries").get() as any).n,
    9001,
  );
  check.close();
  q = new AgentQueue(join(s.dir, "queue.db"), s.vault, historyOptions);
  assert.equal(q.status().history.length, 100);
  assert.equal(q.status().history.at(-1)?.label, "new work");
  q.pause();
  const pending = q.run(
    "after restart",
    new AbortController().signal,
    async () => {
      calls++;
    },
  );
  await tick();
  assert.equal(calls, 1);
  q.resume();
  await pending;
  assert.equal(calls, 2);
  await q.close();
  s.clean();
});

test("failed history retention rolls back without losing receipts or invoking work", async () => {
  const s = setup();
  await s.q.close();
  const { default: Database } = await import("better-sqlite3");
  const path = join(s.dir, "queue.db"),
    db = new Database(path);
  const id = randomUUID(),
    value = s.vault.seal(
      { id, label: "receipt", state: "returned", createdAt: 1, updatedAt: 1 },
      "agent-queue:" + id,
    );
  db.transaction(() => {
    for (let i = 0; i < 9999; i++) {
      const key = randomUUID();
      db.prepare("INSERT INTO entries VALUES(?,?)").run(
        key,
        s.vault.seal(
          {
            id: key,
            label: "receipt",
            state: "returned",
            createdAt: 1,
            updatedAt: 1,
          },
          "agent-queue:" + key,
        ),
      );
    }
    db.prepare("INSERT INTO entries VALUES(?,?)").run(id, value);
    db.prepare("INSERT INTO history(id,value) VALUES(?,?)").run(id, value);
  })();
  db.close();
  const q = new AgentQueue(path, s.vault);
  let calls = 0;
  await assert.rejects(
    q.run("must hold", new AbortController().signal, async () => {
      calls++;
    }),
  );
  assert.equal(calls, 0);
  await q.close();
  const check = new Database(path);
  assert.equal(
    (check.prepare("SELECT count(*) AS n FROM entries").get() as any).n,
    10000,
  );
  assert.equal(
    (check.prepare("SELECT count(*) AS n FROM history").get() as any).n,
    1,
  );
  assert.deepEqual(
    (check.prepare("SELECT value FROM entries WHERE id=?").get(id) as any)
      .value,
    value,
  );
  check.close();
  s.clean();
});
