import { telegramUrl, xUrl } from "@/lib/profile/social-links";
import type { ProfileLinks } from "@/lib/profile/types";
import { cn } from "@/lib/utils";

/**
 * Owner-declared social icons for a profile: X (Twitter) and Telegram.
 *
 * SECURITY: hrefs are CONSTRUCTED from the stored, validated handle via
 * xUrl/telegramUrl — a user-supplied URL is never rendered as a link. The
 * wallet is signature-verified but these handles are only claims by that
 * owner, so every link carries the "Owner-declared — not verified by Nest"
 * tooltip and must never look platform-verified.
 *
 * Pure presentational (no hooks) — safe in server and client trees. Glyphs
 * follow the app/contactus/page.tsx inline-SVG idiom.
 */
export function ProfileSocialLinks({
  links,
  size = 16,
  className,
}: {
  links: ProfileLinks | undefined;
  /** Icon edge in px (~16 in profile cards, smaller in dense lists). */
  size?: number;
  className?: string;
}) {
  const x = links?.x;
  const telegram = links?.telegram;
  if (!x && !telegram) return null;

  return (
    <span className={cn("flex items-center gap-2", className)}>
      {x ? (
        <SocialIconLink
          href={xUrl(x)}
          label={`@${x} on X`}
          size={size}
          path="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"
        />
      ) : null}
      {telegram ? (
        <SocialIconLink
          href={telegramUrl(telegram)}
          label={`@${telegram} on Telegram`}
          size={size}
          path="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.479.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"
        />
      ) : null}
    </span>
  );
}

/** One outbound icon link with the declared-not-verified tooltip. */
function SocialIconLink({
  href,
  label,
  size,
  path,
}: {
  href: string;
  label: string;
  size: number;
  path: string;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      title={`${label} — Owner-declared — not verified by Nest`}
      aria-label={`${label} (owner-declared, not verified by Nest)`}
      className="shrink-0 text-muted-foreground transition-colors hover:text-foreground"
    >
      <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
        <path d={path} />
      </svg>
    </a>
  );
}
