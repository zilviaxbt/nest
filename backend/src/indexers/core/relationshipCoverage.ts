import type { IExplorerRepositories } from "../../database/repositories/explorer";

export const META_REL_BLOCK = "explorerRelBlock";

// One explorer writer is the supported deployment. Source-row commits and the
// additive sweep must share this lock: even a READ COMMITTED transaction can
// otherwise see different blocks in its tx and transfer aggregates, or skip a
// newly inserted block while jumping an empty gap. Keep RPC outside the lock.
const chains = new WeakMap<IExplorerRepositories, Promise<void>>();

export function withRelationshipCoverage<T>(
  repos: IExplorerRepositories, operation: () => Promise<T>,
): Promise<T> {
  const result = (chains.get(repos) ?? Promise.resolve()).then(operation);
  const tail = result.then(() => undefined, () => undefined);
  chains.set(repos, tail);
  void tail.then(() => { if (chains.get(repos) === tail) chains.delete(repos); });
  return result;
}
