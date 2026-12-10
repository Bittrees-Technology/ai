import { type AcceptanceScope } from "./note-acceptance.js";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { ProtectedLoopbackBroker } from "./enrollment-broker.js";
import { ProtectedLoopbackClient } from "./enrollment-client.js";
import {
  assignmentSchema,
  type AssignmentBinding,
} from "./assignment-runner.js";
import { assignmentGatewayOperation } from "./assignment-native.js";
import { digest } from "./proof-contract.js";
import {
  assignmentValidatorSchema,
  assignmentValidationInput,
  checkAssignmentValidation,
} from "./assignment-contract.js";

export const assignmentServiceReview = z
  .strictObject({
    version: z.literal(1),
    epoch: z.uuid(),
    approvedAt: z.int(),
    expiresAt: z.int(),
    profileId: z.string().min(1).max(128),
    modelDigest: z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/),
    validator: assignmentValidatorSchema.optional(),
    completeTask: z.boolean().optional(),
    assignments: z.array(assignmentSchema).min(1).max(60),
  })
  .refine(
    (value) =>
      new Set(value.assignments.map((a) => a.assignmentId)).size ===
      value.assignments.length,
    "Duplicate assignment in native review",
  );
const binding = z.strictObject({
  assignment: assignmentSchema,
  claim: z
    .strictObject({
      assignmentDigest: z.string().regex(/^[a-f0-9]{64}$/),
      runId: z.uuid(),
      leaseId: z.uuid(),
      expiresAt: z.int().positive(),
    })
    .optional(),
  action: z.enum([
    "claim",
    "read",
    "infer",
    "validate",
    "write",
    "read-receipt",
    "complete",
    "read-completion",
    "finalize",
    "read-finalization",
  ]),
  request: z
    .strictObject({
      url: z.string().max(1024),
      method: z.enum(["GET", "POST", "PUT"]),
      bodyDigest: z.string().regex(/^[a-f0-9]{64}$/),
      operationId: z.uuid().nullable(),
    })
    .optional(),
  crmOperationId: z.uuid().optional(),
  inputDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export const assignmentServiceOperation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("review") }),
  z.strictObject({
    kind: z.literal("note-approval"),
    epoch: z.uuid(),
    assignmentId: z.uuid(),
  }),
  z.strictObject({ kind: z.literal("authorize"), epoch: z.uuid(), binding }),
  z.strictObject({
    kind: z.literal("model-admit"),
    epoch: z.uuid(),
    binding: binding.extend({
      action: z.literal("infer"),
      crmOperationId: z.uuid(),
      inputDigest: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  }),
  z.strictObject({
    kind: z.literal("validate"),
    epoch: z.uuid(),
    input: assignmentValidationInput,
  }),
  z.strictObject({
    kind: z.literal("assignment"),
    epoch: z.uuid(),
    input: assignmentGatewayOperation,
  }),
]);
export type AssignmentServiceClient = {
  execute(raw: unknown, signal: AbortSignal): Promise<Response>;
};
const response = z.strictObject({
  status: z.int().min(200).max(599),
  body: z.record(z.string(), z.unknown()),
});
const protocol = {
  path: "/crm-assignments",
  parse: (raw: unknown) => assignmentServiceOperation.parse(raw),
  maxRequest: 24000,
  maxResponse: 256000,
  deadline: 22000,
};

/** Construct only from current native owner/source/cost admission. No identity,
 * credential, authority or route is discovered from caller/model configuration. */
