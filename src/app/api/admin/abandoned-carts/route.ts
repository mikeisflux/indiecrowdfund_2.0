import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { auditLog } from "@/lib/audit";
import { clearAbandonedCarts, countAbandonedCarts } from "@/lib/pledges/abandoned-carts";

const log = logger.child({ module: "admin-abandoned-carts" });

export const dynamic = "force-dynamic";
// One run asks a processor about up to 40 carts, one at a time.
export const maxDuration = 300;

/**
 * Clear abandoned carts for every backer (Admin → Settings → Payments).
 *
 *   GET                         how many abandoned carts there are
 *   POST { dryRun: true }       ask the processors, change nothing
 *   POST {}                     clear them
 *
 * A run is bounded. The response says how many are `remaining`; send the
 * `examinedIds` back as `skipIds` and call again until it is zero.
 *
 * The rules (never clear a cart that was paid) live in
 * src/lib/pledges/abandoned-carts.ts.
 */

async function requireSuperAdmin() {
  const session = await auth();
  if (!session?.user?.id || session.user.role !== "SUPER_ADMIN") return null;
  return session.user;
}

export async function GET() {
  try {
    const user = await requireSuperAdmin();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    return NextResponse.json(await countAbandonedCarts());
  } catch (error) {
    log.error({ err: String(error) }, "abandoned carts GET failed");
    return NextResponse.json({ error: "Failed to count abandoned carts" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireSuperAdmin();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = (await req.json().catch(() => ({}))) as { dryRun?: unknown; skipIds?: unknown };
    const dryRun = body.dryRun === true;
    const skipIds = Array.isArray(body.skipIds)
      ? body.skipIds.filter((id): id is string => typeof id === "string" && id.length <= 64)
      : [];

    const result = await clearAbandonedCarts({ dryRun, skipIds, source: "admin" });

    if (!dryRun && result.deleted + result.retired > 0) {
      auditLog({
        action: "SETTINGS_CHANGE",
        actorId: user.id,
        actorEmail: user.email ?? undefined,
        targetType: "SETTINGS",
        details: {
          operation: "clearAbandonedCarts",
          deleted: result.deleted,
          retired: result.retired,
          keptPaid: result.keptPaid,
          keptUnverified: result.keptUnverified,
          remaining: result.remaining,
        },
      });
    }

    return NextResponse.json(result);
  } catch (error) {
    log.error({ err: String(error) }, "abandoned carts POST failed");
    return NextResponse.json({ error: "Failed to clear abandoned carts" }, { status: 500 });
  }
}
