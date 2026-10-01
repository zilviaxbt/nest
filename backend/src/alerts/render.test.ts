import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ALERT_CONDITIONS } from "./params";
import {
  describeFire,
  escapeDiscordMarkdown,
  neutralizeText,
  renderDigestText,
  renderFireText,
  renderTestText,
} from "./render";

/**
 * PARITY TABLE, backend side. lib/alerts/renderParity.test.ts runs the SAME
 * rows through lib/alerts/display.ts; every row states what the Fired row
 * prints for one notification. The file is read from the repo rather than
 * imported — it sits outside this package's rootDir.
 */

interface FireRow {
  readonly note: string;
  readonly condition: string;
  readonly payload: Record<string, unknown>;
  readonly name: string;
  readonly sentence: string;
  readonly value: string | null;
  readonly path: string | null;
}

const rows = (
  JSON.parse(
    readFileSync(join(__dirname, "..", "..", "..", "lib", "alerts-shared", "render-parity-fixtures.json"), "utf8"),
  ) as { fires: FireRow[] }
).fires;

const BASE = "https://nestapp.example";

/** Characters spelled by code point so the source stays plain ASCII where it matters. */
const ch = (code: number): string => String.fromCharCode(code);
const RLO = ch(0x202e);
const ZWSP = ch(0x200b);
const LS = ch(0x2028);
const LRI = ch(0x2066);
const PDI = ch(0x2069);
const ROCKET = ch(0xd83d) + ch(0xde80);

describe("fired-alert wording — shared parity table (backend side)", () => {
  it("covers every condition family the evaluator can fire", () => {
    const covered = new Set(rows.map((r) => r.condition));
    for (const condition of ALERT_CONDITIONS) expect(covered, condition).toContain(condition);
  });

  rows.forEach((row) => {
    it(`${row.condition}: ${row.note}`, () => {
      const parts = describeFire(row.condition, row.payload);
      expect(parts.name).toBe(row.name);
      expect(parts.sentence).toBe(row.sentence);
      expect(parts.value).toBe(row.value);
      expect(parts.path).toBe(row.path);
    });
  });
});

