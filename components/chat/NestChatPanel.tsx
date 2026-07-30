"use client";

import { MultiChannelChatPanel } from "@/components/chat/MultiChannelChatPanel";

/** Full multi-channel chat for My Nest dashboard widgets. */
export function NestChatPanel() {
  return (
    <div className="-mx-1 flex h-full min-h-[280px] flex-col">
      <MultiChannelChatPanel embedded />
    </div>
  );
}
