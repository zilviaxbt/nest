import Link from "next/link";

export function Footer() {
  return (
    <footer className="border-t border-border py-3">
      <div className="container mx-auto px-3 text-center text-xs text-muted-foreground">
        <p>
          MoonWatcher — GalaChain DEX. <Link href="/pairs" className="hover:text-foreground underline">Pairs</Link>
          {" · "}
          <Link href="/launches" className="hover:text-foreground underline">Launches</Link>
          {" · "}
          <Link href="/setup" className="hover:text-foreground underline">Setup</Link>
        </p>
      </div>
    </footer>
  );
}
