"use client";

import { DensityToggle } from "@/components/layout/DensityToggle";
import { useTheme } from "@/components/theme/ThemeProvider";
import { SYSTEM_THEME_ID, getTheme, getThemeShelves, type Theme } from "@/lib/themes";

/** Two-ring seed swatch (bg canvas + brand dot) — token-free, registry-fed. */
function ThemeSwatch({ theme }: { theme: Theme }) {
  return (
    <span
      aria-hidden
      className="h-3 w-3 shrink-0 rounded-full border border-border"
      style={{ backgroundColor: theme.swatch.bg }}
    >
      <span
        className="block h-full w-full scale-50 rounded-full"
        style={{ backgroundColor: theme.swatch.accent }}
      />
    </span>
  );
}

function CheckMark() {
  return (
    <svg
      className="h-3.5 w-3.5 shrink-0 text-primary"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function ThemeRow({
  active,
  onClick,
  title,
  swatch,
  label,
  sub,
}: {
  active: boolean;
  onClick: () => void;
  title?: string;
  swatch: React.ReactNode;
  label: string;
  sub?: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      title={title}
      onClick={onClick}
      className={`flex w-full items-center gap-2.5 rounded px-2.5 py-2 text-left text-[12px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 ${
        active
          ? "heat-edge-primary bg-primary/[0.10] text-foreground"
          : "text-muted-foreground hover:bg-primary/[0.06] hover:text-foreground"
      }`}
    >
      {swatch}
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{label}</span>
        {sub ? (
          <span className="block truncate text-[10px] text-muted-foreground">
            {sub}
          </span>
        ) : null}
      </span>
      {active ? <CheckMark /> : null}
    </button>
  );
}

export function AppSettingsPanel({ onClose }: { onClose: () => void }) {
  const { preference, systemPair, setTheme } = useTheme();
  const shelves = getThemeShelves();
  const pairLight = systemPair ? getTheme(systemPair.light) : undefined;
  const pairDark = systemPair ? getTheme(systemPair.dark) : undefined;

  return (
    <div
      role="dialog"
      aria-label="App settings"
      className="l2-cast absolute right-0 z-[100] mt-2 w-[min(calc(var(--screen-w)_-_1.5rem),20rem)] overflow-hidden rounded border border-border bg-popover"
    >
      <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3.5">
        <div>
          <p className="text-sm font-semibold text-foreground">App settings</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Configurable parameters
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close settings"
          className="rounded p-1 text-muted-foreground transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <svg
            className="h-4 w-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="M18 6L6 18" />
            <path d="M6 6l12 12" />
          </svg>
        </button>
      </div>

      <div className="max-h-[min(70vh,26rem)] overflow-y-auto px-4 py-3">
        {/* Table density — hidden below `sm` like the control it replaced:
            mobile forces Dense (globals.css), so showing it there would be
            a fake affordance. */}
        <div className="mb-3 hidden sm:block">
          <p className="terminal-title mb-2">Table density</p>
          <DensityToggle />
        </div>

        <div role="radiogroup" aria-label="Theme">
        {systemPair && pairLight && pairDark ? (
          <div className="mb-3">
            <p className="terminal-title mb-2">Appearance</p>
            <ThemeRow
              active={preference === SYSTEM_THEME_ID}
              onClick={() => setTheme(SYSTEM_THEME_ID)}
              title={`Follows your OS color scheme: ${pairLight.label} in light, ${pairDark.label} in dark.`}
              label="System"
              sub={`${pairLight.label} ⇄ ${pairDark.label}`}
              swatch={
                <span
                  aria-hidden
                  className="h-3 w-3 shrink-0 rounded-full border border-border"
                  style={{
                    background: `linear-gradient(90deg, ${pairLight.swatch.bg} 50%, ${pairDark.swatch.bg} 50%)`,
                  }}
                />
              }
            />
          </div>
        ) : null}

        {shelves.map((shelf) => (
          <div key={shelf.id} className="mb-3 last:mb-0">
            <p className="terminal-title mb-2">{shelf.label}</p>
            <div className="space-y-0.5">
              {shelf.themes.map((t) => (
                <ThemeRow
                  key={t.id}
                  active={preference === t.id}
                  onClick={() => setTheme(t.id)}
                  title={t.description}
                  label={t.label}
                  swatch={<ThemeSwatch theme={t} />}
                />
              ))}
            </div>
          </div>
        ))}
        </div>
      </div>
    </div>
  );
}
