/**
 * Canonical decoded-event contract shared across the Nest monorepo.
 * Mirrors `backend/src/types/events.ts`. BigInt values are serialized to strings
 * so the shape is safe to send over JSON to the frontend.
 */
export type DecodedArgValue =
  | string
  | number
  | boolean
  | null
  | DecodedArgValue[]
  | { [key: string]: DecodedArgValue };

export type DecodedArgs = Record<string, DecodedArgValue>;

export interface DecodedEvent {
  block: number;
  blockHash: string;
  txHash: string;
  logIndex: number;
  contract: string;
  event: string;
  signature: string;
  abi: string;
  args: DecodedArgs;
}
