-- Puppet #2: one access code per Kickstarter digital item.
-- Run AFTER deploying (the requireBackerNumber / qualifyingItems columns come
-- from prisma/migrations/add_external_backer_records.sql) and AFTER importing
-- the Kickstarter backer report in IndieKit → Digital Delivery.
--
--   psql -h localhost -U indieuser -d indiecrowdfund -f docs/guides/puppet-2-access-codes.sql
--
-- Qualifying items are matched case-insensitively ignoring punctuation against
-- the backer's SKUs, add-on names and reward title, so "P2-DD", "P2DD" and
-- "Digital Deluxe PDF" all hit the same backers. Deluxe backers also qualify
-- for the standard-edition code.

INSERT INTO "DigitalAccessCode"
  ("id", "projectId", "name", "code", "digitalFileIds", "isActive", "requireBackerNumber", "qualifyingItems", "createdById", "createdAt", "updatedAt")
VALUES
  (gen_random_uuid()::text, 'cmj4zo83b01616vbqc0cu9b0u', 'Kickstarter Discount Code — Puppet #2 Digital PDF',
   'PUPPET2-PDF', ARRAY['a86233b7-f6a5-4f55-ae4c-f768f6eb90f9'], true, true,
   ARRAY['P2D','P2DD','Digital PDF','Digital Deluxe PDF'],
   (SELECT "creatorId" FROM "Project" WHERE id = 'cmj4zo83b01616vbqc0cu9b0u'), now(), now()),

  (gen_random_uuid()::text, 'cmj4zo83b01616vbqc0cu9b0u', 'Kickstarter Discount Code — Puppet #2 Digital Deluxe PDF',
   'PUPPET2-DELUXE', ARRAY['eaf4abdd-e3b1-4283-9051-60c7e93197fe'], true, true,
   ARRAY['P2DD','Digital Deluxe PDF'],
   (SELECT "creatorId" FROM "Project" WHERE id = 'cmj4zo83b01616vbqc0cu9b0u'), now(), now()),

  (gen_random_uuid()::text, 'cmj4zo83b01616vbqc0cu9b0u', 'Kickstarter Discount Code — Puppet #2 Art Print Gallery',
   'PUPPET2-GALLERY', ARRAY['77fc2ae5-abbd-46ff-938e-b3ae1ca593b0'], true, true,
   ARRAY['P2DAG','Digital Art Print Gallery PDF'],
   (SELECT "creatorId" FROM "Project" WHERE id = 'cmj4zo83b01616vbqc0cu9b0u'), now(), now()),

  (gen_random_uuid()::text, 'cmj4zo83b01616vbqc0cu9b0u', 'Kickstarter Discount Code — Puppet #1 Digital (catch up)',
   'PUPPET1-PDF', ARRAY['fbccd1ac-2b33-40a3-a976-f515456f0ca4'], true, true,
   ARRAY['P1D','P1DD','Digital Puppet #1 Catch up','Digital Deluxe P1-DD Puppet #1 Catch up'],
   (SELECT "creatorId" FROM "Project" WHERE id = 'cmj4zo83b01616vbqc0cu9b0u'), now(), now()),

  (gen_random_uuid()::text, 'cmj4zo83b01616vbqc0cu9b0u', 'Kickstarter Discount Code — Puppet #1 Digital Deluxe (catch up)',
   'PUPPET1-DELUXE', ARRAY['4c46d8d9-079a-4e8f-b491-4d8698731bb4'], true, true,
   ARRAY['P1DD','Digital Deluxe P1-DD Puppet #1 Catch up'],
   (SELECT "creatorId" FROM "Project" WHERE id = 'cmj4zo83b01616vbqc0cu9b0u'), now(), now()),

  (gen_random_uuid()::text, 'cmj4zo83b01616vbqc0cu9b0u', 'Kickstarter Discount Code — Puppet #1 Art Print Gallery (catch up)',
   'PUPPET1-GALLERY', ARRAY['6c633156-0350-498d-a5f4-f9abd59e2ce6'], true, true,
   ARRAY['P1DAG','Digital Art Print Gallery Puppet #1'],
   (SELECT "creatorId" FROM "Project" WHERE id = 'cmj4zo83b01616vbqc0cu9b0u'), now(), now())
ON CONFLICT ("code") DO NOTHING;

SELECT code, name, "requireBackerNumber", "qualifyingItems" FROM "DigitalAccessCode"
WHERE "projectId" = 'cmj4zo83b01616vbqc0cu9b0u' ORDER BY code;
