BEGIN;

ALTER TABLE "User" ADD COLUMN "accountId" TEXT;

UPDATE "User" SET "accountId" = 'user-' || "id"::text;

ALTER TABLE "User" ALTER COLUMN "accountId" SET NOT NULL;
CREATE UNIQUE INDEX "User_accountId_key" ON "User"("accountId");

COMMIT;
