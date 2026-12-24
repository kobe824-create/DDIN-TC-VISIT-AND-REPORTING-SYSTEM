CREATE TYPE "PhoneSaleNotificationStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'DUPLICATE', 'REJECTED');

CREATE TABLE "PhoneMoolaAgent" (
    "externalAgentId" VARCHAR(180) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "loginName" VARCHAR(180) NOT NULL,
    "phoneNumber" VARCHAR(60),
    "province" VARCHAR(120),
    "district" VARCHAR(120),
    "sector" VARCHAR(120),
    "isOnHold" BOOLEAN NOT NULL DEFAULT false,
    "rosterUpdatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PhoneMoolaAgent_pkey" PRIMARY KEY ("externalAgentId")
);

ALTER TABLE "Phone" ADD COLUMN "holderMoolaAgentId" VARCHAR(180);
ALTER TABLE "PhoneTransfer" ADD COLUMN "recipientMoolaAgentId" VARCHAR(180);
ALTER TABLE "PhoneMovement" ADD COLUMN "fromMoolaAgentId" VARCHAR(180), ADD COLUMN "toMoolaAgentId" VARCHAR(180);
ALTER TABLE "PhoneSaleEvent" ADD COLUMN "sellerMoolaAgentId" VARCHAR(180);

CREATE TABLE "PhoneSaleNotification" (
    "id" UUID NOT NULL,
    "notificationId" VARCHAR(180) NOT NULL,
    "attempt" INTEGER NOT NULL,
    "agentId" VARCHAR(180) NOT NULL,
    "agentName" VARCHAR(200) NOT NULL,
    "agentUsername" VARCHAR(180) NOT NULL,
    "customerFirstName" VARCHAR(160) NOT NULL,
    "customerLastName" VARCHAR(160) NOT NULL,
    "customerMsisdn" VARCHAR(60) NOT NULL,
    "saleId" VARCHAR(180) NOT NULL,
    "onboardDate" TIMESTAMP(3) NOT NULL,
    "deviceName" VARCHAR(180) NOT NULL,
    "imei" VARCHAR(30) NOT NULL,
    "loanTitle" VARCHAR(180) NOT NULL,
    "downPayment" DECIMAL(14,2) NOT NULL,
    "loanAmount" DECIMAL(14,2) NOT NULL,
    "storeName" VARCHAR(180) NOT NULL,
    "storeAddress" VARCHAR(500) NOT NULL,
    "repName" VARCHAR(200) NOT NULL,
    "status" "PhoneSaleNotificationStatus" NOT NULL DEFAULT 'RECEIVED',
    "phoneId" UUID,
    "errorMessage" VARCHAR(1000),
    "rawPayload" JSONB NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    CONSTRAINT "PhoneSaleNotification_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PhoneSaleNotification_attempt_positive_check" CHECK ("attempt" > 0),
    CONSTRAINT "PhoneSaleNotification_amounts_nonnegative_check" CHECK ("downPayment" >= 0 AND "loanAmount" >= 0),
    CONSTRAINT "PhoneSaleNotification_imei_format_check" CHECK ("imei" ~ '^[0-9]{15}$')
);

CREATE UNIQUE INDEX "PhoneSaleNotification_notificationId_attempt_key" ON "PhoneSaleNotification"("notificationId", "attempt");
CREATE INDEX "PhoneSaleNotification_saleId_idx" ON "PhoneSaleNotification"("saleId");
CREATE INDEX "PhoneSaleNotification_agentId_receivedAt_idx" ON "PhoneSaleNotification"("agentId", "receivedAt");
CREATE INDEX "PhoneSaleNotification_imei_receivedAt_idx" ON "PhoneSaleNotification"("imei", "receivedAt");
CREATE INDEX "PhoneSaleNotification_status_receivedAt_idx" ON "PhoneSaleNotification"("status", "receivedAt");
CREATE INDEX "PhoneMoolaAgent_district_sector_idx" ON "PhoneMoolaAgent"("district", "sector");
CREATE INDEX "PhoneMoolaAgent_loginName_idx" ON "PhoneMoolaAgent"("loginName");
CREATE INDEX "Phone_holderMoolaAgentId_status_idx" ON "Phone"("holderMoolaAgentId", "status");
CREATE INDEX "PhoneTransfer_recipientMoolaAgentId_status_requestedAt_idx" ON "PhoneTransfer"("recipientMoolaAgentId", "status", "requestedAt");

ALTER TABLE "Phone" DROP CONSTRAINT "Phone_one_holder_check";
ALTER TABLE "Phone" DROP CONSTRAINT "Phone_assigned_holder_check";
ALTER TABLE "PhoneTransfer" DROP CONSTRAINT "PhoneTransfer_one_recipient_check";
ALTER TABLE "PhoneSaleEvent" DROP CONSTRAINT "PhoneSaleEvent_one_seller_check";

ALTER TABLE "Phone" ADD CONSTRAINT "Phone_one_holder_check"
  CHECK (("holderUserId" IS NOT NULL)::int + ("holderAgentId" IS NOT NULL)::int + ("holderMoolaAgentId" IS NOT NULL)::int <= 1);
ALTER TABLE "Phone" ADD CONSTRAINT "Phone_assigned_holder_check"
  CHECK ("status" <> 'ASSIGNED' OR (("holderUserId" IS NOT NULL)::int + ("holderAgentId" IS NOT NULL)::int + ("holderMoolaAgentId" IS NOT NULL)::int = 1));
ALTER TABLE "PhoneTransfer" ADD CONSTRAINT "PhoneTransfer_one_recipient_check"
  CHECK (("recipientUserId" IS NOT NULL)::int + ("recipientAgentId" IS NOT NULL)::int + ("recipientMoolaAgentId" IS NOT NULL)::int = 1);
ALTER TABLE "PhoneSaleEvent" ADD CONSTRAINT "PhoneSaleEvent_one_seller_check"
  CHECK (("sellerUserId" IS NOT NULL)::int + ("sellerAgentId" IS NOT NULL)::int + ("sellerMoolaAgentId" IS NOT NULL)::int = 1);

ALTER TABLE "Phone" ADD CONSTRAINT "Phone_holderMoolaAgentId_fkey" FOREIGN KEY ("holderMoolaAgentId") REFERENCES "PhoneMoolaAgent"("externalAgentId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PhoneTransfer" ADD CONSTRAINT "PhoneTransfer_recipientMoolaAgentId_fkey" FOREIGN KEY ("recipientMoolaAgentId") REFERENCES "PhoneMoolaAgent"("externalAgentId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PhoneMovement" ADD CONSTRAINT "PhoneMovement_fromMoolaAgentId_fkey" FOREIGN KEY ("fromMoolaAgentId") REFERENCES "PhoneMoolaAgent"("externalAgentId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PhoneMovement" ADD CONSTRAINT "PhoneMovement_toMoolaAgentId_fkey" FOREIGN KEY ("toMoolaAgentId") REFERENCES "PhoneMoolaAgent"("externalAgentId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PhoneSaleEvent" ADD CONSTRAINT "PhoneSaleEvent_sellerMoolaAgentId_fkey" FOREIGN KEY ("sellerMoolaAgentId") REFERENCES "PhoneMoolaAgent"("externalAgentId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PhoneSaleNotification" ADD CONSTRAINT "PhoneSaleNotification_phoneId_fkey" FOREIGN KEY ("phoneId") REFERENCES "Phone"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
