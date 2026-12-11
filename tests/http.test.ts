import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { VendorHoldConflict } from "../modules/research/project-work.js";
import { Store } from "../modules/storage/store.js";
import { Vault } from "../modules/storage/vault.js";
import { localApi } from "../apps/companion/http.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
test("local HTTP rejects unauthenticated access, hostile origins and source selectors", async () => {
  const store = new Store(":memory:", new Vault(randomBytes(32))),
    token = randomBytes(32).toString("hex");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  server.on(
    "request",
    localApi({ store, token, port, owner: { userId: "a", tenantId: "t" } }),
  );
  const url = `http://127.0.0.1:${port}`,
    headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Idempotency-Key": "k",
    };
  try {
    const denied = await fetch(url + "/v1/requests", {
      headers: { "X-Correlation-ID": "caller-controlled" },
    });
    assert.equal(denied.status, 401);
    const diagnostic = denied.headers.get("x-correlation-id");
    assert.match(diagnostic!, /^[a-f0-9-]{36}$/);
    assert.equal(
      ((await denied.json()) as { correlationId: string }).correlationId,
      diagnostic,
    );
    assert.equal(
      (
        await fetch(url + "/v1/requests", {
          headers: { ...headers, Origin: "https://evil.test" },
        })
      ).status,
      403,
    );
    const body = {
      conversationId: "c",
      kind: "query",
      prompt: "PRIVATE",
      modelProfileId: "m",
    };
    let r = await fetch(url + "/v1/requests", {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...body,
        sourceRefs: [
          { app: "crm", tenantId: "t", resourceId: "secret", revision: "1" },
        ],
      }),
    });
    assert.equal(r.status, 403);
    r = await fetch(url + "/v1/requests", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 202);
    const task = (await r.json()) as { id: string; revision: number };
    r = await fetch(url + `/v1/requests/${task.id}/commands`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        command: "cancel",
        expectedRevision: task.revision,
      }),
    });
    assert.equal(r.status, 200);
    r = await fetch(url + "/v1/requests", {
      method: "POST",
      headers,
      body: '{"PRIVATE"',
    });
    assert.equal(r.status, 400);
    assert.equal((await r.text()).includes("PRIVATE"), false);
    assert.equal(
      (await fetch(url + "/v1/data", { method: "DELETE", headers })).status,
      400,
    );
    assert.equal(
      (
        await fetch(url + "/v1/data", {
          method: "DELETE",
          headers: { ...headers, "X-Confirm-Delete": "all-local-task-data" },
        })
      ).status,
      204,
    );
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
    store.close();
  }
});

test("project progress polling stays local and requires authentication", async () => {
  const store = new Store(":memory:", new Vault(randomBytes(32)));
  const token = randomBytes(32).toString("hex");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  let remoteReads = 0;
  const jobs = [{ id: "run", state: "running", completed: 2 }];
  const projectWork = {
    status: () => jobs,
    projects: async () => {
      remoteReads++;
      return { projects: [] };
    },
  } as any;
  server.on(
    "request",
    localApi({
      store,
      token,
      port,
      owner: { userId: "a", tenantId: "t" },
      projectWork,
    }),
  );
  const url = `http://127.0.0.1:${port}/v1/crm-projects`;
  const headers = { Authorization: `Bearer ${token}` };
  try {
    assert.equal((await fetch(url + "/status")).status, 401);
    for (let i = 0; i < 60; i++) {
      const response = await fetch(url + "/status", { headers });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        available: true,
        jobs,
        automatic: { enabled: false },
      });
    }
    assert.equal(remoteReads, 0);
    assert.equal((await fetch(url, { headers })).status, 200);
    assert.equal(remoteReads, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("vendor release HTTP authenticates, strictly parses input and returns conflicts as 409", async () => {
  const store = new Store(":memory:", new Vault(randomBytes(32)));
  const token = randomBytes(32).toString("hex");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const calls: any[] = [];
  let conflict = false;
  server.on(
    "request",
    localApi({
      store,
      token,
      port,
      owner: { userId: "a", tenantId: "t" },
      projectWork: {
        releaseVendorHold: async (id: string, input: unknown) => {
          calls.push({ id, input });
          if (conflict) throw new VendorHoldConflict("Task moved");
          return { id, released: true, resumed: false };
        },
      } as any,
    }),
  );
  const url = `http://127.0.0.1:${port}/v1/crm-projects/vendor/release`;
  const input = {
    id: randomUUID(),
    confirm: true,
    runId: randomUUID(),
    taskId: randomUUID(),
    version: 1,
  };
  const post = (
    body: unknown,
    headers: any = { Authorization: `Bearer ${token}` },
  ) =>
    fetch(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await post(input, {})).status, 401);
    assert.equal(
      (
        await post(input, {
          Authorization: `Bearer ${token}`,
          Origin: "https://evil.test",
        })
      ).status,
      403,
    );
    for (const change of [
      { id: "bad" },
      { confirm: false },
      { runId: "bad" },
      { taskId: "bad" },
      { version: 0 },
      { version: 1.5 },
      { resume: "true" },
      { extra: true },
    ]) {
      assert.equal((await post({ ...input, ...change })).status, 400);
    }
    assert.equal(calls.length, 0);
    assert.equal((await post(input)).status, 200);
    const { id, ...release } = input;
    assert.deepEqual(calls, [{ id, input: { ...release, resume: false } }]);
    assert.equal((await post({ ...input, resume: true })).status, 200);
    assert.equal(calls[1]!.input.resume, true);
    conflict = true;
    const response = await post(input);
    assert.equal(response.status, 409);
    assert.equal(((await response.json()) as any).error, "CONFLICT");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
