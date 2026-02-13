export default function FirstTimePage() {
  return (
    <div className="flex flex-col items-center justify-center py-32 gap-4">
      <div className="rounded-full bg-primary/10 p-5">
        <svg className="h-12 w-12 text-primary" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="10" />
          <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
          <path d="M12 17h.01" />
        </svg>
      </div>
      <h1 className="text-lg font-bold text-foreground">Welcome to MoonWatcher</h1>
      <p className="text-sm text-muted-foreground text-center max-w-md">
        New to GalaChain DeFi? This guide will walk you through everything you need to know to get started.
      </p>
      <span className="text-xs text-primary border border-primary/30 rounded-full px-3 py-1 font-medium">
        Coming Soon
      </span>
    </div>
  );
}
