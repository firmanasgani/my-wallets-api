import { Injectable, NotFoundException } from '@nestjs/common';
import {
  ConversationStatus,
  MessageSenderType,
  Message,
  Admin,
  NotificationType,
  Prisma,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { UserNotificationsService } from 'src/notifications/user-notifications/user-notifications.service';
import { AdminNotificationsService } from 'src/notifications/admin-notifications/admin-notifications.service';

const NOTIFICATION_PREVIEW_LENGTH = 200;
const USER_MESSAGE_LIMIT = 5;
const USER_MESSAGE_WINDOW_MS = 5 * 60 * 1000;

export class ChatRateLimitError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('You can send up to 5 live chat messages every 5 minutes.');
  }
}

function previewContent(content: string): string {
  return content.length > NOTIFICATION_PREVIEW_LENGTH
    ? `${content.slice(0, NOTIFICATION_PREVIEW_LENGTH)}…`
    : content;
}

type MessageWithSenderAdmin = Message & {
  senderAdmin: Pick<Admin, 'id' | 'username' | 'fullName'> | null;
};

/**
 * The admin's identity is admin-only information (see ChatGateway/ChatController
 * usage) — customers must never receive it, over REST or the live socket.
 */
export function redactSenderAdmin(
  message: MessageWithSenderAdmin,
): MessageWithSenderAdmin {
  return { ...message, senderAdmin: null };
}

@Injectable()
export class ChatService {
  constructor(
    private prisma: PrismaService,
    private userNotificationsService: UserNotificationsService,
    private adminNotificationsService: AdminNotificationsService,
  ) {}

  async getOrCreateConversationForUser(userId: string) {
    const existing = await this.prisma.conversation.findUnique({
      where: { userId },
    });
    if (existing) return existing;

    return this.prisma.conversation.create({ data: { userId } });
  }

  async findConversations(params: { status?: ConversationStatus }) {
    const conversations = await this.prisma.conversation.findMany({
      where: params.status ? { status: params.status } : undefined,
      orderBy: { lastMessageAt: 'desc' },
      include: {
        user: {
          select: { id: true, username: true, email: true, fullName: true },
        },
        assignedAdmin: { select: { id: true, username: true } },
        _count: {
          select: {
            messages: {
              where: { senderType: MessageSenderType.USER, isRead: false },
            },
          },
        },
      },
    });

    return conversations.map(({ _count, ...conversation }) => ({
      ...conversation,
      unreadCount: _count.messages,
    }));
  }

  async getMessages(conversationId: string, page = 1, limit = 30) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');

    const skip = (page - 1) * limit;
    const [data, total] = await Promise.all([
      this.prisma.message.findMany({
        where: { conversationId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          senderAdmin: { select: { id: true, username: true, fullName: true } },
        },
      }),
      this.prisma.message.count({ where: { conversationId } }),
    ]);

    return {
      conversation,
      data: data.reverse(),
      meta: { total, page, limit, lastPage: Math.ceil(total / limit) },
    };
  }

  async sendMessageAsUser(
    userId: string,
    content: string,
    attachmentUrl?: string,
  ) {
    const conversation = await this.getOrCreateConversationForUser(userId);

    const message = await this.prisma.$transaction(
      async (tx) => {
        // Each user has one conversation. Serialize sends across sockets
        // and server instances before checking the rolling window.
        await tx.$queryRaw`
          SELECT id FROM "Conversation" WHERE id = ${conversation.id} FOR UPDATE
        `;
        const now = new Date();
        const recent = await tx.message.findMany({
          where: {
            conversationId: conversation.id,
            senderType: MessageSenderType.USER,
            createdAt: { gt: new Date(now.getTime() - USER_MESSAGE_WINDOW_MS) },
          },
          orderBy: { createdAt: 'desc' },
          take: USER_MESSAGE_LIMIT,
          select: { createdAt: true },
        });
        if (recent.length === USER_MESSAGE_LIMIT) {
          const oldest = recent[USER_MESSAGE_LIMIT - 1].createdAt;
          const waitMs =
            oldest.getTime() + USER_MESSAGE_WINDOW_MS - now.getTime();
          throw new ChatRateLimitError(Math.ceil(waitMs / 1000));
        }

        const sent = await tx.message.create({
          data: {
            conversationId: conversation.id,
            senderType: MessageSenderType.USER,
            senderUserId: userId,
            content,
            attachmentUrl,
            createdAt: now,
          },
          include: {
            senderAdmin: {
              select: { id: true, username: true, fullName: true },
            },
          },
        });
        await tx.conversation.update({
          where: { id: conversation.id },
          data: {
            lastMessageAt: sent.createdAt,
            status: ConversationStatus.OPEN,
          },
        });
        return sent;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );

    await this.adminNotificationsService.fanOutToAllActiveAdmins({
      type: NotificationType.CHAT_MESSAGE,
      title: 'New live chat message',
      body: previewContent(content),
      data: { conversationId: conversation.id },
    });

    return message;
  }

  async sendMessageAsAdmin(
    adminId: string,
    conversationId: string,
    content: string,
    attachmentUrl?: string,
  ) {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
    });
    if (!conversation) throw new NotFoundException('Conversation not found');

    const message = await this.prisma.message.create({
      data: {
        conversationId,
        senderType: MessageSenderType.ADMIN,
        senderAdminId: adminId,
        content,
        attachmentUrl,
      },
      include: {
        senderAdmin: { select: { id: true, username: true, fullName: true } },
      },
    });

    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        lastMessageAt: message.createdAt,
        assignedAdminId: conversation.assignedAdminId ?? adminId,
      },
    });

    await this.userNotificationsService.create({
      userId: conversation.userId,
      type: NotificationType.CHAT_MESSAGE,
      title: 'New message from support',
      body: previewContent(content),
      data: { conversationId },
    });

    return message;
  }

  async markRead(conversationId: string, readerType: MessageSenderType) {
    const opposingSender =
      readerType === MessageSenderType.USER
        ? MessageSenderType.ADMIN
        : MessageSenderType.USER;

    await this.prisma.message.updateMany({
      where: { conversationId, senderType: opposingSender, isRead: false },
      data: { isRead: true },
    });
  }
}
