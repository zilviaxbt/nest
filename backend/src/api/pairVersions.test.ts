import { describe, expect, it } from "vitest";

import type { PairVersion } from "../types";
import { canonicalPairVersions, pairDtoVersion, parsePairVersionsQuery } from "./pairVersions";

describe("canonicalPairVersions", () => {
  it("orders and dedupes, so equivalent filters share one cache key", () => {
    expect(canonicalPairVersions(["v3", "v2"])).toEqual(["v2", "v3"]);
    expect(canonicalPairVersions(["v2", "v3", "v2"])).toEqual(["v2", "v3"]);
    expect(canonicalPairVersions(["v4"])).toEqual(["v4"]);
  });

  it("reads nothing named, or all three versions, as no filter", () => {
    expect(canonicalPairVersions(undefined)).toBeUndefined();
    expect(canonicalPairVersions([])).toBeUndefined();
    expect(canonicalPairVersions(["v4", "v2", "v3"])).toBeUndefined();
  });

  it("never widens: naming only unknown versions keeps nothing", () => {
    expect(canonicalPairVersions(["v5"])).toEqual([]);
    expect(canonicalPairVersions(["v5", "v3"])).toEqual(["v3"]);
  });
});

describe("pairDtoVersion", () => {
  it("maps a pair the way its DTO reports it", () => {
    expect(pairDtoVersion({ version: "v2" })).toBe("v2");
    expect(pairDtoVersion({ version: "v3" })).toBe("v3");
    expect(pairDtoVersion({ version: "v4" })).toBe("v4");
    // Anything else reads as v2, as the DTO has always reported it.
    expect(pairDtoVersion({ version: "v1" as unknown as PairVersion })).toBe("v2");
  });
});

describe("parsePairVersionsQuery", () => {
  it("is no filter when the parameter is absent or blank", () => {
    expect(parsePairVersionsQuery(undefined)).toBeUndefined();
    expect(parsePairVersionsQuery("")).toBeUndefined();
    expect(parsePairVersionsQuery(" , ")).toBeUndefined();
  });

  it("accepts a comma list, the parameter repeated, any case and stray commas", () => {
    expect(parsePairVersionsQuery("v2,v3")).toEqual(["v2", "v3"]);
    expect(parsePairVersionsQuery(" V3 ,v2,")).toEqual(["v2", "v3"]);
    expect(parsePairVersionsQuery(["v3", "v2"])).toEqual(["v2", "v3"]);
    expect(parsePairVersionsQuery("v2,v3,v4")).toBeUndefined();
  });

  it("refuses an unknown version rather than dropping it", () => {
    expect(parsePairVersionsQuery("v5")).toBeNull();
    expect(parsePairVersionsQuery("v2,v5")).toBeNull();
    expect(parsePairVersionsQuery("v2,all")).toBeNull();
    expect(parsePairVersionsQuery(["v2", "v1"])).toBeNull();
  });

  it("refuses a value that is not a string", () => {
    // What Express's query parser makes of ?versions[a]=v2 and ?versions[a][b]=v2.
    expect(parsePairVersionsQuery({ a: "v2" })).toBeNull();
    expect(parsePairVersionsQuery(["v2", { b: "v3" }])).toBeNull();
  });
});
