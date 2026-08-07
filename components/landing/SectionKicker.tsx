/** Numbered chapter marker — the page-wide section grammar ("01 / THE OLD WAY"). */
export function SectionKicker({
  num,
  title,
  className = "",
}: {
  num: string;
  title: string;
  className?: string;
}) {
  return (
    <p className={`flex items-center gap-2 font-mono text-xs tracking-[0.2em] ${className}`}>
      <span className="text-primary">{num}</span>
      <span className="text-muted-foreground">/ {title}</span>
    </p>
  );
}
