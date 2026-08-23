import { describe, expect, it } from "vitest";
import { ipfsPathOf, proxiedImageUrl } from "./img-proxy";

const CID = "bafkreifyjim5p5ojyekkvrdhsab5uagx6epq4fxkui75m7srhucdrakxe4";
const CID_V0 = "Qmb8rr5dz47bBRWq3QfPtnonnzYu6Bn7hJpqBCqg8jj9gs";

describe("proxiedImageUrl", () => {
  it("re-homes the gateway URLs actually stored in our DB", () => {
    // The three shapes found at diagnosis time (cashcat/pons/hmm).
    expect(proxiedImageUrl(`https://ipfs.io/ipfs/${CID}`)).toBe(`/api/ipfs/${CID}`);
    expect(proxiedImageUrl(`https://gateway.pinata.cloud/ipfs/${CID_V0}`)).toBe(
      `/api/ipfs/${CID_V0}`,
    );
    expect(proxiedImageUrl(`ipfs://${CID}`)).toBe(`/api/ipfs/${CID}`);
    expect(proxiedImageUrl(`ipfs://ipfs/${CID}`)).toBe(`/api/ipfs/${CID}`);
  });

  it("keeps subpaths and strips gateway query params", () => {
    expect(proxiedImageUrl(`https://ipfs.io/ipfs/${CID}/logo.png`)).toBe(
      `/api/ipfs/${CID}/logo.png`,
    );
    expect(proxiedImageUrl(`https://ipfs.io/ipfs/${CID}?filename=x.png`)).toBe(
      `/api/ipfs/${CID}`,
    );
  });

  it("passes non-IPFS URLs (and null) through untouched", () => {
    const cdn = "https://cdn.dexscreener.com/cms/images/abc?width=800";
    expect(proxiedImageUrl(cdn)).toBe(cdn);
    expect(proxiedImageUrl(null)).toBeNull();
    expect(proxiedImageUrl(undefined)).toBeUndefined();
    expect(proxiedImageUrl("")).toBe("");
  });

  it("refuses traversal and junk paths", () => {
    expect(ipfsPathOf("https://ipfs.io/ipfs/../../etc/passwd")).toBeNull();
    expect(ipfsPathOf("https://ipfs.io/ipfs/short")).toBeNull();
    expect(ipfsPathOf("https://evil.example.com/ipfs/" + CID)).toBeNull();
  });
});
