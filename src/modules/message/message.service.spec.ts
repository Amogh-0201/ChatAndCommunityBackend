import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../lib/database/prisma.service';
import { ConversationService } from '../conversation/conversation.service';
import { MessageService } from './message.service';

describe('MessageService', () => {
  let service: MessageService;
  let module: TestingModule;

  afterEach(async () => {
    await module?.close();
  });

  it('returns the existing message for a PostgreSQL adapter duplicate-key error', async () => {
    const senderId = 'sender-id';
    const conversationId = 'conversation-id';
    const clientMessageId =
      '1700000000000-123e4567-e89b-42d3-a456-426614174000';
    const content = 'retry message';
    const existingMessage = {
      id: 'message-id',
      senderId,
      conversationId,
      clientMessageId,
      content,
      createdAt: new Date(),
    };
    const duplicateError = new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed',
      {
        code: 'P2002',
        clientVersion: '7.10.1',
        meta: {
          driverAdapterError: {
            cause: {
              constraint: { index: 'unique_sender_client_msg' },
            },
          },
        },
      },
    );
    const transaction = {
      conversationMember: {
        findUnique: jest.fn().mockResolvedValue({ userId: senderId }),
      },
      message: {
        create: jest.fn().mockRejectedValue(duplicateError),
      },
      conversation: {
        update: jest.fn(),
      },
    };
    const prisma = {
      $transaction: jest.fn(
        (callback: (tx: typeof transaction) => Promise<unknown>) =>
          callback(transaction),
      ),
      message: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(existingMessage),
      },
    };

    module = await Test.createTestingModule({
      providers: [
        MessageService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConversationService, useValue: {} },
      ],
    }).compile();
    service = module.get<MessageService>(MessageService);

    await expect(
      service.sendToConversation({
        senderId,
        conversationId,
        clientMessageId,
        content,
      }),
    ).resolves.toEqual({
      message: existingMessage,
      isDuplicate: true,
    });
    expect(prisma.message.findUniqueOrThrow).toHaveBeenCalledWith({
      where: {
        senderId_clientMessageId: { senderId, clientMessageId },
      },
    });
  });
});
