import { z } from "zod";
import { publicPage, sourceURL } from "./public-pages.js";
import { addAbortListener } from "node:events";

const text = z.string().trim().min(1).max(500);
export const vendorResearchSchema = z.strictObject({
  kind: z.literal("vendor-verification"),
  version: z.literal(1),
  organizationId: z.uuid(),
  vendorName: text,
  productName: text,
  homepage: z.string().url().max(300),
  approvedHosts: z
    .array(z.string().regex(/^[a-z0-9.-]{1,253}$/))
    .min(1)
    .max(8),
  unresolved: z.array(text).max(16),
  acceptance: z.array(text).min(1).max(16),
});
const fields = [
  "productIdentity",
  "specifications",
  "price",
  "businessContact",
  "shippingNevada",
  "shippingPortugal",
  "taxes",
  "warranty",
] as const;
export const vendorAnswerSchema = z.strictObject({
  excerpts: z
    .array(
      z.strictObject({
        field: z.enum(fields),
        sourceId: z.string(),
        quote: z.string().min(1).max(180),
      }),
    )
    .max(8),
});
const paths =
  /product|contact|shipping|delivery|warranty|return|tax|terms|polic|envio|garant|versand|kontakt|liefer/i;
const forbidden =
  /(?:^|\/)(?:account|login|signin|auth|checkout|cart|search|admin)(?:\/|$)/i;
const searchHosts =
  /(?:^|\.)(?:google\.[a-z.]+|bing\.com|yahoo\.com|duckduckgo\.com|search\.brave\.com)$/i;
const tokens = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((t) => t.length > 1) ?? [];
const matchesProduct = (s: string, product: string) => {
  const found = new Set(tokens(s)),
    wanted = tokens(product);
  return wanted.length > 0 && wanted.every((t) => found.has(t));
};
type Source = { id: string; url: string; text: string; retrievedAt: string };
type Page = { url: string; text: string; links: string[] };
export type VendorPages = {
  sources: Source[];
  unavailable: string[];
  productIds: string[];
};

export function vendorMetadata(raw: unknown) {
  const input = vendorResearchSchema.parse(raw);
  const url = sourceURL(input.homepage, input.approvedHosts);
  if (
    url.search ||
    url.hash ||
    new URL(input.homepage).hash ||
    forbidden.test(url.pathname) ||
    searchHosts.test(url.hostname)
  )
    throw Error("Vendor homepage must be an approved public page.");
  return input;
}

/** No cookies, authentication, browser state, forms, search or recursive crawl. */
export class VendorReview {
  constructor(
    private fetchPage: (
      url: string,
      hosts: string[],
      signal: AbortSignal,
    ) => Promise<Page> = (url, hosts, signal) =>
      publicPage(url, hosts, signal, 0, undefined, 0, paths),
    private now = Date.now,
  ) {}
  async sources(raw: unknown, signal: AbortSignal): Promise<VendorPages> {
    const input = vendorMetadata(raw),
      home = new URL(input.homepage);
    const deadline = this.now() + 600000;
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(600000)]);
    const sources: Source[] = [],
      unavailable: string[] = [];
    const queue = [home.href],
      seen = new Set<string>();
    while (queue.length && seen.size < 8) {
      bounded.throwIfAborted();
      if (this.now() >= deadline)
        throw Error("Vendor research deadline expired; task remains Open.");
      const url = queue.shift()!;
      if (seen.has(url)) continue;
      seen.add(url);
      try {
        const pageSignal = AbortSignal.any([
          bounded,
          AbortSignal.timeout(15000),
        ]);
        // DNS or an injected reader must not keep the worker past its deadline.
        let listener: ReturnType<typeof addAbortListener> | undefined;
        const aborted = new Promise<never>((_, reject) => {
          listener = addAbortListener(pageSignal, () =>
            reject(pageSignal.reason),
          );
        });
        let page: Page;
        try {
          page = await Promise.race([
            this.fetchPage(url, [home.hostname], pageSignal),
            aborted,
          ]);
        } finally {
          listener?.[Symbol.dispose]();
        }
        // The default reader rejects every redirect, including same-host redirects.
        if (
          page.url !== url ||
          Buffer.byteLength(page.text) > 1_000_000 ||
          !page.text.trim()
        )
          throw Error("Vendor page unavailable.");
        sources.push({
          id: `vendor-${sources.length + 1}`,
          url,
          text: page.text,
          retrievedAt: new Date(this.now()).toISOString(),
        });
        if (url === home.href) {
          const links = page.links.flatMap((raw) => {
            try {
              const next = sourceURL(new URL(raw, home).href, [home.hostname]);
              if (
                next.search ||
                new URL(raw, home).hash ||
                forbidden.test(next.pathname) ||
                !paths.test(next.pathname)
              )
                return [];
              return [next.href];
            } catch {
              return [];
            }
          });
          // Product candidates get priority over optional policy pages within the eight-page budget.
          links.sort((a, b) => {
            const wanted = new Set(tokens(input.productName));
            const score = (url: string) =>
              tokens(url).filter((token) => wanted.has(token)).length;
            return (
              score(b) - score(a) ||
              Number(/product/i.test(b)) - Number(/product/i.test(a))
            );
          });
          queue.push(...new Set(links.slice(0, 30)));
        }
      } catch {
        bounded.throwIfAborted();
        unavailable.push(url);
      }
    }
    bounded.throwIfAborted();
    if (this.now() >= deadline)
      throw Error("Vendor research deadline expired; task remains Open.");
    const productIds = sources
      .filter(
        (s) => s.url !== home.href && matchesProduct(s.text, input.productName),
      )
      .map((s) => s.id);
    if (!productIds.length)
      throw Error(
        "Product page not found by product-name tokens; task remains Open.",
      );
    return { sources, unavailable, productIds };
  }
}

