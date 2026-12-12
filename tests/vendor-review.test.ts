import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  VendorReview as RealVendorReview,
  vendorMetadata,
  renderVendorReview,
  deterministicVendorAnswer,
  vendorCandidates,
} from "../modules/research/vendor-review.js";
import { pageText, publicPage } from "../modules/research/public-pages.js";
import { EventEmitter } from "node:events";

class VendorReview extends RealVendorReview {
  constructor(
    reader?: ConstructorParameters<typeof RealVendorReview>[0],
    now?: () => number,
  ) {
    super(reader, now, { wait: async () => {} });
  }
}
const signal = () => new AbortController().signal;
const metadata = (productName = "Example Miner 200TH") => ({
  kind: "vendor-verification",
  version: 1,
  organizationId: randomUUID(),
  vendorName: "Synthetic vendor",
  productName,
  homepage: "https://vendor.example/",
  approvedHosts: ["vendor.example"],
  unresolved: [
    "Dealer terms and actual stock",
    "Shipping Nevada and Portugal, taxes and warranty",
  ],
  acceptance: ["Exact product identity and public price/spec evidence"],
});
const product =
  "Example Miner 200TH. Price USD 1999. Specifications: 200 TH/s, 32 GB RAM.";
const body = {
  productIdentity: "Example Miner 200TH",
  price: "Price USD 1999.",
  businessContact: "Contact sales@vendor.example.",
  shippingNevada: "Shipping to Nevada is quoted at checkout.",
  shippingPortugal: "Shipping to Portugal is quoted at checkout.",
  taxes: "Taxes and VAT are calculated at checkout.",
  warranty: "Warranty terms require a serial number.",
};
const response = () => ({
  excerpts: Object.entries(body).map(([field, quote]) => ({
    field,
    sourceId:
      field === "price" || field === "productIdentity"
        ? "vendor-2"
        : "vendor-3",
    quote,
  })),
});

for (const price of [
  "1.999 €",
  "€1.999",
  "USD 3078",
  "3078.00 USD",
  "1.999 &euro;",
]) {
  test(`deterministic price candidate preserves ${price}`, () => {
    const text = pageText(
      `<title>Example Miner 200TH</title><p>Price ${price}.</p>`,
    );
    const source = {
      id: "product",
      url: "https://vendor.example/products/miner",
      text,
      retrievedAt: "2026-12-12T00:00:00.000Z",
      headings: ["Example Miner 200TH"],
    };
    const evidence = {
      sources: [source],
      productIds: [source.id],
      unavailable: [],
    };
    const answer = deterministicVendorAnswer(metadata(), evidence)!;
    assert.ok(answer);
    assert.equal(
      answer.excerpts.find((e) => e.field === "productIdentity")!.quote,
      "Example Miner 200TH",
    );
    assert.ok(answer.excerpts.some((e) => e.field === "price"));
    for (const e of answer.excerpts) {
      assert.ok(text.includes(e.quote));
      assert.ok(e.quote.length <= 300);
    }
    const note = renderVendorReview({ excerpts: [] }, metadata(), evidence);
    assert.ok(note.includes(pageText(price)));
    assert.ok(note.includes(source.url));
    assert.ok(note.includes(source.retrievedAt));
  });
}

test("paraphrased, oversized, malformed and wrong-source model quotes recover using exact static evidence", () => {
  const source = {
    id: "product",
    url: "https://vendor.example/products/miner",
    text: product,
    retrievedAt: "now",
  };
  const evidence = {
    sources: [source],
    productIds: [source.id],
    unavailable: [],
  };
  for (const raw of [
    null,
    {
      excerpts: [
        { field: "price", sourceId: "product", quote: "Only 1999 dollars" },
      ],
    },
    {
      excerpts: [
        { field: "price", sourceId: "product", quote: "x".repeat(501) },
      ],
    },
    {
      excerpts: [
        { field: "price", sourceId: "missing", quote: "Price USD 1999." },
      ],
    },
  ]) {
    const note = renderVendorReview(raw, metadata(), evidence);
    assert.match(note, /price: “Price USD 1999\./);
    assert.ok(!note.includes("Only 1999 dollars"));
    assert.ok(!note.includes("x".repeat(501)));
  }
});

