export type MessagePrivacy = "everyone" | "friends_only";

export interface UserSocialSettings {
  address: string;
  messagePrivacy: MessagePrivacy;
  updatedAt: number;
}

export interface Friendship {
  id: string;
  userA: string;
  userB: string;
  createdAt: number;
}

export type FriendRequestStatus = "pending" | "accepted" | "declined";

export interface FriendRequest {
  id: string;
  fromAddress: string;
  toAddress: string;
  createdAt: number;
  status: FriendRequestStatus;
}

export interface SocialStoreData {
  settings: UserSocialSettings[];
  friendships: Friendship[];
  friendRequests: FriendRequest[];
}

export interface FriendSummary {
  address: string;
  friendsSince: number;
}

export interface FriendsStatusResponse {
  settings: UserSocialSettings;
  friends: FriendSummary[];
  incomingRequests: FriendRequest[];
  outgoingRequests: FriendRequest[];
}
