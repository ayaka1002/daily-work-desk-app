// Database JSON objects have no meaningful key order. Arrays retain their
// order, but object keys must be compared independently of their order.
export function stableJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0));
  });
}
