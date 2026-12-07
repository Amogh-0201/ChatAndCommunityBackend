ALTER TABLE "Message" ADD COLUMN "clientMessageId" TEXT;

UPDATE "Message"
SET "clientMessageId" =
  floor(extract(epoch FROM "createdAt") * 1000)::bigint::text || '-' || "id"
WHERE "clientMessageId" IS NULL;

ALTER TABLE "Message" ALTER COLUMN "clientMessageId" SET NOT NULL;

CREATE UNIQUE INDEX "unique_sender_client_msg"
ON "Message"("senderId", "clientMessageId");