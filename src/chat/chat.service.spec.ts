import { MessageSenderType, Prisma } from '@prisma/client';
import { ChatService } from './chat.service';

describe('live chat send limit', () => {
  it('blocks the sixth user message and reopens a slot five minutes after the oldest send', async () => {
    jest.useFakeTimers();
    try {
      const start = new Date('2026-11-28T10:00:00Z');
      jest.setSystemTime(start);

      type StoredMessage = Pick<
        Prisma.MessageUncheckedCreateInput,
        'conversationId' | 'senderType'
      > & { createdAt: Date };
      const messages: StoredMessage[] = [
        {
          conversationId: 'first-user',
          senderType: MessageSenderType.ADMIN,
          createdAt: start,
        },
      ];
      const conversation = {
        findUnique: jest.fn(async ({ where }) => ({ id: where.userId })),
        update: jest.fn(),
      };
      const tx = {
        $queryRaw: jest.fn(),
        conversation,
        message: {
          findMany: jest.fn(async ({ where, take }) =>
            messages
              .filter(
                (message) =>
                  message.conversationId === where.conversationId &&
                  message.senderType === where.senderType &&
                  message.createdAt > where.createdAt.gt,
              )
              .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
              .slice(0, take),
          ),
          create: jest.fn(async ({ data }: { data: StoredMessage }) => {
            messages.push(data);
            return data;
          }),
        },
      };
      const prisma = {
        conversation,
        $transaction: jest.fn((run) => run(tx)),
      };
      const adminNotifications = { fanOutToAllActiveAdmins: jest.fn() };
      const service = new ChatService(
        prisma as never,
        {} as never,
        adminNotifications as never,
      );

      for (let minute = 0; minute < 5; minute++) {
        jest.setSystemTime(start.getTime() + minute * 60_000);
        await service.sendMessageAsUser('first-user', 'Hello');
      }

      await expect(
        service.sendMessageAsUser('first-user', 'Too soon'),
      ).rejects.toMatchObject({ retryAfterSeconds: 60 });
      expect(tx.message.create).toHaveBeenCalledTimes(5);
      expect(conversation.update).toHaveBeenCalledTimes(5);
      expect(adminNotifications.fanOutToAllActiveAdmins).toHaveBeenCalledTimes(
        5,
      );

      await service.sendMessageAsUser('second-user', 'Separate quota');

      jest.setSystemTime(start.getTime() + 5 * 60_000);
      await service.sendMessageAsUser('first-user', 'Slot reopened');
      await expect(
        service.sendMessageAsUser('first-user', 'Later messages still count'),
      ).rejects.toMatchObject({ retryAfterSeconds: 60 });
    } finally {
      jest.useRealTimers();
    }
  });
});
