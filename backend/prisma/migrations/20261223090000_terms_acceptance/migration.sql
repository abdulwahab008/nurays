-- When the person agreed to the terms and the privacy policy, and which version. Empty on accounts made before this was recorded.
ALTER TABLE "users" ADD COLUMN "terms_accepted_at" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN "terms_version" TEXT;
