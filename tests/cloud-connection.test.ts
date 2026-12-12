import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Vault } from "../modules/storage/vault.js";
import {
  CloudConnection,
  cloudModel,
} from "../modules/agents/cloud-connection.js";
import { cloudReadiness, cloudHelper } from "../modules/agents/cloud-helper.js";
import { OpenRouter } from "../modules/agents/openrouter.js";
import { AgentCoordinator } from "../modules/agents/coordinator.js";
import { AgentProfiles } from "../modules/agents/profiles.js";
import { AgentQueue } from "../modules/agents/queue.js";
import { cloudExportText } from "../modules/agents/cloud-scope.js";
import { canonical } from "../modules/contracts/canonical-json.js";
import type { ConnectionView } from "../modules/agents/connection-contract.js";
const key = "sk-or-v1-" + "a".repeat(64),
  otherKey = "sk-or-v1-" + "b".repeat(64);
const signal = () => new AbortController().signal;
const tick = () => new Promise<void>((r) => setImmediate(r));
const response = (data: unknown) => Response.json(data);
const receipt = (model = cloudModel) => ({
  model,
  output: "synthetic draft",
  requestId: "receipt",
  provider: "openrouter",
  upstreamProvider: "Phala",
});
const config = (
  profileId: string = randomUUID(),
  model = cloudModel,
  cap = 0,
  apiKey = key,
) => ({
  id: randomUUID(),
  profileId,
  provider: "openrouter",
  model,
  maxPricePerMillionUSD: cap,
  consent: true,
  apiKey,
});
async function update(
  c: CloudConnection,
  v: ConnectionView,
  action: string,
  extra = {},
) {
  return c.update({ id: v.id, revision: v.status.revision, action, ...extra });
}
async function enable(c: CloudConnection, v: ConnectionView) {
  return update(c, await update(c, v, "check"), "enable", { confirmed: true });
}
function run(c: CloudConnection, v: ConnectionView) {
  return c.generate(
    v.profileId,
    "public synthetic prompt",
    signal(),
    randomUUID(),
    { id: v.id, revision: v.status.revision },
  );
}
function account(
  options: {
    balance?: number;
    limit?: number;
    model?: string;
    pricing?: Record<string, unknown>;
    zdr?: boolean;
    remaining?: number;
  } = {},
) {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (url: any) => {
      calls.push(String(url));
      if (String(url).endsWith("/key"))
        return response({
          data: {
            limit: options.limit ?? 0,
            free_model_daily_requests: { remaining: options.remaining ?? 50 },
          },
        });
      if (String(url).endsWith("/credits"))
        return response({
          data: { total_credits: options.balance ?? 0, total_usage: 0 },
        });
      return response({
        data:
          options.zdr === false
            ? []
            : [
                {
                  model_id: options.model ?? cloudModel,
                  tag: "phala",
                  provider_name: "Phala",
                  status: 0,
                  pricing: options.pricing ?? { prompt: "0", completion: "0" },
                },
              ],
      });
    },
  };
}
test("free readiness retains zero-dollar lifetime key cap, nonnegative balance, allowance, zero prices and ZDR", async () => {
  for (const options of [
    { balance: -0.12 },
    { limit: 10 },
    { zdr: false },
    { remaining: 0 },
    { pricing: { prompt: "0.000001", completion: "0" } },
    { pricing: { prompt: "0", completion: "0", request: "0.01" } },
  ]) {
    const a = account(options);
    assert.equal(
      (await cloudReadiness(key, signal(), a.fetch as any)).ready,
      false,
    );
    assert(!a.calls.some((x) => x.includes("completions")));
  }
  const a = account();
  assert.equal(
    (await cloudReadiness(key, signal(), a.fetch as any)).ready,
    true,
  );
});
test("zero cap rejects paid or automatic models before ANY request; invalid caps and URLs fail closed", async () => {
  const a = account();
  for (const policy of [
    { model: "test/paid", maxPricePerMillionUSD: 0 },
    { model: "openrouter/auto", maxPricePerMillionUSD: 1 },
    { model: "https://evil.test/model", maxPricePerMillionUSD: 1 },
    { model: cloudModel, maxPricePerMillionUSD: -1 },
    { model: cloudModel, maxPricePerMillionUSD: NaN },
  ])
    await assert.rejects(cloudReadiness(key, signal(), a.fetch as any, policy));
  assert.equal(a.calls.length, 0);
  const c = new CloudConnection(
    ":memory:",
    new Vault(randomBytes(32)),
    async () => {
      throw Error("unexpected");
    },
  );
  try {
    assert.throws(() => c.create(config(randomUUID(), "test/paid")));
    for (const extra of [
      { consent: false },
      { enabled: true },
      { apiKey: "bad" },
      { baseURL: "https://evil.test" },
    ])
      assert.throws(() => c.create({ ...config(), ...extra }));
  } finally {
    c.close();
  }
});
test("positive cap permits only an eligible paid ZDR endpoint within token ceiling and no other fees", async () => {
  const policy = { model: "test/paid", maxPricePerMillionUSD: 2 };
  for (const [options, ready] of [
    [
      {
        balance: 3,
        limit: 10,
        model: "test/paid",
        pricing: { prompt: "0.000002", completion: "0.000001" },
      },
      true,
    ],
    [{ balance: 0, limit: 10, model: "test/paid" }, false],
    [
      {
        balance: 3,
        limit: 10,
        model: "test/paid",
        pricing: { prompt: "0.0000021", completion: "0" },
      },
      false,
    ],
    [
      {
        balance: 3,
        limit: 10,
        model: "test/paid",
        pricing: { prompt: "0", completion: "0", image: "0.1" },
      },
      false,
    ],
    [{ balance: 3, limit: 10, model: "test/paid", zdr: false }, false],
  ] as const) {
    const a = account(options);
    assert.equal(
      (await cloudReadiness(key, signal(), a.fetch as any, policy)).ready,
      ready,
    );
  }
});
test("independent keys and policies sealed per row; status whitelist, correct purpose and no profile fallback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cloud-key-")),
    path = join(dir, "c.db"),
    vault = new Vault(randomBytes(32));
  const calls: any[] = [];
  const c = new CloudConnection(path, vault, async (body: any) => {
    calls.push(body);
    return body.action === "check"
      ? { ready: true, apiKey: key, reason: otherKey }
      : { ...receipt(body.model), extraSecret: otherKey };
  });
  try {
    const a = await enable(c, c.create(config()));
    const b = await enable(
      c,
      c.create(config(randomUUID(), "other/model:free", 0, otherKey)),
    );
    assert.throws(() => c.create(config(a.profileId)));
    await run(c, a);
    await run(c, b);
    assert.deepEqual(
      calls
        .filter((b) => b.action === "generate")
        .map((b) => [b.apiKey, b.model]),
      [
        [key, cloudModel],
        [otherKey, "other/model:free"],
      ],
    );
    assert.equal(c.forProfile(randomUUID()), undefined);
    await assert.rejects(
      c.generate(b.profileId, "x", signal(), randomUUID(), {
        id: a.id,
        revision: a.status.revision,
      }),
    );
    assert(!JSON.stringify(c.status()).includes(key));
    assert(!JSON.stringify(c.status()).includes(otherKey));
    assert.deepEqual(
      Object.keys(a.status).sort(),
      [
        "hasKey",
        "provider",
        "model",
        "maxPricePerMillionUSD",
        "enabled",
        "revision",
        "lastCheck",
      ].sort(),
    );
    const db = new Database(path, { readonly: true });
    const row = db
      .prepare("SELECT value FROM model_connections WHERE id=?")
      .get(a.id) as any;
    assert.equal(
      vault.open<any>(row.value, "model-connection:" + a.id).apiKey,
      key,
    );
    assert.throws(() => vault.open(row.value, "model-connection:" + b.id));
    db.close();
  } finally {
    c.close();
  }
  assert(!readFileSync(path).includes(key));
  assert(!readFileSync(path).includes(otherKey));
  rmSync(dir, { recursive: true, force: true });
});
test("legacy global key is preserved and never inherited or activated", () => {
  const dir = mkdtempSync(join(tmpdir(), "cloud-legacy-")),
    path = join(dir, "c.db"),
    vault = new Vault(randomBytes(32));
  const db = new Database(path);
  db.exec(
    "CREATE TABLE connection(id INTEGER PRIMARY KEY,value BLOB NOT NULL)",
  );
  const sealed = vault.seal({ apiKey: key, enabled: true }, "cloud-connection");
  db.prepare("INSERT INTO connection VALUES(1,?)").run(sealed);
  db.close();
  const c = new CloudConnection(path, vault, async () => {
    throw Error("unexpected");
  });
  assert.deepEqual(c.status(), { items: [] });
  c.close();
  const check = new Database(path);
  assert.deepEqual(
    (check.prepare("SELECT value FROM connection").get() as any).value,
    sealed,
  );
  check.close();
  rmSync(dir, { recursive: true, force: true });
});
test("rotation, disable, configure and delete abort only that profile and fence ignored cancellation and stale writes", async () => {
  for (const action of ["rotate", "disable", "configure", "delete"]) {
    const pending = new Map<
      string,
      { resolve: (value: any) => void; signal: AbortSignal }
    >();
    const c = new CloudConnection(
      ":memory:",
      new Vault(randomBytes(32)),
      async (body: any, s) => {
        if (body.action === "check") return { ready: true };
        return new Promise((resolve) =>
          pending.set(body.apiKey, { resolve, signal: s }),
        );
      },
    );
    try {
      const a = await enable(c, c.create(config())),
        b = await enable(
          c,
          c.create(config(randomUUID(), cloudModel, 0, otherKey)),
        );
      const first = run(c, a),
        second = run(c, b);
      const rejected = assert.rejects(first, /held/);
      if (action === "delete")
        c.delete({ id: a.id, revision: a.status.revision });
      else
        await update(
          c,
          a,
          action,
          action === "rotate"
            ? { apiKey: otherKey }
            : action === "configure"
              ? {
                  model: "test/model:free",
                  maxPricePerMillionUSD: 0,
                  consent: true,
                }
              : {},
        );
      assert(pending.get(key)!.signal.aborted);
      assert(!pending.get(otherKey)!.signal.aborted);
      pending.get(key)!.resolve(receipt());
      pending.get(otherKey)!.resolve(receipt());
      await rejected;
      await second;
      await assert.rejects(update(c, a, "enable", { confirmed: true }));
      const now = c.forProfile(a.profileId);
      if (now) {
        assert.equal(now.status.enabled, false);
        assert.equal(now.status.lastCheck, null);
        await assert.rejects(run(c, now));
      }
    } finally {
      c.close();
    }
  }
});
test("late eligibility results cannot resurrect a rotated key; failed transport errors are secret-free", async () => {
  let resolve!: (value: any) => void;
  let checkSignal!: AbortSignal;
  const c = new CloudConnection(
    ":memory:",
    new Vault(randomBytes(32)),
    async (_body, s) => {
      checkSignal = s;
      return new Promise((r) => {
        resolve = r;
      });
    },
  );
  try {
    const a = c.create(config());
    const pending = update(c, a, "check");
    const rejected = assert.rejects(
      pending,
      (e: Error) => !e.message.includes(key),
    );
    const checking = c.forProfile(a.profileId)!;
    const rotated = await update(c, checking, "rotate", { apiKey: otherKey });
    resolve({ ready: true, reason: key });
    await rejected;
    assert(checkSignal.aborted);
    assert.equal(rotated.status.lastCheck, null);
    await assert.rejects(update(c, rotated, "enable", { confirmed: true }));
  } finally {
    c.close();
  }
});
test("disabled or unchecked connections cannot generate; negative readiness cannot enable", async () => {
  let calls = 0;
  const c = new CloudConnection(
    ":memory:",
    new Vault(randomBytes(32)),
    async () => {
      calls++;
      return { ready: false };
    },
  );
  try {
    const a = c.create(config());
    await assert.rejects(run(c, a));
    assert.equal(calls, 0);
    await assert.rejects(update(c, a, "enable", { confirmed: true }));
    const checked = await update(c, a, "check");
    await assert.rejects(update(c, checked, "enable", { confirmed: true }));
  } finally {
    c.close();
  }
});
test("OpenRouter caps free and paid requests, denies data collection and retention, and never retries", async () => {
  for (const cap of [0, 2.5]) {
    let body: any,
      calls = 0;
    const model = cap === 0 ? cloudModel : "test/paid";
    const runtime = new OpenRouter((async (_url, options) => {
      calls++;
      body = JSON.parse(options!.body as string);
      assert.equal(options!.redirect, "error");
      return response({
        id: "receipt",
        provider: "Phala",
        model,
        choices: [{ message: { content: "draft" } }],
      });
    }) as typeof fetch);
    const input = {
      apiKey: key,
      model,
      prompt: "synthetic",
      provider: "phala",
      maxPricePerMillionUSD: cap,
      authorization: {
        networkAllowed: true,
        dataExportAllowed: true,
        additionalSpendingUSD: cap,
      },
    };
    await runtime.generate(input, signal());
    assert.deepEqual(body.provider.only, ["phala"]);
    assert.equal(body.provider.allow_fallbacks, false);
    assert.equal(body.provider.zdr, true);
    assert.equal(body.provider.data_collection, "deny");
    assert.equal(body.provider.require_parameters, true);
    assert.deepEqual(body.provider.max_price, {
      prompt: cap,
      completion: cap,
      request: 0,
      image: 0,
    });
    await assert.rejects(
      runtime.generate(
        {
          ...input,
          authorization: { ...input.authorization, additionalSpendingUSD: -1 },
        },
        signal(),
      ),
    );
    assert.equal(calls, 1);
  }
  let calls = 0;
  const runtime = new OpenRouter((async () => {
    calls++;
    throw Error(key);
  }) as any);
  await assert.rejects(
    runtime.generate(
      {
        apiKey: key,
        model: cloudModel,
        prompt: "x",
        provider: "phala",
        authorization: {
          networkAllowed: true,
          dataExportAllowed: true,
          additionalSpendingUSD: 0,
        },
      },
      signal(),
    ),
    (e: Error) => !e.message.includes(key),
  );
  assert.equal(calls, 1);
});
test("helper rejects unauthenticated, cross-origin, unknown/extra commands and zero-cap paid model before network", async () => {
  let calls = 0;
  const server = cloudHelper("a".repeat(64), (async () => {
    calls++;
    throw Error("unexpected");
  }) as any);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const a = server.address() as any;
  try {
    for (const headers of [
      {},
      {
        authorization: "Bearer " + "a".repeat(64),
        origin: "https://example.com",
      },
    ]) {
      const r = await fetch(`http://127.0.0.1:${a.port}/cloud`, {
        method: "POST",
        headers: headers as any,
        body: "{}",
      });
      assert.equal(r.status, 403);
    }
    for (const body of [
      { action: "shell", apiKey: key },
      {
        action: "check",
        apiKey: key,
        model: "test/paid",
        maxPricePerMillionUSD: 0,
      },
      {
        action: "check",
        apiKey: key,
        model: cloudModel,
        maxPricePerMillionUSD: 0,
        url: "https://evil.test",
      },
    ]) {
      const r = await fetch(`http://127.0.0.1:${a.port}/cloud`, {
        method: "POST",
        headers: { authorization: "Bearer " + "a".repeat(64) },
        body: JSON.stringify(body),
      });
      assert((await r.json()).error);
    }
    assert.equal(calls, 0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
test("coordinator binds consent to connection model/cap/revision; secret-free history, digest and no local fallback on remote failure", async () => {
  for (const failure of ["none", "network", "model", "secret"]) {
    const vault = new Vault(randomBytes(32)),
      profiles = new AgentProfiles(":memory:", vault),
      queue = new AgentQueue(":memory:", vault);
    let remoteCalls = 0,
      localCalls = 0;
    const cloud = new CloudConnection(":memory:", vault, async (body: any) => {
      if (body.action === "check") return { ready: true, reason: key };
      remoteCalls++;
      if (failure === "network") throw Error(key);
      return {
        ...receipt(failure === "model" ? "wrong/model" : body.model),
        ...(failure === "secret" ? { output: key } : {}),
      };
    });
    const coordinator = new AgentCoordinator(
      ":memory:",
      vault,
      queue,
      profiles,
      {
        pin: async () => {
          localCalls++;
          throw Error("unexpected");
        },
        generate: async () => {
          localCalls++;
          throw Error("unexpected");
        },
      },
      () => undefined,
      () => true,
      cloud,
    );
    const profile = profiles.save({
      id: randomUUID(),
      name: "Specialist",
      role: "Review supplied material",
      methodology: "Use supplied facts",
      knowledge: [],
      provider: "openrouter",
      modelProfileId: "legacy/reference",
    });
    const instruction = "Synthetic public evidence";
    const request = (connection?: ConnectionView) => ({
      operationId: randomUUID(),
      workflow: "draft",
      agentProfileId: profile.id,
      instruction,
      cloudConsent: true,
      cloudContextHash: createHash("sha256")
        .update(cloudExportText(profile, instruction, connection))
        .digest("hex"),
    });
    try {
      assert.throws(() => coordinator.submit(request()));
      const connection = await enable(cloud, cloud.create(config(profile.id)));
      assert.throws(() => coordinator.submit(request()));
      assert.throws(() =>
        coordinator.submit({ ...request(connection), cloudConsent: undefined }),
      );
      profiles.save({
        ...profile,
        knowledge: [{ name: "changed", text: "unreviewed" }],
      });
      assert.throws(() => coordinator.submit(request(connection)));
      profiles.save(profile);
      coordinator.submit(request(connection));
      await tick();
      const draft = coordinator.drafts()[0];
      assert.equal(draft.state, failure === "none" ? "draft" : "held");
      if (failure === "none") {
        assert.equal(draft.receipt.model, cloudModel);
        assert.equal(
          draft.receipt.digest,
          createHash("sha256")
            .update(
              canonical({
                providerReceipt: draft.receipt.remoteReceipt,
                model: cloudModel,
                connectionRevision: connection.status.revision,
              }),
            )
            .digest("hex"),
        );
      }
      assert.equal(remoteCalls, 1);
      assert.equal(localCalls, 0);
      assert(!JSON.stringify(coordinator.status()).includes(key));
      assert(!JSON.stringify(queue.status()).includes(key));
      if (failure === "none") {
        queue.pause();
        coordinator.submit(request(connection));
        await update(cloud, connection, "disable");
        queue.resume();
        await tick();
        assert.equal(coordinator.drafts()[1].state, "held");
        assert.equal(remoteCalls, 1);
      }
    } finally {
      await queue.close();
      await coordinator.close();
    }
  }
});
test("source workflows refuse OpenRouter profiles before local or remote model calls", async () => {
  const { ProfiledOllama } =
    await import("../modules/agents/profiled-runtime.js");
  const profiles = new AgentProfiles(":memory:", new Vault(randomBytes(32)));
  const profile = profiles.save({
    id: randomUUID(),
    name: "Cloud",
    role: "Draft",
    methodology: "Draft",
    knowledge: [],
    provider: "openrouter",
    modelProfileId: cloudModel,
  });
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls++;
    throw Error("unexpected");
  }) as any;
  try {
    for (const workflow of [
      "local-tasks",
      "investor-research",
      "crm-project-work",
      "qualification-research",
      "directory-evidence",
      "central-workflows",
      "saved-investor-evidence",
      "recurring-work",
      "mail-draft",
    ]) {
      profiles.bind({ workflow, profile: profile.id });
      const runtime = new ProfiledOllama(
        workflow,
        () => profiles,
        () => {
          throw Error("unexpected");
        },
      );
      await assert.rejects(runtime.pin({}), /cannot export/);
    }
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
    profiles.close();
  }
});

test("paid helper uses selected profile policy end-to-end through mocked account and inference; wrong receipt model holds", async () => {
  for (const mismatch of [false, true]) {
    const a = account({
      balance: 10,
      limit: 10,
      model: "test/paid",
      pricing: { prompt: "0.000001", completion: "0.000002" },
    });
    let inference = 0;
    const server = cloudHelper("a".repeat(64), (async (url, init) => {
      if (!String(url).endsWith("chat/completions")) return a.fetch(url);
      inference++;
      assert.equal(
        init?.headers && (init.headers as any).authorization,
        "Bearer " + otherKey,
      );
      const body = JSON.parse(init!.body as string);
      assert.equal(body.model, "test/paid");
      assert.deepEqual(body.provider.max_price, {
        prompt: 2,
        completion: 2,
        request: 0,
        image: 0,
      });
      assert.deepEqual(body.provider.only, ["phala"]);
      assert.equal(body.provider.data_collection, "deny");
      assert.equal(body.provider.zdr, true);
      assert.equal(body.provider.allow_fallbacks, false);
      return response({
        id: "receipt",
        provider: "Phala",
        model: mismatch ? "wrong/model" : "test/paid",
        choices: [{ message: { content: "synthetic draft" } }],
      });
    }) as typeof fetch);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const address = server.address() as any;
      const r = await fetch(`http://127.0.0.1:${address.port}/cloud`, {
        method: "POST",
        headers: { authorization: "Bearer " + "a".repeat(64) },
        body: JSON.stringify({
          action: "generate",
          apiKey: otherKey,
          model: "test/paid",
          maxPricePerMillionUSD: 2,
          operationId: randomUUID(),
          prompt: "synthetic",
        }),
      });
      const result = await r.json();
      assert.equal(!!result.error, mismatch);
      assert(!JSON.stringify(result).includes(otherKey));
      assert.equal(inference, 1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }
});

test("provider receipt display name is pinned separately from routing slug", async () => {
  const runtime = new OpenRouter((async (_url, init) => {
    assert.deepEqual(JSON.parse(init!.body as string).provider.only, [
      "google-vertex",
    ]);
    return response({
      id: "receipt",
      provider: "Google Vertex",
      model: "test/paid",
      choices: [{ message: { content: "draft" } }],
    });
  }) as typeof fetch);
  const input = {
    apiKey: key,
    model: "test/paid",
    prompt: "synthetic",
    provider: "google-vertex",
    upstreamProvider: "Google Vertex",
    maxPricePerMillionUSD: 1,
    authorization: {
      networkAllowed: true,
      dataExportAllowed: true,
      additionalSpendingUSD: 1,
    },
  };
  assert.equal(
    (await runtime.generate(input, signal())).upstreamProvider,
    "Google Vertex",
  );
  await assert.rejects(
    runtime.generate(
      { ...input, upstreamProvider: "Other Provider" },
      signal(),
    ),
    /held/,
  );
});
