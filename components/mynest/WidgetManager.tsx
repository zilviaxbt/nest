"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { copyText } from "@/lib/clipboard";
import { Check, LayoutGrid, Link2, Plus, X } from "lucide-react";
import { toast } from "@/components/ui/Toaster";
import {
  buildWorkspaceShareHash,
  isStarterWorkspace,
  type Workspace,
} from "@/lib/workspaces";

export type WidgetCatalogEntry = { id: string; label: string };

/**
 * Toolbar dropdown for adding/removing My Nest widgets: toggle any built-in
 * widget's visibility, add/remove extra chart instances, and manage
 * Workspaces — named board presets (docs/AURORA.md → "New features" P2).
 * State is owned by MyNestClient; this is presentation + interaction only
 * (the one local concern is the share-link clipboard write).
 *
 * Component grammar: sm secondary trigger (sans, never uppercase), L2 popover
 * (solid bg-popover, hairline, no shadow) entering per the motion table.
 */
export function WidgetManager({
  catalog,
  hidden,
  extraCharts,
  maxExtraCharts,
  onToggle,
  onAddChart,
  onRemoveChart,
  workspaces,
  onApplyWorkspace,
  onSaveWorkspace,
  onDeleteWorkspace,
}: {
  catalog: WidgetCatalogEntry[];
  hidden: string[];
  extraCharts: string[];
  maxExtraCharts: number;
  onToggle: (id: string) => void;
  onAddChart: () => void;
  onRemoveChart: (id: string) => void;
  /** Starters first, then saved boards (lib/workspaces snapshot). */
  workspaces: readonly Workspace[];
  onApplyWorkspace: (ws: Workspace) => void;
  /** Returns true when the save landed (closes the inline name form). */
  onSaveWorkspace: (name: string) => boolean;
  onDeleteWorkspace: (ws: Workspace) => void;
}) {
  const [open, setOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // The inline name form resets whenever the dropdown closes.
  useEffect(() => {
    if (open) return;
    setNaming(false);
    setName("");
  }, [open]);

  const submitSave = (e: FormEvent) => {
    e.preventDefault();
    if (onSaveWorkspace(name)) {
      setNaming(false);
      setName("");
    }
  };

  const copyShareLink = (ws: Workspace) => {
    const url = `${window.location.origin}/my-nest${buildWorkspaceShareHash(ws)}`;
    copyText(url)
      .then(() =>
        toast({
          kind: "confirm",
          label: "Link copied",
          message: `Anyone opening it gets “${ws.name}” added to their workspaces.`,
        })
      )
      .catch(() =>
        toast({
          kind: "error",
          label: "Copy failed",
          message: "The clipboard refused the workspace link.",
        })
      );
  };

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="true"
        aria-expanded={open}
        className={`rgl-no-drag inline-flex h-8 items-center gap-1.5 rounded border px-3 text-[12px] font-semibold transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background active:translate-y-px ${
          open
            ? "border-primary/50 bg-primary/[0.06] text-foreground"
            : "border-border bg-secondary/50 text-foreground hover:bg-secondary"
        }`}
        title="Add or remove dashboard widgets"
      >
        <LayoutGrid className="h-3.5 w-3.5" />
        Widgets
      </button>

      {open ? (
        <div className="l2-cast animate-dropdown-in absolute right-0 z-[70] mt-2 w-64 overflow-hidden rounded border border-border bg-popover">
          <p className="terminal-title border-b border-border px-3 py-2">
            Dashboard widgets
          </p>

          <ul className="max-h-60 overflow-y-auto py-1">
            {catalog.map((w) => {
              const shown = !hidden.includes(w.id);
              return (
                <li key={w.id}>
                  <button
                    type="button"
                    onClick={() => onToggle(w.id)}
                    aria-pressed={shown}
                    className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[12px] text-foreground/90 transition-colors duration-150 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                  >
                    {w.label}
                    <span
                      aria-hidden
                      className={`flex h-3.5 w-3.5 items-center justify-center rounded-sm border transition-colors duration-150 ${
                        shown
                          ? "border-primary bg-primary/15 text-primary"
                          : "border-border text-transparent"
                      }`}
                    >
                      <Check className="h-2.5 w-2.5" strokeWidth={3} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>

          <div className="border-t border-border py-1">
            {extraCharts.map((id, i) => (
              <div
                key={id}
                className="flex items-center justify-between gap-2 px-3 py-1.5 text-[12px] text-foreground/90"
              >
                Chart {i + 2}
                <button
                  type="button"
                  onClick={() => onRemoveChart(id)}
                  aria-label={`Remove chart ${i + 2}`}
                  className="rounded-sm p-0.5 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={onAddChart}
              disabled={extraCharts.length >= maxExtraCharts}
              className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[12px] font-medium text-primary transition-colors duration-150 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40"
            >
              <Plus className="h-3 w-3" />
              Add chart
              {extraCharts.length >= maxExtraCharts ? " (max)" : ""}
            </button>
          </div>

          {/* Workspaces — named board presets. Applying swaps layout + widget
              prefs; the link chip exports via URL fragment; starters ship
              with the platform and cannot be deleted ("real or absent": no
              disabled delete button — the control is simply not there). */}
          <div className="border-t border-border py-1">
            <p className="terminal-title px-3 pb-1 pt-1.5">Workspaces</p>
            <ul className="max-h-52 overflow-y-auto">
              {workspaces.map((ws) => {
                const starter = isStarterWorkspace(ws);
                return (
                  <li key={ws.id} className="flex items-center gap-0.5 pl-3 pr-2">
                    <button
                      type="button"
                      onClick={() => onApplyWorkspace(ws)}
                      className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left text-[12px] text-foreground/90 transition-colors duration-150 hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                      title={`Apply the “${ws.name}” workspace to this board`}
                    >
                      <span className="truncate px-1">{ws.name}</span>
                      {starter ? (
                        <span className="num shrink-0 text-[9px] text-muted-foreground/60">
                          starter
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      onClick={() => copyShareLink(ws)}
                      aria-label={`Copy a share link for ${ws.name}`}
                      title="Copy share link"
                      className="rounded-sm p-1 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                    >
                      <Link2 className="h-3 w-3" />
                    </button>
                    {!starter ? (
                      <button
                        type="button"
                        onClick={() => onDeleteWorkspace(ws)}
                        aria-label={`Delete workspace ${ws.name}`}
                        title="Delete workspace"
                        className="rounded-sm p-1 text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {naming ? (
              <form onSubmit={submitSave} className="flex items-center gap-1.5 px-3 py-1.5">
                <input
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={40}
                  placeholder="Workspace name"
                  aria-label="Workspace name"
                  className="h-7 w-full min-w-0 flex-1 rounded border border-border bg-input px-2 text-[12px] text-foreground placeholder:text-muted-foreground/60 focus:border-primary/60 focus:outline-none focus:ring-1 focus:ring-primary/30"
                />
                <button
                  type="submit"
                  className="h-7 shrink-0 rounded border border-btn/50 bg-transparent px-2.5 text-[12px] font-semibold text-btn-ink transition-colors duration-150 hover:border-primary hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:translate-y-px disabled:pointer-events-none disabled:opacity-40"
                  disabled={!name.trim()}
                >
                  Save
                </button>
              </form>
            ) : (
              <button
                type="button"
                onClick={() => setNaming(true)}
                className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[12px] font-medium text-primary transition-colors duration-150 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                title="Save this board's layout and widgets as a workspace (same name overwrites)"
              >
                <Plus className="h-3 w-3" />
                Save current as…
              </button>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