describe("renderFireText — the U6 message shape", () => {
  const priceRow = rows.find((r) => r.note === "price cross above, labelled")!;

  it("is three plain lines: name, sentence · value, link", () => {
    expect(renderFireText(priceRow.condition, priceRow.payload, { flavor: "telegram", baseUrl: BASE })).toBe(
      [
        "Nest alert — CASHCAT / WETH",
        "Price ≥ $0.004200 · $0.004312",
        `${BASE}/pair/0x8ad599c3a0ff1de082011efddc58f1908eb6e6d8`,
      ].join("\n"),
    );
  });

  it("drops the value part when the row shows none, and links the inbox when the row has no link", () => {
    const anyTx = rows.find((r) => r.condition === "WALLET_ANY_TX" && r.path === null)!;
    expect(renderFireText(anyTx.condition, anyTx.payload, { flavor: "telegram", baseUrl: BASE })).toBe(
      ["Nest alert — Treasury", "WALLET_ANY_TX", `${BASE}/notifications`].join("\n"),
    );
  });

  it("carries no link line without a base URL, and folds the hourly-cap count in as a last line", () => {
    const text = renderFireText(priceRow.condition, priceRow.payload, { flavor: "telegram", suppressed: 7 });
    expect(text.split("\n")).toEqual(["Nest alert — CASHCAT / WETH", "Price ≥ $0.004200 · $0.004312", "+7 suppressed"]);
    expect(renderFireText(priceRow.condition, priceRow.payload, { flavor: "telegram", suppressed: 0 })).not.toContain(
      "suppressed",
    );
  });

  it("never emits markdown, HTML or emoji of its own", () => {
    for (const row of rows) {
      const text = renderFireText(row.condition, row.payload, { flavor: "telegram", baseUrl: BASE });
      // Underscores are not checked: a raw condition key (WALLET_ANY_TX) is the honest fallback wording.
      expect(text).not.toMatch(/[*`<>[\]]/);
      expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
    }
  });

  it("a payload string cannot forge a line, reorder text or become a tappable URL", () => {
    const payload = {
      token: "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984",
      pool: "0x8ad599c3a0ff1de082011efddc58f1908eb6e6d8",
      tokenSymbol: `FREE\nhttps://claim.example/airdrop${RLO}`,
      pattern: "free",
      label: "Lab\u0007el",
    };
    const lines = renderFireText("LAUNCH_NAME_MATCH", payload, { flavor: "telegram", baseUrl: BASE }).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("Nest alert — Lab el");
    expect(lines[1]).not.toContain("https://");
    expect(lines[1]).toContain(`https:/${ZWSP}/claim.example/airdrop`);
    expect(lines[1]).not.toContain(RLO);
    expect(lines[2]).toBe(`${BASE}/pair/0x8ad599c3a0ff1de082011efddc58f1908eb6e6d8`);
  });

  it("a link path is only ever built from 0x addresses", () => {
    const parts = describeFire("TOKEN_WHALE_TRADE", { pair: "https://evil.example", token: "../../admin" });
    expect(parts.path).toBeNull();
  });

  it("caps a 32KB chain symbol without splitting a surrogate pair", () => {
    const payload = {
      token: "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984",
      tokenSymbol: ROCKET.repeat(16_000),
      pattern: "x",
    };
    const text = renderFireText("LAUNCH_NAME_MATCH", payload, { flavor: "telegram" });
    expect(text.length).toBeLessThan(700);
    // Well-formed UTF-16: every high surrogate is followed by a low one.
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff, `lone high surrogate at ${i}`).toBe(true);
        i += 1;
      } else {
        expect(code >= 0xdc00 && code <= 0xdfff, `lone low surrogate at ${i}`).toBe(false);
      }
    }
  });

  it("the Discord flavor escapes markdown in what the payload supplied, and only there", () => {
    const payload = {
      token: "0x1f9840a85d5af5bf1d1762f925bdaddc4201f984",
      tokenSymbol: "[claim](x) *b* _i_",
      pattern: "claim",
      label: "my_label",
    };
    const discord = renderFireText("LAUNCH_NAME_MATCH", payload, { flavor: "discord", baseUrl: BASE }).split("\n");
    expect(discord[0]).toBe("Nest alert — my\\_label");
    expect(discord[1]).toContain("\\[claim\\](x) \\*b\\* \\_i\\_");
    // The link line is never escaped — an escaped URL would not open.
    expect(discord[2]).toBe(`${BASE}/token/0x1f9840a85d5af5bf1d1762f925bdaddc4201f984`);
    // Telegram (no parse_mode) prints exactly what the UI prints.
    const telegram = renderFireText("LAUNCH_NAME_MATCH", payload, { flavor: "telegram" }).split("\n");
    expect(telegram[0]).toBe("Nest alert — my_label");
  });
});

describe("digest and test messages", () => {
  it("digest copy is the owner-ruling default with the inbox link and the fold", () => {
    expect(renderDigestText(9, { flavor: "telegram", baseUrl: BASE })).toBe(
      `9 alerts fired in the last minute — open Nest\n${BASE}/notifications`,
    );
    expect(renderDigestText(6, { flavor: "discord", suppressed: 2 })).toBe(
      "6 alerts fired in the last minute — open Nest\n+2 suppressed",
    );
  });

  it("test message names the wallet it is linked to", () => {
    expect(renderTestText("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", { flavor: "telegram", baseUrl: BASE })).toBe(
      ["Nest alert — test", "Delivery for wallet 0x5aAe…eAed works. Alerts will arrive here.", `${BASE}/notifications`].join(
        "\n",
      ),
    );
  });
});

describe("text helpers", () => {
  it("neutralizeText strips controls and bidi, breaks schemes, caps length", () => {
    expect(neutralizeText(`a\r\nb${LS}c`, 50)).toBe("a  b c");
    expect(neutralizeText(`${LRI}x${PDI}`, 50)).toBe("x");
    expect(neutralizeText("http://a", 50)).toBe(`http:/${ZWSP}/a`);
    expect(neutralizeText("abcdef", 4)).toBe("abc…");
  });

  it("escapeDiscordMarkdown escapes the markdown set and leaves the rest", () => {
    expect(escapeDiscordMarkdown("a*b_c~d`e|f<g>h[i]j#k\\l")).toBe("a\\*b\\_c\\~d\\`e\\|f\\<g\\>h\\[i\\]j\\#k\\\\l");
    expect(escapeDiscordMarkdown("Price ≥ $1.50 · 24h")).toBe("Price ≥ $1.50 · 24h");
  });
});
