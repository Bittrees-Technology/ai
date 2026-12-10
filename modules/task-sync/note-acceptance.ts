import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { digest } from "./proof-contract.js";

const hex = z.string().regex(/^[0-9a-f]{64}$/);
export const noteAcceptanceScope = z.strictObject({
  journalId: z.uuid(),
  pinDigest: hex,
  principal: z.string().min(1).max(256),
  runtimeLeaseId: z.uuid(),
});
export const noteAcceptanceMetadata = z.strictObject({
  handoffId: z.uuid(),
  originalOperationId: z.uuid(),
  nativeEpoch: z.uuid(),
  pinDigest: hex,
  validUntil: z.int().positive(),
});
export type AcceptanceScope = z.infer<typeof noteAcceptanceScope>;
type Metadata = z.infer<typeof noteAcceptanceMetadata>;

type NoteTable =
  | "note_approval_reservations"
  | "note_intake_boundary"
  | "native_note_acceptance";
export function hasNoteTable(db: Database.Database, name: NoteTable) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
      .get(name),
  );
}

// Used only by explicit note-journal preparation or a selected disposable
// broker fixture after current approval. This is never part of ordinary startup.
export function createNoteReservationTables(db: Database.Database) {
  if (!db.inTransaction)
    throw Error("Note tables need an explicit transaction");
  db.exec(
    "CREATE TABLE note_approval_reservations(id TEXT PRIMARY KEY, review_digest TEXT NOT NULL, recovery_reserved INTEGER NOT NULL DEFAULT 0);" +
      "CREATE TABLE note_intake_boundary(id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('reserved','may-have-forwarded')))",
  );
}

// Explicit preparation before review. A lost database must never recreate an
// identity from the reviewed ID. This is not called by startup or readback.
export function initializeNoteAcceptance(db: Database.Database): string {
  return db
    .transaction(() => {
      db.exec(
        "CREATE TABLE native_note_journal(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL UNIQUE); CREATE TABLE native_note_acceptance(operation TEXT PRIMARY KEY,handoff TEXT NOT NULL UNIQUE,body TEXT NOT NULL)",
      );
      createNoteReservationTables(db);
      const id = randomUUID();
      db.prepare("INSERT INTO native_note_journal VALUES(1,?)").run(id);
      return id;
    })
    .immediate();
}
function verifyJournal(db: Database.Database, scope: AcceptanceScope) {
  const row = db
    .prepare("SELECT id FROM native_note_journal WHERE singleton=1")
    .get() as { id: string } | undefined;
  if (row?.id !== scope.journalId)
    throw Error("Native acceptance journal unavailable");
}
function receipt(
  scope: AcceptanceScope,
  metadata: Metadata,
  acceptedAt: number,
  reviewDigest: string,
) {
  const body = { version: 1, ...metadata, acceptedAt };
  return {
    ...body,
    receiptDigest: digest({
      domain: "bittrees.native.note-acceptance.v1",
      scope,
      reviewDigest,
      receipt: body,
    }),
  };
}
export function recordNoteAcceptance(
  db: Database.Database,
  scope: AcceptanceScope,
  metadata: Metadata,
  acceptedAt: number,
  reviewDigest: string,
) {
  if (
    !db.inTransaction ||
    metadata.pinDigest !== scope.pinDigest ||
    acceptedAt >= metadata.validUntil
  )
    throw Error("Invalid native reservation boundary");
  verifyJournal(db, scope);
  db.prepare("INSERT INTO native_note_acceptance VALUES(?,?,?)").run(
    metadata.originalOperationId,
    metadata.handoffId,
    JSON.stringify(receipt(scope, metadata, acceptedAt, reviewDigest)),
  );
}

