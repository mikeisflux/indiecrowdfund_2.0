"use client";

import { useEffect, useState } from "react";

import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Separator } from "@/components/ui/separator";
import { Badge } from "@/components/ui/badge";
import {
  Check,
  ExternalLink,
  AlertTriangle,
  CheckCircle,
  Banknote,
  Wallet,
  ShoppingBag,
} from "lucide-react";
import { formatCurrency } from "@/lib/utils";
import { PaymentProcessorSectionProps } from "./types";

export function PaymentProcessorSection({
  payment,
  updatePayment,
  mustUseAltProcessor,
  campaignType,
  isLaunched,
  goalAmount,
  platformFee,
  paypalFee,
  paypalTotalFees,
  paypalNetAmount,
  whopFee,
  whopTotalFees,
  whopNetAmount,
}: PaymentProcessorSectionProps) {
  // While the platform routes new payments to Whop, a Divinity Payments
  // campaign is charged through Whop at Whop's rate. Show that, not the
  // Divinity Payments figures.
  const [whopRouting, setWhopRouting] = useState(false);
  // Whop can save a card and charge it when the campaign funds, which is
  // what an All-or-Nothing campaign needs. Until the server says so, keep
  // Whop unavailable for All-or-Nothing.
  const [whopSavesCards, setWhopSavesCards] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/payments/routing")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        if (data?.whopRouting) setWhopRouting(true);
        if (data?.whopSavesCards) setWhopSavesCards(true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const routedToWhop = whopRouting && payment.paymentProcessor === "DIVINITYCOIN";
  const whopBlocked = campaignType === "ALL_OR_NOTHING" && !whopSavesCards;

  return (
    <div className="space-y-4">
      <div>
        <h3 className="font-semibold">Payment Processing</h3>
        <p className="text-sm text-muted-foreground">
          Select how you want to receive payments from backers
        </p>
      </div>

      {isLaunched && (
        <Alert className="bg-amber-50/50 dark:bg-amber-900/20 border-amber-500/30">
          <AlertTriangle className="h-4 w-4 text-amber-600" />
          <AlertTitle>Payment processor locked</AlertTitle>
          <AlertDescription>
            The payment processor cannot be changed once a campaign is live.
          </AlertDescription>
        </Alert>
      )}

      {mustUseAltProcessor && (
        <Alert className="bg-blue-50/50 dark:bg-blue-900/20 border-[#0066FF]/30 dark:border-[#0066FF]/40">
          <AlertTriangle className="h-4 w-4 text-[#0066FF]" />
          <AlertTitle>NSFW-Friendly Processor Required</AlertTitle>
          <AlertDescription>
            Projects with adult or controversial content must use Divinity Payments or Whop.
            PayPal does not process payments for this type of content.
          </AlertDescription>
        </Alert>
      )}

      {routedToWhop && (
        <Alert className="bg-amber-50/50 dark:bg-amber-900/20 border-amber-500/30">
          <AlertTriangle className="h-4 w-4 text-amber-600" />
          <AlertTitle>Card payments are currently processed by Whop</AlertTitle>
          <AlertDescription>
            For now, pledges on Divinity Payments campaigns are charged through Whop. Whop&apos;s processing fee
            applies to them: 3.5% + $0.37 per transaction, plus the 3% grant administration fee. Nothing changes
            for you or your backers apart from the fee, and your payout bank details stay the same.
            {campaignType === "ALL_OR_NOTHING" &&
              (whopSavesCards
                ? " Your campaign still works as All-or-Nothing: until your goal is reached, backers save their card and are not charged. Their cards are charged once you fund."
                : " All-or-Nothing pledges made before your goal is reached still save the backer's card through Divinity Payments and are charged there once you fund.")}
          </AlertDescription>
        </Alert>
      )}

      <div className="grid gap-4 md:grid-cols-1 lg:max-w-2xl lg:mx-auto">
        <Card
          className={`cursor-pointer transition-all ${
            payment.paymentProcessor === "DIVINITYCOIN" ? "border-2 border-primary" : "border"
          } ${isLaunched ? "opacity-50 cursor-not-allowed" : ""}`}
          onClick={() => !isLaunched && updatePayment({ paymentProcessor: "DIVINITYCOIN" })}
        >
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <CardTitle className="text-lg flex items-center gap-2">
                <div className="h-8 w-8 rounded-lg bg-[#0066FF] flex items-center justify-center">
                  <Banknote className="h-5 w-5 text-white" />
                </div>
                Divinity Payments
                <Badge variant="default" className="ml-2 bg-[#0066FF]">Recommended</Badge>
              </CardTitle>
              {payment.paymentProcessor === "DIVINITYCOIN" && (
                <CheckCircle className="h-5 w-5 text-primary" />
              )}
            </div>
            <CardDescription>
              Universal credit system for all content types
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-2 text-sm">
              <div className="flex items-center gap-2">
                <Check className="h-3 w-3 text-green-500" />
                <span>~6% total fees (3% partner + 3% platform)</span>
              </div>
              <div className="flex items-center gap-2">
                <Check className="h-3 w-3 text-green-500" />
                <span>Settlements within 14 business days</span>
              </div>
              <div className="flex items-center gap-2">
                <Check className="h-3 w-3 text-green-500" />
                <span>All content types supported</span>
              </div>
            </div>
          </CardContent>
        </Card>


        <Card
          className={`cursor-pointer transition-all ${
            payment.paymentProcessor === "WHOP" ? "border-2 border-primary" : "border"
          } ${whopBlocked || isLaunched ? "opacity-50 cursor-not-allowed" : ""}`}
          onClick={() => !whopBlocked && !isLaunched && updatePayment({ paymentProcessor: "WHOP" })}
        >
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <CardTitle className="text-lg flex items-center gap-2">
                <div className="h-8 w-8 rounded-lg bg-black flex items-center justify-center">
                  <ShoppingBag className="h-5 w-5 text-white" />
                </div>
                Whop
                {whopBlocked ? (
                  <Badge variant="outline" className="ml-2 text-amber-600 border-amber-400">Keep It All only</Badge>
                ) : (
                  <Badge variant="secondary" className="ml-2">Available</Badge>
                )}
              </CardTitle>
              {payment.paymentProcessor === "WHOP" && (
                <CheckCircle className="h-5 w-5 text-primary" />
              )}
            </div>
            <CardDescription>
              {whopBlocked
                ? "Not available for All or Nothing campaigns"
                : campaignType === "ALL_OR_NOTHING"
                  ? "Embedded checkout via Whop. Backers save a card and are charged only if you reach your goal"
                  : "Embedded checkout via Whop — supports all content types"}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-2 text-sm">
              <div className="flex items-center gap-2">
                <Check className="h-3 w-3 text-green-500" />
                <span>~6.5% total fees (3.5% + $0.37/txn Whop + 3% platform)</span>
              </div>
              <div className="flex items-center gap-2">
                <Check className="h-3 w-3 text-green-500" />
                <span>Credit/debit cards via embedded checkout</span>
              </div>
              <div className="flex items-center gap-2">
                <Check className="h-3 w-3 text-green-500" />
                <span>Supports adult/controversial content</span>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {payment.paymentProcessor === "DIVINITYCOIN" && (
        <>
          <Alert className="bg-gradient-to-r from-blue-50/80 to-sky-50/80 dark:from-blue-900/20 dark:to-sky-900/20 border-[#0066FF]/30 dark:border-[#0066FF]/40">
            <Banknote className="h-4 w-4 text-[#0066FF]" />
            <AlertTitle>Why Choose Divinity Payments?</AlertTitle>
            <AlertDescription className="mt-2 space-y-2 text-sm">
              <p>
                <strong>Content Freedom:</strong> Unlike traditional payment processors, Divinity Payments has no content restrictions.
                Your campaign cannot be taken down or have payments frozen due to adult, mature, or controversial content in your project.
              </p>
              <p>
                <strong>Protection from Processor Policies:</strong> Traditional processors can refuse service
                or freeze funds at any time based on their content policies. With Divinity Payments, your funds are secure and protected
                from arbitrary policy changes.
              </p>
              <p>
                <strong>Pre-funded Payments:</strong> Backers purchase Divinity Payments credits in advance, meaning when they pledge
                to your campaign, the funds are already secured. This eliminates failed payment issues common with traditional
                card processing.
              </p>
              <a
                href="https://divinitycoin.com/"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[#0066FF] hover:text-[#0052CC] hover:underline font-medium"
              >
                Learn more about Divinity Payments <ExternalLink className="h-3 w-3" />
              </a>
            </AlertDescription>
          </Alert>

          {routedToWhop && (
            <div className="rounded-lg bg-muted/50 p-4 border">
              <h4 className="font-medium mb-3">
                Current Fee Breakdown for {formatCurrency(goalAmount)} Goal (processed by Whop)
              </h4>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span>Whop processing fee (3.5% + $0.37/txn)</span>
                  <span className="font-medium">{formatCurrency(whopFee)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Grant administration fee (3%)</span>
                  <span className="font-medium">{formatCurrency(platformFee)}</span>
                </div>
                <Separator className="my-2" />
                <div className="flex justify-between font-semibold">
                  <span>Total fees</span>
                  <span className="text-amber-600">{formatCurrency(whopTotalFees)}</span>
                </div>
                <div className="flex justify-between font-semibold text-lg">
                  <span>You receive</span>
                  <span className="text-green-600">{formatCurrency(whopNetAmount)}</span>
                </div>
              </div>
            </div>
          )}
          <div className={`rounded-lg bg-muted/50 p-4 border ${routedToWhop ? "hidden" : ""}`}>
            <h4 className="font-medium mb-3">
              Divinity Payments Fee Breakdown for {formatCurrency(goalAmount)} Goal
            </h4>
            <div className="space-y-2 text-sm">
              <div className="flex justify-between">
                <span>Divinity Payments partner fee (3%)</span>
                <span className="font-medium">{formatCurrency(goalAmount * 0.03)}</span>
              </div>
              <div className="flex justify-between">
                <span>Grant administration fee (3%)</span>
                <span className="font-medium">{formatCurrency((goalAmount - goalAmount * 0.03) * 0.03)}</span>
              </div>
              <Separator className="my-2" />
              <div className="flex justify-between font-semibold">
                <span>Total fees</span>
                <span className="text-[#0066FF]">
                  {formatCurrency(goalAmount * 0.03 + (goalAmount - goalAmount * 0.03) * 0.03)}
                </span>
              </div>
              <div className="flex justify-between font-semibold text-lg">
                <span>You receive</span>
                <span className="text-green-600">
                  {formatCurrency(goalAmount - goalAmount * 0.03 - (goalAmount - goalAmount * 0.03) * 0.03)}
                </span>
              </div>
            </div>
          </div>
        </>
      )}


      {payment.paymentProcessor === "WHOP" && (
        <div className="rounded-lg bg-muted/50 p-4 border">
          <h4 className="font-medium mb-3">
            Whop Fee Breakdown for {formatCurrency(goalAmount)} Goal
          </h4>
          <div className="space-y-2 text-sm">
            <div className="flex justify-between">
              <span>Whop processing fee (3.5% + $0.37/txn)</span>
              <span className="font-medium">{formatCurrency(whopFee)}</span>
            </div>
            <div className="flex justify-between">
              <span>Grant administration fee (3%)</span>
              <span className="font-medium">{formatCurrency(platformFee)}</span>
            </div>
            <Separator className="my-2" />
            <div className="flex justify-between font-semibold">
              <span>Total fees</span>
              <span className="text-amber-600">{formatCurrency(whopTotalFees)}</span>
            </div>
            <div className="flex justify-between font-semibold text-lg">
              <span>You receive</span>
              <span className="text-green-600">{formatCurrency(whopNetAmount)}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
