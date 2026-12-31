import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  readNativeNoteReadiness,
  noteObservationMessage,
  type NativeNoteObservation,
} from "../apps/companion/native-note-readiness.js";
import { digest } from "../modules/task-sync/proof-contract.js";

const at = 1800000000000;
function fixture() {
  const principal = "agent:" + randomUUID();
  const target = {
    principal,
    deviceId: randomUUID(),
    authorityId: randomUUID(),
    sourceWorkspace: randomUUID(),
    credentialId: "a".repeat(64),
    connectionId: randomUUID(),
    runtimeLeaseId: randomUUID(),
    nativeEpoch: randomUUID(),
    originalOperationId: randomUUID(),
    reviewedConfigurationSha256: "b".repeat(64),
    approvedAt: at - 1000,
    expiresAt: at + 60000,
    completeTask: false as const,
    requireCommittedNoteApproval: true as const,
    assignment: {
      principal,
      assignmentId: randomUUID(),
      taskId: randomUUID(),
      taskRevision: 7,
      projectId: randomUUID(),
      workflowId: "synthetic",
      workflowRevision: 2,
    },
  };
  const pairs = {
    central: generateKeyPairSync("ed25519"),
    roles: generateKeyPairSync("ed25519"),
    workflows: generateKeyPairSync("ed25519"),
    crm: generateKeyPairSync("ed25519"),
  };
  const pins = {
    central: pairs.central.publicKey,
    roles: pairs.roles.publicKey,
    workflows: pairs.workflows.publicKey,
    crm: pairs.crm.publicKey,
  };
  function signed(
    observation: NativeNoteObservation["observation"],
    changes: Partial<Omit<NativeNoteObservation, "observation">> = {},
  ) {
    const body = {
      targetDigest: digest(target),
      checkedAt: at,
      validUntil: at + 10000,
      observation,
      ...changes,
    };
    return {
      body,
      signature: sign(
        null,
        Buffer.from(noteObservationMessage(body)),
        pairs[observation.source].privateKey,
      ).toString("base64"),
    };
  }
  const batch = {
    central: signed({ source: "central", enrollment: "current" }),
    roles: signed({
      source: "roles",
      lease: "current",
      leaseExpiresAt: at + 30000,
      permission: "current",
    }),
    workflows: signed({ source: "workflows", assignment: "current" }),
    crm: signed({ source: "crm", noteConsent: "current" }),
  };
  const read = (raw: unknown = batch) =>
    readNativeNoteReadiness(target, pins, Promise.resolve(JSON.stringify(raw)));
  return { target, pins, signed, batch, read };
}
test.beforeEach((t) => {
  assert.ok("mock" in t);
  t.mock.timers.enable({ apis: ["Date"], now: at });
});
test("exact independently pinned observations disclose only states and never dispatch", async () => {
  const { read } = fixture();
  assert.deepEqual(await read(), {
    review: "current",
    enrollment: "current",
    lease: "current",
    permission: "current",
    assignment: "current",
    noteConsent: "current",
    mayDispatch: false,
  });
});
test("the reviewed principal, connection, lease, device, task and revision cannot be changed", async () => {
  const { target, batch, pins } = fixture();
  for (const change of [
    { deviceId: randomUUID() },
    { sourceWorkspace: randomUUID() },
    { runtimeLeaseId: randomUUID() },
    { originalOperationId: randomUUID() },
    { nativeEpoch: randomUUID() },
    { connectionId: randomUUID() },
    { reviewedConfigurationSha256: "f".repeat(64) },
    { assignment: { ...target.assignment, taskId: randomUUID() } },
    { assignment: { ...target.assignment, taskRevision: 8 } },
    { assignment: { ...target.assignment, workflowRevision: 3 } },
  ]) {
    const report = await readNativeNoteReadiness(
      { ...target, ...change },
      pins,
      Promise.resolve(JSON.stringify(batch)),
    );
    assert.equal(report.assignment, "mismatch");
    assert.equal(report.permission, "mismatch");
  }
  target.principal = "agent:" + randomUUID();
  assert.equal(
    (
      await readNativeNoteReadiness(
        target,
        pins,
        Promise.resolve(JSON.stringify(batch)),
      )
    ).review,
    "mismatch",
  );
});
test("revoked Roles permission, expired lease, absent assignment and paused CRM remain distinct", async () => {
  const { read, batch, signed } = fixture();
  const r = await read({
    ...batch,
    roles: signed({
      source: "roles",
      lease: "current",
      leaseExpiresAt: at,
      permission: "revoked",
    }),
    workflows: signed({ source: "workflows", assignment: "no-assignment" }),
    crm: signed({ source: "crm", noteConsent: "paused" }),
  });
  assert.equal(r.permission, "revoked");
  assert.equal(r.lease, "expired");
  assert.equal(r.assignment, "no-assignment");
  assert.equal(r.noteConsent, "paused");
  assert.equal(
    (await read({ ...batch, workflows: undefined })).assignment,
    "unavailable",
  );
  assert.equal(
    (
      await read({
        ...batch,
        central: signed({ source: "central", enrollment: "revoked" }),
      })
    ).enrollment,
    "revoked",
  );
});
test("a local flag, tampered proof, substituted source and unknown signer never establish authority", async () => {
  const { read, batch, pins } = fixture();
  assert.equal(
    (await read({ authenticated: true, ready: true })).enrollment,
    "unknown",
  );
  assert.equal(
    (await read({ ...batch, roles: batch.central })).permission,
    "unknown",
  );
  batch.workflows.body.targetDigest = "c".repeat(64);
  assert.equal((await read()).assignment, "unknown");
  pins.crm = fixture().pins.crm;
  assert.equal((await read()).noteConsent, "unknown");
});
test("future, stale or expired observations are held at consumption including delayed replies", async (t) => {
  const { read, target, pins, batch, signed } = fixture();
  for (const times of [
    { checkedAt: at + 1 },
    { validUntil: at },
    { checkedAt: at - 30000 },
  ]) {
    assert.equal(
      (
        await read({
          ...batch,
          crm: signed({ source: "crm", noteConsent: "current" }, times),
        })
      ).noteConsent,
      "stale",
    );
  }
  const delayed = read({
    ...batch,
    central: signed(
      { source: "central", enrollment: "current" },
      { validUntil: at + 4 },
    ),
  });
  t.mock.timers.tick(4);
  assert.equal((await delayed).enrollment, "stale");
  target.expiresAt = at + 9;
  const deadline = readNativeNoteReadiness(
    target,
    pins,
    Promise.resolve(JSON.stringify(batch)),
  );
  t.mock.timers.tick(5);
  assert.equal((await deadline).review, "expired");
});
test("unavailable, rejected, stalled and late deliveries cannot restart, poll or use a fallback", async (t) => {
  const { target, pins, batch } = fixture();
  const fetchSpy = t.mock.method(globalThis, "fetch", () => {
    throw Error("network not allowed");
  });
  assert.equal(
    (await readNativeNoteReadiness(target, pins)).lease,
    "unavailable",
  );
  const r = await readNativeNoteReadiness(
    target,
    pins,
    Promise.reject(Error("private failure")),
  );
  assert.equal(r.enrollment, "unavailable");
  assert.ok(!JSON.stringify(r).includes("private"));
  let release!: (s: string) => void;
  const delivery = new Promise<string>((resolve) => {
    release = resolve;
  });
  const result = await readNativeNoteReadiness(target, pins, delivery);
  assert.equal(result.assignment, "unavailable");
  release(JSON.stringify(batch));
  await Promise.resolve();
  assert.equal(result.assignment, "unavailable");
  assert.equal(fetchSpy.mock.callCount(), 0);
});