// A prior durable receipt pins read-only effect recovery to the same authority.
export function checkNoteRecovery(
  db: Database.Database,
  scope: AcceptanceScope | undefined,
  id: string,
  reviewDigest: string,
) {
  const hasTable = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='native_note_acceptance'",
    )
    .get();
  const row =
    hasTable &&
    (db
      .prepare("SELECT body FROM native_note_acceptance WHERE operation=?")
      .get(id) as { body: string } | undefined);
  if (!scope && !row) return;
  if (!scope || !row) throw Error("Native acceptance scope changed");
  verifyJournal(db, scope);
  const { version, acceptedAt, receiptDigest, ...fields } = JSON.parse(
    (row as { body: string }).body,
  );
  const metadata = noteAcceptanceMetadata.parse(fields);
  if (
    version !== 1 ||
    metadata.originalOperationId !== id ||
    metadata.pinDigest !== scope.pinDigest ||
    receipt(scope, metadata, acceptedAt, reviewDigest).receiptDigest !==
      receiptDigest
  )
    throw Error("Native acceptance scope changed");
}

const actorPin = z.object({
  originalOperationId: z.uuid(),
  nativeEpoch: z.uuid(),
  runtimeLeaseId: z.uuid(),
  assignment: z.object({ assignmentId: z.uuid(), principal: z.string() }),
});
type Current = AcceptanceScope & {
  originalOperationId: string;
  nativeEpoch: string;
  reviewDigest: string;
  approvedAt: number;
  expiresAt: number;
};
// Private capability only. The caller supplies its authenticated current pin
// and an independently trusted, revocation-aware native admission callback.
export function nativeAcceptanceReader(
  path: string,
  current: () => Current | null,
  now = Date.now,
) {
  return (rawPin: unknown, rawMeta: unknown) => {
    let db: Database.Database | undefined;
    try {
      const meta = noteAcceptanceMetadata.parse(rawMeta),
        pin = actorPin.parse(rawPin);
      const local = structuredClone(current());
      if (
        !local ||
        digest(rawPin) !== meta.pinDigest ||
        local.pinDigest !== meta.pinDigest ||
        local.originalOperationId !== meta.originalOperationId ||
        pin.originalOperationId !== meta.originalOperationId ||
        pin.assignment.assignmentId !== meta.originalOperationId ||
        local.nativeEpoch !== meta.nativeEpoch ||
        pin.nativeEpoch !== meta.nativeEpoch ||
        local.runtimeLeaseId !== pin.runtimeLeaseId ||
        local.principal !== pin.assignment.principal ||
        local.approvedAt > now() ||
        meta.validUntil > local.expiresAt ||
        meta.validUntil <= now()
      )
        throw Error();
      const scope = noteAcceptanceScope.parse({
        journalId: local.journalId,
        pinDigest: local.pinDigest,
        principal: local.principal,
        runtimeLeaseId: local.runtimeLeaseId,
      });
      const journal = (db = new Database(path, {
        readonly: true,
        fileMustExist: true,
      }));
      const result = journal.transaction(() => {
        verifyJournal(journal, scope);
        const row = journal
          .prepare(
            "SELECT operation,body FROM native_note_acceptance WHERE operation=? OR handoff=?",
          )
          .all(meta.originalOperationId, meta.handoffId) as {
          operation: string;
          body: string;
        }[];
        const attempt = journal
          .prepare("SELECT attempts FROM assignment_service WHERE id=?")
          .get(meta.originalOperationId) as { attempts: number } | undefined;
        const reservation = journal
          .prepare(
            "SELECT review_digest FROM note_approval_reservations WHERE id=?",
          )
          .get(meta.originalOperationId) as
          { review_digest: string } | undefined;
        if (!row.length && !attempt && !reservation)
          return { state: "absent" } as const;
        if (
          row.length !== 1 ||
          row[0]!.operation !== meta.originalOperationId ||
          attempt?.attempts !== 1 ||
          reservation?.review_digest !== local.reviewDigest
        )
          throw Error();
        const saved = JSON.parse(row[0]!.body);
        if (
          !Number.isSafeInteger(saved.acceptedAt) ||
          saved.acceptedAt < local.approvedAt ||
          saved.acceptedAt >= meta.validUntil ||
          saved.acceptedAt > now()
        )
          throw Error();
        const expected = receipt(
          scope,
          meta,
          saved.acceptedAt,
          local.reviewDigest,
        );
        if (digest(saved) !== digest(expected)) throw Error();
        return { state: "accepted", receipt: expected } as const;
      })();
      if (digest(current()) !== digest(local) || now() >= meta.validUntil)
        throw Error();
      return result;
    } catch {
      return { state: "unknown" } as const;
    } finally {
      db?.close();
    }
  };
}
