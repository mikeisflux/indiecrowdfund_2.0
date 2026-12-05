import { NextResponse } from "next/server";
import { db } from "@/lib/db";

/**
 * Readiness probe: can this worker reach Postgres right now?
 *
 * /api/health/live answers even when the database is gone, on purpose (it
 * catches a wedged event loop). That left the one outage we actually keep
 * having invisible to the watchdog: Postgres dies or the pool goes stale,
 * every page 500s, and the box looks "alive". This probe is the other half.
 * One `SELECT 1`, hard 3-second cap, no counts, no settings lookup: cheap
 * enough to hit every 30 seconds from scripts/ic-watchdog.sh and from an
 * external uptime monitor.
 *
 *   200 { status: "ok", dbMs }
 *   503 { status: "db_down", error }
 */
export const dynamic = "force-dynamic";

const DB_TIMEOUT_MS = 3000;

export async function GET() {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      db.$queryRaw`SELECT 1`,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`database did not answer within ${DB_TIMEOUT_MS}ms`)), DB_TIMEOUT_MS);
      }),
    ]);
    return NextResponse.json(
      { status: "ok", dbMs: Date.now() - started, uptime: Math.round(process.uptime()) },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return NextResponse.json(
      {
        status: "db_down",
        error: error instanceof Error ? error.message.slice(0, 300) : String(error),
        dbMs: Date.now() - started,
        uptime: Math.round(process.uptime()),
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}
