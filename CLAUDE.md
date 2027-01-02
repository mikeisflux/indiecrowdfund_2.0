# Claude Code Guidelines for IndieCrowdfund

## Permissions
- Do NOT prompt the user for permission before making changes, running commands, or taking actions
- Operate autonomously - read, edit, create, delete files, run builds, push code without asking

## ESLint Rules - IMPORTANT

### Unused Imports
- **DO NOT** import anything you're not using in the file
- Before committing, verify every import is actually used in the code
- Common mistake: importing icons from `lucide-react` that aren't rendered

### Unused Function Parameters
- For Next.js route handlers, **omit unused parameters entirely**:
  ```typescript
  // CORRECT - if you don't need req
  export async function POST() {

  // WRONG - will trigger lint error even with underscore
  export async function POST(_req: NextRequest) {
  ```
- Only include `req: NextRequest` if you actually use it (e.g., `req.headers`, `req.url`)

### Type Annotations
- Use `eslint-disable-next-line @typescript-eslint/no-explicit-any` sparingly
- Prefer proper typing when possible

### Images
- **ALWAYS** use `<Image />` from `next/image` instead of `<img>` tags
- The `<img>` element triggers `@next/next/no-img-element` lint error
- Example:
  ```typescript
  // CORRECT
  import Image from "next/image";
  <Image src="/path.jpg" alt="description" width={100} height={100} />

  // WRONG - will trigger lint error
  <img src="/path.jpg" alt="description" />
  ```

### React Hooks Dependencies
- **ALWAYS** include all dependencies in `useEffect`, `useCallback`, and `useMemo` dependency arrays
- Missing dependencies trigger `react-hooks/exhaustive-deps` lint error
- Example:
  ```typescript
  // CORRECT
  useEffect(() => {
    fetchData(projectId);
  }, [projectId, fetchData]);

  // WRONG - missing dependency
  useEffect(() => {
    fetchData(projectId);
  }, []);
  ```

## Project Patterns

### API Route Structure
- Auth check: `session?.user?.role !== "SUPER_ADMIN"`
- Error responses: `NextResponse.json({ error: "message" }, { status: code })`
- Use `getCSRFHeaders()` for mutating requests from client

### CSRF — ALWAYS CHECK BEFORE PUSHING
- Every mutating client call (POST/PUT/PATCH/DELETE) to `/api/*` **must** use `apiFetch` from `@/lib/fetch-utils` — raw `fetch()` skips the CSRF header and the proxy rejects with 403 "CSRF validation failed"
- Before committing any new/edited client fetch to `/api/*`, scan the diff: if the method is POST/PUT/PATCH/DELETE and it's not in the `csrfExemptRoutes` list in `src/proxy.ts`, it must go through `apiFetch`
- Exempt routes (webhooks, `/api/track`, `/api/error-report`, etc.) live in `csrfExemptRoutes` — check that list before assuming plain `fetch()` is OK

### PayPal is withdrawn — do not add it back

PayPal and PayPal Connect were removed as payment processors. Nothing may
open a **new** PayPal payment: no checkout, no upcharge, no processor option in
the campaign builder, no client-token/config/capture routes. If you find
yourself writing one, that is the mistake.

What deliberately **remains**, and must keep working:

- `captureAuthorizedPaypalPledges` / `captureAuthorizedPayPalConnectPledges` —
  pledges authorized before the withdrawal still have to settle
- Refunds, the PayPal webhooks (payment events only — merchant onboarding is
  gone), and the `getPayPalConfig` / `getPayPalAccessToken` helpers they need
- Admin payout views, and the creator PayPal **payout** rails
  (`PayPalBankAccount`, `PayPalPayoutConfig`) — PayPal as a way creators get
  *paid* is a separate thing from PayPal as a way backers pay *in*
- The "PayPal Collected" IndieKit stat — it counts real COMPLETED pledges

Campaigns that ran on PayPal still owe backers rewards and owe creators
payouts. Deleting those paths strands real money rather than stopping new
money.

The `PAYPAL` / `PAYPAL_CONNECT` enum values and the `paypal*` columns stay in
the schema. Postgres cannot drop an enum value in place, and those columns are
the audit trail for past transactions.

`captureAuthorizedPaypalPledges` filters on `pledge.paymentProcessor`, not the
project's — so migrating a legacy campaign to another processor does not
orphan its authorized pledges.

### Payment routing — NEW money goes where the policy says, OLD money follows the pledge

`PlatformSettings.routeNewPaymentsToWhop` (Admin → Settings → Payments,
`/api/admin/payment-routing`) sends every new payment on a Divinity Payments
campaign through Whop. It does not change `Project.paymentProcessor`, so one
campaign can hold money on two processors. Two rules keep that safe:

