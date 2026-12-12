// Keep in sync with Roles' src/product-links.mjs.
export const products = Object.freeze([
  Object.freeze({
    id: "roles",
    label: "Roles",
    url: "https://roles.bittrees.org",
    authority: "Access authority",
  }),
  Object.freeze({
    id: "workflows",
    label: "Workflows",
    url: "https://workflow.bittrees.org",
    authority: "Work execution",
  }),
  Object.freeze({
    id: "crm",
    label: "CRM",
    url: "https://crm.bittrees.org",
    authority: "Records",
  }),
  Object.freeze({
    id: "ai",
    label: "Bittrees AI",
    url: "https://ai.bittrees.org",
    authority: "Local companion",
  }),
]);

export function isProductUrl(value: unknown) {
  return products.some(({ url }) => url === value);
}

export function productLinks(currentId: string) {
  if (!products.some(({ id }) => id === currentId))
    throw new RangeError("Unknown Bittrees product");
  return products.map((product) => ({
    ...product,
    current: product.id === currentId,
  }));
}
