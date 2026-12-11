import {
  createHash,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { z } from "zod";
import { canonical } from "../contracts/canonical-json.js";

export const completionDomain = "Bittrees Work Completion v1\n";
export const validationDomain = "Bittrees Work Validation v1\n";
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const name = z.string().min(1).max(128);
export const agentPrincipalSchema = z
  .string()
  .regex(
    /^agent:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  );
export const workBindingSchema = z.strictObject({
  workId: z.uuid(),
  workRevision: revision,
  workflowId: name,
  workflowRevision: revision,
  runId: z.uuid(),
  resultDigest: digest,
  evidenceDigest: digest,
});
const timing = {
  issuedAt: revision,
  expiresAt: revision,
  keyId: digest,
};
const routing = {
  version: z.literal(1),
  issuer: z.literal("https://workflow.bittrees.org"),
  audience: z.literal("https://crm.bittrees.org"),
};
export const workCompletionSchema = z.strictObject({
  ...routing,
  kind: z.literal("work-completion"),
  ...workBindingSchema.shape,
  completedAt: z.iso.datetime(),
  ...timing,
});
export const acceptanceCriterionSchema = z.strictObject({
  id: name,
  statement: z.string().min(1).max(2000),
  evidenceType: z.enum([
    "source-receipt",
    "citation",
    "exact-outcome",
    "human-decision",
  ]),
  required: z.boolean(),
});
export const acceptanceCriteriaSchema = z
  .array(acceptanceCriterionSchema)
  .min(1)
  .max(32)
  .refine(
    (items) => new Set(items.map((item) => item.id)).size === items.length,
  );
export const criterionResultSchema = z.strictObject({
  criterionId: name,
  met: z.boolean(),
  evidenceDigest: digest,
});
export const structuredReviewSchema = z.strictObject({
  criteriaResults: z.array(criterionResultSchema).min(1).max(32),
});
export const workValidationSchema = z.strictObject({
  ...routing,
  kind: z.literal("work-validation"),
  ...workBindingSchema.shape,
  validatorId: name,
  validatorRevision: revision,
  validatorKind: z.literal("agent-reviewer"),
  validatorPrincipal: agentPrincipalSchema,
  generatorPrincipal: agentPrincipalSchema,
  decision: z.enum(["accepted", "rejected"]),
  ...structuredReviewSchema.shape,
  approvalRef: z.null(),
  decidedAt: z.iso.datetime(),
  ...timing,
});
export const workEnvelopeSchema = z.strictObject({
  event: z.unknown(),
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
  keyId: digest,
});
export type WorkBinding = z.infer<typeof workBindingSchema>;
export type WorkValidation = z.infer<typeof workValidationSchema>;
export type WorkEnvelope = z.infer<typeof workEnvelopeSchema>;
export type AcceptanceCriteria = z.infer<typeof acceptanceCriteriaSchema>;
export type KeyLookup = (keyId: string) => KeyObject | undefined;

export class WorkReviewError extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}
export const workDigest = (value: unknown) =>
  createHash("sha256").update(canonical(value)).digest("hex");
