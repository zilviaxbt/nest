import type { IndexerPort } from "../interfaces/indexer-port";
import type { Launch } from "../types/launch";

export class LaunchesService {
  constructor(private readonly indexer: IndexerPort) {}

  fetchLaunches(): Promise<Launch[]> {
    return this.indexer.fetchLaunches();
  }

  fetchLaunchpadStatus(): Promise<Record<string, string>> {
    return this.indexer.fetchLaunchpadStatus();
  }
}