- **New money**: never branch on `project.paymentProcessor` to decide where a
  charge goes. Ask `src/lib/payments/processor-policy.ts`:
  `checkoutProcessorFor(project, raised)` for a pledge,
  `upchargeProcessorFor(project.paymentProcessor)` for add-ons, upgrades,
  balances and survey charges. The client reads `checkoutProcessor` from the
  public project payload, not `paymentProcessor`.
- **Money already taken**: refunds, disputes and payouts follow
  `pledge.paymentProcessor` plus the later Whop payments recorded in
  `Pledge.metadata.whopPayments` (`withWhopPayment`). Refund through
  `refundPledgeMoney` (`src/lib/payments/refund-pledge.ts`); do not call a
  processor's refund API directly from a route, or an order paid in two parts
  is refunded from the wrong place.
- Payout pages count receipts per processor through
  `src/lib/payouts/processor-split.ts`. A payout page that sums every COMPLETED
  pledge on a project pays creators money that processor does not hold.
- `WHOP_SUPPORTS_SAVED_CARD` is true: an All-or-Nothing campaign below its
  goal saves the backer's card with Whop (a `mode: "setup"` checkout) and
  charges nothing. The rules of that flow, all in `src/lib/payments/whop/`:
  - `confirmationEmailSent` means "committed and counted toward the goal";
    `chargedImmediately: false` means "card saved, not charged yet", and
    flipping it to true is the claim that stops a second charge. Whop gives
    us no idempotency key, so never charge without that claim
    (`chargeWhopSavedPledge` in `charge-pledge.ts`).
  - An unanswered charge is **not** a decline. It is recorded as uncertain
    and the next attempt first looks the payment up at Whop. Only a real
    decline counts toward the five retries.
  - A backer replaces a declined card at
    `/dashboard/pledges/[id]?updateCard=1` (`applyWhopCardUpdate`). Never
    ask for card details anywhere else.
- The Whop webhook must not treat a `metadata.type === "upcharge"` payment as
  the pledge's checkout payment, and must not mark a pledge REFUNDED for a
  partial refund or a refund of an add-on payment.

### The Whop card form is Whop Elements — not the old embed

`WhopPaymentForm` (`src/app/projects/[vanityname]/[slug]/pledge/components/`)
mounts `@whop/elements-react` (`Checkout` + `CheckoutElement`) from a
server-created checkout configuration id (`ch_…`). It is used by the pledge
page, the top-up dialog, the survey payment step, `/pay/balance/[token]` and
the update-card dialog.

- Do **not** bring back `@whop/checkout` / `WhopCheckoutEmbed`. Whop stopped
  serving its address and every checkout answered "This checkout is no longer
  available".
- The form has its own Pay button and builds the order once, when it mounts.
  Give it `key={sessionId}` and create a new checkout to change the amount.
- A finished checkout comes back two ways and both must stay idempotent: the
  form's `onComplete`, and a browser return to `/checkout/whop/return`, which
  confirms and forwards to the starting page with
  `?whop=success|pending|failed|canceled` (`src/lib/payments/whop/return-url.ts`).
  A new confirm endpoint has to be added to the allow-list in that file.
- The confirm endpoints read the payment or saved card from Whop. Never trust
  an id or a status from the address bar.
- What a backer is told will appear on their statement depends on who charges
  the card: ask `descriptorTermsFor` / `pickDescriptorProcessor` in
  `src/lib/payments/descriptor-ack.ts`. `WHOP_STATEMENT_DESCRIPTOR` there must
  match the descriptor saved in the Whop dashboard.

### A paid Whop checkout is recorded by the server, not by the browser

A backer paid three times because his first two payments went through at
Whop and the site never heard: the browser callback was lost and the Whop
webhook was not delivering. He saw no confirmation, so he paid again.
`src/lib/payments/whop/paid-carts.ts` is the fix, and these rules keep it:

- The server asks Whop itself. `settleWhopCarts` runs before another
  checkout is opened for the same backer and campaign (`createWhopPayment`
  throws `WhopAlreadyPaidError`, the pledge page shows the pledge), and
  every five minutes for every unfinished Whop cart
  (`/api/cron/process-funded-campaigns`). Do not remove either, and do not
  make recording a pledge depend on the browser or the webhook alone.
- One place records a paid Whop checkout: `completePaidWhopPledge`. It is
  idempotent. One pledge per backer per campaign: a paid cart whose backer
  already has a pledge is a **second charge**. It is never counted; admins
  are alerted to refund it in Whop, and the cart is closed once Whop shows
  the refund.
