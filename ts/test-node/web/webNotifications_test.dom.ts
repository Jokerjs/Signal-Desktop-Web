// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';
import sinon from 'sinon';
import { strictAssert } from '../../util/assert.std.ts';
import { ReadStatus } from '../../messages/MessageReadStatus.std.ts';
import {
  getWebNotificationPermission,
  requestWebNotificationPermission,
  WebMessageNotifications,
} from '../../web/runtime/webNotifications.dom.ts';

class FakeNotification {
  public static permission: NotificationPermission = 'granted';
  public static requestPermission = sinon.stub().resolves('granted');
  public static instances: Array<FakeNotification> = [];
  public static failCreation = false;
  public onclick: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: (() => void) | null = null;
  public close = sinon.spy();
  public readonly title: string;
  public readonly options: NotificationOptions;

  constructor(title: string, options: NotificationOptions) {
    this.title = title;
    this.options = options;
    if (FakeNotification.failCreation) {
      throw new Error('Notifications unavailable');
    }
    FakeNotification.instances.push(this);
  }
}

describe('webNotifications', () => {
  let originalWindow: typeof window;
  let notifications: WebMessageNotifications;
  const sandbox = sinon.createSandbox();

  function notificationAt(index: number): FakeNotification {
    const notification = FakeNotification.instances[index];
    strictAssert(notification !== undefined, 'Expected a browser notification');
    return notification;
  }

  function options(): Parameters<WebMessageNotifications['show']>[0] {
    return {
      message: {
        id: 'message-1',
        conversationId: 'conversation-1',
        timestamp: 1,
        direction: 'incoming',
        readStatus: ReadStatus.Unread,
      },
      conversation: { id: 'conversation-1' },
      settings: { notificationContent: 'message', audioNotifications: false },
      title: 'Alice',
      body: 'Private message',
      newMessageText: 'New message',
      isConversationOpen: false,
      isMentionOrReply: false,
      onOpenConversation: sinon.spy(),
    };
  }

  beforeEach(() => {
    originalWindow = globalThis.window;
    globalThis.window = {
      isSecureContext: true,
      Notification: FakeNotification,
      focus: sinon.spy(),
    } as unknown as typeof window;
    FakeNotification.permission = 'granted';
    FakeNotification.requestPermission = sinon.stub().resolves('granted');
    FakeNotification.instances = [];
    FakeNotification.failCreation = false;
    notifications = new WebMessageNotifications();
    sandbox.stub(console, 'error');
  });

  afterEach(() => {
    notifications.clear();
    globalThis.window = originalWindow;
    sandbox.restore();
  });

  it('requests permission only when it has not been decided', async () => {
    FakeNotification.permission = 'default';
    assert.strictEqual(await requestWebNotificationPermission(), 'granted');
    sinon.assert.calledOnce(FakeNotification.requestPermission);
    FakeNotification.permission = 'denied';
    assert.strictEqual(await requestWebNotificationPermission(), 'denied');
    sinon.assert.calledOnce(FakeNotification.requestPermission);
  });

  it('handles insecure contexts, missing APIs, and permission request failures', async () => {
    Object.defineProperty(window, 'isSecureContext', { value: false });
    assert.strictEqual(getWebNotificationPermission(), 'insecure');
    Object.defineProperty(window, 'isSecureContext', { value: true });
    FakeNotification.permission = 'default';
    FakeNotification.requestPermission.rejects(new Error('Permission failed'));
    assert.strictEqual(await requestWebNotificationPermission(), 'error');
    Object.defineProperty(window, 'Notification', { value: undefined });
    assert.strictEqual(getWebNotificationPermission(), 'unsupported');
    notifications.show(options());
    assert.lengthOf(FakeNotification.instances, 0);
  });

  it('shows an incoming message and opens its conversation on click', () => {
    const args = options();
    notifications.show(args);
    const notification = notificationAt(0);
    assert.strictEqual(notification.title, 'Alice');
    assert.deepEqual(notification.options, {
      body: 'Private message',
      tag: 'conversation-1',
      silent: true,
    });
    notification.onclick?.();
    sinon.assert.calledOnce(window.focus as sinon.SinonSpy);
    sinon.assert.calledWithExactly(
      args.onOpenConversation as sinon.SinonSpy,
      'conversation-1',
      'message-1'
    );
    sinon.assert.calledOnce(notification.close);
  });

  it('respects notification content privacy and stays silent even with saved sound preferences', () => {
    const args = options();
    notifications.show({
      ...args,
      settings: { notificationContent: 'name', audioNotifications: true },
    });
    notifications.show({
      ...args,
      settings: { notificationContent: 'count', audioNotifications: false },
    });
    const nameOnly = notificationAt(0);
    const anonymous = notificationAt(1);
    assert.strictEqual(nameOnly.title, 'Alice');
    assert.strictEqual(nameOnly.options.body, 'New message');
    assert.isTrue(nameOnly.options.silent);
    assert.strictEqual(anonymous.title, 'Signal');
    assert.strictEqual(anonymous.options.body, 'New message');
    assert.isTrue(anonymous.options.silent);
  });

  it('suppresses disabled notifications, outgoing, read, erased, blocked, and currently open messages', () => {
    const args = options();
    notifications.show({ ...args, isConversationOpen: true });
    notifications.show({
      ...args,
      settings: { ...args.settings, notificationContent: 'off' },
    });
    notifications.show({
      ...args,
      conversation: { ...args.conversation, isBlocked: true },
    });
    notifications.show({
      ...args,
      message: { ...args.message, direction: 'outgoing' },
    });
    notifications.show({
      ...args,
      message: { ...args.message, readStatus: ReadStatus.Read },
    });
    notifications.show({
      ...args,
      message: { ...args.message, deletedForEveryone: true },
    });
    notifications.show({
      ...args,
      message: { ...args.message, isErased: true },
    });
    FakeNotification.permission = 'denied';
    notifications.show(args);
    FakeNotification.permission = 'default';
    notifications.show(args);
    assert.lengthOf(FakeNotification.instances, 0);
    sinon.assert.notCalled(FakeNotification.requestPermission);
  });

  it('allows mentions and replies in muted chats unless explicitly disabled', () => {
    const args = options();
    const conversation = {
      ...args.conversation,
      muteExpiresAt: Date.now() + 60_000,
    };
    notifications.show({ ...args, conversation });
    assert.lengthOf(FakeNotification.instances, 0);
    notifications.show({ ...args, conversation, isMentionOrReply: true });
    assert.lengthOf(FakeNotification.instances, 1);
    notifications.show({
      ...args,
      conversation: { ...conversation, dontNotifyForMentionsIfMuted: true },
      isMentionOrReply: true,
    });
    assert.lengthOf(FakeNotification.instances, 1);
    notifications.show({
      ...args,
      conversation: { ...conversation, muteExpiresAt: Date.now() - 1 },
    });
    assert.lengthOf(FakeNotification.instances, 2);
  });

  it('replaces notifications per conversation and cleans up all remaining notifications', () => {
    const args = options();
    notifications.show(args);
    notifications.show({
      ...args,
      message: { ...args.message, id: 'message-2' },
    });
    const first = notificationAt(0);
    const second = notificationAt(1);
    sinon.assert.calledOnce(first.close);
    first.onclose?.();
    notifications.clearConversation('conversation-1');
    sinon.assert.calledOnce(second.close);
    notifications.show(args);
    notifications.clear();
    sinon.assert.calledOnce(notificationAt(2).close);
  });

  it('contains browser notification failures without interrupting message handling', () => {
    FakeNotification.failCreation = true;
    assert.doesNotThrow(() => notifications.show(options()));
    FakeNotification.failCreation = false;
    notifications.show(options());
    const notification = notificationAt(0);
    notification.onerror?.();
    sinon.assert.calledOnce(notification.close);
  });
});
