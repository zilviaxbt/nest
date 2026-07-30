import { Suspense } from "react";
import NestMapsClient from "./NestMapsClient";

export const metadata = {
  title: "Nest Maps | Nest",
  description: "Professional blockchain investigation — wallet networks, token holders, and on-chain relationships.",
};

export default function NestMapsPage() {
  return (
    <Suspense
      fallback={
        <div className="flex h-[calc(100vh-3rem)] items-center justify-center text-sm text-muted-foreground">
          Loading Nest Maps…
        </div>
      }
    >
      <NestMapsClient />
    </Suspense>
  );
}