- After Whop finishes a checkout, the card form is never shown again for
  it. `WhopPaymentForm` keeps confirming, and if it cannot, shows "Do not
  pay again" with a "Check again" button. Never show a backer who has just
  paid a message that reads as a failed payment.
- A fully refunded Whop payment is not a paid cart (`classifyWhopPayment`).
- The sweep starts from our carts. `runWhopPaymentsAudit`
  (`src/lib/payments/whop/payments-audit.ts`) goes the other way, hourly
  and from "Clear abandoned carts": every payment Whop holds must match an
  order here. It only reports (admin alert titled "Whop payments that do
  not match an order"); keep it report-only, it must never move money.
- The Whop webhook lives at `/api/webhooks/whop` (`/api/whop/webhook` is
  the same handler, kept because the Whop dashboard once pointed there).
  Whop signs the Standard Webhooks way (`webhook-id`, `webhook-timestamp`,
  `webhook-signature`); verify with `verifyWhopWebhook` in
  `src/lib/payments/whop/config.ts`, never a hand-rolled check. Whop names
  events with a dot (`refund.created`); the handler turns dots into
  underscores before matching, so write cases with underscores. A webhook
  that answers anything but 2xx for long is switched off by Whop, silently.

### Abandoned carts — never clear one that was paid

An abandoned cart is a PENDING pledge that was never counted
(`confirmationEmailSent: false`) and has no card on file. The same row is also
what a **paid** pledge looks like when the browser callback and the webhook
were both lost, so "clear the abandoned carts" is the most dangerous cleanup
on the platform. One rule set, in `src/lib/pledges/abandoned-carts.ts`:

- A cart that never opened a checkout with a processor is deleted.
- A cart that did (a Divinity Payments session or intent, a Whop checkout) is
  cleared only after that processor answers that nothing was paid and no card
  was saved. It is marked FAILED, not deleted: both payment webhooks complete
  a FAILED pledge, so a late payment still finds its row.
- Paid or unanswerable means leave it alone and report it.

It runs from Admin → Settings → Payments ("Clear abandoned carts"), by itself
right after the payment routing switch changes, and daily from
`/api/cron/cleanup-pledges`. Do not add another cart cleanup that deletes on
age alone, and do not hard-delete a pledge that holds a processor reference.

### Card data never touches our servers — NO PAN, NO CVC, EVER
- Creator chargeback protection cards are saved through the DivinityCoin vault: the browser confirms a SetupIntent with Stripe Elements against DC's publishable key (`src/components/project/builder/payment-sections/chargeback-card-section.tsx`), and we store only the `pm_` token on `CreatorChargebackCard.divinityCoinPaymentMethodId`
- **Never** add a form field, API body, log line, or column that carries a full card number or a CVC/CVV. Storing a security code after authorization is prohibited by PCI DSS 3.3.1 in any form, encrypted or not, and would cost the platform its merchant account. `cvcEncrypted` exists only as a legacy column and is always null.
- Disputes are recouped automatically by `src/lib/payments/chargeback-recoup.ts` the moment the dispute webhook lands: disputed amount + the $20 dispute fee charged to the vault token off-session, retried on backoff via `/api/cron/retry-chargeback-recoups`, withheld from payouts when exhausted. Do not build manual card-entry "recoup" paths.
- Every DivinityCoin charge carries the backer's real IP and User-Agent (`src/lib/payments/customer-origin.ts`): captured in the handler serving the browser, or read back from `Pledge.metadata.origin` / `CreatorChargebackCard.savedFromIp` for off-session charges. Never send the server's own address.
- The legacy admin "View card details" reveal exists only for pre-vault rows and goes away as creators re-enter their cards.

### Supported Creator Countries — KEEP THE GRANT AGREEMENT IN SYNC
- The single source of truth for creator payout countries is `BANK_COUNTRY_OPTIONS` / `SUPPORTED_BANK_COUNTRIES` in `src/lib/bank-countries.ts`
- It feeds the **Bank Country** dropdown in the campaign-creation payout step for **every** processor: DivinityCoin and Whop, plus the legacy PayPal payout section still shown to campaigns that ran on PayPal (`src/components/project/builder/payment-sections/*`)
- **When adding a new supported country, you MUST do all of these:**
  1. Add it to `BankCountry`, `BANK_COUNTRY_OPTIONS`, `SUPPORTED_BANK_COUNTRIES`, `BANK_COUNTRY_FIELDS`, and `parseBankCountry` in `src/lib/bank-countries.ts`
  2. Add its branch to `validateBankAccountFormat` (routing/account format for that country)
  3. Add its branch to `sanitizeBankField` if the identifiers are alphanumeric (IBAN/BIC) rather than digits
  4. **Bump `GRANT_AGREEMENT_VERSION` in `src/components/legal/grant-agreement.tsx`** — Section 6 renders its eligible-country list from `BANK_COUNTRY_OPTIONS`, so the text updates itself, but the version string is manual and acceptances record the version signed
  5. Re-read Sections 7–9 of the Grant Agreement (cross-border transfers, taxes/withholding, sanctions) and confirm they still hold for the new country
- **Never** let a creator save a payout account in a country the Grant Agreement doesn't cover. If they can pick it in the bank dropdown, Section 6 must list it.
- The Grant Agreement signing dialog (`src/components/grant/grant-agreement-dialog.tsx`) and its API route both validate the signer's country against `SUPPORTED_BANK_COUNTRIES` — no free-text country entry

### Admin Pages
- Import icons only as needed from `lucide-react`
- Use `fetchWithRetry` for API calls
- Toast notifications via `sonner`: `toast.success()`, `toast.error()`, `toast.info()`

### Database
- Soft deletes use `deletedAt` field
- Always filter with `deletedAt: null` for active records
- Projects: status enum includes DRAFT, SUBMITTED, APPROVED, LIVE, FUNDED, FAILED, CANCELLED
- **ALWAYS** check `prisma/schema.prisma` for correct model and field names before writing database queries
- Common models:
  - `Reward` - both rewards (type: TIER) and add-ons (type: ADDON) are in this model
  - `PledgeAddon` - join table between pledges and addon rewards
  - `DigitalFile` - digital download files

## Database Access
- **NO DIRECT DATABASE ACCESS** in this environment — there is no local database, no DATABASE_URL, and no psql connection available
- **DO NOT** attempt to run psql commands, database scripts, or any direct database connections
- **DO NOT** create standalone scripts that use PrismaClient directly — they will fail without DATABASE_URL
- All database operations must go through the Next.js API routes (which have access to the database at runtime)
- For admin data fixes, build authenticated API endpoints at `src/app/api/admin/...` with UI buttons to trigger them
### Production Database Commands (for user reference only)
- **NEVER write database passwords or any other secret into this repo** — no files, no code comments, no migration headers, no scripts, no commit messages, and no command examples in this file. This repo is PUBLIC on GitHub; anything committed here is compromised the moment it's pushed.
- Commands for the user to run on the production server must use `~/.pgpass` (no password on the command line):
  ```
  psql -h localhost -U indieuser -d indiecrowdfund -c "..."
  ```
- One-time `.pgpass` setup on the server (pulls the password from the app's `.env`, never types or stores it in the repo):
  ```
  echo "localhost:5432:indiecrowdfund:indieuser:$(grep -m1 '^DATABASE_URL' .env | sed -E 's|.*://[^:]+:([^@]+)@.*|\1|')" >> ~/.pgpass && chmod 600 ~/.pgpass
  ```
- When the user needs to run database queries or fixes, **ALWAYS** provide ready-to-run one-shot commands (without embedded credentials)
- Never give raw SQL without wrapping it in a runnable shell command
- Never give multi-step instructions when a single command will do

## Branch Switch Commands
- When the user asks for commands to switch to a branch and pull it down, **ALWAYS** provide all 3 commands:
  ```
  git fetch origin <branch-name>
  git checkout <branch-name>
  git pull origin <branch-name>
  ```
- Never omit the `git fetch` step

## Pre-Commit Checklist
1. All imports are used
2. No unused function parameters
3. Using `<Image />` from next/image, not `<img>`
4. All useEffect/useCallback/useMemo dependencies are included
5. Run lint check mentally before committing
6. **VERIFY API ENDPOINTS EXIST** - Before adding frontend code that calls an API endpoint, verify the endpoint exists at `src/app/api/...`. Never create fetch calls to non-existent endpoints.
7. **TEST DATABASE OPERATIONS** - After implementing any database save/update functionality:
   - Verify the data is actually persisted to the database (not just local state)
   - Test that data survives page navigation and reloads
   - Avoid using Prisma `upsert` with composite unique constraints that may not exist - use `findFirst` + `create`/`update` pattern instead
   - Always handle and log database errors properly
8. **COUNTRY CHANGES** - If the diff touches `src/lib/bank-countries.ts`, verify the Grant Agreement country requirements above were followed (esp. bumping `GRANT_AGREEMENT_VERSION`)
9. **TEST ALL FUNCTIONALITY** - Before marking any feature complete:
   - Actually test the feature works end-to-end, not just that code compiles
   - Test the full user flow: input → save → navigate away → return → verify data persists
   - Don't assume code works just because it looks correct - verify it functions as intended
   - If you can't test directly, clearly communicate what needs to be tested by the user
