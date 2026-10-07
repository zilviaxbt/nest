/**
 * Test fixtures for the Stock Token region block. Test-only: never imported by
 * app code. Every value was re-verified against Robinhood Chain (4663) on
 * 2026-10-07 with read-only calls to the public RPC.
 */

/** NVIDIA • Robinhood Token: listed, issuer proxy code. */
export const NVDA = "0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec" as const;
export const NVDA_CHECKSUM = "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC" as const;
export const TSLA = "0x322f0929c4625ed5bad873c95208d54e1c003b2d" as const;
/** Roundhill Weekly T-Bill ETF: factory-deployed with live supply, but NOT in the official API. */
export const WEEK = "0xc93a8c440cea26d7445df01729f193b27965099f" as const;
export const JEPQ = "0x565d3ff42d7d880287e5796b4c708632be0ca098" as const;
export const ARM = "0x666716999e75d2652398ff830bbc2e485946e140" as const;
export const PEACH_DEFI_1 = "0xbbb6c29bcc3a1028a2b54310df73f4f7a3bcb373" as const;

/** Global Dollar, 6 decimals. Not a Stock Token. */
export const USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168" as const;
export const USDG_CHECKSUM = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as const;
export const WETH_4663 = "0x0bd7d308f8e1639fab988df18a8011f41eacad73" as const;
export const NATIVE = "0x0000000000000000000000000000000000000000" as const;

/** The high-volume "HOOD" memecoin: NOT the stock (it reverts uiMultiplier()). */
export const HOOD_MEMECOIN = "0x32ac8c1d7672667d5ebdea22935f7b06fc8d496f" as const;
export const HOOD_MEMECOIN_CODEHASH =
  "0x81519062e60d80e2da1adf18241a6f6c2e73f5e5957132e042cb573c477e7fca" as const;
/** "NVIDIA • Robinhood Token" impostor: symbol NVDA, someone else's code. */
export const NVDA_IMPOSTOR = "0x465834d5ba3af2169e49b70a139448e59e3ca492" as const;
export const NVDA_IMPOSTOR_CODEHASH =
  "0xbd7f8c2f33e5afaf79578be513541c654e3099ebeb2d29c6289cb8d7c0bcd575" as const;

/** keccak256 of TEMPLATE_HEX: the issuer's beacon-proxy codehash. */
export const ISSUER_CODEHASH =
  "0x6c1fdd40002dcb440c7fff6a84171404d279ccb057803b65826f7546acd65630" as const;

/**
 * The issuer's 283-byte beacon-proxy runtime code (NVDA's and WEEK's code are
 * this, byte for byte; the beacon 0xe10b…1b00 is embedded as an immutable).
 */
export const TEMPLATE_HEX =
  "0x6080604052600a600c565b005b60186014601a565b609d565b565b5f7f000000000000000000000000e10b6f6b275de231345c20d14ab812db62151b006001600160a01b0316635c60da1b6040518163ffffffff1660e01b8152600401602060405180830381865afa1580156076573d5f5f3e3d5ffd5b505050506040513d601f19601f820116820180604052508101906098919060ba565b905090565b365f5f375f5f365f845af43d5f5f3e80801560b6573d5ff35b3d5ffd5b5f6020828403121560c9575f5ffd5b81516001600160a01b038116811460de575f5ffd5b939250505056fea2646970667358221220e296a217a10765339b402e91ead95bcbcf74e678d7c756705f097d88cc2554b064736f6c63430008210033" as const;

/** An address that is in no registry: stands in for a token the factory deploys tomorrow. */
export const UNLISTED_ISSUER_TOKEN = "0x00000000000000000000000000000000000c0de1" as const;

/** Obviously fake 40-character edge secrets (base64url alphabet, as production's must be). */
export const TEST_EDGE_SECRET = "test-edge-secret-0000000000000000000000a" as const;
export const TEST_EDGE_SECRET_NEXT = "test-edge-secret-0000000000000000000000b" as const;
