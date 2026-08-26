/**
 * Launch-image source extraction (owner mandate 2026-08-25: every launch
 * card gets its token image).
 *
 * GeckoTerminal (LaunchLogoJob) only ever covers the few tokens Gecko
 * chooses to index — 76 of the last 10,323 launches. The authoritative
 * source is the LAUNCH TRANSACTION ITSELF: pads embed the token's IPFS
 * metadata in the creation calldata, chain-verified 2026-08-25:
 *  - Pons (newTokenV6, 87% of launches): a bare 59-char base32 CIDv1
 *    ("bafkrei…") resolving to a metadata JSON whose `image` field is the
 *    image CID. A small minority of Pons launches carry a garbled
 *    part-binary blob — those yield no candidates and are stamped scanned.
 *  - pools.trade (multicall): a full "ipfs://baf…" URI resolving DIRECTLY
 *    to the image bytes, plus a separate socials JSON.
 *
 * Calldata is immutable: a launch whose calldata holds no candidate is done
 * forever — the scan stamp (launches.image_scan_ts) is a permanent verdict.
 */

/** ipfs://-prefixed URI — the strongest signal, matched first. */
const IPFS_URI_RE = /ipfs:\/\/(baf[a-z2-7]{20,120}|Qm[1-9A-HJ-NP-Za-km-z]{44})((?:\/[\w.-]+)*)/g;
/**
 * Bare CIDv1 base32 (raw/dag-pb, sha-256 → 59 chars; allow some slack for
 * other codecs). base32's alphabet is [a-z2-7], so binary-garbled blobs
 * self-reject: their printable fragments are far too short to match.
 */
const BARE_CIDV1_RE = /\bbaf[a-z2-7]{45,110}\b/g;
/** Bare CIDv0 (Qm + 44 base58 chars). */
const BARE_CIDV0_RE = /\bQm[1-9A-HJ-NP-Za-km-z]{44}\b/g;

/**
 * IPFS candidates (CID, optionally with a path) found in a launch tx's
 * calldata, strongest-signal-first, deduplicated. Returns [] for garbage in,
 * never throws.
 */
export function extractIpfsCandidates(inputHex: string): string[] {
  const hex = inputHex.startsWith("0x") ? inputHex.slice(2) : inputHex;
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length < 8) return [];
  // latin1 keeps a 1:1 byte→char mapping, so regex offsets stay byte-true.
  const text = Buffer.from(hex, "hex").toString("latin1");

  const seen = new Set<string>();
  const out: string[] = [];
  const push = (cidPath: string) => {
    // Key on the CID alone so "cid/logo.png" suppresses its bare re-match.
    const key = cidPath.split("/")[0].toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cidPath);
    }
  };

  for (const m of text.matchAll(IPFS_URI_RE)) push(m[1] + (m[2] ?? ""));
  for (const m of text.matchAll(BARE_CIDV1_RE)) push(m[0]);
  for (const m of text.matchAll(BARE_CIDV0_RE)) push(m[0]);
  return out;
}

/** Public gateway URL for a CID (or CID/path). */
export function ipfsGatewayUrl(cidPath: string, base = "https://ipfs.io/ipfs/"): string {
  return base + cidPath;
}

/**
 * The image reference inside a pad metadata JSON, normalized to what the UI
 * can hotlink: an https URL. Accepts the field spellings pads actually use
 * and the three value shapes (bare CID, ipfs:// URI, https URL).
 */
export function pickImageFromMetadata(json: unknown, gatewayBase?: string): string | null {
  if (typeof json !== "object" || json === null) return null;
  const rec = json as Record<string, unknown>;
  for (const field of ["image", "image_url", "imageUrl", "imageURI", "logo", "icon"]) {
    const v = rec[field];
    if (typeof v !== "string" || v.trim() === "") continue;
    const s = v.trim();
    if (/^https:\/\//i.test(s)) return s;
    if (/^ipfs:\/\//i.test(s)) return ipfsGatewayUrl(s.slice("ipfs://".length), gatewayBase);
    if (/^(baf[a-z2-7]{45,110}|Qm[1-9A-HJ-NP-Za-km-z]{44})$/.test(s)) {
      return ipfsGatewayUrl(s, gatewayBase);
    }
  }
  return null;
}
