/**
 * Name of the request header carrying a wallet session token.
 *
 * Its own module because both sides need it: the server guard in
 * `app/api/_lib/session.ts` and the browser callers in `lib/guild/client.ts`,
 * `lib/social/client.ts` and the chat/moderation components. Importing the server
 * guard from client code would pull `lib/chat/auth.ts` — and with it node:crypto
 * and the Redis client — into the browser bundle, so the constant lives here with
 * no imports of its own.
 *
 * The token is a 24-hour credential, so it belongs in a header and never in a
 * query string: URLs reach access logs, proxy logs, browser history and Referer.
 */
export const SESSION_HEADER = "x-nest-session";
