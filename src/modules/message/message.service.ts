import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../lib/database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import { ConversationService } from '../conversation/conversation.service';

interface SendConversationMessageInput {
    senderId: string;
    conversationId: string;
    clientMessageId: string;
    content: string;
}

interface MessageReceivedOrReadInput {
    userId: string;
    conversationId: string;
    messageId: string;
    event: 'received' | 'read';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    if(typeof value !== 'object' || value === null) return undefined;
    return value as Record<string, unknown>;
}

function isDuplicateClientMessageIdError(error: unknown): boolean {
    
    if(!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;

    const target = error.meta?.target;

    // Standard Prisma engine returns an array of schema field names
    if(Array.isArray(target)) {
        return target.includes('senderId') && target.includes('clientMessageId');
    }

    // Prisma PostgreSQL driver adapters may return the constraint name string
    if(typeof target === 'string') {
        if(target.includes('unique_sender_client_msg')) return true;
    }

    // Prisma's PostgreSQL driver adapter nests the index under the adapter error cause.
    const adapterError = asRecord(error.meta?.driverAdapterError);
    const cause = asRecord(adapterError?.cause);
    const constraint = asRecord(cause?.constraint);

    return constraint?.index === 'unique_sender_client_msg';
}

function isLaterMassage(
    candidate: { createdAt: Date; id: string },
    current: { createdAt: Date; id: string } | null
): boolean {
    if(!current) return true;

    const candidateTime = candidate.createdAt.getTime();
    const currentTime = current.createdAt.getTime();
    
    if(candidateTime !== currentTime) return candidateTime > currentTime;

    return candidate.id.localeCompare(current.id) > 0;
}

@Injectable()
export class MessageService {
    
    constructor(
        private readonly prisma: PrismaService,
        private readonly conversationService: ConversationService
    ) {}

    async sendToConversation(dto: SendConversationMessageInput) {
        try {
            return await this.prisma.$transaction(async (tx) => {
                // Check that the sender is a member of this conversation.
                const membership = await tx.conversationMember.findUnique({
                    where: {
                        conversationId_userId: {
                            conversationId: dto.conversationId,
                            userId: dto.senderId
                        }
                    },
                    select: { userId: true }
                });

                if(!membership) throw new ForbiddenException('You are not a member of this conversation.');

                // Persist the message.
                const message = await tx.message.create({
                    data: {
                        senderId: dto.senderId,
                        conversationId: dto.conversationId,
                        clientMessageId: dto.clientMessageId,
                        content: dto.content
                    },
                    select: {
                        id: true,
                        senderId: true,
                        conversationId: true,
                        clientMessageId: true,
                        content: true,
                        createdAt: true
                    }
                });

                const recipients = await tx.conversationMember.findMany({
                    where: {
                        conversationId: dto.conversationId,
                        userId: { not: dto.senderId }
                    },
                    select: { userId: true }
                });
                
                if(recipients.length > 0) {
                    await tx.messageReceipt.createMany({
                        data: recipients.map((recipient) => ({
                            messageId: message.id,
                            userId: recipient.userId
                        }))
                    });
                }

                // Update conversation activity.
                await tx.conversation.update({
                    where: { id: dto.conversationId },
                    data: { updatedAt: new Date() }
                });

                //console.log(message);
                return {
                    message,
                    isDuplicate: false
                };
            });
        } catch(error) {
            if(isDuplicateClientMessageIdError(error)) {
                const existingMessage = await this.prisma.message.findUniqueOrThrow({
                    where: {
                        senderId_clientMessageId: {
                            senderId: dto.senderId,
                            clientMessageId: dto.clientMessageId
                        }
                    }
                });

                if (
                    existingMessage.conversationId !== dto.conversationId ||
                    existingMessage.content !== dto.content
                ) {
                    throw new ConflictException('Idempotency key was already used with a different payload');
                }

                return {
                    message: existingMessage,
                    isDuplicate: true
                };
            }
            if(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') {
                throw new NotFoundException('Sender or conversation does not exist');
            }
            throw error;
        }
    }

    async markMessageAsReceivedOrRead(dto: MessageReceivedOrReadInput) {
        return this.withSerializableRetry(() => 
            this.prisma.$transaction(async (tx) => {
                const membership = await tx.conversationMember.findUnique({
                    where: {
                        conversationId_userId: {
                            conversationId: dto.conversationId,
                            userId: dto.userId
                        }
                    },
                    select: {
                        userId: true,
                        lastDeliveredMessage: {
                            select: { id: true, createdAt: true }
                        },
                        lastReadMessage: {
                            select: { id: true, createdAt: true }
                        }
                    }
                });

                if(!membership) throw new ForbiddenException('You are not a member of this conversation.');

                const message = await tx.message.findFirst({
                    where: {
                        id: dto.messageId,
                        conversationId: dto.conversationId
                    },
                    select: {
                        id: true,
                        senderId: true,
                        createdAt: true
                    }
                });

                if(!message) throw new NotFoundException('Message not found in this conversation');

                // A sender should not acknowledge their own message.
                if(message.senderId === dto.userId) {
                    throw new BadRequestException('Sender cannot acknowledge their own message');
                }

                const receipt = await tx.messageReceipt.findUnique({
                    where: {
                        messageId_userId: {
                            messageId: dto.messageId,
                            userId: dto.userId
                        }
                    }
                });

                if(!receipt) throw new NotFoundException('Receipt record does not exist for this message.');

                const now = new Date();

                // Update the individual message receipt.
                const updatedReceipt = await tx.messageReceipt.update({
                    where: {
                        messageId_userId: {
                            messageId: dto.messageId,
                            userId: dto.userId
                        }
                    },
                    data: dto.event === 'received'
                        ? {
                            deliveredAt: receipt.deliveredAt ?? now
                        }
                        : {
                            // Reading necessarily implies delivery.
                            deliveredAt: receipt.deliveredAt ?? now,
                            readAt: receipt.readAt ?? now
                        },
                    select: {
                        messageId: true,
                        userId: true,
                        deliveredAt: true,
                        readAt: true
                    }
                });

                // Advance the account-level delivery cursor.
                const shouldAdvanceDeliveryCursor = isLaterMassage(message, membership.lastDeliveredMessage);
                // A read acknowledgement also advances the read cursor.
                const shouldAdvanceReadCursor = dto.event === 'read' && isLaterMassage(message, membership.lastReadMessage);

                if(shouldAdvanceDeliveryCursor || shouldAdvanceReadCursor) {
                    await tx.conversationMember.update({
                        where: {
                            conversationId_userId: {
                                conversationId: dto.conversationId,
                                userId: dto.userId
                            }
                        },
                        data: {
                            ...(shouldAdvanceDeliveryCursor ? { 
                                    lastDeliveredMessageId: message.id,
                                    lastDeliveredAt: now
                                } 
                                : {}),
                            ...(shouldAdvanceReadCursor ? { 
                                    lastReadMessageId: message.id,
                                    lastReadAt: now
                                } 
                                : {})
                        }
                    });
                }

                return {
                    receipt: updatedReceipt,
                    conversationId: dto.conversationId,
                    messageId: dto.messageId,
                    userId: dto.userId,
                    senderId: message.senderId
                };
            }, {
                isolationLevel: Prisma.TransactionIsolationLevel.Serializable
            })
        );
    }

    async getConversationMessages(
        conversationId: string,
        currentUserId: string,
        limit = 50,
        cursor?: string
    ) {
        if(!Number.isInteger(limit) || limit < 1 || limit > 100) {
            throw new BadRequestException('Limit must be between 1 and 100');
        }

        // Only conversation members can read its messages.
        await this.conversationService.assertMember(conversationId, currentUserId);

        // A cursor must belong to the requested conversation.
        if(cursor) {
            const cursorMessage = await this.prisma.message.findFirst({
                where: {
                    id: cursor,
                    conversationId
                },
                select: { id: true }
            });

            if(!cursorMessage) throw new BadRequestException('Invalid message cursor');
        }

        const messages = await this.prisma.message.findMany({
            where: {
                conversationId 
            },
            orderBy: [
                { createdAt: 'desc' },
                { id: 'desc' }
            ],
            take: limit + 1,

            ...(cursor? {
                    cursor: { id: cursor },
                    skip: 1
                } : {}
            ),

            select: {
                id: true,
                senderId: true,
                conversationId: true,
                content: true,
                createdAt: true
            }
        });

        const hasMore = messages.length > limit;

        const page = messages.slice(0, limit);

        // The next cursor points to the oldest message in this page.
        const nextCursor = hasMore ? page[page.length - 1].id : null;

        // Return messages chronologically.
        return  {
            messages: page.reverse(),
            nextCursor,
            hasMore
        };
    }

    async getMessageReceipts(messageId: string, userId: string) {
        
        const message = await this.prisma.message.findUnique({
            where: {
                id: messageId
            },
            select: {
                id: true,
                conversationId: true
            }
        });

        if(!message) throw new NotFoundException('Message not found');

        // Only conversation members can read its receipts.
        await this.conversationService.assertMember(message.conversationId, userId);

        const receipts = await this.prisma.messageReceipt.findMany({
            where: {
                messageId
            },
            select: {
                userId: true,
                deliveredAt: true,
                readAt: true
            }
        });
        return receipts;
    }

    async syncAllMessages(userId: string) {
        
        const conversations = await this.prisma.conversationMember.findMany({
            where: {
                userId
            },
            select: {
                conversationId: true,
                lastDeliveredMessage: {
                    select: { createdAt: true }
                },
                lastDeliveredMessageId: true,
                lastReadMessageId: true
            }
        });

        if(conversations.length === 0) return [];

        const results = conversations.map(async (conversation) => {

            const lastDeliveredMessage = conversation.lastDeliveredMessage;

            const messages = await this.prisma.message.findMany({
                where: {
                    conversationId: conversation.conversationId,
                    ...(lastDeliveredMessage && {
                        OR: [
                            {
                                createdAt: {
                                    gt: lastDeliveredMessage.createdAt
                                }
                            },
                            {
                                createdAt: lastDeliveredMessage.createdAt,
                                id: {
                                    gt: conversation.lastDeliveredMessageId!
                                }
                            }
                        ]
                    })
                },
                select: {
                    id: true,
                    senderId: true,
                    content: true,
                    createdAt: true
                },
                orderBy: [
                    { createdAt: 'asc' },
                    { id: 'asc' }
                ]
            });

            return {
                conversationId: conversation.conversationId,
                messages,
                lastDeliveredMessageId: conversation.lastDeliveredMessageId,
                lastReadMessageId: conversation.lastReadMessageId
            }
        });

        return Promise.all(results);
    }

    private async withSerializableRetry<T>(
        operation: () => Promise<T>
    ): Promise<T> {
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                return await operation();
            } catch(error) {
                const isSerializableConflict = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034';
                if (!isSerializableConflict || attempt === 2) {
                    throw error;
                }
            }
        }
        throw new Error('Serializable transaction retry limit exceeded');
    }
}
