import { NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { logger } from "@/lib/logger";

const backerDigitalFilesProgressLogger = logger.child({ module: "backer-digital-files-progress" });
import { auth } from "@/lib/auth";
import { db as prisma } from "@/lib/db";

export const dynamic = "force-dynamic";

/**
 * GET /api/backer/digital-files/progress
 *
 * Get reading progress for all user's digital files
 */
export async function GET() {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Get all user's pledges
    const pledges = await prisma.pledge.findMany({
      where: {
        userId: session.user.id,
        status: { in: ["PENDING", "COMPLETED"] },
        deletedAt: null,
      },
      select: {
        id: true,
      },
    });

    const pledgeIds = pledges.map((p) => p.id);

    // Get all distributions for user's pledges
    const distributions = await prisma.digitalDistribution.findMany({
      where: {
        pledgeId: { in: pledgeIds },
      },
      select: {
        digitalFileId: true,
        readingProgress: true,
        lastReadAt: true,
        readingStatus: true,
      },
    });

    // Build progress map
    const progressMap: Record<
      string,
      {
        currentPage: number;
        totalPages: number;
        lastRead: string | null;
        status: string;
      }
    > = {};

    // Files held through an access code keep their progress on the grant.
    const grants = await prisma.digitalAccessGrant.findMany({
      where: { userId: session.user.id },
      select: { digitalFileId: true, readingProgress: true, lastReadAt: true, readingStatus: true },
    });

    for (const dist of [...distributions, ...grants]) {
      if (dist.readingProgress) {
        const progress = dist.readingProgress as {
          currentPage?: number;
          totalPages?: number;
        };
        progressMap[dist.digitalFileId] = {
          currentPage: progress.currentPage || 0,
          totalPages: progress.totalPages || 0,
          lastRead: dist.lastReadAt?.toISOString() || null,
          status: dist.readingStatus,
        };
      }
    }

    return NextResponse.json({ progress: progressMap });
  } catch (error) {
    backerDigitalFilesProgressLogger.error({ err: formatError(error) }, "Error fetching reading progress:");
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/backer/digital-files/progress
 *
 * Save reading progress for a digital file
 */
export async function POST(request: Request) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const { fileId, currentPage, totalPages, source } = body;

    if (!fileId || currentPage === undefined || totalPages === undefined) {
      return NextResponse.json(
        { error: "fileId, currentPage, and totalPages are required" },
        { status: 400 }
      );
    }

    // Determine reading status
    const percentRead = (currentPage / totalPages) * 100;
    let readingStatus: "UNREAD" | "IN_PROGRESS" | "COMPLETED" = "UNREAD";
    if (percentRead >= 95) {
      readingStatus = "COMPLETED";
    } else if (percentRead > 0) {
      readingStatus = "IN_PROGRESS";
    }

    if (source === "marketplace") {
      // Update marketplace purchase progress
      try {
        await prisma.marketplacePurchase.update({
          where: {
            id: fileId,
            buyerId: session.user.id,
          },
          data: {
            readingProgress: { currentPage, totalPages },
            lastReadAt: new Date(),
          },
        });
      } catch {
        // MarketplacePurchase table might not exist yet
        backerDigitalFilesProgressLogger.info("MarketplacePurchase update skipped - table may not exist");
      }
    } else {
      // DigitalDistribution has no `pledge` relation — only a scalar `pledgeId`.
      // Look up the user's pledges first, then find a matching distribution.
      const userPledges = await prisma.pledge.findMany({
        where: {
          userId: session.user.id,
          deletedAt: null,
          status: { in: ["PENDING", "COMPLETED"] },
        },
        select: { id: true },
      });

      const userPledgeIds = userPledges.map((p) => p.id);

      const distribution = userPledgeIds.length > 0
        ? await prisma.digitalDistribution.findFirst({
            where: {
              digitalFileId: fileId,
              pledgeId: { in: userPledgeIds },
            },
            select: { id: true },
          })
        : null;

      if (distribution) {
        // Update distribution with progress
        await prisma.digitalDistribution.update({
          where: { id: distribution.id },
          data: {
            readingProgress: { currentPage, totalPages },
            lastReadAt: new Date(),
            readingStatus,
          },
        });
      } else {
        // No pledge-based distribution: a file unlocked with an access code
        // keeps its progress on the grant.
        const grant = await prisma.digitalAccessGrant.updateMany({
          where: { userId: session.user.id, digitalFileId: fileId },
          data: {
            readingProgress: { currentPage, totalPages },
            lastReadAt: new Date(),
            readingStatus,
          },
        });
        if (grant.count === 0) {
          return NextResponse.json(
            { error: "Distribution not found" },
            { status: 404 }
          );
        }
      }
    }

    return NextResponse.json({
      success: true,
      progress: {
        currentPage,
        totalPages,
        percentRead: Math.round(percentRead),
        status: readingStatus,
      },
    });
  } catch (error) {
    backerDigitalFilesProgressLogger.error({ err: formatError(error) }, "Error saving reading progress:");
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
