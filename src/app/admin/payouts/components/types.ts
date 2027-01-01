// Refund entry for display
export interface RefundEntry {
  id: string;
  type: "full" | "partial";
  amount: number;
  backerName: string | null;
  backerEmail: string;
  reason: string | null;
  date: string;
}

// A refund the creator issued after the campaign closed, funded from their
// chargeback protection card. Mirrors CreatorFundedRefundSummary on the
// server (src/lib/payouts/project-balance.ts).
export interface CreatorFundedRefundEntry {
  id: string;
  pledgeId: string;
  status: "AWAITING_CARD" | "CHARGED" | "COMPLETED" | "CHARGE_REVERSED" | "NEEDS_REVIEW" | "CANCELLED";
  amount: number;
  /** Dollars actually returned to the backer so far. */
  sentToBacker: number;
  isPartial: boolean;
  /** Credited into the payout balance (what the refund took off it). */
  balanceCredit: number;
  /** Fees kept on the refunded revenue: amount − balanceCredit. */
  feesRetained: number;
  processor: string;
  reason: string;
  cardLabel: string | null;
  divinityCoinPaymentId: string | null;
  refundReference: string | null;
  chargeError: string | null;
  refundError: string | null;
  chargedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  backerNumber: number | null;
  backerName: string | null;
  backerEmail: string | null;
}

// Creator project payout interface
export interface CreatorProject {
  id: string;
  title: string;
  slug: string;
  imageUrl: string | null;
  status: string;
  paymentProcessor?: string;
  fundedAt: string | null;
  totalRaised: number;
  /** Divinity Payments rows: money this campaign took through Whop (paid out from the Whop tab). */
  collectedOnWhop?: number;
  /** Whop rows: the campaign's own processor, and the money it holds there. */
  campaignProcessor?: string;
  collectedElsewhere?: number;
  /** Whop rows: bank details will be copied from Divinity Payments at the first settlement. */
  bankDetailsFromDivinityPayments?: boolean;
  effectiveRevenue: number;
  processorFee: number;
  perTransactionFee: number;
  partnerFee: number;
  platformFee: number;
  // International wire transfer surcharges. Both zero for US banks.
  // wireFee is a flat $25 SWIFT/correspondent-bank pass-through; the
  // CC fee is 1.5% of the subtotal before wire charges. See
  // src/lib/payouts/international-fees.ts for the calculation.
  bankCountry: string;
  isInternational: boolean;
  wireFee: number;
  currencyConversionFee: number;
  totalFees: number;
  amountOwed: number;
  amountSettled: number;
  remainingAmount: number;
  backerCount: number;
  hasBank: boolean;
  bankVerified: boolean;
  hasPendingSettlement: boolean;
  // Refund tracking
  totalRefunded: number;
  fullRefundTotal: number;
  fullRefundCount: number;
  partialRefundTotal: number;
  partialRefundCount: number;
  refunds: RefundEntry[];
  /** Post-close refunds the creator paid for from their card (DC and Whop listings). */
  creatorFundedRefunds?: CreatorFundedRefundEntry[];
  settlementStatus: "pending" | "processing" | "settled" | "overpaid";
  // Grant Agreement status — payouts cannot be created until signed.
  grantAgreement?: {
    signed: boolean;
    version?: string;
    acceptedAt?: string | null;
    taxLegalName?: string | null;
    taxEntityType?: string | null;
    taxIdLast4?: string | null;
  };
  creator: {
    id: string;
    name: string | null;
    email: string;
    image: string | null;
    bankAccount: {
      id: string;
      bankName: string | null;
      accountLastFour: string | null;
      accountType: string;
      isVerified: boolean;
    } | null;
  };
  // Chargeback protection card covering this project — the recoup
  // target when refunds/chargebacks push the balance negative.
  // "project" = legacy per-project card, "account" = creator-wide card.
  chargebackCard?: {
    cardBrand: string | null;
    cardLastFour: string;
    expMonth: number;
    expYear: number;
    source: "project" | "account";
    vaultTokenized: boolean;
    processor?: "divinitycoin" | "paymentcloud" | "legacy";
    expired: boolean;
  } | null;
  /** Dispute amounts not yet collected from the creator's card (open recoups). */
  recoupHoldback?: number;
  /** Already collected from the creator's card or written off; credited into remaining. */
  recoveredCredit?: number;
  /** Admin-owned campaign losses written off internally (shown in red, balance zeroed). */
  writtenOff?: number;
  /** Creator is ADMIN/SUPER_ADMIN: never charged; balances are written off instead. */
  creatorIsAdmin?: boolean;
  settlements: {
    id: string;
    amount: number;
    status: string;
    processedAt: string | null;
    completedAt: string | null;
  }[];
}

export interface PayoutStats {
  totalProjects: number;
  pendingPayouts: number;
  processingPayouts: number;
  settledPayouts: number;
  overpaidPayouts: number;
  totalAmountOwed: number;
  totalAmountSettled: number;
  totalRemaining: number;
  totalRefunded: number;
  totalOverpaid: number;
  projectsWithoutBank: number;
}

export interface BankAccountDetails {
  id: string;
  userId: string;
  user: { id: string; name: string | null; email: string };
  bankName: string;
  bankNameDisplay: string | null;
  accountHolder: string;
  accountNumber: string;
  accountLastFour: string | null;
  routingNumber: string;
  accountType: string;
  // ISO 3166-1 alpha-2 country code that drove routing-format selection
  // at collection time (US ABA vs UK Sort Code vs IT/JP). Always present —
  // the schema defaults legacy rows to "US".
  bankCountry: string;
  // Decrypted at /api/admin/bank-accounts/[id]. Only populated when the
  // creator entered one (required for UK accounts, optional elsewhere).
  payoutPhone: string | null;
  // Decrypted billing address from the bank-account form. Required for
  // KYC + chargeback reconciliation; null for historical rows from
  // before the form captured it.
  billingLine1: string | null;
  billingLine2: string | null;
  billingCity: string | null;
  billingState: string | null;
  billingZip: string | null;
  billingCountry: string | null;
  isVerified: boolean;
  verifiedAt: string | null;
}

// Creator balance interface for creators with projects
export interface CreatorBalance {
  id: string;
  name: string | null;
  email: string;
  image: string | null;
  balance: number;
  projectCount: number;
  projectEarnings: number;
  projects: {
    id: string;
    title: string;
    status: string;
    amount: number;
  }[];
  marketplaceSales: {
    totalAmount: number;
    creatorEarnings: number;
    count: number;
  };
  hasBank: boolean;
  bankVerified: boolean;
  bankAccount: {
    id: string;
    bankName: string | null;
    accountLastFour: string | null;
    accountType: string;
    isVerified: boolean;
  } | null;
  settlements: {
    id: string;
    amount: number;
    status: string;
    processedAt: string | null;
    completedAt: string | null;
  }[];
}

export interface BalanceStats {
  totalCreatorsWithBalance: number;
  totalBalance: number;
  creatorsWithoutBank: number;
}
