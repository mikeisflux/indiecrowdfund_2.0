# Backer claim guides

## Generated per campaign (current)

IndieKit → Digital Delivery → **Kickstarter Digital Backer Pull In** builds
the backer guide for any campaign: import the Kickstarter backer report, and
"Download instructions (.docx)" returns a Word document with that campaign's
access code, its file list and illustrated steps.

- Generator: `src/lib/guides/claim-guide.ts`
- Endpoint: `GET /api/creator/indiekit/kickstarter-backers/guide?projectId=`
- Code and file matching: `src/lib/fulfillment/backer-pull-in.ts`
- Screenshots: `public/guide-screens/*.png`, generic mockups built from the
  site's design tokens (no campaign name, no real code). Re-render after a UI
  change with `node scripts/render-guide-screens.cjs` (needs Playwright with
  Chromium; set `CHROMIUM_PATH` to use a system browser) and commit the PNGs.

Access codes are created on the server at import time. Do not seed a code in
a migration: this repository is public, and the code is what keeps a backer
number from being claimed by a stranger.

## Puppet #2 (hand-built, before the generator)

`Puppet-2-How-to-Claim-Your-Digital-Copy.docx` is the document sent to
Puppet #2 Kickstarter backers. It uses one code per Kickstarter digital item
(`PUPPET2-PDF`, `PUPPET2-DELUXE`, `PUPPET2-GALLERY`, `PUPPET1-PDF`,
`PUPPET1-DELUXE`, `PUPPET1-GALLERY`), created by
`prisma/migrations/seed_puppet2_access_codes.sql`. Those codes keep working
alongside the pull-in.
