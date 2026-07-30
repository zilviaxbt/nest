"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export interface PairChatRoom {
  id: string;
  label: string;
}

interface ChatContextValue {
  pairRoom: PairChatRoom | null;
  setPairRoom: (room: PairChatRoom | null) => void;
}

const ChatContext = createContext<ChatContextValue | null>(null);

export function ChatProvider({ children }: { children: ReactNode }) {
  const [pairRoom, setPairRoomState] = useState<PairChatRoom | null>(null);

  const setPairRoom = useCallback((room: PairChatRoom | null) => {
    setPairRoomState(room);
  }, []);

  const value = useMemo(
    () => ({ pairRoom, setPairRoom }),
    [pairRoom, setPairRoom],
  );

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>;
}

export function useChat(): ChatContextValue {
  const ctx = useContext(ChatContext);
  if (!ctx) throw new Error("useChat must be used within a <ChatProvider>");
  return ctx;
}
