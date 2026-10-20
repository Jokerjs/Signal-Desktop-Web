// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { ReadStatus } from '../../messages/MessageReadStatus.std.ts';
import { isConversationMuted } from '../../util/isConversationMuted.std.ts';
import { createLogger } from '../../logging/log.std.ts';
import type { WebConversation, WebMessage } from '../types.std.ts';
import type { WebSettings } from './webSettings.dom.ts';

const log = createLogger('webNotifications');

export type WebNotificationPermission =
  | NotificationPermission
  | 'unsupported'
  | 'insecure'
  | 'error';

export function getWebNotificationPermission(): WebNotificationPermission {
  if (!window.isSecureContext) {
    return 'insecure';
  }
  if (typeof window.Notification !== 'function') {
    return 'unsupported';
  }
  return window.Notification.permission;
}

export async function requestWebNotificationPermission(): Promise<WebNotificationPermission> {
  const permission = getWebNotificationPermission();
  if (permission !== 'default') {
    return permission;
  }
  try {
    return await window.Notification.requestPermission();
  } catch (error) {
    log.error('Failed to request browser notification permission', error);
    return 'error';
  }
}

export class WebMessageNotifications {
  readonly #notifications = new Map<string, Notification>();

  public show({
    message,
    conversation,
    settings,
    title,
    body,
    newMessageText,
    isConversationOpen,
    isMentionOrReply,
    onOpenConversation,
  }: Readonly<{
    message: WebMessage;
    conversation: WebConversation;
    settings: Pick<WebSettings, 'notificationContent' | 'audioNotifications'>;
    title: string;
    body: string;
    newMessageText: string;
    isConversationOpen: boolean;
    isMentionOrReply: boolean;
    onOpenConversation: (conversationId: string, messageId: string) => void;
  }>): void {
    if (
      getWebNotificationPermission() !== 'granted' ||
      settings.notificationContent === 'off' ||
      message.direction !== 'incoming' ||
      message.readStatus !== ReadStatus.Unread ||
      message.deletedForEveryone ||
      message.isErased ||
      isConversationOpen ||
      conversation.isBlocked ||
      (isConversationMuted(conversation) &&
        (conversation.dontNotifyForMentionsIfMuted || !isMentionOrReply))
    ) {
      return;
    }

    try {
      this.clearConversation(message.conversationId);
      const notification = new window.Notification(
        settings.notificationContent === 'count' ? 'Signal' : title,
        {
          body:
            settings.notificationContent === 'message'
              ? body || newMessageText
              : newMessageText,
          tag: message.conversationId,
          silent: true,
        }
      );
      this.#notifications.set(message.conversationId, notification);
      notification.onclick = () => {
        window.focus();
        this.clearConversation(message.conversationId);
        onOpenConversation(message.conversationId, message.id);
      };
      notification.onclose = () => {
        if (this.#notifications.get(message.conversationId) === notification) {
          this.#notifications.delete(message.conversationId);
        }
      };
      notification.onerror = () => {
        if (this.#notifications.get(message.conversationId) === notification) {
          this.clearConversation(message.conversationId);
        }
        log.error('Browser failed to display a message notification');
      };
    } catch (error) {
      log.error('Failed to create browser message notification', error);
    }
  }

  public clearConversation(conversationId: string): void {
    const notification = this.#notifications.get(conversationId);
    this.#notifications.delete(conversationId);
    notification?.close();
  }

  public clear(): void {
    for (const conversationId of this.#notifications.keys()) {
      this.clearConversation(conversationId);
    }
  }
}