// These callbacks are bound to an authenticated private actor by the host.
export type NoteApprovalProvider = {
  offer(id: string, signal: AbortSignal): Promise<unknown>;
  publish(id: string, ticket: string, signal: AbortSignal): Promise<unknown>;
  inspect(id: string, signal: AbortSignal): Promise<unknown>;
};
export type AssignmentBrokerOptions = {
  noteApproval?: {
    provider?: NoteApprovalProvider;
    acceptance?: AcceptanceScope;
  };
  current: () => unknown | null;
  authorize: (
    review: z.infer<typeof assignmentServiceReview>,
    binding: AssignmentBinding,
    signal: AbortSignal,
    phase?: "validation" | "effect" | "inference",
  ) => Promise<void | number>;
  validate?: (
    review: z.infer<typeof assignmentServiceReview>,
    input: z.infer<typeof assignmentValidationInput>,
    signal: AbortSignal,
  ) => Promise<unknown>;
  forward: (
    input: z.infer<typeof assignmentGatewayOperation>,
    signal: AbortSignal,
  ) => Promise<Response>;
  now?: () => number;
};
export function assignmentSession(options: AssignmentBrokerOptions) {
  const now = options.now ?? Date.now;
  let publishedPin: string | undefined;
  let claimDeadline = 0;
  const validations = new Map<
    string,
    {
      scope: string;
      input: z.infer<typeof assignmentValidationInput>;
      receipt: ReturnType<typeof checkAssignmentValidation>;
    }
  >();
  return {
    async execute(
      operation: z.infer<typeof assignmentServiceOperation>,
      signal: AbortSignal,
    ) {
      const current = () => {
        signal.throwIfAborted();
        const review = assignmentServiceReview.parse(options.current());
        const at = now();
        if (
          review.approvedAt > at ||
          review.expiresAt <= at ||
          review.expiresAt - review.approvedAt > 900000
        )
          throw Error("Native assignment review expired");
        return review;
      };
      const review = current(),
        pin = digest(review);
      const recheck = () => {
        if (digest(current()) !== pin)
          throw Error("Native assignment review changed");
      };
      if (operation.kind === "review")
        return {
          status: 200,
          body: options.noteApproval
            ? {
                review,
                noteApprovalRequired: true,
                ...(options.noteApproval.acceptance
                  ? { acceptance: options.noteApproval.acceptance }
                  : {}),
              }
            : { review },
        };
      if (operation.kind === "note-approval") {
        const id = operation.assignmentId,
          provider = options.noteApproval?.provider;
        const held: { status: number; body: Record<string, unknown> } = {
          status: 409,
          body: { error: "Committed note approval unavailable" },
        };
        if (
          !provider ||
          operation.epoch !== review.epoch ||
          review.completeTask !== false ||
          review.assignments.length !== 1 ||
          review.assignments[0]?.assignmentId !== id
        )
          return held;
        const offer = z
          .strictObject({
            state: z.literal("pending"),
            handoff: z.strictObject({
              assignmentId: z.uuid(),
              ticket: z.uuid(),
              expiresAt: z.int(),
            }),
          })
          .safeParse(await provider.offer(id, signal));
        recheck();
        if (
          !offer.success ||
          offer.data.handoff.assignmentId !== id ||
          offer.data.handoff.expiresAt <= now() ||
          offer.data.handoff.expiresAt > review.expiresAt
        )
          return held;
        const published = z
          .strictObject({
            state: z.literal("ready"),
            validUntil: z.int(),
            review: assignmentServiceReview,
          })
          .safeParse(
            await provider.publish(id, offer.data.handoff.ticket, signal),
          );
        recheck();
        if (
          !published.success ||
          digest(published.data.review) !== pin ||
          published.data.validUntil > offer.data.handoff.expiresAt ||
          published.data.validUntil <= now()
        )
          return held;
        const live = z
          .strictObject({ state: z.literal("eligible"), validUntil: z.int() })
          .safeParse(await provider.inspect(id, signal));
        recheck();
        if (!live.success) return held;
        const validUntil = Math.min(
          live.data.validUntil,
          published.data.validUntil,
        );
        const scope = options.noteApproval?.acceptance;
        if (
          validUntil <= now() ||
          (scope &&
            (scope.principal !== review.assignments[0]?.principal ||
              validUntil !== offer.data.handoff.expiresAt))
        )
          return held;
        const acceptance = scope
          ? {
              handoffId: offer.data.handoff.ticket,
              originalOperationId: id,
              nativeEpoch: review.epoch,
              pinDigest: scope.pinDigest,
              validUntil,
            }
          : undefined;
        publishedPin = pin;
        claimDeadline = validUntil;
        return {
          status: 200,
          body: {
            assignmentId: id,
            reviewDigest: pin,
            validUntil,
            ...(acceptance ? { acceptance } : {}),
          },
        };
      }
      if (options.noteApproval) {
        const receiptRead =
          operation.kind === "assignment"
            ? ["receipt", "completion"].includes(operation.input.kind)
            : operation.kind === "authorize" &&
              ["read-receipt", "read-completion"].includes(
                operation.binding.action,
              );
        if (
          !receiptRead &&
          (publishedPin !== pin ||
            (operation.kind === "assignment" &&
              ["intake", "claim"].includes(operation.input.kind) &&
              claimDeadline <= now()))
        )
          throw Error("Fresh native note publication required");
      }
      if (operation.epoch !== review.epoch)
        throw Error("Native assignment epoch changed");
      const id =
        operation.kind === "authorize" || operation.kind === "model-admit"
          ? operation.binding.assignment.assignmentId
          : operation.kind === "validate"
            ? operation.input.assignment.assignmentId
            : operation.input.assignmentId;
      const selected = review.assignments.find(
        (item) => item.assignmentId === id,
      );
      if (!selected) throw Error("Assignment outside native reviewed batch");
      if (operation.kind === "validate") {
        if (
          !review.validator ||
          !options.validate ||
          digest(selected) !== digest(operation.input.assignment)
        )
          throw Error(
            "Independent assignment validator unavailable or scope changed",
          );
        const prior = validations.get(id);
        if (
          prior &&
          prior.input.crmOperationId !== operation.input.crmOperationId
        )
          throw Error("Assignment result operation cannot be replaced");
        await options.authorize(
          review,
          {
            assignment: operation.input.assignment,
            claim: operation.input.claim,
            action: "validate",
            inputDigest: operation.input.inputDigest,
            crmOperationId: operation.input.crmOperationId,
          },
          signal,
          "validation",
        );
        recheck();
        const receipt = checkAssignmentValidation(
          await options.validate(
            review,
            structuredClone(operation.input),
            signal,
          ),
          operation.input,
          review.validator,
          now(),
        );
        recheck();
        if (receipt.expiresAt > review.expiresAt)
          throw Error("Assignment validation exceeds native review");
        validations.set(id, { scope: pin, input: operation.input, receipt });
        return { status: 200, body: { validation: receipt } };
      }
      if (operation.kind === "model-admit") {
        if (
          !review.validator ||
          !options.validate ||
          digest(selected) !== digest(operation.binding.assignment)
        )
          throw Error("Native inference admission scope unavailable");
        const deadline = await options.authorize(
          review,
          operation.binding,
          signal,
          "inference",
        );
        recheck();
        const checkedAt = now();
        return {
          status: 200,
          body: {
            authorized: true,
            checkedAt,
            expiresAt: Math.min(
              review.expiresAt,
              checkedAt + 1000,
              typeof deadline === "number" ? deadline : review.expiresAt,
            ),
          },
        };
      }
      if (operation.kind === "authorize") {
        if (digest(selected) !== digest(operation.binding.assignment))
          throw Error("Assignment revision changed");
        await options.authorize(review, operation.binding, signal);
        recheck();
        return { status: 200, body: { authorized: true } };
      }
      if (
        ["intake", "claim", "write", "complete"].includes(
          operation.input.kind,
        ) &&
        (!review.validator || !options.validate)
      )
        throw Error(
          "Independent assignment validator must be configured before work",
        );
      if (
        operation.input.kind === "write" ||
        operation.input.kind === "complete"
      ) {
        const accepted = validations.get(id),
          op = operation.input;
        const resultDigest =
          op.kind === "write" ? digest(op.result) : op.resultDigest;
        if (
          !accepted ||
          accepted.scope !== pin ||
          accepted.receipt.expiresAt <= now() ||
          accepted.input.crmOperationId !== op.crmOperationId ||
          accepted.input.resultDigest !== resultDigest ||
          accepted.input.claim.runId !== op.runId ||
          accepted.input.claim.leaseId !== op.leaseId ||
          (op.kind === "complete" &&
            op.expiresAt !== accepted.input.claim.expiresAt)
        )
          throw Error(
            "Current independently validated result required before effects",
          );
        await options.authorize(
          review,
          {
            assignment: selected,
            claim: accepted.input.claim,
            action: op.kind === "write" ? "write" : "complete",
            crmOperationId: op.crmOperationId,
            inputDigest: accepted.input.inputDigest,
            request: {
              url:
                op.kind === "write"
                  ? "https://crm.bittrees.org/api/automation/tasks/" +
                    selected.taskId +
                    "/results/" +
                    op.crmOperationId
                  : "https://workflow.bittrees.org/api/task-runs/" +
                    op.runId +
                    "/completions/" +
                    op.operationId,
              method: "PUT",
              operationId:
                op.kind === "write" ? op.crmOperationId : op.operationId,
              bodyDigest: digest(
                op.kind === "write"
                  ? {
                      assignment: selected,
                      claim: accepted.input.claim,
                      result: op.result,
                      resultDigest,
                    }
                  : {
                      assignment: selected,
                      claim: accepted.input.claim,
                      crmOperationId: op.crmOperationId,
                      resultDigest,
                    },
              ),
            },
          },
          signal,
          "effect",
        );
        recheck();
        if (accepted.receipt.expiresAt <= now())
          throw Error(
            "Independent assignment validation expired before effect",
          );
      }
      if (
        operation.input.kind === "finalize" ||
        operation.input.kind === "finalization"
      ) {
        if (review.completeTask !== true)
          throw Error("Separate native source status approval required");
        const op = operation.input;
        await options.authorize(
          review,
          {
            assignment: selected,
            claim: {
              assignmentDigest: digest(selected),
              runId: op.runId,
              leaseId: op.leaseId,
              expiresAt:
                op.kind === "finalize" ? op.expiresAt : review.expiresAt,
            },
            crmOperationId: op.crmOperationId,
            action: op.kind === "finalize" ? "finalize" : "read-finalization",
            request: {
              url: "https://mcp.bittrees.org/v1/crm-assignments",
              method: "POST",
              bodyDigest: digest(op),
              operationId: op.operationId,
            },
          },
          signal,
          "effect",
        );
        recheck();
      }
      const result = await options.forward(operation.input, signal);
      const reader = result.body?.getReader();
      if (!reader) throw Error("Missing assignment gateway response");
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          signal.throwIfAborted();
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > 128000)
            throw Error("Assignment gateway response too large");
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel();
      }
      recheck();
      return response.parse({
        status: result.status,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
    },
  };
}
export function launchAssignmentServiceBroker(
  options: AssignmentBrokerOptions,
) {
  return listenAssignmentSession(assignmentSession(options));
}
export async function listenAssignmentSession(
  session: ReturnType<typeof assignmentSession>,
) {
  const token = randomBytes(32).toString("hex");
  const broker = new ProtectedLoopbackBroker(token, () => session, protocol);
  try {
    const endpoint = await broker.listen();
    return {
      environment: {
        BITTREES_ASSIGNMENT_HELPER_URL: endpoint,
        BITTREES_ASSIGNMENT_HELPER_TOKEN: token,
      },
      close: () => broker.close(),
    };
  } catch (error) {
    await broker.close();
    throw error;
  }
}
export function nativeAssignmentServiceClient(
  env: NodeJS.ProcessEnv = process.env,
): AssignmentServiceClient | undefined {
  const endpoint = env.BITTREES_ASSIGNMENT_HELPER_URL,
    token = env.BITTREES_ASSIGNMENT_HELPER_TOKEN;
  if (endpoint === undefined && token === undefined) return undefined;
  if (!endpoint || !token)
    throw Error("Incomplete native assignment capability");
  const client = new ProtectedLoopbackClient(endpoint, token, protocol);
  return {
    async execute(raw, signal) {
      const result = response.parse(await client.execute(raw, signal));
      return Response.json(result.body, { status: result.status });
    },
  };
}
