import {
  noteAcceptanceScope,
  noteAcceptanceMetadata,
  recordNoteAcceptance,
  checkNoteRecovery,
  createNoteReservationTables,
  hasNoteTable,
} from "./note-acceptance.js";
import Database from "better-sqlite3";
import { z } from "zod";
import type { Vault } from "../storage/vault.js";
import { Ollama, ModelError, type PinnedModel } from "../models/ollama.js";
import type { ModelTurn } from "../models/local-turns.js";
import {
  type AssignmentBinding,
  AssignmentRunner,
} from "./assignment-runner.js";
import { nativeAssignmentRequest } from "./assignment-native.js";
import { digest } from "./proof-contract.js";
import { assignmentModel } from "./assignment-model.js";
import { assignmentValidationReceipt } from "./assignment-contract.js";
import {
  assignmentServiceReview,
  type AssignmentServiceClient,
} from "./assignment-service-native.js";

type Phase = "disabled" | "idle" | "running" | "paused" | "held";
type Hold =
  | "native-unavailable"
  | "model-changed"
  | "source-or-authority"
  | "note-intake-reserved"
  | "note-intake-unconfirmed"
  | "attempt-budget"
  | "inference-unconfirmed"
  | "invalid-model-result"
  | "validation-required"
  | "validation-rejected"
  | "completion-unconfirmed"
  | "crm-receipt-confirmed"
  | "source-finalization-unconfirmed"
  | "source-finalization-approval-unavailable";