test("missing support and split-page evidence hold; same-page specifications can replace price", () => {
  const source = {
    id: "identity",
    url: "https://vendor.example/products/miner",
    text: "Example Miner 200TH. Coming soon.",
    retrievedAt: "now",
  };
  const evidence = {
    sources: [source],
    productIds: [source.id],
    unavailable: [],
  };
  assert.equal(deterministicVendorAnswer(metadata(), evidence), undefined);
  assert.throws(
    () => renderVendorReview({ excerpts: [] }, metadata(), evidence),
    /no_static_evidence/,
  );
  evidence.sources.push({
    ...source,
    id: "price",
    text: "Price USD 1999.",
    url: "https://vendor.example/products/other",
  });
  evidence.productIds.push("price");
  assert.equal(deterministicVendorAnswer(metadata(), evidence), undefined);
  assert.throws(
    () =>
      renderVendorReview(
        {
          excerpts: [
            {
              field: "productIdentity",
              sourceId: "identity",
              quote: "Example Miner 200TH",
            },
            { field: "price", sourceId: "price", quote: "Price USD 1999." },
          ],
        },
        metadata(),
        evidence,
      ),
    /no_static_evidence/,
  );
  source.text = "Example Miner 200TH. 3200 watts, 32 GB RAM.";
  const note = renderVendorReview({ excerpts: [] }, metadata(), evidence);
  assert.match(
    note,
    /specifications: “Example Miner 200TH\. 3200 watts, 32 GB RAM\./,
  );
  assert.match(note, /Unresolved fields: price/);
});

test("long flattened pages retain exact bounded windows and cannot synthesize a title", () => {
  const source = {
    id: "product",
    url: "https://vendor.example/products/miner",
    retrievedAt: "now",
    text: `${"navigation ".repeat(50)}Example Miner 200TH Price USD 1999 ${"description ".repeat(50)}`,
    headings: ["Invented Example Miner 200TH"],
  };
  const answer = vendorCandidates(source, metadata());
  assert.ok(answer.excerpts.some((e) => e.field === "productIdentity"));
  assert.ok(answer.excerpts.some((e) => e.field === "price"));
  for (const { quote } of answer.excerpts) {
    assert.ok(source.text.includes(quote));
    assert.ok(quote.length <= 300);
    assert.ok(!quote.includes("Invented"));
  }
});

test("identity prefers exact title/H1 and refuses tokens separated beyond the candidate bound", () => {
  const source = {
    id: "product",
    url: "https://vendor.example/products/miner",
    retrievedAt: "now",
    text: "Buy Example Miner 200TH here. Example Miner 200TH. Price USD 1999.",
    headings: ["Buy Example Miner 200TH here."],
  };
  assert.equal(
    vendorCandidates(source, metadata()).excerpts.find(
      (e) => e.field === "productIdentity",
    )!.quote,
    source.headings[0],
  );
  source.text = `Example Miner ${"filler ".repeat(60)}200TH. Price USD 1999.`;
  assert.ok(
    !vendorCandidates(source, metadata()).excerpts.some(
      (e) => e.field === "productIdentity",
    ),
  );
});

test("invalid optional source attribution cannot enter a deterministic note", () => {
  const source = {
    id: "product",
    url: "https://vendor.example/products/miner",
    text: product,
    retrievedAt: "now",
  };
  const contact = {
    ...source,
    id: "contact",
    url: "https://vendor.example/contact",
    text: "Contact sales@vendor.example.",
  };
  const evidence = {
    sources: [source, contact],
    productIds: [source.id],
    unavailable: [],
  };
  for (const sourceId of ["product", "missing"]) {
    const note = renderVendorReview(
      {
        excerpts: [{ field: "businessContact", sourceId, quote: contact.text }],
      },
      metadata(),
      evidence,
    );
    assert.ok(!note.includes("sales@vendor.example"));
    assert.match(note, /Unresolved fields:.*businessContact/);
  }
});
async function pages(options: { product?: string; policy?: boolean } = {}) {
  const calls: string[] = [];
  const reader = new VendorReview(
    async (url, hosts) => {
      assert.deepEqual(hosts, ["vendor.example", "www.vendor.example"]);
      calls.push(url);
      if (url.endsWith("/"))
        return {
          url,
          text: "Home",
          links: [
            "https://vendor.example/products/miner",
            ...(options.policy === false
              ? []
              : ["https://vendor.example/shipping"]),
          ],
        };
      return {
        url,
        text: url.includes("products")
          ? (options.product ?? product)
          : Object.values(body).slice(2).join(" "),
        links: [],
      };
    },
    () => 1_800_000_000_000,
  );
  return { evidence: await reader.sources(metadata(), signal()), calls };
}

