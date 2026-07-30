"use client";

import { useEffect, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { PremiumGate } from "@/components/PremiumGate";
import { NestMapsShell } from "@/components/maps/NestMapsLayout";
import {
  DEMO_WALLET,
  NestMapsProvider,
  useNestMaps,
} from "@/lib/maps/hooks/useNestMapsStore";
import type { ViewMode } from "@/lib/maps/types";

function NestMapsInner() {
  const { loadGraph, viewMode, centerAddress, isSourceHydrated } = useNestMaps();
  const searchParams = useSearchParams();
  const initialized = useRef(false);

  useEffect(() => {
    if (!isSourceHydrated || initialized.current) return;
    initialized.current = true;

    const addressParam = searchParams.get("address");
    const modeParam = searchParams.get("mode") as ViewMode | null;
    const tokenParam = searchParams.get("token");

    const address = addressParam ?? tokenParam ?? centerAddress ?? DEMO_WALLET;
    const mode: ViewMode =
      modeParam ?? (tokenParam ? "token" : viewMode);

    void loadGraph(address, mode);
  }, [searchParams, loadGraph, viewMode, centerAddress, isSourceHydrated]);

  return <NestMapsShell />;
}

export default function NestMapsClient() {
  const searchParams = useSearchParams();
  const initialAddress =
    searchParams.get("address") ??
    searchParams.get("token") ??
    DEMO_WALLET;
  const initialMode: ViewMode =
    searchParams.get("mode") === "token" || searchParams.get("token")
      ? "token"
      : "wallet";

  return (
    <NestMapsProvider initialAddress={initialAddress} initialMode={initialMode}>
      <PremiumGate
        featureName="Nest Maps"
        description="Nest Maps is a premium blockchain investigation platform for exploring wallet networks, token holder distribution, and on-chain relationships."
      />
      <NestMapsInner />
    </NestMapsProvider>
  );
}
