import { NextRequest } from "next/server";
import { fetchLaunches, checkLaunchpadSource } from "@/lib/data/launchpad";
import { launchListSchema } from "@/lib/types";

export async function GET(request: NextRequest) {
  try {
    const launches = await fetchLaunches({ limit: 50, order: "created_at.desc" });
    const out = launchListSchema.safeParse(launches);
    const data = out.success ? out.data : [];

    const diagnostic = request.nextUrl.searchParams.get("diagnostic");
    if (diagnostic !== null) {
      const source = await checkLaunchpadSource();
      return Response.json({
        launches: data,
        _meta: {
          source: "dim_gc_launchpad",
          tableAvailable: source.available,
          tableEmpty: source.empty,
          error: source.error,
        },
      });
    }

    return Response.json(data);
  } catch (e) {
    console.error("GET /api/launches", e);
    return Response.json(
      { error: e instanceof Error ? e.message : "Server error" },
      { status: 500 }
    );
  }
}
