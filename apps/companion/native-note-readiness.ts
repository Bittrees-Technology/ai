import { verify, KeyObject } from "node:crypto";
import { z } from "zod";
import { canonical } from "../../modules/contracts/canonical-json.js";
import { assignmentSchema } from "../../modules/task-sync/assignment-contract.js";
import { digest } from "../../modules/task-sync/proof-contract.js";
import { runtimeEnrollmentSchema } from "../../modules/task-sync/runtime-contract.js";

// Private, in-process diagnostic only. The caller pins the reviewed target and
// verifier keys independently of the already collected, redacted observations.
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.int().positive();
const targetSchema = runtimeEnrollmentSchema
  .pick({
    principal: true,
    deviceId: true,
    authorityId: true,
    sourceWorkspace: true,
  })
  .extend({
    credentialId: hash,
    connectionId: z.uuid(),
    runtimeLeaseId: z.uuid(),
    nativeEpoch: z.uuid(),
    originalOperationId: z.uuid(),
    reviewedConfigurationSha256: hash,
    approvedAt: instant,
    expiresAt: instant,
    assignment: assignmentSchema,
    completeTask: z.literal(false),
    requireCommittedNoteApproval: z.literal(true),
  });
type Target = z.infer<typeof targetSchema>;
const sources = ["central", "roles", "workflows", "crm"] as const;
type Source = (typeof sources)[number];
type Pins = Partial<Record<Source, KeyObject>>;
const states = [
  "current",
  "revoked",
  "expired",
  "paused",
  "unknown",
  "unavailable",
] as const;
const state = z.enum(states);
const observation = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("central"), enrollment: state }),
  z.strictObject({
    source: z.literal("roles"),
    lease: state,
    leaseExpiresAt: instant,
    permission: state,
  }),
  z.strictObject({
    source: z.literal("workflows"),
    assignment: state.or(z.literal("no-assignment")),
  }),
  z.strictObject({ source: z.literal("crm"), noteConsent: state }),
]);
const envelope = z.strictObject({
  body: z.strictObject({
    targetDigest: hash,
    checkedAt: instant,
    validUntil: instant,
    observation,
  }),
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
});
export type NativeNoteObservation = z.infer<typeof envelope>["body"];
export function noteObservationMessage(body: NativeNoteObservation) {
  return "Bittrees native note readiness v1\n" + canonical(body);
}
const snapshot = z.strictObject({
  central: envelope.optional(),
  roles: envelope.optional(),
  workflows: envelope.optional(),
  crm: envelope.optional(),
});
type State = (typeof states)[number] | "mismatch" | "stale";
type Report = {
  review: State;
  enrollment: State;
  lease: State;
  permission: State;
  assignment: State | "no-assignment";
  noteConsent: State;
  mayDispatch: false;
};
function empty(reason: State, review: State = "unknown"): Report {
  return {
    review,
    enrollment: reason,
    lease: reason,
    permission: reason,
    assignment: reason,
    noteConsent: reason,
    mayDispatch: false,
  };
}

// Accept a single passive delivery, never a client, provider, URL or lazy
// request callback. There is no path to ensureReady, offer, inspect or poll.
export async function readNativeNoteReadiness(
  target: Target,
  pins: Pins,
  delivery?: Promise<string>,
): Promise<Report> {
  if (!delivery) return empty("unavailable");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const started = Date.now(),
      began = performance.now();
    // Do not invoke a lazy thenable which could issue a request when awaited.
    const received = Promise.prototype.then.call(
      delivery,
      (s: unknown) => (typeof s === "string" ? s : null),
      () => undefined,
    );
    const keys = { ...pins };
    const scope = targetSchema.parse(target);
    if (
      scope.assignment.principal !== scope.principal ||
      scope.approvedAt > started ||
      scope.expiresAt <= scope.approvedAt ||
      scope.expiresAt - scope.approvedAt > 900_000
    )
      return empty("unknown", "mismatch");
    if (scope.expiresAt <= started) return empty("unknown", "expired");
    const raw = await Promise.race([
      received,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 1000);
      }),
    ]);
    if (raw === undefined) return empty("unavailable");
    if (typeof raw !== "string" || raw.length > 8192) return empty("unknown");
    const batch = snapshot.parse(JSON.parse(raw));
    const expected = digest(scope);
    const trusted = new Set<Source>();
    for (const source of sources) {
      const row = batch[source],
        key = keys[source];
      if (
        row &&
        key instanceof KeyObject &&
        key.type === "public" &&
        key.asymmetricKeyType === "ed25519" &&
        verify(
          null,
          Buffer.from(noteObservationMessage(row.body)),
          key,
          Buffer.from(row.signature, "base64"),
        )
      )
        trusted.add(source);
    }
    const now = Date.now();
    if (
      now < started ||
      now - started >= 1000 ||
      performance.now() - began >= 1000
    )
      return empty("stale");
    if (now >= scope.expiresAt) return empty("unknown", "expired");
    const report = empty("unavailable", "current");
    for (const source of sources) {
      const row = batch[source];
      if (!row) continue;
      const { targetDigest, checkedAt, validUntil, observation: o } = row.body;
      let hold: State | undefined;
      if (!trusted.has(source)) hold = "unknown";
      else if (targetDigest !== expected || o.source !== source)
        hold = "mismatch";
      else if (
        checkedAt < scope.approvedAt ||
        checkedAt > now ||
        now - checkedAt >= 30_000 ||
        validUntil <= checkedAt ||
        validUntil <= now
      )
        hold = "stale";
      switch (source) {
        case "central":
          report.enrollment =
            hold ?? (o.source === "central" ? o.enrollment : "unknown");
          break;
        case "roles":
          report.lease =
            hold ??
            (o.source === "roles"
              ? o.lease === "current" && now >= o.leaseExpiresAt
                ? "expired"
                : o.lease
              : "unknown");
          report.permission =
            hold ?? (o.source === "roles" ? o.permission : "unknown");
          break;
        case "workflows":
          report.assignment =
            hold ?? (o.source === "workflows" ? o.assignment : "unknown");
          break;
        case "crm":
          report.noteConsent =
            hold ?? (o.source === "crm" ? o.noteConsent : "unknown");
      }
    }
    return report;
  } catch {
    return empty("unknown");
  } finally {
    clearTimeout(timer);
  }
}
