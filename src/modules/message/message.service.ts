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
}
