/**
 * Thrown inside a getOrSet loader so a non-OK upstream reply propagates its
 * status to the client without ever entering the shared cache.
 */
export class UpstreamNotOk extends Error {
  constructor(readonly status: number) {
    super(`upstream ${status}`);
  }
}
