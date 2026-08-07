import { BridgeMonitorClient } from "./BridgeMonitorClient";

export const metadata = {
  title: "Bridge Monitor | Nest",
};

/**
 * INTEL route — solid data surface + page-enter per the Aurora Wave 4
 * grammar (docs/AURORA.md → Shape & elevation, DECISION D1).
 */
export default function BridgeMonitorPage() {
  return (
    <div data-surface="solid" className="page-enter">
      <BridgeMonitorClient />
    </div>
  );
}
