/** `snow-globe` becomes `Snow Globe`. The catalog has no names yet, and the shop's product ids are made of them. */
export const productName = (sku: string): string =>
  sku.split(/[-_]+/).filter(Boolean).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ") || sku;
