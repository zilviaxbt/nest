import { describe, expect, it } from "vitest";

import { deriveSendMessageState } from "./message-button-state";

const PROFILE = "0x00000000000000000000000000000000000000aa";

describe("deriveSendMessageState", () => {
  it("no wallet → not-connected", () => {
    expect(deriveSendMessageState(null, PROFILE)).toBe("not-connected");
    expect(deriveSendMessageState(undefined, PROFILE)).toBe("not-connected");
    expect(deriveSendMessageState("", PROFILE)).toBe("not-connected");
  });

  it("viewing your own profile → self, case-insensitively", () => {
    expect(deriveSendMessageState(PROFILE, PROFILE)).toBe("self");
    expect(deriveSendMessageState(PROFILE.toUpperCase().replace("0X", "0x"), PROFILE)).toBe("self");
  });

  it("anyone else → ready, regardless of friend state (routing is recipient-side)", () => {
    expect(
      deriveSendMessageState("0x00000000000000000000000000000000000000bb", PROFILE),
    ).toBe("ready");
  });
});
