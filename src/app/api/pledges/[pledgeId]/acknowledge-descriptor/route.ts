import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { formatError } from "@/lib/errors";
import { getCustomerOrigin } from "@/lib/payments/customer-origin";
import {
  descriptorTermsFor,
  descriptorTypedMatches,
  pickDescriptorProcessor,
  type DescriptorAck,
  type DescriptorTerms,
} from "@/lib/payments/descriptor-ack";
import { upchargeProcessorFor } from "@/lib/payments/processor-policy";

const log = logger.child({ module: "acknowledge-descriptor" });

export const dynamic = "force-dynamic";

/**
 * The acknowledgement this payer must give on this surface: the statement
 * name of whichever processor is about to charge their card. Decided here,
 * on the server, so the page and the stored record can never disagree.
 */
async function loadTerms(
  pledgeId: string,
  userId: string,
  surface: string
): Promise<{ terms: DescriptorTerms; metadata: unknown } | null> {
  const pledge = await db.pledge.findFirst({
    where: { id: pledgeId, deletedAt: null },
    select: {
      id: true,
      userId: true,
      status: true,
      metadata: true,
      paymentProcessor: true,
      confirmationEmailSent: true,
      project: { select: { paymentProcessor: true } },
    },
  });
  if (!pledge || pledge.userId !== userId) return null;
  const upchargeProcessor = await upchargeProcessorFor(pledge.project.paymentProcessor);
  const processor = pickDescriptorProcessor({
    surface,
    pledgeProcessor: pledge.paymentProcessor,
    pledgeIsPlaced: pledge.status !== "PENDING" || pledge.confirmationEmailSent,
    upchargeProcessor,
  });
  return { terms: descriptorTermsFor(processor), metadata: pledge.metadata };
}

// GET ?surface=... — what the backer must acknowledge before paying.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const { pledgeId } = await params;
    const surface = (new URL(req.url).searchParams.get("surface") || "checkout").slice(0, 40);
    const loaded = await loadTerms(pledgeId, session.user.id, surface);
    if (!loaded) return NextResponse.json({ error: "Pledge not found" }, { status: 404 });
    const { terms } = loaded;
    return NextResponse.json({
      processor: terms.processor,
      descriptor: terms.descriptor,
      typedValue: terms.typedValue,
      statement: terms.statement,
    });
  } catch (error) {
    log.error({ err: formatError(error) }, "acknowledge-descriptor terms failed");
    return NextResponse.json({ error: "Could not load the statement descriptor" }, { status: 500 });
  }
}

// POST { typed, surface } — record that the backer typed the statement
// descriptor, with their IP and browser, BEFORE any payment surface is
// shown. The payment forms stay hidden until this returns ok, so the
// evidence always predates the charge.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const { pledgeId } = await params;
    const body = await req.json().catch(() => ({}));
    const typed = typeof body.typed === "string" ? body.typed.trim() : "";
    const surface = typeof body.surface === "string" ? body.surface.slice(0, 40) : "checkout";

    const loaded = await loadTerms(pledgeId, session.user.id, surface);
    if (!loaded) {
      return NextResponse.json({ error: "Pledge not found" }, { status: 404 });
    }
    const { terms } = loaded;

    if (!descriptorTypedMatches(typed, terms)) {
      return NextResponse.json(
        {
          error: `Please type the statement descriptor as shown: ${terms.typedValue}`,
          // The page may be showing terms from before payment routing
          // changed; send the current ones so it can correct itself.
          terms: { processor: terms.processor, descriptor: terms.descriptor, typedValue: terms.typedValue, statement: terms.statement },
        },
        { status: 400 }
      );
    }

    const origin = getCustomerOrigin(req);
    const ack: DescriptorAck = {
      statement: terms.statement,
      descriptor: terms.descriptor,
      typed,
      acknowledgedAt: new Date().toISOString(),
      ip: origin.customerIpAddress ?? null,
      userAgent: origin.customerUserAgent ?? null,
      surface,
      processor: terms.processor,
    };

    const meta =
      loaded.metadata && typeof loaded.metadata === "object" && !Array.isArray(loaded.metadata)
        ? (loaded.metadata as Record<string, unknown>)
        : {};
    await db.pledge.update({
      where: { id: pledgeId },
      data: { metadata: { ...meta, descriptorAck: ack } },
    });

    // Also in the server log, so the record exists even if the pledge row
    // is later edited: this line is part of the dispute evidence pack.
    log.info(
      { pledgeId, userId: session.user.id, ip: ack.ip, userAgent: ack.userAgent, surface, typed, descriptor: ack.descriptor },
      "Statement descriptor acknowledged"
    );

    return NextResponse.json({ ok: true, acknowledgedAt: ack.acknowledgedAt });
  } catch (error) {
    log.error({ err: formatError(error) }, "acknowledge-descriptor failed");
    return NextResponse.json({ error: "Could not record acknowledgement" }, { status: 500 });
  }
}
