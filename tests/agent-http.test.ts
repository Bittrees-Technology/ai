import {
  CloudConnection,
  cloudModel,
} from "../modules/agents/cloud-connection.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { localApi } from "../apps/companion/http.js";
import { Store } from "../modules/storage/store.js";
import { Vault } from "../modules/storage/vault.js";
import { AgentQueue } from "../modules/agents/queue.js";
import { AgentProfiles } from "../modules/agents/profiles.js";
import { AgentCoordinator } from "../modules/agents/coordinator.js";
test("agent configuration and queue stay behind existing local authentication and origin protection", async () => {
  const vault = new Vault(randomBytes(32)),
    store = new Store(":memory:", vault),
    token = randomBytes(32).toString("hex");
  const queue = new AgentQueue(":memory:", vault),
    profiles = new AgentProfiles(":memory:", vault);
  const agents = new AgentCoordinator(
    ":memory:",
    vault,
    queue,
    profiles,
    {
      pin: async () => {
        throw Error("not expected");
      },
      generate: async () => {
        throw Error("not expected");
      },
    },
    () => null,
    () => true,
    new CloudConnection(":memory:", vault, async () => ({ ready: true })),
  );
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  server.on(
    "request",
    localApi({
      store,
      token,
      port,
      owner: { userId: "local", tenantId: "local" },
      agents,
    }),
  );
  const base = `http://127.0.0.1:${port}/v1/agents`;
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  try {
    assert.equal((await fetch(base)).status, 401);
    assert.equal(
      (
        await fetch(base, {
          headers: { ...headers, Origin: "https://evil.test" },
        })
      ).status,
      403,
    );
    assert.equal(
      (await (await fetch(base, { headers })).json()).queue.concurrency,
      1,
    );
    assert.equal(
      (
        await fetch(base + "/profiles", {
          method: "POST",
          headers,
          body: JSON.stringify({ command: "arbitrary" }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(base + "/queue", {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "pause" }),
        })
      ).status,
      200,
    );
    assert.equal(queue.status().paused, true);
    const role = {
      slug: "vendor-verifier",
      name: "Vendor verifier",
      provider: "local",
      modelProfileId: "local",
      taskKinds: ["vendor"],
      workflow: "crm-project-work",
      enabled: false,
      revision: 1,
    };
    const request = (
      path: string,
      method: string,
      body?: unknown,
      auth = true,
      origin?: string,
    ) =>
      fetch(base + path, {
        method,
        headers: {
          ...(auth ? headers : { "Content-Type": "application/json" }),
          ...(origin ? { Origin: origin } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    for (const [path, method, body] of [
      ["/roles", "GET", undefined],
      ["/roles", "POST", role],
      ["/roles/vendor-verifier", "DELETE", {}],
      ["/roles/vendor-verifier/enable", "POST", {}],
      ["/roles/vendor-verifier/disable", "POST", {}],
    ] as const) {
      assert.equal((await request(path, method, body, false)).status, 401);
      assert.equal(
        (await request(path, method, body, true, "https://evil.test")).status,
        403,
      );
    }
    for (const bad of [
      { ...role, apiKey: "never-echo-this-secret" },
      { ...role, slug: "INVALID" },
      { ...role, taskKinds: ["mail"] },
      { ...role, revision: 0 },
    ]) {
      const response = await request("/roles", "POST", bad);
      assert.equal(response.status, 400);
      assert.doesNotMatch(await response.text(), /never-echo|apiKey/);
    }
    assert.deepEqual(
      await (await request("/roles", "POST", role)).json(),
      role,
    );
    assert.equal((await request("/roles", "POST", role)).status, 409);
    assert.equal(
      (
        await request("/roles/vendor-verifier/enable", "POST", {
          enabled: true,
        })
      ).status,
      400,
    );
    const enabled = await (
      await request("/roles/vendor-verifier/enable", "POST", {})
    ).json();
    assert.deepEqual(enabled, { ...role, enabled: true, revision: 2 });
    const listed = await (await request("/roles", "GET")).json();
    assert.deepEqual(listed, { items: [enabled] });
    assert.deepEqual((await (await fetch(base, { headers })).json()).roles, [
      enabled,
    ]);
    assert.doesNotMatch(
      JSON.stringify(listed),
      /apiKey|token|knowledge|methodology|secret/,
    );
    assert.equal(
      (
        await (
          await request("/roles/vendor-verifier/disable", "POST", {})
        ).json()
      ).enabled,
      false,
    );
    assert.equal(
      (await request("/roles/vendor-verifier", "DELETE", {})).status,
      204,
    );
    assert.deepEqual(await (await request("/roles", "GET")).json(), {
      items: [],
    });
    const profile = profiles.save({
      id: randomUUID(),
      name: "test",
      role: "test",
      methodology: "test",
      knowledge: [],
      provider: "local",
      modelProfileId: "local",
    });
    assert.equal(
      (
        await request("/bindings", "POST", {
          workflow: "crm-project-work",
          profile: profile.id,
          taskKind: "vendor",
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await request("/bindings", "POST", {
          workflow: "crm-project-work",
          profile: profile.id,
          taskKind: "mail",
        })
      ).status,
      400,
    );
    const apiKey = "sk-or-v1-" + "a".repeat(64),
      profileId = randomUUID();
    profiles.save({
      id: profileId,
      name: "Cloud",
      role: "Review",
      methodology: "Draft only",
      knowledge: [],
      provider: "openrouter",
      modelProfileId: "cloud-reference",
    });
    const config = {
      id: randomUUID(),
      profileId,
      provider: "openrouter",
      model: cloudModel,
      maxPricePerMillionUSD: 0,
      consent: true,
      apiKey,
    };
    for (const method of ["GET", "POST", "PUT", "DELETE"]) {
      assert.equal(
        (await fetch(base + "/connections", { method })).status,
        401,
      );
      assert.equal(
        (
          await fetch(base + "/connections", {
            method,
            headers: { ...headers, Origin: "https://evil.test" },
          })
        ).status,
        403,
      );
    }
    const invalid = await fetch(base + "/connections", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...config, enabled: true }),
    });
    assert.equal(invalid.status, 400);
    assert(!(await invalid.text()).includes(apiKey));
    const created = await fetch(base + "/connections", {
      method: "POST",
      headers,
      body: JSON.stringify(config),
    });
    assert.equal(created.status, 201);
    let c = await created.json();
    assert.equal(c.status.enabled, false);
    assert(!JSON.stringify(c).includes(apiKey));
    for (const action of [
      "check",
      "enable",
      "rotate",
      "check",
      "enable",
      "disable",
    ]) {
      const r = await fetch(base + "/connections", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          id: c.id,
          revision: c.status.revision,
          action,
          ...(action === "enable" ? { confirmed: true } : {}),
          ...(action === "rotate" ? { apiKey } : {}),
        }),
      });
      assert.equal(r.status, 200);
      c = await r.json();
      assert(!JSON.stringify(c).includes(apiKey));
    }
    const extra = await fetch(base + "/connections", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        id: c.id,
        revision: c.status.revision,
        action: "check",
        apiKey,
      }),
    });
    assert.equal(extra.status, 400);
    assert(!(await extra.text()).includes(apiKey));
    assert(
      !(
        await (await fetch(base + "/connections", { headers })).text()
      ).includes(apiKey),
    );
    assert(!(await (await fetch(base, { headers })).text()).includes(apiKey));
    assert.equal(
      (
        await fetch(base + "/cloud/key", {
          method: "POST",
          headers,
          body: JSON.stringify({ apiKey }),
        })
      ).status,
      404,
    );
    const removed = await fetch(base + "/connections", {
      method: "DELETE",
      headers,
      body: JSON.stringify({ id: c.id, revision: c.status.revision }),
    });
    assert.equal(removed.status, 200);
    assert.deepEqual(
      await (await fetch(base + "/connections", { headers })).json(),
      { items: [] },
    );
  } finally {
    await queue.close();
    await agents.close();
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});
