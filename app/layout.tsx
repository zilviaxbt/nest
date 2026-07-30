import type { Metadata } from "next";
import localFont from "next/font/local";
import { Geist_Mono } from "next/font/google";
import "./globals.css";
import { AppShell } from "@/components/layout/AppShell";
import { Providers } from "./providers";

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
// the default theme. An unknown/absent value falls back to the default, which
// also matches the `:root` block in globals.css.
const themeInitScript = `(function(){try{var t=localStorage.getItem("nest-theme");document.documentElement.setAttribute("data-theme",t||"midnight-amber");}catch(e){document.documentElement.setAttribute("data-theme","midnight-amber");}})();`;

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
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body
        className={`${satoshi.variable} ${geistMono.variable} font-sans antialiased min-h-screen`}
      >
        <Providers>
          <AppShell>{children}</AppShell>
        </Providers>
      </body>
    </html>
  );
}