test("lazy clients and unrelated snapshot fields are never used as a fallback", async () => {
  const { target, pins, read, batch } = fixture();
  let calls = 0;
  const forbidden = () => {
    calls++;
    throw Error("not a status input");
  };
  const client = {
    then: forbidden,
    connect: forbidden,
    restart: forbidden,
    ensureReady: forbidden,
    poll: forbidden,
    offer: forbidden,
    publish: forbidden,
    inspect: forbidden,
  };
  const held = await readNativeNoteReadiness(
    target,
    pins,
    client as unknown as Promise<string>,
  );
  assert.equal(held.enrollment, "unknown");
  assert.equal(calls, 0);
  const extra = await read({ ...batch, detail: "synthetic-private-content" });
  assert.equal(extra.noteConsent, "unknown");
  assert.ok(!JSON.stringify(extra).includes("synthetic-private-content"));
});

test("review must be note-only and finite, even with matching status signers", async () => {
  const { target, pins, batch } = fixture();
  const delivery = Promise.resolve(JSON.stringify(batch));
  assert.equal(
    (
      await readNativeNoteReadiness(
        { ...target, expiresAt: target.approvedAt + 900001 },
        pins,
        delivery,
      )
    ).review,
    "mismatch",
  );
  assert.equal(
    (
      await readNativeNoteReadiness(
        { ...target, completeTask: true } as unknown as typeof target,
        pins,
        delivery,
      )
    ).review,
    "unknown",
  );
  assert.equal(
    (await readNativeNoteReadiness(target, {}, delivery)).permission,
    "unknown",
  );
});
