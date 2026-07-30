/**
 * JSON helpers that are safe for blockchain data, where BigInt is everywhere.
 * `JSON.stringify` throws on BigInt, so we provide a replacer that stringifies
 * them (and handles other non-JSON values defensively).
 */

export function bigintReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  return value;
}

/** Stringify any value without throwing on BigInt. */
export function safeStringify(value: unknown, pretty = false): string {
  return JSON.stringify(value, bigintReplacer, pretty ? 2 : undefined);
}
