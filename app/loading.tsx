import { RouteLoading } from "@/components/layout/RouteLoading";

/** Root fallback: instant feedback for any route without its own boundary. */
export default function Loading() {
  return <RouteLoading />;
}
