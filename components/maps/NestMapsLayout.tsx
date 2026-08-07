"use client";

import { ReactFlowProvider } from "@xyflow/react";
import { DataSourceToggle } from "@/components/maps/DataSourceToggle";
import { FilterPanel } from "@/components/maps/FilterPanel";
import { GraphCanvas } from "@/components/maps/GraphCanvas";
import { InspectorPanel } from "@/components/maps/InspectorPanel";
import { TimelinePanel } from "@/components/maps/TimelinePanel";
import { Toolbar } from "@/components/maps/Toolbar";
import { usePanelResize } from "@/lib/maps/hooks/useNestGraph";
import { cn } from "@/lib/utils";

export function NestMapsLayout() {
  const { width, onMouseDown, dragging } = usePanelResize(380);

  return (
    <div
      data-surface="solid"
      className="relative flex h-[calc(100vh-3rem)] flex-col overflow-hidden bg-background"
    >
      <DataSourceToggle />

      <div className="relative flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1">
          <GraphCanvas />
          <Toolbar />
          <FilterPanel />
        </div>

        <div
          role="separator"
          aria-orientation="vertical"
          onMouseDown={onMouseDown}
          className={cn(
            "w-1 shrink-0 cursor-col-resize bg-border/40 transition-colors hover:bg-primary/40",
            dragging && "bg-primary/60",
          )}
        />

        <InspectorPanel width={width} />
      </div>

      <TimelinePanel height={140} />
    </div>
  );
}

export function NestMapsShell() {
  return (
    <ReactFlowProvider>
      <NestMapsLayout />
    </ReactFlowProvider>
  );
}
