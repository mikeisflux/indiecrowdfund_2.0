import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { logger } from "@/lib/logger";

const backerDigitalFilesLogger = logger.child({ module: "backer-digital-files" });
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { getR2Storage } from "@/lib/r2";
import { grantForFile, grantedFileIds, recordGrantDownload } from "@/lib/digital-access";

// CORS headers for API responses
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

// Handle preflight requests
export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

// GET: List all digital files accessible to the backer
export async function GET(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
    }

    const { searchParams } = new URL(request.url);
    const projectId = searchParams.get("projectId");

    // Get all valid pledges for the user (PENDING = campaign backer, COMPLETED = charged/funded)
    const pledges = await db.pledge.findMany({
      where: {
        userId: session.user.id,
        deletedAt: null,
        status: { in: ["PENDING", "COMPLETED"] },
        ...(projectId ? { projectId } : {}),
      },
      include: {
        project: {
          select: {
            id: true,
            title: true,
            slug: true,
            imageUrl: true,
            status: true,
          },
        },
        reward: {
          select: {
            id: true,
            title: true,
          },
        },
        addons: {
          select: {
            id: true,
            addonId: true,
          },
        },
      },
    });

    // Get project IDs from pledges
    const projectIds = Array.from(new Set(pledges.map((p) => p.projectId)));

    // Files unlocked with a creator's access code (no pledge on the project).
    const granted = await grantedFileIds(session.user.id);

    if (projectIds.length === 0 && granted.size === 0) {
      return NextResponse.json({ files: [], projects: [] }, { headers: corsHeaders });
    }

    // Get all digital files for these projects, plus code-unlocked files
    const allFiles = await db.digitalFile.findMany({
      where: {
        OR: [
          { projectId: { in: projectIds } },
          { id: { in: [...granted] } },
        ],
        ...(projectId ? { projectId } : {}),
        // An upload still in progress has no object behind it yet.
        uploadStatus: "READY",
      },
      include: {
        project: {
          select: {
            id: true,
            title: true,
            slug: true,
            imageUrl: true,
          },
        },
        _count: {
          select: { distributions: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    // Get all distributions for the backer's pledges (files explicitly distributed)
    const pledgeIds = pledges.map((p) => p.id);
    const explicitDistributions = await db.digitalDistribution.findMany({
      where: {
        pledgeId: { in: pledgeIds },
        distributedAt: { not: null },
      },
      select: {
        digitalFileId: true,
        pledgeId: true,
      },
    });

    // Create a set of file IDs that have been explicitly distributed to this backer
    const explicitlyDistributedFileIds = new Set(
      explicitDistributions.map((d: { digitalFileId: string }) => d.digitalFileId)
    );

    // Filter files based on access control OR explicit distribution
    const accessibleFiles = allFiles.filter((file: typeof allFiles[number]) => {
      // If the file was explicitly distributed to this backer, or unlocked
      // with an access code, it's accessible
      if (explicitlyDistributedFileIds.has(file.id) || granted.has(file.id)) {
        return true;
      }

      // Find the pledge for this project
      const pledge = pledges.find((p) => p.projectId === file.projectId);
      if (!pledge) return false;

      // Check based on access type
      switch (file.accessType) {
        case "ALL_BACKERS":
          return true;

        case "SPECIFIC_REWARDS":
          return pledge.rewardId && file.rewardIds.includes(pledge.rewardId);

        case "SPECIFIC_ADDONS":
          const pledgeAddonIds = pledge.addons.map((a: { id: string; addonId: string }) => a.addonId);
          return file.addonIds.some((addonId: string) => pledgeAddonIds.includes(addonId));

        case "REWARD_AND_ADDON":
          const hasReward = pledge.rewardId && file.rewardIds.includes(pledge.rewardId);
          const pledgeAddons = pledge.addons.map((a: { id: string; addonId: string }) => a.addonId);
          const hasAddon = file.addonIds.some((addonId: string) => pledgeAddons.includes(addonId));
          return hasReward || hasAddon;

        default:
          return true;
      }
    });

    // Get download status for these files
    const distributions = await db.digitalDistribution.findMany({
      where: {
        digitalFileId: { in: accessibleFiles.map((f: typeof accessibleFiles[number]) => f.id) },
        pledgeId: { in: pledges.map((p) => p.id) },
      },
    });

    // Enrich files with download status
    const filesWithStatus = accessibleFiles.map((file: typeof accessibleFiles[number]) => {
      const pledge = pledges.find((p) => p.projectId === file.projectId);
      const distribution = distributions.find(
        (d: typeof distributions[number]) => d.digitalFileId === file.id && pledge && d.pledgeId === pledge.id
      );

      return {
        ...file,
        downloadedAt: distribution?.downloadedAt,
        downloadCount: distribution?.downloadCount || 0,
        isNew: !distribution?.downloadedAt,
      };
    });

    // Group by project for UI. Code-unlocked files can belong to a project
    // the user never pledged on; their project comes from the file itself.
    const allProjectIds = Array.from(new Set([...projectIds, ...filesWithStatus.map((f: typeof filesWithStatus[number]) => f.projectId)]));
    const projectsWithFiles = allProjectIds.map((pid) => {
      const project =
        pledges.find((p) => p.projectId === pid)?.project ??
        filesWithStatus.find((f: typeof filesWithStatus[number]) => f.projectId === pid)?.project;
      const files = filesWithStatus.filter((f: typeof filesWithStatus[number]) => f.projectId === pid);
      return {
        ...project,
        files,
        fileCount: files.length,
        newFileCount: files.filter((f: typeof filesWithStatus[number]) => f.isNew).length,
      };
    }).filter((p) => p.fileCount > 0);

    return NextResponse.json(
      {
        files: filesWithStatus,
        projects: projectsWithFiles,
        totalFiles: filesWithStatus.length,
        newFiles: filesWithStatus.filter((f: typeof filesWithStatus[number]) => f.isNew).length,
      },
      { headers: corsHeaders }
    );
  } catch (error) {
    backerDigitalFilesLogger.error({ err: formatError(error) }, "Error fetching backer digital files:");
    return NextResponse.json(
      { error: "Failed to fetch digital files" },
      { status: 500, headers: corsHeaders }
    );
  }
}

// POST: Get a presigned download URL for a file
export async function POST(request: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: corsHeaders });
    }

    const body = await request.json();
    const { fileId } = body;

    if (!fileId) {
      return NextResponse.json({ error: "File ID required" }, { status: 400, headers: corsHeaders });
    }

    // Get the file
    const file = await db.digitalFile.findUnique({
      where: { id: fileId },
      include: {
        project: {
          select: { id: true, title: true },
        },
      },
    });

    if (!file || file.uploadStatus !== "READY") {
      return NextResponse.json({ error: "File not found" }, { status: 404, headers: corsHeaders });
    }

    // A redeemed access code for this file, or the user's pledge for this
    // project (PENDING = campaign backer, COMPLETED = charged/funded)
    const grant = await grantForFile(session.user.id, file.id);
    const pledge = grant
      ? null
      : await db.pledge.findFirst({
          where: {
            userId: session.user.id,
            deletedAt: null,
            projectId: file.projectId,
            status: { in: ["PENDING", "COMPLETED"] },
          },
          include: {
            addons: {
              select: { addonId: true },
            },
          },
        });

    if (!grant && !pledge) {
      return NextResponse.json(
        { error: "No valid pledge found for this project" },
        { status: 403, headers: corsHeaders }
      );
    }

    // Check if the file was explicitly distributed to this backer
    const explicitDistribution = pledge
      ? await db.digitalDistribution.findUnique({
          where: {
            digitalFileId_pledgeId: {
              digitalFileId: file.id,
              pledgeId: pledge.id,
            },
          },
        })
      : null;

    let hasAccess = false;

    if (grant) {
      hasAccess = true;
    } else if (!pledge) {
      hasAccess = false;
    } else if (explicitDistribution?.distributedAt) {
      // File was explicitly distributed to this backer — grant access
      hasAccess = true;
    } else if (file.accessType === "ALL_BACKERS") {
      hasAccess = true;
    } else {
      const fileRewardIds = (file.rewardIds as string[]) || [];
      const fileAddonIds = (file.addonIds as string[]) || [];
      const pledgeAddonIds = pledge.addons.map((a: { addonId: string }) => a.addonId);

      if (fileRewardIds.length === 0 && fileAddonIds.length === 0) {
        // No reward/addon IDs configured for a restriction-based accessType —
        // deny access (file is not yet distributed to anyone specifically).
        // Use accessType=ALL_BACKERS to grant unrestricted access.
        hasAccess = false;
      } else {
        // Union check: backer qualifies if they match ANY reward OR addon.
        // Handles files with multiple distribution rules (reward + addon) correctly.
        const rewardMatch = fileRewardIds.length > 0 && pledge.rewardId !== null && fileRewardIds.includes(pledge.rewardId);
        const addonMatch = fileAddonIds.length > 0 && fileAddonIds.some((addonId: string) => pledgeAddonIds.includes(addonId));
        hasAccess = rewardMatch || addonMatch;
      }
    }

    if (!hasAccess) {
      return NextResponse.json(
        { error: "You do not have access to this file" },
        { status: 403, headers: corsHeaders }
      );
    }

    // Get presigned download URL
    if (!file.r2StorageKey) {
      // Legacy file without R2 storage - return direct URL
      return NextResponse.json(
        {
          downloadUrl: file.fileUrl,
          fileName: file.fileName,
          fileSize: file.fileSize,
        },
        { headers: corsHeaders }
      );
    }

    const r2 = await getR2Storage();
    if (!r2) {
      return NextResponse.json({ error: "Storage not configured" }, { status: 500, headers: corsHeaders });
    }

    // Get signed URL expiration from settings
    const settings = await db.platformSettings.findFirst({
      select: { signedUrlExpirationMinutes: true },
    });
    const expiresIn = (settings?.signedUrlExpirationMinutes || 60) * 60;

    const downloadUrl = await r2.getDownloadUrl(file.r2StorageKey, {
      expiresIn,
      // Force a real download with the correct filename — without this the
      // browser renders large PDFs inline and they appear corrupted.
      filename: file.fileName,
      contentType: file.mimeType || undefined,
    });

    // Update or create distribution record (or the grant's counters)
    if (grant) {
      await recordGrantDownload(grant.id);
    } else if (pledge) {
      await db.digitalDistribution.upsert({
        where: {
          digitalFileId_pledgeId: {
            digitalFileId: file.id,
            pledgeId: pledge.id,
          },
        },
        update: {
          downloadedAt: new Date(),
          downloadCount: { increment: 1 },
        },
        create: {
          digitalFileId: file.id,
          pledgeId: pledge.id,
          distributedAt: new Date(),
          downloadedAt: new Date(),
          downloadCount: 1,
        },
      });
    }

    // Update file download count
    await db.digitalFile.update({
      where: { id: file.id },
      data: { downloadCount: { increment: 1 } },
    });

    return NextResponse.json(
      {
        downloadUrl,
        fileName: file.fileName,
        fileSize: file.fileSize,
        mimeType: file.mimeType,
        expiresIn,
      },
      { headers: corsHeaders }
    );
  } catch (error) {
    backerDigitalFilesLogger.error({ err: formatError(error) }, "Error generating download URL:");
    return NextResponse.json(
      { error: "Failed to generate download URL" },
      { status: 500, headers: corsHeaders }
    );
  }
}
