import { DefiClient } from "./DefiClient";

export const metadata = {
  title: "Liquidity Pools | Nest",
};

export default function DefiPage() {
  return (
    <div className="space-y-3">
      <DefiClient />
    </div>
  );
}
