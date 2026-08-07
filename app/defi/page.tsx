import { DefiClient } from "./DefiClient";

export const metadata = {
  title: "Liquidity Pools | Nest",
};

/**
 * INTEL route — solid data surface + page-enter per the Aurora Wave 4
 * grammar (docs/AURORA.md → Shape & elevation, DECISION D1).
 */
export default function DefiPage() {
  return (
    <div data-surface="solid" className="page-enter">
      <DefiClient />
    </div>
  );
}
