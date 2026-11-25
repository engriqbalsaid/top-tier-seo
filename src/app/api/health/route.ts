import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/** Public liveness check for uptime monitoring. Reveals nothing about configuration or data. */
export function GET() {
  return NextResponse.json({ ok: true, time: new Date().toISOString() }, { headers: { "Cache-Control": "no-store" } });
}
