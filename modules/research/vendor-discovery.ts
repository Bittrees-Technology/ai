import { decode, sourceURL } from "./public-pages.js";

export type DiscoveryKind =
  | "robots"
  | "sitemap"
  | "shopify-list"
  | "shopify-product"
  | "shopify-suggest"
  | "woo";
export type DiscoveryEntry = { url: string; kind: DiscoveryKind };
const handlePattern = /^[a-z0-9][a-z0-9-]{0,255}$/i;
/** Fixed query shapes only. No URLs or query syntax supplied by the model. */
export function storeRoutes(
  origin: string,
  platform: "shopify" | "woocommerce",
  tokens: string,
): DiscoveryEntry[] {
  const query = encodeURIComponent(tokens);
  return platform === "shopify"
    ? [
        {
          url: `${origin}/products.json?limit=250&page=1`,
          kind: "shopify-list",
        },
        {
          url: `${origin}/search/suggest.json?q=${query}&resources[type]=product&resources[limit]=10`,
          kind: "shopify-suggest",
        },
      ]
    : [
        {
          url: `${origin}/wp-json/wc/store/v1/products?search=${query}`,
          kind: "woo",
        },
      ];
}
export function sameHostDiscoveryURL(
  raw: string,
  base: string,
  validate: (raw: string) => URL,
) {
  const url = validate(new URL(raw, base).href);
  if (url.hostname !== new URL(base).hostname)
    throw Error("Off-host discovery result");
  return url.href;
}
/** Iterates at most the remaining global 500 <loc> entries, including index entries. */
export function sitemapLocations(xml: string, remaining: number) {
  const entries: string[] = [];
  for (const match of xml.matchAll(
    /<loc\b[^>]*>\s*([\s\S]*?)\s*<\/loc\s*>/gi,
  )) {
    if (entries.length >= remaining) break;
    entries.push(
      decode(match[1]!.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1").trim()),
    );
  }
  return { entries, index: /<sitemapindex\b/i.test(xml) };
}
export function structuredProducts(
  body: string,
  kind: DiscoveryKind,
  base: string,
) {
  let value: any;
  try {
    value = JSON.parse(body);
  } catch {
    return { products: [], next: false };
  }
  const rows: any[] =
    kind === "woo"
      ? value
      : kind === "shopify-product"
        ? [value]
        : kind === "shopify-suggest"
          ? value?.resources?.results?.products
          : value?.products;
  if (!Array.isArray(rows)) return { products: [], next: false };
  const products = rows.slice(0, 250).flatMap((p: any) => {
    if (!p || typeof p !== "object") return [];
    const title = kind === "woo" ? p.name : p.title;
    if (typeof title !== "string") return [];
    if (kind === "woo")
      return typeof p.permalink === "string" && !p.is_password_protected
        ? [{ title, url: p.permalink, handle: undefined }]
        : [];
    if (typeof p.handle !== "string" || !handlePattern.test(p.handle))
      return [];
    // Never use JSON-provided URLs to override the canonical /products/{handle} mapping.
    if (p.url !== undefined) {
      if (typeof p.url !== "string") return [];
      try {
        const supplied = sourceURL(new URL(p.url, base).href, [
          new URL(base).hostname,
        ]);
        if (supplied.search || supplied.hash) return [];
      } catch {
        return [];
      }
    }
    return [
      {
        title,
        url: new URL(`/products/${p.handle}`, base).href,
        handle: p.handle,
      },
    ];
  });
  return { products, next: kind === "shopify-list" && rows.length === 250 };
}
