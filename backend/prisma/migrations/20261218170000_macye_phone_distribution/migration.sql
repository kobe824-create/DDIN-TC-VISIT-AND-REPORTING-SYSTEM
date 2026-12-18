-- CreateEnum
CREATE TYPE "PhoneStockStatus" AS ENUM ('AVAILABLE', 'ASSIGNED', 'SOLD', 'RETURNED', 'DAMAGED', 'LOST', 'UNDER_INVESTIGATION');

-- CreateEnum
CREATE TYPE "PhoneTransferStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED', 'EXPIRED');

-- AlterEnum
ALTER TYPE "Role" ADD VALUE 'PHONE_CHAMPION';

-- CreateTable
CREATE TABLE "PhoneModel" (
    "id" UUID NOT NULL,
    "brand" VARCHAR(100) NOT NULL,
    "name" VARCHAR(160) NOT NULL,
    "description" VARCHAR(1000),
    "imageUrl" VARCHAR(500),
    "imagePath" VARCHAR(500),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PhoneModel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PhoneReceipt" (
    "id" UUID NOT NULL,
    "supplier" VARCHAR(180) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "reference" VARCHAR(180),
    "notes" VARCHAR(2000),
    "receivedById" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PhoneReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Phone" (
    "id" UUID NOT NULL,
    "modelId" UUID NOT NULL,
    "receiptId" UUID NOT NULL,
    "serialNumber" VARCHAR(120),
    "imei" VARCHAR(30),
    "imei2" VARCHAR(30),
    "status" "PhoneStockStatus" NOT NULL DEFAULT 'AVAILABLE',
    "holderUserId" UUID,
    "holderAgentId" UUID,
    "pendingTransferId" UUID,
    "notes" VARCHAR(1000),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Phone_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PhoneTransfer" (
    "id" UUID NOT NULL,
    "status" "PhoneTransferStatus" NOT NULL DEFAULT 'PENDING',
    "senderUserId" UUID,
    "recipientUserId" UUID,
    "recipientAgentId" UUID,
    "requestedById" UUID NOT NULL,
    "reviewedById" UUID,
    "reason" VARCHAR(1000),
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),
    "reviewNote" VARCHAR(1000),

    CONSTRAINT "PhoneTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PhoneTransferItem" (
    "id" UUID NOT NULL,
    "transferId" UUID NOT NULL,
    "phoneId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PhoneTransferItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PhoneMovement" (
    "id" UUID NOT NULL,
    "phoneId" UUID NOT NULL,
    "action" VARCHAR(60) NOT NULL,
    "fromUserId" UUID,
    "fromAgentId" UUID,
    "toUserId" UUID,
    "toAgentId" UUID,
    "transferId" UUID,
    "actorId" UUID,
    "previousStatus" "PhoneStockStatus" NOT NULL,
    "newStatus" "PhoneStockStatus" NOT NULL,
    "notes" VARCHAR(1000),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PhoneMovement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PhoneSaleEvent" (
    "id" UUID NOT NULL,
    "externalEventId" VARCHAR(180) NOT NULL,
    "phoneId" UUID NOT NULL,
    "sellerUserId" UUID,
    "sellerAgentId" UUID,
    "saleReference" VARCHAR(180),
    "soldAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rawPayload" JSONB,

    CONSTRAINT "PhoneSaleEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PhoneAuditEvent" (
    "id" UUID NOT NULL,
    "actorId" UUID,
    "action" VARCHAR(80) NOT NULL,
    "resourceType" VARCHAR(80) NOT NULL,
    "resourceId" VARCHAR(180),
    "before" JSONB,
    "after" JSONB,
    "context" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PhoneAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PhoneChampionAssignment" (
    "id" UUID NOT NULL,
    "tcId" UUID NOT NULL,
    "championId" UUID NOT NULL,
    "territoryId" UUID NOT NULL,
    "assignedById" UUID NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "PhoneChampionAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PhoneModel_isActive_brand_name_idx" ON "PhoneModel"("isActive", "brand", "name");

-- CreateIndex
CREATE UNIQUE INDEX "PhoneModel_brand_name_key" ON "PhoneModel"("brand", "name");

-- CreateIndex
CREATE INDEX "PhoneReceipt_receivedAt_idx" ON "PhoneReceipt"("receivedAt");

-- CreateIndex
CREATE INDEX "PhoneReceipt_supplier_receivedAt_idx" ON "PhoneReceipt"("supplier", "receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Phone_serialNumber_key" ON "Phone"("serialNumber");

-- CreateIndex
CREATE UNIQUE INDEX "Phone_imei_key" ON "Phone"("imei");

-- CreateIndex
CREATE UNIQUE INDEX "Phone_imei2_key" ON "Phone"("imei2");

-- CreateIndex
CREATE INDEX "Phone_modelId_status_idx" ON "Phone"("modelId", "status");

-- CreateIndex
CREATE INDEX "Phone_holderUserId_status_idx" ON "Phone"("holderUserId", "status");

-- CreateIndex
CREATE INDEX "Phone_holderAgentId_status_idx" ON "Phone"("holderAgentId", "status");

-- CreateIndex
CREATE INDEX "Phone_pendingTransferId_idx" ON "Phone"("pendingTransferId");

-- CreateIndex
CREATE INDEX "Phone_receivedAt_idx" ON "Phone"("receivedAt");

-- CreateIndex
CREATE INDEX "PhoneTransfer_status_requestedAt_idx" ON "PhoneTransfer"("status", "requestedAt");

-- CreateIndex
CREATE INDEX "PhoneTransfer_recipientUserId_status_requestedAt_idx" ON "PhoneTransfer"("recipientUserId", "status", "requestedAt");

-- CreateIndex
CREATE INDEX "PhoneTransfer_requestedById_requestedAt_idx" ON "PhoneTransfer"("requestedById", "requestedAt");

-- CreateIndex
CREATE INDEX "PhoneTransferItem_phoneId_idx" ON "PhoneTransferItem"("phoneId");

-- CreateIndex
CREATE UNIQUE INDEX "PhoneTransferItem_transferId_phoneId_key" ON "PhoneTransferItem"("transferId", "phoneId");

-- CreateIndex
CREATE INDEX "PhoneMovement_phoneId_createdAt_idx" ON "PhoneMovement"("phoneId", "createdAt");

-- CreateIndex
CREATE INDEX "PhoneMovement_actorId_createdAt_idx" ON "PhoneMovement"("actorId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PhoneSaleEvent_externalEventId_key" ON "PhoneSaleEvent"("externalEventId");

-- CreateIndex
CREATE INDEX "PhoneSaleEvent_phoneId_soldAt_idx" ON "PhoneSaleEvent"("phoneId", "soldAt");

-- CreateIndex
CREATE INDEX "PhoneSaleEvent_soldAt_idx" ON "PhoneSaleEvent"("soldAt");

-- CreateIndex
CREATE INDEX "PhoneAuditEvent_createdAt_idx" ON "PhoneAuditEvent"("createdAt");

-- CreateIndex
CREATE INDEX "PhoneAuditEvent_resourceType_resourceId_createdAt_idx" ON "PhoneAuditEvent"("resourceType", "resourceId", "createdAt");

-- CreateIndex
CREATE INDEX "PhoneAuditEvent_actorId_createdAt_idx" ON "PhoneAuditEvent"("actorId", "createdAt");

-- CreateIndex
CREATE INDEX "PhoneChampionAssignment_tcId_isActive_idx" ON "PhoneChampionAssignment"("tcId", "isActive");

-- CreateIndex
CREATE INDEX "PhoneChampionAssignment_championId_isActive_idx" ON "PhoneChampionAssignment"("championId", "isActive");

-- AddForeignKey
ALTER TABLE "PhoneModel" ADD CONSTRAINT "PhoneModel_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneReceipt" ADD CONSTRAINT "PhoneReceipt_receivedById_fkey" FOREIGN KEY ("receivedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Phone" ADD CONSTRAINT "Phone_modelId_fkey" FOREIGN KEY ("modelId") REFERENCES "PhoneModel"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Phone" ADD CONSTRAINT "Phone_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "PhoneReceipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Phone" ADD CONSTRAINT "Phone_holderUserId_fkey" FOREIGN KEY ("holderUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Phone" ADD CONSTRAINT "Phone_holderAgentId_fkey" FOREIGN KEY ("holderAgentId") REFERENCES "Agent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Phone" ADD CONSTRAINT "Phone_pendingTransferId_fkey" FOREIGN KEY ("pendingTransferId") REFERENCES "PhoneTransfer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneTransfer" ADD CONSTRAINT "PhoneTransfer_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneTransfer" ADD CONSTRAINT "PhoneTransfer_recipientUserId_fkey" FOREIGN KEY ("recipientUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneTransfer" ADD CONSTRAINT "PhoneTransfer_recipientAgentId_fkey" FOREIGN KEY ("recipientAgentId") REFERENCES "Agent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneTransfer" ADD CONSTRAINT "PhoneTransfer_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneTransfer" ADD CONSTRAINT "PhoneTransfer_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneTransferItem" ADD CONSTRAINT "PhoneTransferItem_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "PhoneTransfer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneTransferItem" ADD CONSTRAINT "PhoneTransferItem_phoneId_fkey" FOREIGN KEY ("phoneId") REFERENCES "Phone"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneMovement" ADD CONSTRAINT "PhoneMovement_phoneId_fkey" FOREIGN KEY ("phoneId") REFERENCES "Phone"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneMovement" ADD CONSTRAINT "PhoneMovement_fromUserId_fkey" FOREIGN KEY ("fromUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneMovement" ADD CONSTRAINT "PhoneMovement_fromAgentId_fkey" FOREIGN KEY ("fromAgentId") REFERENCES "Agent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneMovement" ADD CONSTRAINT "PhoneMovement_toUserId_fkey" FOREIGN KEY ("toUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneMovement" ADD CONSTRAINT "PhoneMovement_toAgentId_fkey" FOREIGN KEY ("toAgentId") REFERENCES "Agent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneMovement" ADD CONSTRAINT "PhoneMovement_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "PhoneTransfer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneMovement" ADD CONSTRAINT "PhoneMovement_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneSaleEvent" ADD CONSTRAINT "PhoneSaleEvent_phoneId_fkey" FOREIGN KEY ("phoneId") REFERENCES "Phone"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneSaleEvent" ADD CONSTRAINT "PhoneSaleEvent_sellerUserId_fkey" FOREIGN KEY ("sellerUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneSaleEvent" ADD CONSTRAINT "PhoneSaleEvent_sellerAgentId_fkey" FOREIGN KEY ("sellerAgentId") REFERENCES "Agent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneAuditEvent" ADD CONSTRAINT "PhoneAuditEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneChampionAssignment" ADD CONSTRAINT "PhoneChampionAssignment_tcId_fkey" FOREIGN KEY ("tcId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneChampionAssignment" ADD CONSTRAINT "PhoneChampionAssignment_championId_fkey" FOREIGN KEY ("championId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneChampionAssignment" ADD CONSTRAINT "PhoneChampionAssignment_territoryId_fkey" FOREIGN KEY ("territoryId") REFERENCES "Territory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhoneChampionAssignment" ADD CONSTRAINT "PhoneChampionAssignment_assignedById_fkey" FOREIGN KEY ("assignedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Keep phone holder and transfer recipient relationships unambiguous.
ALTER TABLE "Phone" ADD CONSTRAINT "Phone_one_holder_check"
  CHECK (NOT ("holderUserId" IS NOT NULL AND "holderAgentId" IS NOT NULL));
ALTER TABLE "Phone" ADD CONSTRAINT "Phone_has_identifier_check"
  CHECK ("serialNumber" IS NOT NULL OR "imei" IS NOT NULL OR "imei2" IS NOT NULL);
ALTER TABLE "Phone" ADD CONSTRAINT "Phone_distinct_identifiers_check"
  CHECK (COALESCE(upper("serialNumber") <> upper("imei"), true)
    AND COALESCE(upper("serialNumber") <> upper("imei2"), true)
    AND COALESCE(upper("imei") <> upper("imei2"), true));
ALTER TABLE "Phone" ADD CONSTRAINT "Phone_assigned_holder_check"
  CHECK ("status" <> 'ASSIGNED' OR (("holderUserId" IS NOT NULL)::int + ("holderAgentId" IS NOT NULL)::int = 1));
ALTER TABLE "PhoneTransfer" ADD CONSTRAINT "PhoneTransfer_one_recipient_check"
  CHECK ((("recipientUserId" IS NOT NULL)::int + ("recipientAgentId" IS NOT NULL)::int) = 1);
ALTER TABLE "PhoneSaleEvent" ADD CONSTRAINT "PhoneSaleEvent_one_seller_check"
  CHECK ((("sellerUserId" IS NOT NULL)::int + ("sellerAgentId" IS NOT NULL)::int) = 1);

-- Enforce identifier uniqueness across serial, IMEI and IMEI2, including concurrent writes.
CREATE FUNCTION phone_enforce_unique_identifiers() RETURNS trigger AS $$
DECLARE
  identifier text;
BEGIN
  FOREACH identifier IN ARRAY ARRAY[NEW."serialNumber", NEW."imei", NEW."imei2"] LOOP
    IF identifier IS NOT NULL THEN
      identifier := upper(btrim(identifier));
      PERFORM pg_advisory_xact_lock(hashtextextended(identifier, 0));
      IF EXISTS (
        SELECT 1 FROM "Phone" existing
        WHERE existing."id" <> NEW."id"
          AND (upper(existing."serialNumber") = identifier
            OR upper(existing."imei") = identifier
            OR upper(existing."imei2") = identifier)
      ) THEN
        RAISE EXCEPTION 'Phone serial or IMEI is already registered.'
          USING ERRCODE = '23505', CONSTRAINT = 'Phone_identifier_cross_column_key';
      END IF;
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER phone_unique_identifiers_trigger
  BEFORE INSERT OR UPDATE OF "serialNumber", "imei", "imei2" ON "Phone"
  FOR EACH ROW EXECUTE FUNCTION phone_enforce_unique_identifiers();

-- A Phone Champion can have at most one active supervising TC at a time.
CREATE UNIQUE INDEX "PhoneChampionAssignment_one_active_tc_per_champion_key"
  ON "PhoneChampionAssignment"("championId") WHERE "isActive" = true;
