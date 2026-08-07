"use client";

import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { StoredLogDto } from "@/lib/explorer/types";
import { shortenAddress } from "@/lib/explorer/format";
import { cn } from "@/lib/utils";
import { EmptyState } from "./ui/primitives";

function LogRow({ log }: { log: StoredLogDto }) {
  const [open, setOpen] = useState(false);
  const topics = [log.topic0, log.topic1, log.topic2, log.topic3].filter(Boolean) as string[];
  return (
    <div className="rounded border border-border/60 bg-background/40">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors duration-150 hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {open ? <ChevronDown className="h-4 w-4 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
        <span className="num rounded border border-border bg-card/60 px-1.5 text-[10px] text-muted-foreground">#{log.logIndex}</span>
        <span className="text-[13px] font-medium text-foreground">{log.eventName ?? "Unknown event"}</span>
        <span className="ml-auto font-mono text-xs text-muted-foreground" title={log.address}>{shortenAddress(log.address, 5)}</span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-border/60 px-3 py-2.5 text-xs">
          <div>
            <p className="terminal-title mb-1">Emitter</p>
            <p className="font-mono break-all text-foreground">{log.address}</p>
          </div>
          {topics.length > 0 && (
            <div>
              <p className="terminal-title mb-1">Topics</p>
              <ol className="space-y-1">
                {topics.map((t, i) => (
                  <li key={i} className="flex gap-2">
                    <span className="num shrink-0 text-muted-foreground">[{i}]</span>
                    <span className="font-mono break-all text-foreground">{t}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}
          {log.decoded != null && (
            <div>
              <p className="terminal-title mb-1">Decoded {log.decoder ? `(${log.decoder})` : ""}</p>
              <pre className="overflow-x-auto rounded bg-muted/40 p-2 font-mono text-[11px] text-foreground">{JSON.stringify(log.decoded, null, 2)}</pre>
            </div>
          )}
          {log.data && log.data !== "0x" && (
            <div>
              <p className="terminal-title mb-1">Data</p>
              <p className="font-mono break-all text-muted-foreground">{log.data}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function EventLogViewer({ logs }: { logs: StoredLogDto[] }) {
  const [showRaw, setShowRaw] = useState(false);
  const decoded = logs.filter((l) => l.eventName);
  const shown = showRaw ? logs : decoded.length > 0 ? decoded : logs;
  if (!logs.length) return <EmptyState title="No event logs" description="This transaction did not emit any logs." />;
  return (
    <div className="space-y-2">
      {decoded.length > 0 && decoded.length < logs.length && (
        <button
          type="button"
          onClick={() => setShowRaw((s) => !s)}
          className={cn("text-xs text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50")}
        >
          {showRaw ? `Show decoded only (${decoded.length})` : `Show all logs (${logs.length})`}
        </button>
      )}
      {shown.map((l) => (
        <LogRow key={`${l.txHash}-${l.logIndex}`} log={l} />
      ))}
    </div>
  );
}
