import { RouteLoading } from "@/components/layout/RouteLoading";

/** Address→address hops change only the param — needs its own boundary. */
export default function Loading() {
  return <RouteLoading label="ADDRESS" />;
}
