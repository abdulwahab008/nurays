-- A per-customer promotion limit counts per proven phone as well as per account (audit R1-08).
ALTER TABLE "promotion_usages" ADD COLUMN "phone" TEXT;
CREATE INDEX "promotion_usages_promotion_id_phone_idx" ON "promotion_usages"("promotion_id", "phone");
-- Earlier uses take the account's proven phone, so moving that number to a new account doesn't start it fresh.
UPDATE "promotion_usages" pu SET "phone" = u."phone" FROM "users" u WHERE pu."user_id" = u."id" AND u."phone_verified";
