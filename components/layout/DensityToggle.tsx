"use client";

import { DENSITIES, setDensity } from "@/lib/density";
import { useDensity } from "@/lib/hooks/useDensity";

/**
 * Table-density segmented control wired to lib/density.ts, hosted in the
 * header's App settings panel (AppSettingsPanel) and on detail surfaces
 * that render their own strip. Switching stamps `<html data-density>` +
 * persists to localStorage; tables re-skin live through the
 * `--row-h`/`--table-fs` CSS vars.
 *
 * Hidden below `sm` — mobile forces Dense (the globals.css media override),
 * so the control would be a fake affordance there ("every control is real
 * or absent").
 */
export function DensityToggle() {
  const density = useDensity();

  return (
    <div
      role="group"
      aria-label="Table density"
      className="hidden items-center rounded border border-border p-0.5 sm:inline-flex"
    >
      {DENSITIES.map((level) => {
        const active = level.id === density;
        return (
          <button
            key={level.id}
            type="button"
            aria-pressed={active}
            onClick={() => setDensity(level.id)}
            className={`h-7 rounded px-3 text-[12px] font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
              active
                ? "bg-secondary text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {level.label}
          </button>
        );
      })}
    </div>
  );
}
