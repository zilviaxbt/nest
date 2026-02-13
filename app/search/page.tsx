"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { PairCard } from "@/components/pairs/PairCard";
import { Card, CardContent } from "@/components/ui/card";
import type { Pool } from "@/lib/types";
import type { Token } from "@/lib/types";

function SearchResults() {
  const searchParams = useSearchParams();
  const q = searchParams.get("q") ?? "";
  const [pools, setPools] = useState<Pool[]>([]);
  const [token, setToken] = useState<Token | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!q.trim()) {
      setPools([]);
      setToken(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    fetch(`/api/search?q=${encodeURIComponent(q)}`)
      .then((r) => r.json())
      .then((data) => {
        setPools(data.pools ?? []);
        setToken(data.token ?? null);
      })
      .catch(() => {
        setPools([]);
        setToken(null);
      })
      .finally(() => setLoading(false));
  }, [q]);

  if (!q.trim()) {
    return (
      <p className="text-muted-foreground">Enter a token symbol or address to search.</p>
    );
  }

  if (loading) {
    return (
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <div
            key={i}
            className="h-32 animate-pulse rounded-lg border border-border bg-muted/50"
          />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {token && (
        <Card>
          <CardContent className="pt-4">
            <Link
              href={`/token/${encodeURIComponent(token.asset_id)}`}
              className="font-medium text-primary hover:underline"
            >
              Token: {token.asset_id?.split("/")[0] ?? token.asset_id}
            </Link>
          </CardContent>
        </Card>
      )}
      <div>
        <h2 className="text-lg font-semibold mb-2">Matching pairs</h2>
        {pools.length === 0 && !token ? (
          <p className="text-muted-foreground">No results.</p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {pools.map((pool) => (
              <PairCard key={pool.pool_name} pool={pool} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default function SearchPage() {
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold">Search</h1>
      <Suspense fallback={<p className="text-muted-foreground">Loading...</p>}>
        <SearchResults />
      </Suspense>
    </div>
  );
}
