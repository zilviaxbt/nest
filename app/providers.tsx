"use client";

import { WalletProvider } from "@/lib/wallet/context";
import { ThemeProvider } from "@/components/theme/ThemeProvider";
import { WelcomeTermsModal } from "@/components/legal/WelcomeTermsModal";
import { ChatSocialShell } from "@/components/layout/ChatSocialShell";
import type { ReactNode } from "react";

/**
 * Theme + wallet stay on the critical path. Chat/social context is lightweight
 * and wraps children so SSR HTML can paint; only GlobalChatWidget is ssr:false.
 */
export function Providers({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider>
      <WalletProvider>
        <WelcomeTermsModal />
        <ChatSocialShell>{children}</ChatSocialShell>
      </WalletProvider>
    </ThemeProvider>
  );
}
