import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { logger } from "@/lib/logger";
import { formatError } from "@/lib/errors";
import { redeemAccessCode } from "@/lib/digital-access";
import { rateLimiter } from "@/lib/rate-limiter";

const log = logger.child({ module: "digital-library-redeem" });

export const dynamic = "force-dynamic";

// POST /api/backer/digital-library/redeem { code, backerNumber? }
// Unlocks the files behind a creator's access code for the signed-in user.
// backerNumber is the Kickstarter backer number, needed only for codes the
// creator marked "require backer number".
export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Sign in to redeem a code" }, { status: 401 });
    }

    // Codes are guessable only by brute force; make that slow.
    const rl = await rateLimiter.check("redeem-code", session.user.id, { limit: 10, windowSec: 10 * 60 });
    if (!rl.allowed) {
      return NextResponse.json({ error: "Too many attempts. Wait a few minutes and try again." }, { status: 429 });
    }

    const body = await req.json().catch(() => ({}));
    const code = typeof body.code === "string" ? body.code.trim() : "";
    const backerNumber = typeof body.backerNumber === "string" ? body.backerNumber.trim().slice(0, 40) : undefined;
    if (!code) return NextResponse.json({ error: "Enter a code" }, { status: 400 });

    const result = await redeemAccessCode(session.user.id, code, backerNumber);
    if (!result.ok) {
      return NextResponse.json({ error: result.error, code: result.code }, { status: result.code === "NOT_FOUND" ? 404 : 400 });
    }
    return NextResponse.json({
      success: true,
      projectTitle: result.projectTitle,
      files: result.files,
      alreadyHad: result.alreadyHad,
      message:
        result.alreadyHad === result.files.length
          ? `You already have everything this code unlocks from "${result.projectTitle}".`
          : `${result.files.length - result.alreadyHad} file${result.files.length - result.alreadyHad === 1 ? "" : "s"} from "${result.projectTitle}" added to your library.`,
    });
  } catch (err) {
    log.error({ err: formatError(err) }, "redeem code failed");
    return NextResponse.json({ error: "Could not redeem the code. Try again." }, { status: 500 });
  }
}
