-- AlterTable: Store books remember their Standard Ebooks slug
ALTER TABLE "books" ADD COLUMN "se_slug" VARCHAR(300);

-- Backfill: Store books registered before this column existed. Only rows with
-- no cloud copy (which other devices could not open at all) and an exact
-- title + author match against the catalog, so imported EPUBs are untouched.
UPDATE "books" b
SET "se_slug" = c."id"
FROM "catalog_books" c
WHERE b."se_slug" IS NULL
  AND b."cloudSynced" = false
  AND b."title" = c."title"
  AND COALESCE(b."author", '') = COALESCE(c."author", '');
