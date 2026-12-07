/*
  Warnings:

  - A unique constraint covering the columns `[conversationId,id]` on the table `Message` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "ConversationMember" ADD COLUMN     "lastDeliveredAt" TIMESTAMP(3),
ADD COLUMN     "lastDeliveredMessageId" TEXT,
ADD COLUMN     "lastReadAt" TIMESTAMP(3),
ADD COLUMN     "lastReadMessageId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Message_conversationId_id_key" ON "Message"("conversationId", "id");

-- AddForeignKey
ALTER TABLE "ConversationMember" ADD CONSTRAINT "ConversationMember_conversationId_lastReadMessageId_fkey" FOREIGN KEY ("conversationId", "lastReadMessageId") REFERENCES "Message"("conversationId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationMember" ADD CONSTRAINT "ConversationMember_conversationId_lastDeliveredMessageId_fkey" FOREIGN KEY ("conversationId", "lastDeliveredMessageId") REFERENCES "Message"("conversationId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
