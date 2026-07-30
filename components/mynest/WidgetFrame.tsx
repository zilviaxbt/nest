"use client";

import { useState, type ReactNode } from "react";
import { Maximize2, Minimize2 } from "lucide-react";

/**
 * Modular dashboard widget chrome for My Nest. Provides a titled card that fills
 * its grid cell, plus a maximize toggle (fullscreen overlay). Sizing, dragging
 * and resizing are owned by the surrounding tiling grid. Presentation only — the
 * content is supplied as children.
 */
export function WidgetFrame({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  const [maximized, setMaximized] = useState(false);

  return (
    <>
      {maximized ? (
        <div
          className="fixed inset-0 z-[55] bg-black/60 backdrop-blur-sm"
          onClick={() => setMaximized(false)}
        />
      ) : null}
      <section
        className={`flex h-full w-full flex-col overflow-hidden rounded-[26px] border border-border/70 bg-card shadow-xl ${
          maximized ? "fixed inset-3 z-[60] sm:inset-6" : "relative"
        }`}
      >
        <header className="flex shrink-0 items-center gap-2 border-b border-border/50 px-3 py-2.5 sm:px-4">
          <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
          <div className="ml-auto flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => setMaximized((m) => !m)}
              className="rgl-no-drag rounded-md p-1.5 text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground"
              title={maximized ? "Restore" : "Maximize"}
              aria-label={maximized ? "Restore widget" : "Maximize widget"}
            >
              {maximized ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-auto px-3 py-3 sm:px-4">{children}</div>
      </section>
    </>
  );
}
