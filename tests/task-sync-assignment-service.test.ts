import Database from "better-sqlite3";
import { initializeNoteAcceptance } from "../modules/task-sync/note-acceptance.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { Vault } from "../modules/storage/vault.js";
import { Ollama } from "../modules/models/ollama.js";
import { immediateTurn } from "../modules/models/local-turns.js";
import { AssignmentService } from "../modules/task-sync/assignment-service.js";
import {
  launchAssignmentServiceBroker,
  assignmentSession,
  assignmentServiceOperation,
  nativeAssignmentServiceClient,
} from "../modules/task-sync/assignment-service-native.js";

const assignment = () => ({
  assignmentId: randomUUID(),
  taskId: randomUUID(),
  taskRevision: 1,
  projectId: randomUUID(),
  workflowId: "fixture",
  workflowRevision: 1,
  principal: "agent:" + randomUUID(),
});
const review = () => ({
  version: 1 as const,
  epoch: randomUUID(),
  approvedAt: Date.now(),
  expiresAt: Date.now() + 60000,
  profileId: "fixture",
  modelDigest: "a".repeat(64),
  validator: { id: "fixture-review", revision: "a".repeat(64) },
  assignments: [assignment()],
});

test("assignment service has no storage or model activity without native admission", async () => {
  const dir = mkdtempSync(join(tmpdir(), "assignment-disabled-"));
  try {
    const path = join(dir, "service.db");
    const service = new AssignmentService({
      path,
      runnerPath: join(dir, "runner.db"),
      vault: new Vault(randomBytes(32)),
      runtime: new Ollama(),
      profile: () => {
        throw Error("Unexpected profile read");
      },
      turn: immediateTurn,
      admission: () => {
        throw Error("Unexpected admission read");
      },
    });
    await service.tick();
    assert.equal(service.status().phase, "disabled");
    assert.equal(existsSync(path), false);
    await service.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("native capability without a validator holds before intake and inference", async () => {
  const dir = mkdtempSync(join(tmpdir(), "assignment-no-validator-"));
  let otherCalls = 0;
  const service = new AssignmentService({
    path: join(dir, "service.db"),
    runnerPath: join(dir, "runner.db"),
    vault: new Vault(randomBytes(32)),
    runtime: new Ollama(),
    profile: () => {
      throw Error("Unexpected model access");
    },
    turn: immediateTurn,
    admission: () => true,
    client: {
      execute: async (raw: unknown) => {
        if ((raw as { kind: string }).kind === "review")
          return Response.json({
            review: { ...review(), validator: undefined },
          });
        otherCalls++;
        throw Error("Unexpected source action");
      },
    },
  });
  try {
    await service.tick();
    assert.equal(service.status().hold, "validation-required");
    assert.equal(otherCalls, 0);
    assert.equal(service.status().assignments[0]?.attempts, 0);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ordinary native assignment startup and tick leave the main baseline schema exactly unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "assignment-schema-"));
  const path = join(dir, "service.db");
  const r = review();
  let forwarded = 0;
  const service = new AssignmentService({
    path,
    runnerPath: join(dir, "runner.db"),
    vault: new Vault(randomBytes(32)),
    client: {
      async execute(op) {
        if (assignmentServiceOperation.parse(op).kind === "review")
          return Response.json({ review: r });
        forwarded++;
        throw Error("synthetic ordinary intake");
      },
    },
    runtime: new Ollama(),
    profile: () => {
      throw Error("No model expected");
    },
    turn: immediateTurn,
    admission: () => true,
  });
  const db = new Database(path);
  const sql = () =>
    db
      .prepare(
        "SELECT name,sql FROM sqlite_schema WHERE type='table' ORDER BY name",
      )
      .all();
  const baseline = [
    {
      name: "assignment_model_calls",
      sql: "CREATE TABLE assignment_model_calls(id TEXT PRIMARY KEY)",
    },
    {
      name: "assignment_service",
      sql: "CREATE TABLE assignment_service(id TEXT PRIMARY KEY,attempts INTEGER NOT NULL,terminal INTEGER NOT NULL)",
    },
    {
      name: "assignment_service_settings",
      sql: "CREATE TABLE assignment_service_settings(id INTEGER PRIMARY KEY,paused INTEGER NOT NULL)",
    },
  ];
  try {
    assert.deepEqual(sql(), baseline);
    await service.tick();
    assert.deepEqual(sql(), baseline);
    assert.equal(forwarded, 1);
    assert.equal(service.status().assignments[0]?.attempts, 1);
  } finally {
    db.close();
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an incompatible explicitly selected native note journal holds before contacting provider and is not rebuilt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "assignment-partial-note-"));
  const path = join(dir, "s.db");
  const r = { ...review(), completeTask: false };
  const db = new Database(path);
  const acceptance = {
    journalId: initializeNoteAcceptance(db),
    pinDigest: "c".repeat(64),
    principal: r.assignments[0]!.principal,
    runtimeLeaseId: randomUUID(),
  };
  db.exec("DROP TABLE note_intake_boundary");
  let calls = 0;
  const service = new AssignmentService({
    path,
    runnerPath: join(dir, "r.db"),
    vault: new Vault(randomBytes(32)),
    client: {
      async execute(op) {
        if (assignmentServiceOperation.parse(op).kind === "review")
          return Response.json({
            review: r,
            noteApprovalRequired: true,
            acceptance,
          });
        calls++;
        throw Error("Note provider must remain untouched");
      },
    },
    runtime: new Ollama(),
    profile: () => {
      throw Error("No model expected");
    },
    turn: immediateTurn,
    admission: () => true,
  });
  try {
    await service.tick();
    assert.equal(service.status().phase, "held");
    assert.equal(service.status().assignments[0]?.attempts, 0);
    assert.equal(calls, 0);
    assert.equal(
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name='note_intake_boundary'",
        )
        .get(),
      undefined,
    );
  } finally {
    db.close();
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("assignment attempt budget and operator pause survive service restart and epoch changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "assignment-budget-"));
  let current = review(),
    intakes = 0;
  const vault = new Vault(randomBytes(32));
  const options = {
    path: join(dir, "service.db"),
    runnerPath: join(dir, "runner.db"),
    vault,
    runtime: new Ollama(),
    profile: () => {
      throw Error("Unexpected model call");
    },
    turn: immediateTurn,
    admission: () => true,
    client: {
      async execute(raw: unknown) {
        const op = raw as { kind: string };
        if (op.kind === "review") return Response.json({ review: current });
        intakes++;
        return Response.json({ error: "Held fixture" }, { status: 503 });
      },
    },
  };
  try {
    let service = new AssignmentService(options);
    await service.tick();
    await service.pause();
    await service.close();
    service = new AssignmentService(options);
    assert.equal(service.status().phase, "paused");
    await service.tick();
    assert.equal(intakes, 1);
    service.resume();
    await service.tick();
    await service.close();
    current = { ...current, epoch: randomUUID() };
    service = new AssignmentService(options);
    await service.tick();
    await service.tick();
    assert.equal(intakes, 3);
    assert.equal(service.status().hold, "attempt-budget");
    assert.equal(service.status().assignments[0]?.attempts, 3);
    await service.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("native assignment broker rejects scope drift, stale epoch and revocation before forwarding", async () => {
  let current: ReturnType<typeof review> | null = review();
  const approved = current;
  let forwards = 0,
    revoke = false;
  const broker = await launchAssignmentServiceBroker({
    current: () => current,
    authorize: async () => {
      if (revoke) current = null;
    },
    forward: async () => {
      forwards++;
      return Response.json({});
    },
  });
  try {
    const client = nativeAssignmentServiceClient(broker.environment)!;
    const execute = (raw: unknown) =>
      client.execute(raw, AbortSignal.timeout(3000));
    await assert.rejects(
      execute({
        kind: "assignment",
        epoch: approved.epoch,
        input: { kind: "task", assignmentId: randomUUID() },
      }),
    );
    await assert.rejects(
      execute({
        kind: "assignment",
        epoch: randomUUID(),
        input: {
          kind: "task",
          assignmentId: approved.assignments[0]!.assignmentId,
        },
      }),
    );
    await assert.rejects(
      execute({
        kind: "authorize",
        epoch: approved.epoch,
        binding: {
          action: "read",
          assignment: { ...approved.assignments[0], taskRevision: 2 },
        },
      }),
    );
    revoke = true;
    await assert.rejects(
      execute({
        kind: "authorize",
        epoch: approved.epoch,
        binding: { action: "read", assignment: approved.assignments[0] },
      }),
    );
    assert.equal(forwards, 0);
  } finally {
    await broker.close();
  }
});

for (const stage of ["before-pin", "during-pin"] as const) {
  test(
    "native model admission expiry " + stage + " prevents generation",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "assignment-model-admission-")),
        approved = review();
      let now = Date.now(),
        pins = 0,
        generations = 0;
      const runId = randomUUID(),
        leaseId = randomUUID();
      const service = new AssignmentService({
        path: join(dir, "service.db"),
        runnerPath: join(dir, "runner.db"),
        vault: new Vault(randomBytes(32)),
        runtime: {
          pin: async () => {
            pins++;
            now = approved.expiresAt + 1;
            return { digest: "a".repeat(64) };
          },
          generate: async () => {
            generations++;
            throw Error("Unapproved generation");
          },
        } as unknown as Ollama,
        profile: () => ({}),
        turn: immediateTurn,
        admission: () => true,
        now: () => now,
        client: {
          execute: async (raw: unknown) => {
            const op = raw as any;
            if (op.kind === "review")
              return Response.json({ review: approved });
            if (op.kind === "authorize") {
              if (op.binding.action === "infer" && stage === "before-pin")
                now = approved.expiresAt + 1;
              return Response.json({ authorized: true });
            }
            if (op.kind === "assignment") {
              if (op.input.kind === "intake") return Response.json({ runId });
              if (op.input.kind === "claim")
                return Response.json({
                  assignmentDigest: (
                    await import("../modules/task-sync/proof-contract.js")
                  ).digest(approved.assignments[0]),
                  runId,
                  leaseId,
                  expiresAt: approved.expiresAt + 60000,
                });
              if (op.input.kind === "task")
                return Response.json({
                  assignment: approved.assignments[0],
                  instruction: "Synthetic approved input",
                });
            }
            throw Error("Unexpected source effect");
          },
        },
      });
      try {
        await service.tick();
        assert.equal(generations, 0);
        assert.equal(pins, stage === "before-pin" ? 0 : 1);
        assert.equal(
          service.status().assignments[0]?.phase,
          "inference-unconfirmed",
        );
      } finally {
        await service.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}

for (const outcome of ["delay", "revoked", "lost", "accepted"] as const)
  test("one-use note reservation across restart: " + outcome, async () => {
    const dir = mkdtempSync(join(tmpdir(), "note-reserve-")),
      vault = new Vault(randomBytes(32));
    const r = { ...review(), completeTask: false },
      id = r.assignments[0]!.assignmentId;
    let clock = r.approvedAt,
      consumed = false,
      effect = 0,
      mode = "pending",
      ticket = randomUUID();
    const provider = {
      async offer() {
        return consumed || mode === "pending"
          ? { state: "held" }
          : {
              state: "pending",
              handoff: { ticket, assignmentId: id, expiresAt: clock + 5000 },
            };
      },
      async publish() {
        consumed = true;
        if (mode === "lost") throw Error("synthetic lost publication");
        return { state: "ready", validUntil: clock + 5000, review: r };
      },
      async inspect() {
        return mode === "revoked"
          ? { state: "held" }
          : { state: "eligible", validUntil: clock + 5000 };
      },
    };
    const make = () => {
      const session = assignmentSession({
        now: () => clock,
        current: () => r,
        noteApproval: { provider },
        authorize: async () => {},
        validate: async () => {
          throw Error("unexpected validation");
        },
        forward: async () => {
          effect++;
          throw Error("uncertain intake");
        },
      });
      return new AssignmentService({
        path: join(dir, "s.db"),
        runnerPath: join(dir, "r.db"),
        vault,
        runtime: new Ollama(),
        profile: () => {
          throw Error("unexpected model");
        },
        turn: immediateTurn,
        admission: () => true,
        now: () => clock,
        client: {
          async execute(raw, signal) {
            const op = assignmentServiceOperation.parse(raw),
              reply = await session.execute(op, signal);
            if (op.kind === "note-approval" && mode === "delay") clock += 5000;
            return Response.json(reply.body, { status: reply.status });
          },
        },
      });
    };
    let s = make();
    try {
      await s.tick();
      assert.equal(s.status().assignments[0]?.attempts, 0);
      mode = outcome;
      const expected = outcome === "accepted" ? 1 : 0;
      await s.tick();
      assert.equal(consumed, true);
      assert.equal(s.status().assignments[0]?.attempts, expected);
      await s.close();
      s = make();
      await s.tick();
      assert.equal(effect, expected);
      assert.equal(s.status().assignments[0]?.attempts, expected);
    } finally {
      await s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

for (const stage of [
  "before-marker",
  "after-marker",
  "old-schema",
  "expired-at-marker",
  "revoked-at-marker",
] as const) {
  test("interrupted original native intake: " + stage, async () => {
    const dir = mkdtempSync(join(tmpdir(), "note-intake-boundary-"));
    const path = join(dir, "s.db");
    const approved = { ...review(), completeTask: false };
    const id = approved.assignments[0]!.assignmentId;
    const validUntil = approved.approvedAt + 5000;
    let at = approved.approvedAt,
      admitted = true,
      intercept = true;
    let admission = () => admitted;
    const db = new Database(path);
    const acceptance = {
      journalId: initializeNoteAcceptance(db),
      pinDigest: "b".repeat(64),
      principal: approved.assignments[0]!.principal,
      runtimeLeaseId: randomUUID(),
    };
    const vault = new Vault(randomBytes(32));
    const ticket = randomUUID();
    let offers = 0,
      publications = 0,
      transport = 0,
      downstream = 0,
      models = 0;
    const provider = {
      async offer() {
        offers++;
        return {
          state: "pending",
          handoff: { assignmentId: id, ticket, expiresAt: validUntil },
        };
      },
      async publish() {
        publications++;
        return { state: "ready", validUntil, review: approved };
      },
      async inspect() {
        return { state: "eligible", validUntil };
      },
    };
    const start = async () => {
      const broker = await launchAssignmentServiceBroker({
        now: () => at,
        current: () => approved,
        noteApproval: { provider, acceptance },
        authorize: async () => {
          downstream++;
          throw Error("No receipt or effect expected");
        },
        validate: async () => {
          downstream++;
          throw Error("No validation expected");
        },
        forward: async () => {
          downstream++;
          throw Error("No gateway request expected");
        },
      });
      const client = nativeAssignmentServiceClient(broker.environment)!;
      const service = new AssignmentService({
        path,
        runnerPath: join(dir, "r.db"),
        vault,
        runtime: new Ollama(),
        profile: () => {
          models++;
          throw Error("No model expected");
        },
        turn: immediateTurn,
        admission: () => admission(),
        now: () => at,
        client: {
          async execute(raw, signal) {
            const op = assignmentServiceOperation.parse(raw);
            if (op.kind === "assignment" && op.input.kind === "intake") {
              transport++;
              assert.equal(
                (
                  db
                    .prepare(
                      "SELECT state FROM note_intake_boundary WHERE id=?",
                    )
                    .get(id) as { state: string }
                ).state,
                "may-have-forwarded",
              );
              throw Error(
                "Simulated exit after durable marker but before broker send",
              );
            }
            const result = await client.execute(op, signal);
            if (intercept && op.kind === "note-approval") {
              const json = result.json.bind(result);
              result.json = async () => {
                const proof = await json();
                if (
                  stage === "expired-at-marker" ||
                  stage === "revoked-at-marker"
                ) {
                  // Reservation sees the last valid clock/admission. At the
                  // next lock the deadline/revocation must block the marker.
                  let checked = false;
                  admission = () => {
                    if (checked && stage === "expired-at-marker")
                      at = validUntil;
                    if (checked && stage === "revoked-at-marker")
                      admitted = false;
                    checked = true;
                    return admitted;
                  };
                }
                return proof;
              };
            }
            return result;
          },
        },
      });
      return {
        service,
        async close() {
          await service.close();
          await broker.close();
        },
      };
    };
    let run = await start();
    try {
      if (stage === "before-marker")
        db.exec(
          "CREATE TRIGGER stop_marker BEFORE UPDATE ON note_intake_boundary BEGIN SELECT RAISE(ABORT,'simulated interruption before marker'); END",
        );
      await run.service.tick();
      assert.equal(run.service.status().assignments[0]?.attempts, 1);
      const shouldBeMarked = stage === "after-marker" || stage === "old-schema";
      const stored = db
        .prepare("SELECT state FROM note_intake_boundary WHERE id=?")
        .get(id);
      assert.deepEqual(stored, {
        state: shouldBeMarked ? "may-have-forwarded" : "reserved",
      });
      assert.equal(transport, shouldBeMarked ? 1 : 0);
      assert.equal(
        run.service.status().hold,
        shouldBeMarked ? "note-intake-unconfirmed" : "note-intake-reserved",
      );
      await run.close();
      if (stage === "before-marker") db.exec("DROP TRIGGER stop_marker");
      if (stage === "old-schema") db.exec("DROP TABLE note_intake_boundary");
      intercept = false;
      admitted = true;
      admission = () => admitted;
      run = await start();
      await run.service.tick();
      await run.service.tick();
      assert.equal(run.service.status().phase, "held");
      assert.equal(
        run.service.status().hold,
        shouldBeMarked ? "note-intake-unconfirmed" : "note-intake-reserved",
      );
      assert.equal(run.service.status().assignments[0]?.attempts, 1);
      assert.equal(run.service.status().assignments[0]?.modelGenerations, 0);
      assert.deepEqual(
        { transport, downstream, models, offers, publications },
        {
          transport: shouldBeMarked ? 1 : 0,
          downstream: 0,
          models: 0,
          offers: 1,
          publications: 1,
        },
      );
    } finally {
      await run.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
