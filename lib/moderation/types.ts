export type RestrictionKind = "mute" | "ban";

export interface ChatRestriction {
  address: string;
  kind: RestrictionKind;
  reason: string | null;
  createdBy: string;
  createdAt: number;
}

export interface ModerationStoreData {
  /** Wallets that can mute/ban (in addition to the configured dev wallet). */
  modWallets: string[];
  restrictions: ChatRestriction[];
}

export interface WalletModerationStatus {
  address: string;
  muted: boolean;
  banned: boolean;
}