for (const [vendorName, productName] of [
  ["Mercado Minero", "Whatsminer M60S 218TH"],
  ["Bitcoin Merch", "KBuddy 15TH"],
  ["NOXAR", "RTX 5080 16GB"],
  ["The Pi Hut", "Bitaxe Gamma 602"],
  ["Miners.de", "Antminer S21 151TH"],
  ["Server Depot US", "ProLiant DL380 32GB"],
  ["Vilros", "Raspberry Pi LLM Kit"],
  ["Bitshopper", "GekkoScience Miner"],
] as const) {
  test(`synthetic vendor fixture ${vendorName} preserves exact public evidence`, async () => {
    const m = { ...metadata(productName), vendorName };
    const review = new VendorReview(async (url) => ({
      url,
      text: url.endsWith("/") ? "Home" : `${productName}. Price USD 100.`,
      links: ["https://vendor.example/products/item"],
    }));
    const evidence = await review.sources(m, signal());
    const note = renderVendorReview(
      {
        excerpts: [
          {
            field: "productIdentity",
            sourceId: "vendor-2",
            quote: productName,
          },
          { field: "price", sourceId: "vendor-2", quote: "Price USD 100." },
        ],
      },
      m,
      evidence,
    );
    assert.match(
      note,
      /^AI draft; no vendor contact; stock\/dealer\/tax\/warranty terms unconfirmed\./,
    );
    assert.ok(note.includes(productName));
    assert.match(note, /https:\/\/vendor.example\/products\/item/);
    assert.match(note, /Retrieved \d{4}-/);
    assert.match(note, /shippingNevada, shippingPortugal, taxes, warranty/);
    assert.match(note, /Dealer terms and actual stock/);
  });
}
test("invalid model quotations fall back to exact candidates and optional fields stay unresolved", async () => {
  const { evidence } = await pages();
  assert.match(
    renderVendorReview(response(), metadata(), evidence),
    /shippingPortugal:/,
  );
  for (const quote of [
    "Price USD 19.",
    "price USD 1999.",
    "Price  USD 1999.",
    "Shipping to Portugal is confirmed.",
  ]) {
    const answer = response();
    answer.excerpts[1]!.quote = quote;
    const note = renderVendorReview(answer, metadata(), evidence);
    assert.match(note, /Price USD 1999/);
    assert.ok(!note.includes(`“${quote}”`));
  }
  const answer = response();
  answer.excerpts[3]!.quote = body.warranty;
  assert.match(
    renderVendorReview(answer, metadata(), evidence),
    /Unresolved fields:.*shippingNevada/,
  );
  evidence.sources[2]!.text +=
    " Our office is in Nevada. We ship internationally.";
  for (const quote of [
    "Our office is in Nevada.",
    "We ship internationally.",
  ]) {
    const wrongShipping = response();
    wrongShipping.excerpts[3]!.quote = quote;
    const note = renderVendorReview(wrongShipping, metadata(), evidence);
    assert.match(note, /Unresolved fields:.*shippingNevada/);
    assert.ok(!note.includes(`“${quote}”`));
  }
});
test("missing product and missing price/spec evidence cannot complete a review", async () => {
  const wrong = await pages({ product: "Different Miner 100TH Price USD 5." });
  assert.throws(
    () =>
      renderVendorReview(
        {
          excerpts: [
            {
              field: "productIdentity",
              sourceId: "vendor-2",
              quote: "Different Miner 100TH",
            },
            { field: "price", sourceId: "vendor-2", quote: "Price USD 5." },
          ],
        },
        metadata(),
        wrong.evidence,
      ),
    /identity/,
  );
  const { evidence } = await pages({
    product: "Example Miner 200TH. Coming soon.",
  });
  assert.throws(
    () =>
      renderVendorReview(
        {
          excerpts: [
            {
              field: "productIdentity",
              sourceId: "vendor-2",
              quote: "Example Miner 200TH",
            },
          ],
        },
        metadata(),
        evidence,
      ),
    /price\/specification/,
  );
  const valid = await pages();
  const note = renderVendorReview(
    {
      excerpts: [
        {
          field: "productIdentity",
          sourceId: "vendor-2",
          quote: "Example Miner 200TH",
        },
        {
          field: "specifications",
          sourceId: "vendor-2",
          quote: "Specifications: 200 TH/s, 32 GB RAM.",
        },
      ],
    },
    metadata(),
    valid.evidence,
  );
  assert.match(note, /price: “Price USD 1999/);
});
test("no shipping page leaves shipping unresolved and generic international wording proves neither destination", async () => {
  const { evidence, calls } = await pages({ policy: false });
  assert.equal(calls.length, 2);
  assert.match(
    renderVendorReview(
      { excerpts: response().excerpts.slice(0, 2) },
      metadata(),
      evidence,
    ),
    /shippingNevada, shippingPortugal/,
  );
});
test("unapproved, private, authenticated and search hosts cannot enter metadata or discovery", async () => {
  for (const homepage of [
    "http://vendor.example/",
    "https://127.0.0.1/",
    "https://user:pass@vendor.example/",
    "https://vendor.example/?token=secret",
    "https://google.com/",
  ]) {
    assert.throws(() =>
      vendorMetadata({
        ...metadata(),
        homepage,
        approvedHosts: [new URL(homepage).hostname],
      }),
    );
  }
  const calls: string[] = [];
  const review = new VendorReview(async (url) => {
    calls.push(url);
    return {
      url,
      text: url.endsWith("/") ? "Home" : product,
      links: [
        "https://other.example/products/item",
        "https://vendor.example/account",
        "https://vendor.example/products/item?auth=x",
        "https://vendor.example/products/item",
      ],
    };
  });
  await review.sources(metadata(), signal());
  assert.deepEqual(calls, [
    "https://vendor.example/",
    "https://vendor.example/products/item",
  ]);
  const changed = new VendorReview(async () => ({
    url: "https://other.example/products/item",
    text: product,
    links: [],
  }));
  await assert.rejects(changed.sources(metadata(), signal()), /blocked/);
});
test("vendor public transport refuses redirects before any second request and pins public DNS", async () => {
  let requests = 0;
  const transport: any = {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    get: (_url: URL, options: any, callback: any) => {
      requests++;
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(options.headers.Cookie, undefined);
      const req = new EventEmitter();
      queueMicrotask(() => {
        const res: any = new EventEmitter();
        res.statusCode = 302;
        res.headers = {
          location: "https://other.example/products/item",
          "content-type": "text/html",
        };
        callback(res);
        res.emit("end");
      });
      return req;
    },
  };
  await assert.rejects(
    publicPage(
      "https://vendor.example/",
      ["vendor.example"],
      signal(),
      0,
      transport,
      0,
    ),
    /unavailable/,
  );
  assert.equal(requests, 1);
  transport.lookup = async () => [{ address: "192.168.1.1", family: 4 }];
  await assert.rejects(
    publicPage(
      "https://vendor.example/",
      ["vendor.example"],
      signal(),
      0,
      transport,
      0,
    ),
    /not public/,
  );
  assert.equal(requests, 1);
});
test("six-attempt, three-MB and ten-minute bounds fail closed", async () => {
  let requests = 0;
  const review = new VendorReview(async (url) => {
    requests++;
    return {
      url,
      text: product,
      links: Array.from(
        { length: 20 },
        (_, i) => `https://vendor.example/products/${i}`,
      ),
    };
  });
  await review.sources(metadata(), signal());
  assert.equal(
    requests,
    1,
    "stop as soon as sufficient static product evidence exists",
  );
  const large = new VendorReview(async (url) => ({
    url,
    text: product + "x".repeat(3_000_000),
    links: [],
  }));
  await assert.rejects(large.sources(metadata(), signal()), /size/);
  let now = 0;
  const slow = new VendorReview(
    async (url) => {
      now += 600001;
      return { url, text: product, links: [] };
    },
    () => now,
  );
  await assert.rejects(slow.sources(metadata(), signal()), /deadline/);
});
test("an unresponsive reader cannot outlive cancellation", async () => {
  const abort = new AbortController();
  const review = new VendorReview(async () => new Promise(() => {}));
  const pending = review.sources(metadata(), abort.signal);
  abort.abort(Error("Owner stopped vendor work"));
  await assert.rejects(pending, /Owner stopped/);
});
