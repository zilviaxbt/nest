"use client";

import dynamic from "next/dynamic";
import { ChatProvider } from "@/lib/chat/context";
import { SocialProvider } from "@/lib/social/context";
import type { ReactNode } from "react";

/** Heavy chat UI — loaded after hydration so it never blocks SSR of page children. */
const GlobalChatWidget = dynamic(
  () => import("@/components/chat/GlobalChatWidget").then((m) => m.GlobalChatWidget),
  { ssr: false },
);

/**
 * Lightweight chat/social context wraps the app so pair pages can call useChat.
 * The global chat widget is a sibling dynamic import — not a parent of {children}.
 */
export function ChatSocialShell({ children }: { children: ReactNode }) {
  return (
    <ChatProvider>
      <SocialProvider>
        {children}
        <GlobalChatWidget />
      </SocialProvider>
    </ChatProvider>
  );
}