export function workKeyId(key: KeyObject) {
  const pub = key.type === "private" ? createPublicKey(key) : key;
  if (pub.type !== "public" || pub.asymmetricKeyType !== "ed25519")
    throw new WorkReviewError("INVALID_KEY");
  return createHash("sha256")
    .update(pub.export({ type: "spki", format: "der" }))
    .digest("hex");
}
export function assertWorkFreshness(
  event: { issuedAt: number; expiresAt: number },
  now: number,
) {
  if (
    !Number.isSafeInteger(now) ||
    event.issuedAt > now ||
    now - event.issuedAt > 15 * 60_000 ||
    event.expiresAt <= now ||
    event.expiresAt <= event.issuedAt ||
    event.expiresAt - event.issuedAt > 5 * 60_000
  )
    throw new WorkReviewError("STALE");
}
function verifiedEvent(raw: unknown, lookup: KeyLookup, domain: string) {
  if (Buffer.byteLength(canonical(raw)) > 128 * 1024)
    throw new WorkReviewError("CAPACITY");
  const envelope = workEnvelopeSchema.parse(raw);
  const key = lookup(envelope.keyId);
  if (!key || key.type !== "public" || workKeyId(key) !== envelope.keyId)
    throw new WorkReviewError("UNKNOWN_KEY");
  if (
    !verify(
      null,
      Buffer.from(domain + canonical(envelope.event)),
      key,
      Buffer.from(envelope.signature, "base64"),
    )
  )
    throw new WorkReviewError("INVALID_SIGNATURE");
  return envelope;
}
export function verifyWorkCompletion(
  raw: unknown,
  expected: WorkBinding,
  lookup: KeyLookup,
  now: number,
) {
  const envelope = verifiedEvent(raw, lookup, completionDomain);
  const event = workCompletionSchema.parse(envelope.event);
  if (
    event.keyId !== envelope.keyId ||
    canonical(workBindingSchema.strip().parse(event)) !== canonical(expected)
  )
    throw new WorkReviewError("MISMATCH");
  assertWorkFreshness(event, now);
  const completed = Date.parse(event.completedAt);
  if (completed > event.issuedAt || event.issuedAt - completed > 15 * 60_000)
    throw new WorkReviewError("STALE");
  return event;
}
/** No environment/keychain lookup. Only explicitly injected disposable keys. */
export interface FixtureWorkSigner {
  purpose: "fixture-only";
  privateKey: KeyObject;
}
export function signFixtureWork(
  event: unknown,
  domain: typeof completionDomain | typeof validationDomain,
  signer: FixtureWorkSigner,
): WorkEnvelope {
  if (signer.purpose !== "fixture-only" || signer.privateKey.type !== "private")
    throw new WorkReviewError("INVALID_KEY");
  const keyId = workKeyId(signer.privateKey);
  const payload =
    domain === completionDomain
      ? workCompletionSchema.parse(event)
      : workValidationSchema.parse(event);
  if (payload.keyId !== keyId) throw new WorkReviewError("INVALID_KEY");
  return {
    event: payload,
    keyId,
    signature: sign(
      null,
      Buffer.from(domain + canonical(payload)),
      signer.privateKey,
    ).toString("base64"),
  };
}
/** Fixture receiver policy must be independently supplied, never learned from a request. */
export function verifyWorkValidation(
  raw: unknown,
  expected: WorkBinding & {
    generatorPrincipal: string;
    validatorPrincipal: string;
    validatorId: string;
    validatorRevision: number;
    acceptanceCriteria: AcceptanceCriteria;
  },
  lookup: KeyLookup,
  now: number,
) {
  const envelope = verifiedEvent(raw, lookup, validationDomain);
  const event = workValidationSchema.parse(envelope.event);
  if (
    event.keyId !== envelope.keyId ||
    canonical(workBindingSchema.strip().parse(event)) !==
      canonical(workBindingSchema.strip().parse(expected)) ||
    event.generatorPrincipal !== expected.generatorPrincipal ||
    event.validatorPrincipal !== expected.validatorPrincipal ||
    event.validatorId !== expected.validatorId ||
    event.validatorRevision !== expected.validatorRevision ||
    event.generatorPrincipal === event.validatorPrincipal
  )
    throw new WorkReviewError("MISMATCH");
  assertWorkFreshness(event, now);
  if (Date.parse(event.decidedAt) !== event.issuedAt)
    throw new WorkReviewError("STALE");
  const decision = reviewDecision(
    expected.acceptanceCriteria,
    event.criteriaResults,
    event.evidenceDigest,
  );
  if (decision !== event.decision)
    throw new WorkReviewError("INVALID_DECISION");
  return event;
}
export function reviewDecision(
  criteria: AcceptanceCriteria,
  results: WorkValidation["criteriaResults"],
  evidenceDigest: string,
) {
  const expected = acceptanceCriteriaSchema.parse(criteria);
  const actual = structuredReviewSchema.parse({
    criteriaResults: results,
  }).criteriaResults;
  const byId = new Map(actual.map((result) => [result.criterionId, result]));
  if (
    actual.length !== expected.length ||
    byId.size !== actual.length ||
    actual.some((result) => result.evidenceDigest !== evidenceDigest) ||
    expected.some((criterion) => !byId.has(criterion.id))
  )
    throw new WorkReviewError("INVALID_CRITERIA");
  // An agent cannot satisfy an authenticated human-decision criterion.
  if (
    expected.some(
      (criterion) =>
        criterion.evidenceType === "human-decision" &&
        byId.get(criterion.id)!.met,
    )
  )
    throw new WorkReviewError("SELF_APPROVAL");
  return expected.every(
    (criterion) => !criterion.required || byId.get(criterion.id)!.met,
  )
    ? "accepted"
    : "rejected";
}
