import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { digest } from "../modules/task-sync/proof-contract.js";
import {
  initializeNoteAcceptance,
  nativeAcceptanceReader,
  recordNoteAcceptance,
  checkNoteRecovery,
} from "../modules/task-sync/note-acceptance.js";

test("native acceptance is atomic with the attempt, scoped, and recoverable by original ID", () => {
  const dir = mkdtempSync(join(tmpdir(), "note-accept-")),
    path = join(dir, "test.db");
  let db = new Database(path);
  try {
    const id = randomUUID(),
      epoch = randomUUID(),
      lease = randomUUID(),
      principal = "agent:" + randomUUID();
    const pin = {
      assignment: { assignmentId: id, principal },
      originalOperationId: id,
      nativeEpoch: epoch,
      runtimeLeaseId: lease,
    };
    const scope = {
      journalId: initializeNoteAcceptance(db),
      pinDigest: digest(pin),
      principal,
      runtimeLeaseId: lease,
    };
    assert.throws(() => initializeNoteAcceptance(db));
    db.exec(
      "CREATE TABLE assignment_service(id TEXT PRIMARY KEY,attempts INTEGER)",
    );
    const metadata = {
      handoffId: randomUUID(),
      originalOperationId: id,
      nativeEpoch: epoch,
      pinDigest: scope.pinDigest,
      validUntil: 110,
    };
    const reviewDigest = digest("fixture review");
    let revoked = false,
      at = 100;
    const current = () =>
      revoked
        ? null
        : {
            ...scope,
            originalOperationId: id,
            nativeEpoch: epoch,
            reviewDigest,
            approvedAt: 90,
            expiresAt: 140,
          };
    const read = nativeAcceptanceReader(path, current, () => at);
    assert.deepEqual(read(pin, metadata), { state: "absent" });
    assert.deepEqual(
      nativeAcceptanceReader(
        join(dir, "missing"),
        current,
        () => at,
      )(pin, metadata),
      { state: "unknown" },
    );
    const write = db.transaction((abort: boolean) => {
      recordNoteAcceptance(db, scope, metadata, at, reviewDigest);
      db.prepare(
        "INSERT INTO note_approval_reservations(id,review_digest) VALUES(?,?)",
      ).run(id, reviewDigest);
      if (abort) throw Error("fault before attempt");
      db.prepare("INSERT INTO assignment_service VALUES(?,1)").run(id);
    });
    assert.throws(() => write.immediate(true), /fault/);
    assert.deepEqual(read(pin, metadata), { state: "absent" });
    write.immediate(false);
    const accepted = read(pin, metadata);
    assert.equal(accepted.state, "accepted");
    if (accepted.state !== "accepted") throw Error();
    assert.deepEqual(
      Object.keys(accepted.receipt).sort(),
      [
        "version",
        "handoffId",
        "originalOperationId",
        "nativeEpoch",
        "pinDigest",
        "validUntil",
        "acceptedAt",
        "receiptDigest",
      ].sort(),
    );
    assert.throws(() => write.immediate(false));
    db.close();
    db = new Database(path, { fileMustExist: true });
    assert.deepEqual(read(pin, metadata), accepted);
    for (const override of [
      { nativeEpoch: randomUUID() },
      { validUntil: 109 },
      { handoffId: randomUUID() },
      { originalOperationId: randomUUID() },
      { pinDigest: digest("wrong") },
    ])
      assert.deepEqual(read(pin, { ...metadata, ...override }), {
        state: "unknown",
      });
    assert.deepEqual(read({ ...pin, runtimeLeaseId: randomUUID() }, metadata), {
      state: "unknown",
    });
    assert.deepEqual(
      read(
        {
          ...pin,
          assignment: { ...pin.assignment, principal: "agent:" + randomUUID() },
        },
        metadata,
      ),
      { state: "unknown" },
    );
    assert.throws(() => checkNoteRecovery(db, undefined, id, reviewDigest));
    checkNoteRecovery(db, scope, id, reviewDigest);
    revoked = true;
    assert.deepEqual(read(pin, metadata), { state: "unknown" });
    revoked = false;
    at = 110;
    assert.deepEqual(read(pin, metadata), { state: "unknown" });
    at = 101;
    db.prepare("UPDATE native_note_acceptance SET body='{}'").run();
    assert.deepEqual(read(pin, metadata), { state: "unknown" });
    db.prepare("DELETE FROM native_note_acceptance").run();
    assert.deepEqual(read(pin, metadata), { state: "unknown" });
    db.prepare("UPDATE native_note_journal SET id=?").run(randomUUID());
    assert.deepEqual(read(pin, metadata), { state: "unknown" });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
