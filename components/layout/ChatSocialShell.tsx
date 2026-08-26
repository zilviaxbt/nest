"use client";

import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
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
 *
 * The marketing landing at `/` gets no chat launcher (owner ruling 2026-08-26),
 * matching AppShell's own isMarketing split. Deciding it here rather than inside
 * the widget means the chat bundle is never even fetched on the page most first
 * visitors land on. This is the ONE place that decision lives.
 */
export function ChatSocialShell({ children }: { children: ReactNode }) {
  const isMarketing = usePathname() === "/";
  return (
    <ChatProvider>
      <SocialProvider>
        {children}
        {isMarketing ? null : <GlobalChatWidget />}
      </SocialProvider>
    </ChatProvider>
  );
}
