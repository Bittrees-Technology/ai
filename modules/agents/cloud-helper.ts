import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  cloudModel,
  keyInput,
  connectionPolicy,
  validatePolicy,
} from "./connection-contract.js";
import { OpenRouter } from "./openrouter.js";
const input = z.discriminatedUnion("action", [
  keyInput.extend({ action: z.literal("check"), ...connectionPolicy.shape }),
  keyInput.extend({
    action: z.literal("generate"),
    ...connectionPolicy.shape,
    operationId: z.uuid(),
    prompt: z.string().min(1).max(30000),
  }),
]);
async function json(
  request: typeof fetch,
  path: string,
  key: string,
  signal: AbortSignal,
) {
  try {
    const r = await request("https://openrouter.ai/api/v1/" + path, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      headers: { authorization: "Bearer " + key },
    });
    if (!r.ok) {
      await r.body?.cancel();
      throw Error("OpenRouter account check unavailable");
    }
    if (!r.body) throw Error("Missing account receipt");
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    for await (const chunk of r.body) {
      bytes += chunk.length;
      if (bytes > 2_000_000) throw Error("Account receipt too large");
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw Error("OpenRouter eligibility could not be confirmed");
  }
}
export async function cloudReadiness(
  key: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
  policy: { model: string; maxPricePerMillionUSD: number } = {
    model: cloudModel,
    maxPricePerMillionUSD: 0,
  },
) {
  // Validate before any account request, including the zero-ceiling paid-model rejection.
  const { model, maxPricePerMillionUSD: cap } = validatePolicy(policy);
  if (!keyInput.safeParse({ apiKey: key }).success)
    throw Error("Invalid OpenRouter key");
  const k = await json(request, "key", key, signal);
  const keyData = z
    .object({
      limit: z.number().finite().nonnegative().nullable(),
      limit_remaining: z.number().finite().nonnegative().nullable().optional(),
    })
    .safeParse(k.data);
  if (!keyData.success)
    return { ready: false as const, reason: "Key allowance is unavailable." };
  if (cap === 0 && (k.data?.limit !== 0 || k.data?.limit_reset != null))
    return {
      ready: false as const,
      reason: "Free connections require a zero-dollar lifetime key cap.",
    };
  if (
    cap > 0 &&
    (k.data?.limit_remaining === 0 ||
      (k.data?.limit != null &&
        (!Number.isFinite(k.data.limit) || k.data.limit <= 0)))
  )
    return {
      ready: false as const,
      reason: "Paid key allowance is unavailable.",
    };
  const credits = await json(request, "credits", key, signal);
  const amounts = z
    .object({
      total_credits: z.number().finite(),
      total_usage: z.number().finite(),
    })
    .safeParse(credits.data);
  const balance = amounts.success
    ? amounts.data.total_credits - amounts.data.total_usage
    : NaN;
  if (!Number.isFinite(balance) || balance < 0 || (cap > 0 && balance <= 0))
    return {
      ready: false as const,
      reason:
        "Account balance is unavailable or insufficient. No inference sent.",
    };
  const catalog = await json(request, "endpoints/zdr", key, signal);
  const eligible = Array.isArray(catalog.data)
    ? catalog.data.filter((e: any) => {
        if (
          e.model_id !== model ||
          e.status !== 0 ||
          !/^[a-zA-Z0-9_./-]{1,128}$/.test(e.tag ?? "") ||
          !z.string().min(1).max(128).safeParse(e.provider_name).success ||
          String(e.tag).includes("sk-or-v1-") ||
          String(e.provider_name).includes("sk-or-v1-") ||
          (model === cloudModel && e.tag !== "phala") ||
          e.pricing?.prompt == null ||
          e.pricing?.completion == null
        )
          return false;
        return Object.entries(e.pricing).every(([name, value]) => {
          if (
            (typeof value !== "string" && typeof value !== "number") ||
            value === ""
          )
            return false;
          const price = Number(value);
          return (
            Number.isFinite(price) &&
            price >= 0 &&
            price <=
              (["prompt", "completion"].includes(name) ? cap / 1_000_000 : 0)
          );
        });
      })
    : [];
  eligible.sort((a: any, b: any) => String(a.tag).localeCompare(String(b.tag)));
  if (!eligible.length)
    return {
      ready: false as const,
      reason:
        "No eligible ZDR endpoint within this ceiling; no fallback allowed.",
    };
  if (
    model.endsWith(":free") &&
    k.data?.free_model_daily_requests?.remaining === 0
  )
    return {
      ready: false as const,
      reason: "Free daily allowance is exhausted.",
    };
  return {
    ready: true as const,
    model,
    provider: String(eligible[0].tag),
    upstreamProvider: String(eligible[0].provider_name),
    reason: "Eligible endpoint; each inference requires task consent.",
  };
}
export function cloudHelper(token: string, request: typeof fetch = fetch) {
  if (!/^[a-f0-9]{64}$/.test(token))
    throw Error("Strong helper token required");
  let busy = false;
  let last = 0;
  const seen = new Set<string>();
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    const actual = Buffer.from(req.headers.authorization ?? ""),
      expected = Buffer.from("Bearer " + token);
    if (
      req.method !== "POST" ||
      req.url !== "/cloud" ||
      req.headers.origin ||
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    ) {
      res.writeHead(403).end("{}");
      return;
    }
    if (busy || Date.now() - last < 1000) {
      res.writeHead(429).end("{}");
      return;
    }
    busy = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    try {
      let text = "";
      for await (const c of req) {
        text += c;
        if (Buffer.byteLength(text) > 40000) throw Error("Request too large");
      }
      const i = input.parse(JSON.parse(text));
      validatePolicy({
        model: i.model,
        maxPricePerMillionUSD: i.maxPricePerMillionUSD,
      });
      last = Date.now();
      if (i.action === "generate") {
        if (seen.has(i.operationId) || seen.size >= 10000)
          throw Error("Operation requires reconciliation");
        seen.add(i.operationId);
      }
      const readiness = await cloudReadiness(
        i.apiKey,
        controller.signal,
        request,
        { model: i.model, maxPricePerMillionUSD: i.maxPricePerMillionUSD },
      );
      if (i.action === "check") {
        res.end(JSON.stringify(readiness));
        return;
      }
      if (!readiness.ready) {
        res.end(JSON.stringify({ error: readiness.reason }));
        return;
      }
      const result = await new OpenRouter(request).generate(
        {
          model: i.model,
          maxPricePerMillionUSD: i.maxPricePerMillionUSD,
          prompt: i.prompt,
          apiKey: i.apiKey,
          provider: readiness.provider,
          upstreamProvider: readiness.upstreamProvider,
          authorization: {
            networkAllowed: true,
            dataExportAllowed: true,
            additionalSpendingUSD: i.maxPricePerMillionUSD,
          },
        },
        controller.signal,
      );
      res.end(JSON.stringify(result));
    } catch {
      if (!res.destroyed)
        res.end(
          JSON.stringify({
            error:
              "Cloud request could not be confirmed. No automatic retry or paid fallback.",
          }),
        );
    } finally {
      clearTimeout(timeout);
      busy = false;
    }
  });
}