export class AssignmentService {
  private db?: Database.Database;
  private runner?: AssignmentRunner;
  private work?: Promise<void>;
  private abort?: AbortController;
  private stopping = false;
  private currentAssignment?: string;
  private inferenceAdmission?: AssignmentBinding;
  private phase: Phase = "disabled";
  private hold: Hold | null = null;
  private failure: string | null = null;
  private review?: z.infer<typeof assignmentServiceReview>;
  constructor(
    private options: {
      path: string;
      runnerPath: string;
      vault: Vault;
      client?: AssignmentServiceClient;
      runtime: Ollama;
      profile: (id: string) => unknown;
      turn: ModelTurn;
      admission: () => boolean;
      now?: () => number;
    },
  ) {
    if (!options.client) return;
    this.db = new Database(options.path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS assignment_service(id TEXT PRIMARY KEY,attempts INTEGER NOT NULL,terminal INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS assignment_service_settings(id INTEGER PRIMARY KEY,paused INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS assignment_model_calls(id TEXT PRIMARY KEY)",
    );
    const client = options.client;
    this.runner = new AssignmentRunner(
      options.runnerPath,
      options.vault,
      {
        authorize: async (binding, signal) => {
          const review = this.review;
          if (!review) throw Error("Current native assignment review required");
          const response = await client.execute(
            { kind: "authorize", epoch: review.epoch, binding },
            signal,
          );
          if (!response.ok || (await response.json()).authorized !== true)
            throw Error("Assignment authority unavailable");
          if (binding.action === "infer")
            this.inferenceAdmission = structuredClone(binding);
        },
        request: async (url, init, binding) => {
          const review = this.review;
          if (!review) throw Error("Current native assignment review required");
          return nativeAssignmentRequest({
            execute: (raw, signal) =>
              client.execute(
                { ...(raw as object), epoch: review.epoch },
                signal ?? new AbortController().signal,
              ),
          })(url, init, binding);
        },
        completeTask: () => this.review?.completeTask === true,
        modelTurn: options.turn,
        validator: () => this.review?.validator ?? null,
        validate: async (input, signal) => {
          const review = this.review;
          if (!review?.validator)
            throw Error("Independent assignment validator required");
          const response = await client.execute(
            { kind: "validate", epoch: review.epoch, input },
            signal,
          );
          if (!response.ok)
            throw Error("Independent assignment validation held");
          return z
            .strictObject({ validation: assignmentValidationReceipt })
            .parse(await response.json()).validation;
        },
        generate: async (input, signal) => {
          const review = this.review;
          if (!review || !options.admission())
            throw Error("Local inference is paused");
          const at = (options.now ?? Date.now)();
          if (at < review.approvedAt || at >= review.expiresAt)
            throw Error("Native assignment review expired before inference");
          const admittedSignal = AbortSignal.any([
            signal,
            AbortSignal.timeout(Math.max(1, review.expiresAt - at)),
          ]);
          const model = await options.runtime.pin(
            options.profile(review.profileId),
            admittedSignal,
          );
          if (
            this.modelDigest(model) !==
            review.modelDigest.replace(/^sha256:/, "")
          )
            throw new ModelError("MODEL_CHANGED");
          admittedSignal.throwIfAborted();
          if ((options.now ?? Date.now)() >= review.expiresAt)
            throw Error(
              "Native assignment review expired during model pinning",
            );
          const inference = this.inferenceAdmission;
          if (
            !inference ||
            inference.assignment.assignmentId !== this.currentAssignment ||
            inference.inputDigest !== digest(input.instruction)
          )
            throw Error("Exact native inference admission required");
          const approval = await client.execute(
            { kind: "model-admit", epoch: review.epoch, binding: inference },
            admittedSignal,
          );
          if (!approval.ok) throw Error("Native model start was not admitted");
          const permit = z
            .strictObject({
              authorized: z.literal(true),
              checkedAt: z.int(),
              expiresAt: z.int(),
            })
            .parse(await approval.json());
          const startAt = (options.now ?? Date.now)();
          admittedSignal.throwIfAborted();
          if (
            permit.checkedAt > startAt + 1000 ||
            permit.expiresAt <= startAt ||
            permit.expiresAt > review.expiresAt ||
            permit.expiresAt - permit.checkedAt > 1000
          )
            throw Error("Native model admission expired before start");
          const id = this.currentAssignment;
          if (
            !id ||
            this.db!.prepare(
              "INSERT INTO assignment_model_calls VALUES(?) ON CONFLICT DO NOTHING",
            ).run(id).changes !== 1
          )
            throw Error("Assignment inference already started or unconfirmed");
          return assignmentModel(options.runtime, model)(input, admittedSignal);
        },
      },
      options.now,
    );
    this.phase = this.paused() ? "paused" : "idle";
  }
  private modelDigest(model: PinnedModel) {
    return model.digest.replace(/^sha256:/, "");
  }
  private paused() {
    return Boolean(
      (
        this.db
          ?.prepare("SELECT paused FROM assignment_service_settings WHERE id=1")
          .get() as { paused: number } | undefined
      )?.paused,
    );
  }
  status() {
    const assignments =
      this.review?.assignments.map((assignment) => ({
        ...this.runner?.status(assignment.assignmentId, assignment),
        assignmentId: assignment.assignmentId,
        taskId: assignment.taskId,
        taskRevision: assignment.taskRevision,
        workflowId: assignment.workflowId,
        workflowRevision: assignment.workflowRevision,
        modelGenerations: this.db
          ?.prepare("SELECT id FROM assignment_model_calls WHERE id=?")
          .get(assignment.assignmentId)
          ? 1
          : 0,
        attempts:
          (
            this.db
              ?.prepare("SELECT attempts FROM assignment_service WHERE id=?")
              .get(assignment.assignmentId) as { attempts: number } | undefined
          )?.attempts ?? 0,
      })) ?? [];
    return {
      phase: this.phase,
      hold: this.hold,
      failure: this.failure,
      expiresAt: this.review?.expiresAt ?? null,
      assignments,
    };
  }
  async pause() {
    this.db
      ?.prepare(
        "INSERT INTO assignment_service_settings VALUES(1,1) ON CONFLICT(id) DO UPDATE SET paused=1",
      )
      .run();
    this.abort?.abort();
    await this.work;
    this.phase = this.options.client ? "paused" : "disabled";
    return this.status();
  }
  resume() {
    if (this.stopping) throw Error("Assignment service closed");
    this.db
      ?.prepare(
        "INSERT INTO assignment_service_settings VALUES(1,0) ON CONFLICT(id) DO UPDATE SET paused=0",
      )
      .run();
    this.phase = this.options.client ? "idle" : "disabled";
    this.hold = null;
    return this.status();
  }
  tick(): Promise<void> {
    if (this.work) return this.work;
    if (this.stopping || !this.options.client || !this.runner || this.paused())
      return Promise.resolve();
    this.work = this.run().finally(() => {
      this.work = undefined;
      this.abort = undefined;
      this.currentAssignment = undefined;
    });
    return this.work;
  }
  private async run() {
    const client = this.options.client!,
      runner = this.runner!,
      db = this.db!;
    this.abort = new AbortController();
    const signal = AbortSignal.any([
      this.abort.signal,
      AbortSignal.timeout(120000),
    ]);
    this.phase = "running";
    this.hold = null;
    this.failure = null;
    let intakeHold: Hold | undefined;
    try {
      if (!this.options.admission()) {
        this.phase = "paused";
        return;
      }
      const response = await client.execute({ kind: "review" }, signal);
      if (!response.ok) throw Error("Native assignment review unavailable");
      const { review, noteApprovalRequired, acceptance } = z
        .strictObject({
          review: assignmentServiceReview,
          acceptance: noteAcceptanceScope.optional(),
          noteApprovalRequired: z.literal(true).optional(),
        })
        .parse(await response.json());
      const at = (this.options.now ?? Date.now)();
      if (
        review.approvedAt > at ||
        review.expiresAt <= at ||
        review.expiresAt - review.approvedAt > 900000
      )
        throw Error("Native assignment review expired");
      if (
        acceptance &&
        (!noteApprovalRequired ||
          review.assignments[0]?.principal !== acceptance.principal)
      )
        throw Error("Acceptance scope mismatch");
      this.review = review;
      if (!review.validator) {
        this.phase = "held";
        this.hold = "validation-required";
        return;
      }
      for (const assignment of review.assignments) {
        const id = assignment.assignmentId;
        const stored = runner.status(id, assignment);
        if (stored?.phase === "scope-mismatch") {
          this.phase = "held";
          this.hold = "source-or-authority";
          continue;
        }
        if (stored?.phase === "completed") continue;
        if (stored?.phase === "completed-unvalidated") {
          this.phase = "held";
          this.hold = "validation-required";
          continue;
        }
        const row = db
          .prepare(
            "SELECT attempts,terminal FROM assignment_service WHERE id=?",
          )
          .get(id) as { attempts: number; terminal: number } | undefined;
        if (row?.terminal) {
          this.phase = "held";
          this.hold =
            stored?.phase === "inference-unconfirmed"
              ? "inference-unconfirmed"
              : "source-or-authority";
          continue;
        }
        const hasReservations = hasNoteTable(db, "note_approval_reservations");
        const hasBoundary = hasNoteTable(db, "note_intake_boundary");
        const previous = hasReservations
          ? (db
              .prepare(
                "SELECT review_digest FROM note_approval_reservations WHERE id=?",
              )
              .get(id) as { review_digest: string } | undefined)
          : undefined;
        // A partial/older journal must not be rebuilt from a new review,
        // nor can its historical receipt become authority for generic work.
        if (
          (!hasReservations && hasBoundary) ||
          (!previous &&
            hasNoteTable(db, "native_note_acceptance") &&
            db
              .prepare("SELECT 1 FROM native_note_acceptance WHERE operation=?")
              .get(id))
        )
          throw Error("Incomplete native note journal");
        let intakeValidUntil: number | undefined;
        if (noteApprovalRequired || previous) {
          const pin = digest(review);
          if (
            !noteApprovalRequired ||
            review.assignments.length !== 1 ||
            review.completeTask !== false ||
            !review.validator
          )
            throw Error("Exact note-only admission required");
          if (previous) {
            const recoverable = [
              "completion-reconciliation",
              "crm-result-reconciliation",
              "crm-result-confirmed",
              "central-completed",
            ].includes(stored?.phase ?? "");
            // Old reservations have no boundary evidence and must not be
            // interpreted as proof that no request could have been sent.
            if (
              !stored &&
              previous.review_digest === pin &&
              row?.attempts === 1
            ) {
              checkNoteRecovery(db, acceptance, id, pin);
              const boundary = hasBoundary
                ? (db
                    .prepare(
                      "SELECT state FROM note_intake_boundary WHERE id=?",
                    )
                    .get(id) as { state: string } | undefined)
                : undefined;
              this.phase = "held";
              this.hold =
                boundary?.state === "reserved"
                  ? "note-intake-reserved"
                  : "note-intake-unconfirmed";
              return;
            }
            // Only the runner's original-operation GET completion reconciliation
            // can follow a consumed handoff. Never re-enter inference or write.
            if (
              previous.review_digest !== pin ||
              !recoverable ||
              row?.attempts !== 1
            )
              throw Error("Consumed note approval");
            checkNoteRecovery(db, acceptance, id, pin);
            const recovery = db
              .prepare(
                "UPDATE note_approval_reservations SET recovery_reserved=1 WHERE id=? AND review_digest=? AND recovery_reserved=0",
              )
              .run(id, pin);
            if (recovery.changes !== 1)
              throw Error("Note receipt recovery already reserved");
          } else {
            if (row || stored)
              throw Error("Original note operation already exists");
            if (
              acceptance &&
              (!hasReservations ||
                !hasBoundary ||
                !hasNoteTable(db, "native_note_acceptance"))
            )
              throw Error("Note journal requires explicit preparation");
            const response = await client.execute(
              { kind: "note-approval", epoch: review.epoch, assignmentId: id },
              signal,
            );
            if (!response.ok) throw Error("Note approval unavailable");
            const proof = z
              .strictObject({
                assignmentId: z.uuid(),
                reviewDigest: z.string(),
                acceptance: noteAcceptanceMetadata.optional(),
                validUntil: z.int(),
              })
              .parse(await response.json());
            db.transaction(() => {
              signal.throwIfAborted();
              const admitted = this.options.admission();
              const t = (this.options.now ?? Date.now)();
              if (
                this.stopping ||
                this.paused() ||
                !admitted ||
                proof.assignmentId !== id ||
                proof.reviewDigest !== pin ||
                t < review.approvedAt ||
                proof.validUntil <= t ||
                proof.validUntil > review.expiresAt
              )
                throw Error("Stale note approval");
              const meta = proof.acceptance;
              if (
                !!acceptance !== !!meta ||
                (meta &&
                  (meta.originalOperationId !== id ||
                    meta.nativeEpoch !== review.epoch ||
                    meta.validUntil !== proof.validUntil))
              )
                throw Error("Native receipt scope mismatch");
              const preparedReservations = hasNoteTable(
                db,
                "note_approval_reservations",
              );
              const preparedBoundary = hasNoteTable(db, "note_intake_boundary");
              if (!preparedReservations || !preparedBoundary) {
                // Historical journals are never migrated implicitly. The
                // no-acceptance path is only for isolated broker fixtures;
                // the native launcher requires its explicit custody pin.
                if (
                  acceptance ||
                  preparedReservations ||
                  preparedBoundary ||
                  hasNoteTable(db, "native_note_acceptance")
                )
                  throw Error("Note journal requires explicit preparation");
                createNoteReservationTables(db);
              }
              if (acceptance && meta)
                recordNoteAcceptance(db, acceptance, meta, t, pin);
              db.prepare(
                "INSERT INTO note_approval_reservations(id,review_digest) VALUES(?,?)",
              ).run(id, pin);
              db.prepare("INSERT INTO assignment_service VALUES(?,1,0)").run(
                id,
              );
              db.prepare(
                "INSERT INTO note_intake_boundary VALUES(?, 'reserved')",
              ).run(id);
            }).immediate();
            intakeValidUntil = proof.validUntil;
          }
        } else {
          if ((row?.attempts ?? 0) >= 3) {
            this.phase = "held";
            this.hold = "attempt-budget";
            continue;
          }
          db.prepare(
            "INSERT INTO assignment_service VALUES(?,1,0) ON CONFLICT(id) DO UPDATE SET attempts=attempts+1",
          ).run(id);
        }
        if (!stored?.runId) {
          if (previous)
            throw Error("Receipt-only recovery requires original run");
          if (intakeValidUntil !== undefined) {
            intakeHold = "note-intake-reserved";
            db.transaction(() => {
              signal.throwIfAborted();
              if (
                this.stopping ||
                this.paused() ||
                !this.options.admission() ||
                (this.options.now ?? Date.now)() >= intakeValidUntil
              )
                throw Error("Original note intake approval no longer current");
              // Commit before sending anything to the native broker. Even a
              // crash before transport starts is now treated as uncertain.
              const marked = db
                .prepare(
                  "UPDATE note_intake_boundary SET state='may-have-forwarded' WHERE id=? AND state='reserved'",
                )
                .run(id);
              if (marked.changes !== 1)
                throw Error("Note intake boundary unavailable");
            }).immediate();
            intakeHold = "note-intake-unconfirmed";
          }
          const intake = await client.execute(
            {
              kind: "assignment",
              epoch: review.epoch,
              input: { kind: "intake", assignmentId: id },
            },
            signal,
          );
          if (!intake.ok) throw Error("Assignment intake unavailable");
          z.object({ runId: z.uuid(), replayed: z.boolean().optional() }).parse(
            await intake.json(),
          );
          intakeHold = undefined;
        }
        this.currentAssignment = id;
        const result = await runner.run(assignment, signal, !!previous);
        if (result.state === "held") {
          db.prepare("UPDATE assignment_service SET terminal=1 WHERE id=?").run(
            id,
          );
          this.phase = "held";
          this.hold =
            result.reason === "validation-required" ||
            result.reason === "legacy-completion-unvalidated"
              ? "validation-required"
              : result.reason === "crm-receipt-confirmed" ||
                  result.reason === "completion-unconfirmed" ||
                  result.reason === "source-finalization-unconfirmed" ||
                  result.reason === "source-finalization-approval-unavailable"
                ? result.reason
                : result.reason === "inference-uncertain"
                  ? "inference-unconfirmed"
                  : "source-or-authority";
        } else this.phase = "idle";
        return;
      }
      if (this.phase === "running") this.phase = "idle";
    } catch (error) {
      this.failure =
        error instanceof ModelError
          ? error.code
          : error instanceof Error &&
              [
                "TimeoutError",
                "AbortError",
                "TypeError",
                "SyntaxError",
              ].includes(error.name)
            ? error.name
            : "ACTION_FAILED";
      this.phase = this.paused() ? "paused" : "held";
      this.hold =
        this.currentAssignment &&
        this.runner?.status(this.currentAssignment)?.block?.reason ===
          "validation-rejected"
          ? "validation-rejected"
          : (intakeHold ??
            (error instanceof ModelError && error.code === "MODEL_CHANGED"
              ? "model-changed"
              : error instanceof ModelError && error.code === "INVALID_OUTPUT"
                ? "invalid-model-result"
                : "source-or-authority"));
    }
  }
  async close() {
    this.stopping = true;
    this.abort?.abort();
    await this.work;
    this.runner?.close();
    this.db?.close();
  }
}