export function renderVendorReview(
  raw: unknown,
  metadata: unknown,
  pages: VendorPages,
) {
  const input = vendorMetadata(metadata),
    answer = vendorAnswerSchema.parse(raw);
  const quotes = new Map<string, { source: Source; quote: string }>();
  for (const item of answer.excerpts) {
    const source = pages.sources.find((s) => s.id === item.sourceId);
    if (!source || !source.text.includes(item.quote) || quotes.has(item.field))
      throw Error(
        "Vendor quotation did not match fetched text; no result saved.",
      );
    quotes.set(item.field, { source, quote: item.quote });
  }
  const identity = quotes.get("productIdentity");
  const support = [quotes.get("price"), quotes.get("specifications")].filter(
    (q) => q && identity && q.source.id === identity.source.id,
  );
  if (
    !identity ||
    !pages.productIds.includes(identity.source.id) ||
    !matchesProduct(identity.quote, input.productName) ||
    !support.length
  )
    throw Error(
      "Product identity and a price/specification quote are required; task remains Open.",
    );
  const fieldPatterns: Record<string, RegExp> = {
    price:
      /(?:[$€£¥]|\b(?:USD|EUR|GBP|MXN|CAD|AUD)\b).*\d|\d.*\b(?:USD|EUR|GBP|MXN|CAD|AUD)\b/i,
    specifications:
      /\d.*(?:\b(?:GB|TB|RAM|CPU|GPU|Xeon|watts?|hashrate|specifications?)\b|[TGM]H\s*\/\s*s)/i,
    shippingNevada: /\b(?:Nevada|NV)\b/i,
    shippingPortugal: /\bPortugal\b/i,
    taxes: /\b(?:tax(?:es)?|VAT|IVA|MwSt)\b/i,
    warranty: /warrant|garant/i,
    businessContact: /@|\b(?:phone|contact|tel|address)\b/i,
  };
  for (const [field, { quote }] of quotes) {
    const shipping = field === "shippingNevada" || field === "shippingPortugal";
    if (
      (fieldPatterns[field] && !fieldPatterns[field].test(quote)) ||
      (shipping && !/ship|deliver|env[ií]o|versand|liefer|exped/i.test(quote))
    )
      throw Error(
        "Vendor quotation does not support its field; no result saved.",
      );
  }
  const missing = fields.filter((f) => !quotes.has(f));
  const note = [
    "AI draft; no vendor contact; stock/dealer/tax/warranty terms unconfirmed.",
    `Vendor: ${input.vendorName}\nProduct: ${input.productName}\nOrganization: ${input.organizationId}`,
    "Published claims only. Quotations are a partial evidence inventory and do not confirm stock, dealer eligibility or negotiated terms.",
    ...[...quotes].map(
      ([field, { source, quote }]) =>
        `${field}: “${quote}”\n${source.url}\nRetrieved ${source.retrievedAt}`,
    ),
    `Unresolved fields: ${missing.join(", ") || "none in this quotation inventory"}.`,
    `Original unresolved items: ${input.unresolved.join("; ") || "none supplied"}.`,
    `Unreadable pages: ${pages.unavailable.length}. Acceptance requires source/owner validation. No messages, purchases or vendor confirmation.`,
  ].join("\n\n");
  if (note.length > 3500)
    throw Error("Vendor evidence exceeds CRM note limit; no result saved.");
  return note;
}
