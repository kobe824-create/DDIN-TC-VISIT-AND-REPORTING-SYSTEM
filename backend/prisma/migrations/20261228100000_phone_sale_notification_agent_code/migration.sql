ALTER TABLE "PhoneSaleNotification"
  ADD COLUMN "agentCode" VARCHAR(180);

UPDATE "PhoneSaleNotification"
SET "agentCode" = "agentId";

ALTER TABLE "PhoneSaleNotification"
  ALTER COLUMN "agentCode" SET NOT NULL,
  ALTER COLUMN "agentId" DROP NOT NULL;
