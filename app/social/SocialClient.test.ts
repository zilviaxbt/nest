/**
 * The Moderation card is the only way into ModerationPanel, and the panel asks
 * for a wallet signature as soon as it mounts when no chat session is stored.
 * Pinned here: only the wallet that may moderate sees the card, and the card
 * mounts closed, with the panel behind its button. That it also comes back
 * closed after the dev wallet leaves and returns rests on the card unmounting
 * whenever it hides (see ModerationCard); changing wallets under a mounted
 * page needs a DOM renderer, and this suite runs in node without one.
 */

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { getPublicChatDevWallet } from "@/lib/chat/dev-wallet";

import { SocialClient } from "./SocialClient";

const wallet = vi.hoisted(() => ({ address: null as string | null }));

vi.mock("@/lib/wallet/context", () => ({
  useWallet: () => ({
    address: wallet.address,
    isConnected: wallet.address !== null,
    isConnecting: false,
  }),
}));

// The cards around the Moderation card bring their own wallet, network and
// dialog dependencies, which are beside the point here, so they render nothing.
vi.mock("@/components/social/FriendsPanel", () => ({ FriendsPanel: () => null }));
vi.mock("@/components/social/ProfileEditor", () => ({ ProfileEditor: () => null }));
vi.mock("@/components/social/ProfileDirectory", () => ({ ProfileDirectory: () => null }));
vi.mock("@/components/wallet/WalletConnectModal", () => ({ WalletConnectModal: () => null }));
vi.mock("@/components/moderation/ModerationPanel", () => ({
  ModerationPanel: () => "moderation panel mounted",
}));

const OTHER_WALLET = "0x1111111111111111111111111111111111111111";

function renderFor(address: string | null): string {
  wallet.address = address;
  return renderToStaticMarkup(
    createElement(SocialClient, { directoryItems: [], directoryTotal: 0 }),
  );
}

describe("SocialClient moderation card", () => {
  it("shows the dev wallet the card closed, with the panel behind a click", () => {
    const html = renderFor(getPublicChatDevWallet());
    expect(html).toContain(">Moderation</h2>");
    expect(html).toContain("Open moderation tools");
    expect(html).not.toContain("moderation panel mounted");
  });

  it("is not shown to a wallet that cannot moderate", () => {
    const html = renderFor(OTHER_WALLET);
    expect(html).toContain(">Friends</h2>");
    expect(html).not.toContain(">Moderation</h2>");
    expect(html).not.toContain("Open moderation tools");
  });

  it("is not shown before a wallet connects", () => {
    const html = renderFor(null);
    expect(html).toContain("Connect your wallet");
    expect(html).not.toContain(">Moderation</h2>");
  });
});
