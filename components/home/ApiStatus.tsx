"use client";

import { useEffect, useState } from "react";

type Health = { ok: boolean; error?: string; detail?: string; url?: string };

export function ApiStatus() {
  const [health, setHealth] = useState<Health | null>(null);

  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => setHealth({ ok: false, error: "Request failed" }));
  }, []);

  if (health === null) return null;

  if (health.ok) {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
        <span className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />
        Live
      </span>
    );
  }

  return (
    <a href="/setup" className="inline-flex items-center gap-1 text-[10px] text-amber-400 hover:underline">
      <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
      Not connected
    </a>
  );
}
