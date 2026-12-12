import { z } from "zod";
import {
  keyInput,
  validatePolicy,
  safeReceipt,
} from "./connection-contract.js";
/** Fixed OpenRouter transport; no generic URLs, credential lookup, retries or fallback. */
export class OpenRouter {
  constructor(private request: typeof fetch = fetch) {}
  async generate(
    input: {
      model: string;
      prompt: string;
      apiKey: string;
      provider: string;
      upstreamProvider?: string;
      maxPricePerMillionUSD?: number;
      authorization: {
        networkAllowed: boolean;
        dataExportAllowed: boolean;
        additionalSpendingUSD: number;
      };
    },
    signal: AbortSignal,
  ) {
    const cap = input.maxPricePerMillionUSD ?? 0;
    validatePolicy({ model: input.model, maxPricePerMillionUSD: cap });
    const a = input.authorization;
    if (
      !a.networkAllowed ||
      !a.dataExportAllowed ||
      a.additionalSpendingUSD !== cap
    )
      throw Error(
        "OpenRouter needs explicit network, data and price authorization",
      );
    if (
      !keyInput.safeParse({ apiKey: input.apiKey }).success ||
      !input.prompt ||
      input.prompt.length > 30000 ||
      !/^[a-zA-Z0-9_./-]{1,128}$/.test(input.provider)
    )
      throw Error("Invalid OpenRouter request");
    signal.throwIfAborted();
    try {
      const response = await this.request(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
          headers: {
            authorization: "Bearer " + input.apiKey,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: input.model,
            messages: [{ role: "user", content: input.prompt }],
            max_tokens: 1500,
            stream: false,
            provider: {
              allow_fallbacks: false,
              only: [input.provider],
              require_parameters: true,
              data_collection: "deny",
              zdr: true,
              max_price: { prompt: cap, completion: cap, request: 0, image: 0 },
            },
          }),
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw Error("Provider unavailable");
      }
      if (!response.body) throw Error("Missing receipt");
      let size = 0;
      const chunks: Uint8Array[] = [];
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 65536) throw Error("Receipt too large");
        chunks.push(chunk);
      }
      const receipt = z
        .object({
          id: z.string().min(1).max(256),
          provider: z.string().min(1).max(128),
          model: z.string().min(1).max(200),
          choices: z
            .array(
              z.object({
                message: z.object({ content: z.string().min(1).max(16000) }),
              }),
            )
            .length(1),
        })
        .parse(JSON.parse(Buffer.concat(chunks).toString()));
      signal.throwIfAborted();
      if (
        receipt.model !== input.model ||
        (input.provider &&
          receipt.provider.toLowerCase() !==
            (input.upstreamProvider ?? input.provider).toLowerCase())
      )
        throw Error("Unexpected model or upstream provider");
      return safeReceipt({
        upstreamProvider: receipt.provider,
        provider: "openrouter",
        requestId: receipt.id,
        model: receipt.model,
        output: receipt.choices[0]!.message.content,
      });
    } catch {
      throw Error("OpenRouter result held; no automatic retry or fallback");
    }
  }
}
