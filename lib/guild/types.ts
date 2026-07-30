export interface Guild {
  id: string;
  name: string;
  createdBy: string;
  createdAt: number;
  members: string[];
}

export type GuildInviteStatus = "pending" | "accepted" | "declined";

export interface GuildInvite {
  id: string;
  guildId: string;
  toAddress: string;
  fromAddress: string;
  createdAt: number;
  status: GuildInviteStatus;
}

export type GuildJoinRequestStatus = "pending" | "accepted" | "declined";

export interface GuildJoinRequest {
  id: string;
  guildId: string;
  fromAddress: string;
  createdAt: number;
  status: GuildJoinRequestStatus;
}

export interface GuildStoreData {
  guilds: Guild[];
  invites: GuildInvite[];
  joinRequests: GuildJoinRequest[];
}

export interface GuildPublicSummary {
  id: string;
  name: string;
  memberCount: number;
}

export interface GuildMemberView {
  guild: Guild;
  isFounder: boolean;
  chatRoomId: string;
}

export interface GuildStatusResponse {
  eligibleToCreate: boolean;
  holdingUsd: number | null;
  requiredUsd: number;
  devBypass?: boolean;
  guild: GuildMemberView | null;
  pendingInvites: Array<GuildInvite & { guildName: string }>;
  sentInvites: Array<GuildInvite & { guildName: string; toAddress: string }>;
  pendingJoinRequests: Array<GuildJoinRequest & { guildName: string; fromAddress: string }>;
  myJoinRequests: Array<GuildJoinRequest & { guildName: string }>;
}
