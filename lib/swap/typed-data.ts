import type { TypedDataPayload } from "./actions";

/**
 * Builds the exact JSON handed to `eth_signTypedData_v4`.
 *
 * THE critical rule (learned from a production incident, 2026-08-24): the
 * payload MUST carry `types.EIP712Domain` describing the domain fields.
 * MetaMask hashes the domain according to that list — when it is absent, the
 * wallet signs a domain separator committing to NOTHING (no chainId, no
 * verifyingContract), Permit2 recovers a stranger, and every token-input swap
 * reverts with InvalidSigner inside ExecutionFailed (0x2c4029e9). The swap
 * provider's permitData ships only the message types (PermitSingle/…), as
 * providers conventionally do — adding the domain type is the signer's job.
 *
 * Field order follows EIP-712's canonical order (name, version, chainId,
 * verifyingContract, salt), including only the fields the domain actually
 * carries. An EIP712Domain already present in the payload is preserved.
 */
const DOMAIN_FIELD_ORDER: ReadonlyArray<{ name: string; type: string }> = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
  { name: "salt", type: "bytes32" },
];

export function buildSignTypedDataV4Payload(td: TypedDataPayload): {
  domain: Record<string, unknown>;
  types: Record<string, unknown>;
  primaryType: string;
  message: Record<string, unknown>;
} {
  const domain = (td.domain ?? {}) as Record<string, unknown>;
  const types = { ...(td.types ?? {}) } as Record<string, unknown>;
  if (!types.EIP712Domain) {
    types.EIP712Domain = DOMAIN_FIELD_ORDER.filter((f) => domain[f.name] !== undefined);
  }
  return {
    domain,
    types,
    primaryType: primaryTypeOf(td),
    message: (td.values ?? {}) as Record<string, unknown>,
  };
}

/**
 * The message's root type: an explicit primaryType wins; otherwise the one
 * type no other type references (the root of the dependency tree).
 */
export function primaryTypeOf(td: TypedDataPayload): string {
  if (td.primaryType) return td.primaryType;
  const names = Object.keys(td.types ?? {}).filter((n) => n !== "EIP712Domain");
  const referenced = new Set<string>();
  for (const fields of Object.values(td.types ?? {})) {
    for (const f of fields as Array<{ type?: string }>) {
      const base = String(f?.type ?? "").replace(/\[\]$/, "");
      if (names.includes(base)) referenced.add(base);
    }
  }
  return names.find((n) => !referenced.has(n)) ?? names[0] ?? "";
}
