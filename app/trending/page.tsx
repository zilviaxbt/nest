import TrendingClient from "./TrendingClient";

export const metadata = {
  title: "Trending | Nest",
};

export default function TrendingPage() {
  return (
    <div data-surface="solid" className="page-enter space-y-4">
      <TrendingClient />
    </div>
  );
}
