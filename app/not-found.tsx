import Link from "next/link";

export default function NotFound() {
  return (
    <div className="flex flex-col items-center justify-center py-20 gap-3">
      <h1 className="text-lg font-bold text-foreground">404</h1>
      <p className="text-xs text-muted-foreground">Page not found</p>
      <Link href="/screener" className="text-xs text-primary hover:underline">
        Back to screener
      </Link>
    </div>
  );
}
