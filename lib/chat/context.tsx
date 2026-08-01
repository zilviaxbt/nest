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
  /**
   * Monotonic counter: each bump asks the floating chat widget to open.
   * A counter rather than a boolean so repeated requests (e.g. the user closed
   * the widget, then clicks "Send message" again) always re-open it.
   */
  widgetOpenRequestId: number;
  /** Ask the floating chat widget to open (no-op when already open). */
  openChatWidget: () => void;
}

const ChatContext = createContext<ChatContextValue | null>(null);

export function ChatProvider({ children }: { children: ReactNode }) {
  const [pairRoom, setPairRoomState] = useState<PairChatRoom | null>(null);
  const [widgetOpenRequestId, setWidgetOpenRequestId] = useState(0);

  const setPairRoom = useCallback((room: PairChatRoom | null) => {
    setPairRoomState(room);
  }, []);

  const openChatWidget = useCallback(() => {
    setWidgetOpenRequestId((n) => n + 1);
  }, []);

  const value = useMemo(
    () => ({ pairRoom, setPairRoom, widgetOpenRequestId, openChatWidget }),
    [pairRoom, setPairRoom, widgetOpenRequestId, openChatWidget],
  );

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>;
}

export function useChat(): ChatContextValue {
  const ctx = useContext(ChatContext);
  if (!ctx) throw new Error("useChat must be used within a <ChatProvider>");
  return ctx;
}
