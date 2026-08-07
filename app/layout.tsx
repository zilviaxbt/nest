import type { Metadata } from "next";
import localFont from "next/font/local";
import { Geist_Mono } from "next/font/google";
import "./globals.css";
import { AppShell } from "@/components/layout/AppShell";
import { Providers } from "./providers";
import {
  DEFAULT_THEME_ID,
  SYSTEM_THEME_ID,
  SYSTEM_THEME_PAIR,
  THEME_STORAGE_KEY,
} from "@/lib/themes";

/** Satoshi (Fontshare) — geometric grotesque used across Nest UI. */
const satoshi = localFont({
  src: [
    {
      path: "./fonts/Satoshi-Regular.woff2",
      weight: "400",
      style: "normal",
    },
    {
      path: "./fonts/Satoshi-Medium.woff2",
      weight: "500",
      style: "normal",
    },
    {
      path: "./fonts/Satoshi-Bold.woff2",
      weight: "600",
      style: "normal",
    },
    {
      path: "./fonts/Satoshi-Bold.woff2",
      weight: "700",
      style: "normal",
    },
  ],
  variable: "--font-satoshi",
  display: "swap",
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
  display: "swap",
});

/**
 * Clash Display (Fontshare) — the pit-board voice, SHOUTED things only.
 * Access is leashed to the `font-display` utility on enumerated surfaces
 * (docs/AURORA.md → Typography). preload:false — it never renders above
 * the fold on app routes.
 */
const clashDisplay = localFont({
  src: [
    {
      path: "./fonts/ClashDisplay-Medium.woff2",
      weight: "500",
      style: "normal",
    },
    {
      path: "./fonts/ClashDisplay-Semibold.woff2",
      weight: "600",
      style: "normal",
    },
  ],
  variable: "--font-clash",
  display: "swap",
  preload: false,
});

export const metadata: Metadata = {
  title: "Nest — Blockchain Analytics",
  description:
    "Track tokens, pairs, and wallets on Robinhood Chain and other EVM networks.",
  openGraph: {
    title: "Nest — Blockchain Analytics",
    description: "Chain-agnostic analytics for Robinhood Chain and EVM networks.",
  },
};

// Applies the persisted theme to <html> before paint so there's no flash of
// the default theme. A persisted "system" preference resolves through
// prefers-color-scheme to the registry's light⇄dark pair (daybreak ⇄
// midnight-amber) — both directions, still pre-paint. An unknown/absent value
// falls back to the default, which also matches the `:root` block in
// globals.css. Ids are baked from lib/themes.ts at render time so the script
// can never drift from the registry.
const themeInitScript = [
  `(function(){var d=${JSON.stringify(DEFAULT_THEME_ID)};try{`,
  `var t=localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)});`,
  SYSTEM_THEME_PAIR
    ? `if(t===${JSON.stringify(SYSTEM_THEME_ID)}){t=window.matchMedia("(prefers-color-scheme: light)").matches?${JSON.stringify(SYSTEM_THEME_PAIR.light)}:${JSON.stringify(SYSTEM_THEME_PAIR.dark)};}`
    : "",
  `document.documentElement.setAttribute("data-theme",t||d);`,
  `}catch(e){document.documentElement.setAttribute("data-theme",d);}})();`,
].join("");

// Same no-flash pattern for table density (Aurora density system; levels and
// storage key live in lib/density.ts). Unknown/absent values fall back to
// "comfortable", matching the `:root` --row-h fallback in globals.css.
const densityInitScript = `(function(){try{var d=localStorage.getItem("nest-density");document.documentElement.setAttribute("data-density",d==="dense"||d==="pit"?d:"comfortable");}catch(e){document.documentElement.setAttribute("data-density","comfortable");}})();`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className="dark"
      data-theme="midnight-amber"
      data-density="comfortable"
      suppressHydrationWarning
    >
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: themeInitScript + densityInitScript,
          }}
        />
      </head>
      <body
        className={`${satoshi.variable} ${geistMono.variable} ${clashDisplay.variable} font-sans antialiased min-h-screen`}
      >
        <Providers>
          <AppShell>{children}</AppShell>
        </Providers>
      </body>
    </html>
  );
}
