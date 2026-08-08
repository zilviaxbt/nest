import type { Config } from "tailwindcss";
import plugin from "tailwindcss/plugin";

export default {
  darkMode: ["class"],
  content: [
    "./components/**/*.{js,ts,jsx,tsx,mdx}",
    "./app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: [
          "var(--font-satoshi)",
          "ui-sans-serif",
          "system-ui",
          "sans-serif",
        ],
        mono: [
          "var(--font-geist-mono)",
          "ui-monospace",
          "SFMono-Regular",
          "Menlo",
          "monospace",
        ],
        // The pit-board voice — Clash Display, leashed to enumerated
        // surfaces via the font-display utility (docs/AURORA.md).
        display: ["var(--font-clash)", "var(--font-satoshi)", "ui-sans-serif"],
      },
      colors: {
        // `/ <alpha-value>` lets every token take opacity modifiers
        // (bg-card/70 etc.) — bare usage (bg-card) stays fully opaque.
        background: "hsl(var(--background) / <alpha-value>)",
        foreground: "hsl(var(--foreground) / <alpha-value>)",
        card: "hsl(var(--card) / <alpha-value>)",
        "card-foreground": "hsl(var(--card-foreground) / <alpha-value>)",
        popover: "hsl(var(--popover) / <alpha-value>)",
        "popover-foreground": "hsl(var(--popover-foreground) / <alpha-value>)",
        primary: "hsl(var(--primary) / <alpha-value>)",
        "primary-foreground": "hsl(var(--primary-foreground) / <alpha-value>)",
        // Outline-button rest voice — border (btn) and label (btn-ink), both
        // var(--primary) in every theme unless the seed pins a quieter rest
        // (docs/AURORA.md → BUTTONS).
        btn: "hsl(var(--btn) / <alpha-value>)",
        "btn-ink": "hsl(var(--btn-ink) / <alpha-value>)",
        // The "Add liquidity" row action's label alone. Falls back to btn-ink,
        // so it is the outline rest voice until a theme quiets just this one
        // control (see the [data-theme] overrides in globals.css).
        "row-add-ink": "hsl(var(--row-add-ink, var(--btn-ink)) / <alpha-value>)",
        secondary: "hsl(var(--secondary) / <alpha-value>)",
        "secondary-foreground": "hsl(var(--secondary-foreground) / <alpha-value>)",
        muted: "hsl(var(--muted) / <alpha-value>)",
        "muted-foreground": "hsl(var(--muted-foreground) / <alpha-value>)",
        accent: "hsl(var(--accent) / <alpha-value>)",
        "accent-foreground": "hsl(var(--accent-foreground) / <alpha-value>)",
        destructive: "hsl(var(--destructive) / <alpha-value>)",
        success: "hsl(var(--success) / <alpha-value>)",
        border: "hsl(var(--border) / <alpha-value>)",
        input: "hsl(var(--input) / <alpha-value>)",
        ring: "hsl(var(--ring) / <alpha-value>)",
        sidebar: "hsl(var(--sidebar) / <alpha-value>)",
        // Aurora market tier — the market's voice (docs/AURORA.md → Token
        // constitution). Series colors are never semantic; direction belongs
        // exclusively to positive/negative.
        positive: "hsl(var(--positive) / <alpha-value>)",
        negative: "hsl(var(--negative) / <alpha-value>)",
        "positive-text": "hsl(var(--positive-text) / <alpha-value>)",
        "negative-text": "hsl(var(--negative-text) / <alpha-value>)",
        up: "hsl(var(--up) / <alpha-value>)",
        down: "hsl(var(--down) / <alpha-value>)",
        "up-text": "hsl(var(--up-text) / <alpha-value>)",
        "down-text": "hsl(var(--down-text) / <alpha-value>)",
        heat: "hsl(var(--heat) / <alpha-value>)",
        spark: "hsl(var(--spark) / <alpha-value>)",
        gold: "hsl(var(--gold) / <alpha-value>)",
        "token-accent": "hsl(var(--token-accent) / <alpha-value>)",
        "chart-1": "hsl(var(--chart-1) / <alpha-value>)",
        "chart-2": "hsl(var(--chart-2) / <alpha-value>)",
        "chart-3": "hsl(var(--chart-3) / <alpha-value>)",
        "chart-4": "hsl(var(--chart-4) / <alpha-value>)",
        "chart-5": "hsl(var(--chart-5) / <alpha-value>)",
        "chart-6": "hsl(var(--chart-6) / <alpha-value>)",
      },
      borderRadius: {
        // Nest Terminal: the whole rounding scale derives from --radius
        // (0.25rem), so hardcoded rounded-xl/2xl/3xl across the app flatten
        // to 6/8/10px instead of 12/16/24px. rounded-full is left intact for
        // avatars and dots. Revert by deleting the xl/2xl/3xl lines.
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
        xl: "calc(var(--radius) + 2px)",
        "2xl": "calc(var(--radius) + 4px)",
        "3xl": "calc(var(--radius) + 6px)",
      },
    },
  },
  plugins: [
    require("tailwindcss-animate"),
    // .num — the data voice for live numbers: mono + tabular digits so
    // updating values never jitter (docs/AURORA.md → Typography).
    plugin(({ addUtilities, theme }) => {
      addUtilities({
        ".num": {
          // plugin theme() pre-joins fontFamily arrays into a string
          fontFamily: theme("fontFamily.mono", "monospace"),
          fontVariantNumeric: "tabular-nums",
        },
      });
    }),
  ],
} satisfies Config;
