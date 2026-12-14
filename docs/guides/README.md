# Backer guide

`Puppet-2-How-to-Claim-Your-Digital-Copy.docx` is the Word document sent to
Puppet #2 Kickstarter backers. It walks them through creating an
IndieCrowdfund account, verifying email, signing in, opening the Digital
Library tab, redeeming a code together with their Kickstarter backer number,
reading in the browser and downloading from the Downloads tab, with a
troubleshooting table and FAQ.

Page 1 carries the code table (one code per Kickstarter digital item):

| Kickstarter item | Code | Unlocks |
| --- | --- | --- |
| Digital PDF | `PUPPET2-PDF` | Puppet #2 Digital PDF |
| Digital Deluxe PDF | `PUPPET2-DELUXE` | Puppet #2 Digital Deluxe PDF |
| Digital Art Print Gallery PDF | `PUPPET2-GALLERY` | P2-DAG.pdf |
| Digital Puppet #1 Catch up | `PUPPET1-PDF` | Puppet #1 Digital |
| Digital Deluxe P1-DD Puppet #1 Catch up | `PUPPET1-DELUXE` | Puppet #1 Digital Deluxe |
| Digital Art Print Gallery Puppet #1 | `PUPPET1-GALLERY` | Puppet #1 Digital Art Print Gallery |

Each code requires a backer number from the imported Kickstarter backer
report (IndieKit → Digital Delivery → Kickstarter Backer Report) and only
redeems for backers whose pledge includes the matching item. The codes are
created by `prisma/migrations/seed_puppet2_access_codes.sql` on deploy.

Screenshots are rendered mockups built from the site's design tokens, not
live captures. To update one after a UI change, replace the image in Word.
