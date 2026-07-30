"use client";

import { useTheme } from "@/components/theme/ThemeProvider";

export function AppSettingsPanel({ onClose }: { onClose: () => void }) {
  const { themeId, themes, setTheme } = useTheme();

  return (
    <div
      role="dialog"
      aria-label="App settings"
      className="absolute right-0 z-[100] mt-2 w-[min(100vw-1.5rem,20rem)] overflow-hidden rounded-2xl border border-border bg-card shadow-2xl"
    >
      <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3.5">
        <div>
          <p className="text-sm font-semibold text-foreground">App settings</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">Configurable parameters</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close settings"
          className="rounded-lg p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M18 6L6 18" />
            <path d="M6 6l12 12" />
          </svg>
        </button>
      </div>

      <div className="px-4 py-3">
        <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/70">
          Appearance
        </p>
        <div className="space-y-0.5" role="radiogroup" aria-label="Theme">
          {themes.map((t) => {
            const active = t.id === themeId;
            return (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={active}
                title={t.description}
                onClick={() => setTheme(t.id)}
                className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[12px] transition-colors ${
                  active
                    ? "bg-muted/60 text-foreground"
                    : "text-muted-foreground hover:bg-muted/40 hover:text-foreground"
                }`}
              >
                <span
                  className="h-3 w-3 shrink-0 rounded-full ring-1 ring-inset ring-white/10"
                  style={{ backgroundColor: t.swatch.accent }}
                />
                <span className="min-w-0 flex-1 truncate font-medium">{t.label}</span>
                {active ? (
                  <svg
                    className="h-3.5 w-3.5 shrink-0 text-primary"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                  >
                    <path d="M20 6 9 17l-5-5" />
                  </svg>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
