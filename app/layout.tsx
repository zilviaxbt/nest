import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { Sidebar } from "@/components/layout/Sidebar";
import { Header } from "@/components/layout/Header";
import { TrendingBanner } from "@/components/layout/TrendingBanner";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
  display: "swap",
});
const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "MoonWatcher — GalaChain DEX Screener",
  description:
    "Track tokens and pairs on swap.gala.com. New launches from pump.gala.com.",
  icons: {
    icon: "/logo.png",
    shortcut: "/logo.png",
    apple: "/logo.png",
  },
  openGraph: {
    title: "MoonWatcher — GalaChain DEX Screener",
    description: "Track tokens and pairs on GalaChain DEX.",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body
        className={`${geistSans.variable} ${geistMono.variable} font-sans min-h-screen`}
      >
        <Sidebar />
        <div className="ml-0 md:ml-14 flex min-h-screen flex-col">
          <Header />
          <TrendingBanner />
          <main className="flex-1 px-4 py-3">{children}</main>
        </div>
      </body>
    </html>
  );
}
