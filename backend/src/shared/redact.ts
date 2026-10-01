/**
 * Secret redaction for every string that may reach a log line, a thrown error
 * or a status page. Shared by the RPC clients (a hosted provider's URL carries
 * the API key as a path segment) and the notify helpers (a webhook URL IS the
 * credential); there must be exactly one implementation of this.
 */

/** What replaces a secret in any string that may reach a log or a status page. */
export const REDACTED = "[redacted]";

/**
 * Fragments shorter than this are ignored: replacing "abc" everywhere would
 * mangle unrelated words, and nothing that short is a credential we hold.
 */
const MIN_SECRET_LENGTH = 8;

/** Replace every occurrence of each secret in `text`; see {@link MIN_SECRET_LENGTH}. */
export function redactAll(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret || secret.length < MIN_SECRET_LENGTH) continue;
    out = out.split(secret).join(REDACTED);
  }
  return out;
}

/**
 * Scrub one endpoint URL out of `text`. See {@link urlRedactor} for what is
 * replaced; callers that scrub against the same URL repeatedly should build
 * the redactor once instead.
 */
export function redactUrlSecret(text: string, url: string): string {
  return urlRedactor(url)(text);
}

/**
 * Build a scrubber for one endpoint URL. It replaces:
 *  - the whole URL, and the URL without its scheme, with `<host>/[redacted]`
 *    (the host stays: it is what tells an operator WHICH endpoint failed);
 *  - the bare path+query, and every path segment, query value and userinfo
 *    part of 8+ characters, with `[redacted]`, wherever it appears alone;
 *  - the base64 `user:password` that userinfo travels as in an
 *    `Authorization: Basic` header, with `[redacted]`;
 *  - each of those as it is spelled once it has been JSON-escaped (one to
 *    three levels deep, with or without `\/` slash escaping), percent-encoded
 *    or percent-decoded. ethers embeds the request URL in a JSON-ish `info=`
 *    blob inside its error message, and a provider's response body (also
 *    embedded) may quote it again in its own escaping.
 * Matching ignores case, so a percent-encoding written with lower-case hex is
 * caught too; over-redacting a differently-cased word is the accepted cost.
 *
 * A URL with nothing secret-bearing (no path beyond "/", no query, fragment or
 * userinfo — a bare node address) is left verbatim. A string that does not
 * parse as a URL is treated as a secret in its own right, together with each
 * 8+ character fragment of it.
 */
export function urlRedactor(url: string): (text: string) => string {
  const rules = buildRules(url);
  return (text: string): string => {
    let out = text;
    for (const rule of rules) out = out.replace(rule.pattern, () => rule.replacement);
    return out;
  };
}

interface Rule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

function buildRules(url: string): Rule[] {
  const candidates = new Map<string, string>();
  const add = (term: string, replacement: string): void => {
    for (const spelling of spellings(term)) {
      if (spelling.length < MIN_SECRET_LENGTH) continue;
      const key = spelling.toLowerCase();
      if (!candidates.has(key)) candidates.set(key, replacement);
    }
  };

  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }

  if (parsed === undefined) {
    add(url, REDACTED);
    for (const fragment of url.split(/[/?&=#@]/)) add(fragment, REDACTED);
  } else {
    const secretParts = [
      ...`${parsed.pathname}${parsed.search}${parsed.hash}`.split(/[/?&=;#]/),
      parsed.username,
      parsed.password,
    ];
    const hasSecret =
      (parsed.pathname !== "" && parsed.pathname !== "/") ||
      parsed.search !== "" ||
      parsed.hash !== "" ||
      parsed.username !== "" ||
      parsed.password !== "";
    if (hasSecret) {
      const host = parsed.host || "(unknown host)";
      const whole = `${host}/${REDACTED}`;
      for (const form of [url, parsed.href]) {
        add(form, whole);
        add(form.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ""), whole);
      }
      add(`${parsed.pathname}${parsed.search}`, REDACTED);
      add(parsed.pathname, REDACTED);
      for (const part of secretParts) add(part, REDACTED);
      for (const credential of basicCredentials(parsed)) add(credential, REDACTED);
    }
  }

  // Longest first, so a term that contains another is replaced whole and the
  // shorter one never splits it.
  return [...candidates.entries()]
    .sort((a, b) => b[0].length - a[0].length)
    .map(([term, replacement]) => ({ pattern: new RegExp(escapeRegExp(term), "gi"), replacement }));
}

/**
 * The `Authorization: Basic` payloads URL userinfo turns into. Node's http
 * client derives the header from the percent-DECODED username and password,
 * and ethers' "bad response data" error stringifies the whole response, whose
 * `req._header` holds that header line. The raw-component form covers a client
 * that skips the decode.
 */
function basicCredentials(parsed: URL): string[] {
  if (parsed.username === "" && parsed.password === "") return [];
  const pairs = new Set([`${parsed.username}:${parsed.password}`]);
  try {
    pairs.add(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`);
  } catch {
    // A malformed percent-escape has no decoded form.
  }
  return [...pairs].map((pair) => Buffer.from(pair, "utf8").toString("base64"));
}

/** Every form `term` takes after the encodings an error message may apply to it. */
function spellings(term: string): string[] {
  const bases = [term, encodeURIComponent(term)];
  try {
    bases.push(decodeURIComponent(term));
  } catch {
    // A malformed percent-escape has no decoded form.
  }
  const out = new Set<string>();
  for (const base of bases) {
    let plain = base;
    let slashEscaped = base.replace(/\//g, "\\/");
    for (let depth = 0; depth < 3; depth++) {
      out.add(plain);
      out.add(slashEscaped);
      plain = jsonEscape(plain);
      slashEscaped = jsonEscape(slashEscaped);
    }
  }
  return [...out];
}

function jsonEscape(s: string): string {
  return JSON.stringify(s).slice(1, -1);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
