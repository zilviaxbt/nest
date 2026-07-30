"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import type { ChatChannel } from "@/components/chat/MultiChannelChatPanel";

interface SocialContextValue {
  selectedDmPeer: string | null;
  setSelectedDmPeer: (address: string | null) => void;
  requestedChatChannel: ChatChannel | null;
  openDmWith: (peerAddress: string) => void;
  clearChatChannelRequest: () => void;
}

const SocialContext = createContext<SocialContextValue | null>(null);

export function SocialProvider({ children }: { children: ReactNode }) {
  const [selectedDmPeer, setSelectedDmPeer] = useState<string | null>(null);
  const [requestedChatChannel, setRequestedChatChannel] = useState<ChatChannel | null>(null);

  const openDmWith = useCallback((peerAddress: string) => {
    setSelectedDmPeer(peerAddress);
    setRequestedChatChannel("dm");
  }, []);

  const clearChatChannelRequest = useCallback(() => {
    setRequestedChatChannel(null);
  }, []);

  const value = useMemo(
    () => ({
      selectedDmPeer,
      setSelectedDmPeer,
      requestedChatChannel,
      openDmWith,
      clearChatChannelRequest,
    }),
    [selectedDmPeer, requestedChatChannel, openDmWith, clearChatChannelRequest],
  );

  return <SocialContext.Provider value={value}>{children}</SocialContext.Provider>;
}

export function useSocial(): SocialContextValue {
  const ctx = useContext(SocialContext);
  if (!ctx) throw new Error("useSocial must be used within a <SocialProvider>");
  return ctx;
}
