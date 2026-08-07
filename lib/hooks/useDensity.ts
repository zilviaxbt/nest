"use client";

/**
 * React bindings for the density registry (lib/density.ts). Rendered geometry
 * (row height, table font size) flows through CSS vars and needs no JS — these
 * hooks exist for the pieces that BRANCH on density, like the delta ladder's
 * chip step (lib/market-format's DECISION D5 collapse).
 */

import { useEffect, useState, useSyncExternalStore } from "react";
import {
  DEFAULT_DENSITY,
  getDensity,
  subscribeDensity,
  type DensityLevel,
} from "@/lib/density";

const getServerDensity = () => DEFAULT_DENSITY;

/** The persisted density level on `<html data-density>`, live-updating. */
export function useDensity(): DensityLevel {
  return useSyncExternalStore(subscribeDensity, getDensity, getServerDensity);
}

/**
 * Must match the `max-width` block in app/globals.css that forces Dense
 * values below the `sm` breakpoint (Wave 1 acceptance: mobile forces Dense).
 */
const MOBILE_QUERY = "(max-width: 639.98px)";

/**
 * The density a table actually renders at: the persisted level, except below
 * `sm`, where Comfortable is forced down to Dense — the JS mirror of the CSS
 * `--row-h`/`--table-fs` override, so density-branching UI (ladder chips)
 * agrees with the geometry. SSR/first paint assumes desktop; the ladder
 * corrects after hydration without touching row heights (those are pure CSS).
 */
export function useEffectiveTableDensity(): DensityLevel {
  const density = useDensity();
  const [mobile, setMobile] = useState(false);

  useEffect(() => {
    const mql = window.matchMedia(MOBILE_QUERY);
    const update = () => setMobile(mql.matches);
    update();
    mql.addEventListener("change", update);
    return () => mql.removeEventListener("change", update);
  }, []);

  return mobile && density === "comfortable" ? "dense" : density;
}
