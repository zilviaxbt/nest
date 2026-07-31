import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

/**
 * Backend lint — type-checked rules, because the valuable findings in an
 * indexer full of long-lived loops are promise misuse (floating promises,
 * mis-awaited handlers), not style. tsc already enforces unused locals/params
 * (tsconfig noUnusedLocals/noUnusedParameters), so there is no overlap there.
 */
export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    rules: {
      // ethers/express payloads flow through `any` at the RPC/HTTP boundary by
      // design; the repos and services type their own surfaces. Blanket
      // no-unsafe-* would demand hundreds of casts with no bug-finding power
      // here — keep the signal rules (floating promises, misuse) at full error.
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-explicit-any": "off",
      // `catch {}` with a reason comment is this codebase's documented idiom for
      // best-effort paths (price lookups, cache fills).
      "@typescript-eslint/no-empty-function": "off",
      // Fires on `String(event.args.X)` at the ethers decode boundary, where the
      // static type is unknown but the runtime values are string | bigint (both
      // stringify correctly). ~60 sites, zero bugs found among them.
      "@typescript-eslint/no-base-to-string": "off",
      // Intentional fire-and-forget exists (lifecycle kickoffs); require it to
      // be explicit with `void` rather than banning it.
      "@typescript-eslint/no-floating-promises": ["error", { ignoreVoid: true }],
      "@typescript-eslint/require-await": "off",
      // `_`-prefixed is this codebase's (and tsc's) discard convention.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],
    },
  },
  {
    // Tests stub collaborators with `as never` and exercise private seams.
    files: ["src/**/*.test.ts"],
    rules: {
      "@typescript-eslint/unbound-method": "off",
    },
  },
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "*.mjs",
      "scripts/**",
      // Dead code (never constructed; audit 2026-07-30) pending deletion
      // approval — not worth lint-polishing. Remove this line with the file.
      "src/rpc/ReconnectingWebSocketProvider.ts",
    ],
  },
);
