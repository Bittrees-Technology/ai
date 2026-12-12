import { z } from "zod";
export const cloudModel = "xingchen-agi/xing4.0-29b-a4b:free";
export const keyInput = z.strictObject({
  apiKey: z.string().regex(/^sk-or-v1-[a-zA-Z0-9]{32,128}$/),
});
export const connectionPolicy = z.strictObject({
  model: z
    .string()
    .max(200)
    .regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(?::free)?$/)
    .refine(
      (v) => v !== "openrouter/auto" && !v.includes("sk-or-v1-"),
      "Select an explicit model",
    ),
  maxPricePerMillionUSD: z.number().finite().nonnegative().max(1000).default(0),
});
export function validatePolicy(raw: unknown) {
  const policy = connectionPolicy.safeParse(raw);
  if (
    !policy.success ||
    (policy.data.maxPricePerMillionUSD === 0 &&
      !policy.data.model.endsWith(":free"))
  )
    throw new z.ZodError([
      {
        code: "custom",
        path: [],
        message:
          "A zero ceiling requires an explicit :free model; invalid connection policy",
      },
    ]);
  return policy.data;
}
export const connectionCreate = keyInput.extend({
  id: z.uuid(),
  profileId: z.uuid(),
  provider: z.literal("openrouter"),
  ...connectionPolicy.shape,
  consent: z.literal(true),
  enabled: z.literal(false).default(false),
});
const identity = { id: z.uuid(), revision: z.uuid() };
export const connectionDelete = z.strictObject(identity);
export const connectionUpdate = z.discriminatedUnion("action", [
  z.strictObject({ ...identity, action: z.literal("check") }),
  z.strictObject({
    ...identity,
    action: z.literal("enable"),
    confirmed: z.literal(true),
  }),
  z.strictObject({ ...identity, action: z.literal("disable") }),
  z.strictObject({
    ...identity,
    action: z.literal("rotate"),
    ...keyInput.shape,
  }),
  z.strictObject({
    ...identity,
    action: z.literal("configure"),
    ...connectionPolicy.shape,
    consent: z.literal(true),
  }),
]);
export const connectionCheck = z.strictObject({
  ready: z.boolean(),
  checkedAt: z.number().int().nonnegative(),
});
export const connectionStatus = z.strictObject({
  hasKey: z.boolean(),
  provider: z.literal("openrouter"),
  ...connectionPolicy.shape,
  enabled: z.boolean(),
  revision: z.uuid(),
  lastCheck: connectionCheck.nullable(),
});
export const connectionView = z.strictObject({
  id: z.uuid(),
  profileId: z.uuid(),
  status: connectionStatus,
});
export type ConnectionView = z.infer<typeof connectionView>;
export const remoteReceipt = z.object({
  upstreamProvider: z.string().min(1).max(128),
  provider: z.literal("openrouter"),
  requestId: z.string().min(1).max(256),
  model: z.string().min(1).max(200),
  output: z.string().min(1).max(16000),
});
/** Never reflect provider-supplied credentials into public receipts or history. */
export function safeReceipt(raw: unknown) {
  const result = remoteReceipt.safeParse(raw);
  if (
    !result.success ||
    /sk-or-v1-[a-zA-Z0-9]{32,128}/.test(JSON.stringify(result.data))
  )
    throw Error("Invalid cloud receipt; result held");
  return result.data;
}
