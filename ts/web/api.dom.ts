// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { getRenderApiBaseUrl } from './renderConfig.dom.ts';
import type {
  LinkedPayload,
  LinkedSessionRecord,
  MessageStreamEvent,
  ContactsBootstrap,
  ProvisioningSession,
  WebAttachment,
  WebDeleteForEveryone,
  WebGroupSendEndorsements,
  WebPinMessage,
  WebUnpinMessage,
  WebMessage,
  WebConversation,
  WebAccount,
} from './types.std.ts';
import { pruneProtocolStateForDevice } from './protocolState.std.ts';
import { getWebAttachmentContentType } from './attachmentMime.std.ts';
import { HTTPError } from '../types/HTTPError.std.ts';
import { ZERO_ACCESS_KEY } from '../types/SealedSender.std.ts';

function apiUrl(path: string): URL {
  return new URL(path.replace(/^\/+/, ''), getRenderApiBaseUrl());
}

let currentMessageRuntimeSessionId: string | undefined;
const MESSAGE_STREAM_READ_TIMEOUT_MS = 90_000;

type WebHttpError = HTTPError & {
  body?: unknown;
};

type WebMessageChallengeRequest = Readonly<{
  error?: string;
  options?: ReadonlyArray<string>;
  retryAfterMs?: number;
  runtimeSessionId?: string;
  token: string;
}>;

type WebMessageChallengeHandler = (
  request: WebMessageChallengeRequest
) => Promise<void>;

type RequestOfficialCaptcha = () => Promise<
  | Readonly<{ status: 'completed'; captcha: string }>
  | Readonly<{ status: 'cancelled' | 'unavailable' }>
>;

declare global {
  interface Window {
    signalOfficialCaptcha?: RequestOfficialCaptcha;
  }
}

type OfficialCaptchaPrompt = {
  request: WebMessageChallengeRequest;
  element: HTMLElement;
  busy: boolean;
};

let officialCaptchaPrompt: OfficialCaptchaPrompt | undefined;

type HCaptchaApi = Readonly<{
  render: (
    container: HTMLElement | string,
    options: Readonly<Record<string, unknown>>
  ) => string;
  remove?: (widgetId: string) => void;
}>;

let messageChallengeHandler: WebMessageChallengeHandler | undefined;
let hCaptchaLoadPromise: Promise<HCaptchaApi> | undefined;

const SIGNAL_HCAPTCHA_SITEKEY = '5fad97ac-7d06-4e44-b18a-b950b20148ff';
const SIGNAL_HCAPTCHA_SCHEME = 'signal-hcaptcha';
const SIGNAL_HCAPTCHA_ACTION = 'challenge';
const SIGNAL_DESKTOP_VERSION = '8.18.0';
const SIGNAL_DESKTOP_MACOS_RELEASE = '25.4.0';
const SIGNAL_DESKTOP_WINDOWS_RELEASE = '10.0.22000';
const SIGNAL_DESKTOP_LINUX_RELEASE = '6.8.0';

export function setMessageChallengeHandler(
  handler: WebMessageChallengeHandler | undefined
): void {
  messageChallengeHandler = handler;
}

export function getSignalDesktopDeviceName(): 'macOS' | 'Windows' | 'Linux' {
  const platform = navigator.platform.toLowerCase();
  if (platform.includes('mac')) {
    return 'macOS';
  }
  if (platform.includes('win')) {
    return 'Windows';
  }
  return 'Linux';
}

export function getSignalDesktopUserAgent(): string {
  const deviceName = getSignalDesktopDeviceName();
  if (deviceName === 'macOS') {
    return `Signal-Desktop/${SIGNAL_DESKTOP_VERSION} macOS ${SIGNAL_DESKTOP_MACOS_RELEASE}`;
  }
  if (deviceName === 'Windows') {
    return `Signal-Desktop/${SIGNAL_DESKTOP_VERSION} Windows ${SIGNAL_DESKTOP_WINDOWS_RELEASE}`;
  }
  return `Signal-Desktop/${SIGNAL_DESKTOP_VERSION} Linux ${SIGNAL_DESKTOP_LINUX_RELEASE}`;
}

function normalizeDirectAccessKey(
  accessKey: string | undefined
): string | undefined {
  if (accessKey == null) {
    return undefined;
  }

  return accessKey.trim() ? accessKey : ZERO_ACCESS_KEY;
}

function getLinkedSessionRequestBody(
  linkedSession: LinkedSessionRecord,
  includeProtocol = false
): Record<string, unknown> {
  const linkedAci =
    linkedSession.credentials?.aci ?? linkedSession.account.aci ?? undefined;
  const linkedDeviceId = linkedSession.credentials?.deviceId;
  return {
    username: linkedSession.credentials?.username,
    password: linkedSession.credentials?.password,
    deviceId: linkedSession.credentials?.deviceId,
    aci: linkedSession.credentials?.aci,
    pni: linkedSession.credentials?.pni,
    number: linkedSession.credentials?.number,
    storageServiceKey: linkedSession.storageServiceKey,
    linkedPayload: linkedSession.linkedPayload,
    protocol: includeProtocol
      ? pruneProtocolStateForDevice(
          linkedSession.protocol,
          linkedAci,
          linkedDeviceId
        )
      : undefined,
    clientUserAgent: getSignalDesktopUserAgent(),
  };
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const details = await response.text();
    let body: unknown;
    if (details) {
      try {
        body = JSON.parse(details);
      } catch {
        body = undefined;
      }
    }
    const error = new HTTPError(
      details && response.status !== 428
        ? `Request failed with status ${response.status}: ${details}`
        : `Request failed with status ${response.status}`,
      {
        code: response.status,
        headers: Object.fromEntries(response.headers),
        response,
      }
    );
    (error as WebHttpError).body = body;
    throw error;
  }
  return response.json() as Promise<T>;
}

function isWebRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function getMessageChallengeRequest(
  error: unknown,
  runtimeSessionId: string | undefined
): WebMessageChallengeRequest | undefined {
  if (!(error instanceof HTTPError) || error.code !== 428) {
    return undefined;
  }

  const body = (error as WebHttpError).body;
  if (!isWebRecord(body)) {
    return undefined;
  }

  const token = body.token;
  if (typeof token !== 'string' || !token) {
    return undefined;
  }

  const options = Array.isArray(body.options)
    ? body.options.filter((item): item is string => typeof item === 'string')
    : undefined;

  return {
    error: typeof body.error === 'string' ? body.error : undefined,
    options,
    retryAfterMs:
      typeof body.retryAfterMs === 'number' ? body.retryAfterMs : undefined,
    runtimeSessionId,
    token,
  };
}

function dismissOfficialCaptchaPrompt(): void {
  officialCaptchaPrompt?.element.remove();
  officialCaptchaPrompt = undefined;
}

function showOfficialCaptchaPrompt(
  request: WebMessageChallengeRequest,
  requestCaptcha: RequestOfficialCaptcha
): void {
  if (!request.runtimeSessionId || request.runtimeSessionId !== currentMessageRuntimeSessionId) {
    return;
  }

  if (officialCaptchaPrompt?.request.runtimeSessionId === request.runtimeSessionId) {
    if (!officialCaptchaPrompt.busy) {
      officialCaptchaPrompt.request = request;
    }
    return;
  }
  dismissOfficialCaptchaPrompt();

  const element = document.createElement('aside');
  Object.assign(element.style, {
    position: 'fixed',
    insetInlineEnd: '16px',
    bottom: '72px',
    maxWidth: 'calc(100% - 32px)',
    zIndex: '1000',
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    padding: '12px 16px',
    border: '1px solid #d4d8df',
    borderRadius: '8px',
    background: '#fff',
    color: '#1b1b1b',
    boxShadow: '0 3px 12px #0002',
  });
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  status.textContent = 'Signal 需要完成人机验证后才能发送消息。';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '开始验证';
  Object.assign(button.style, {
    padding: '6px 10px',
    border: '1px solid #1a73e8',
    borderRadius: '4px',
    color: '#1a73e8',
    background: '#fff',
    whiteSpace: 'nowrap',
  });
  element.append(status, button);

  const prompt: OfficialCaptchaPrompt = { request, element, busy: false };
  officialCaptchaPrompt = prompt;
  button.onclick = async () => {
    if (prompt.busy || officialCaptchaPrompt !== prompt) {
      return;
    }
    const { runtimeSessionId, token } = prompt.request;
    prompt.busy = true;
    button.disabled = true;
    status.textContent = '请在 Signal 窗口完成验证，然后重新发送消息。';
    try {
      const result = await requestCaptcha();
      if (officialCaptchaPrompt !== prompt || runtimeSessionId !== currentMessageRuntimeSessionId) {
        return;
      }
      if (result.status === 'cancelled') {
        status.textContent = '验证已取消。发送仍暂停，请在准备好后重新验证。';
        return;
      }
      if (result.status !== 'completed') {
        status.textContent = '无法加载 Signal 验证。请检查网络后重试。';
        return;
      }

      await submitMessageChallenge({ captcha: result.captcha, runtimeSessionId, token });
      if (officialCaptchaPrompt === prompt) {
        dismissOfficialCaptchaPrompt();
      }
    } catch {
      status.textContent = '未能完成 Signal 验证。请重试。';
    } finally {
      button.disabled = false;
      prompt.busy = false;
    }
  };
  document.body.append(element);
}

function getHCaptcha(): HCaptchaApi | undefined {
  return (window as typeof window & { hcaptcha?: HCaptchaApi }).hcaptcha;
}

async function loadHCaptcha(): Promise<HCaptchaApi> {
  const loaded = getHCaptcha();
  if (loaded) {
    return loaded;
  }

  hCaptchaLoadPromise ??= new Promise<HCaptchaApi>((resolve, reject) => {
    const script = document.createElement('script');
    script.async = true;
    script.defer = true;
    script.src = 'https://js.hcaptcha.com/1/api.js?render=explicit';
    script.onload = () => {
      const hcaptcha = getHCaptcha();
      if (hcaptcha) {
        resolve(hcaptcha);
        return;
      }
      reject(new Error('hCaptcha script loaded without hcaptcha API'));
    };
    script.onerror = () => {
      hCaptchaLoadPromise = undefined;
      reject(new Error('Failed to load hCaptcha script'));
    };
    document.head.appendChild(script);
  });

  return hCaptchaLoadPromise;
}

function getCaptchaTheme(): 'dark' | 'light' {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  } catch {
    return 'light';
  }
}

function createSignalCaptchaSolution(hcaptchaToken: string): string {
  return [
    SIGNAL_HCAPTCHA_SCHEME,
    SIGNAL_HCAPTCHA_SITEKEY,
    SIGNAL_HCAPTCHA_ACTION,
    hcaptchaToken,
  ].join('.');
}

async function requestWebCaptcha(): Promise<string> {
  const overlay = document.createElement('div');
  overlay.style.alignItems = 'center';
  overlay.style.background = 'rgba(0, 0, 0, 0.45)';
  overlay.style.display = 'flex';
  overlay.style.inset = '0';
  overlay.style.justifyContent = 'center';
  overlay.style.position = 'fixed';
  overlay.style.zIndex = '2147483647';

  const dialog = document.createElement('div');
  dialog.style.background = getCaptchaTheme() === 'dark' ? '#1f1f1f' : '#fff';
  dialog.style.borderRadius = '10px';
  dialog.style.boxShadow = '0 18px 48px rgba(0, 0, 0, 0.35)';
  dialog.style.boxSizing = 'border-box';
  dialog.style.color = getCaptchaTheme() === 'dark' ? '#f4f4f4' : '#1b1b1b';
  dialog.style.maxWidth = '420px';
  dialog.style.padding = '24px';
  dialog.style.width = 'calc(100vw - 40px)';

  const title = document.createElement('div');
  title.textContent = 'Signal captcha required';
  title.style.fontSize = '18px';
  title.style.fontWeight = '600';
  title.style.marginBottom = '8px';

  const description = document.createElement('div');
  description.textContent =
    'Complete this captcha to continue sending messages.';
  description.style.fontSize = '14px';
  description.style.lineHeight = '20px';
  description.style.marginBottom = '18px';

  const captchaContainer = document.createElement('div');
  captchaContainer.style.minHeight = '78px';

  const buttonRow = document.createElement('div');
  buttonRow.style.display = 'flex';
  buttonRow.style.justifyContent = 'flex-end';
  buttonRow.style.marginTop = '18px';

  const cancelButton = document.createElement('button');
  cancelButton.textContent = 'Cancel';
  cancelButton.type = 'button';
  cancelButton.style.background = 'transparent';
  cancelButton.style.border = '0';
  cancelButton.style.color =
    getCaptchaTheme() === 'dark' ? '#a8c7ff' : '#1a73e8';
  cancelButton.style.cursor = 'pointer';
  cancelButton.style.font = 'inherit';
  cancelButton.style.padding = '8px 10px';

  buttonRow.appendChild(cancelButton);
  dialog.append(title, description, captchaContainer, buttonRow);
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);

  return new Promise<string>((resolve, reject) => {
    let widgetId: string | undefined;
    let isSettled = false;

    const cleanup = () => {
      try {
        if (widgetId) {
          getHCaptcha()?.remove?.(widgetId);
        }
      } catch {
        // SDK 清理失败也不能阻止弹窗关闭和验证任务结束。
      } finally {
        overlay.remove();
      }
    };

    const settle = (callback: () => void) => {
      if (isSettled) {
        return;
      }
      isSettled = true;
      cleanup();
      callback();
    };

    cancelButton.onclick = () => {
      settle(() => reject(new Error('Signal captcha challenge was cancelled')));
    };

    void loadHCaptcha()
      .then(hcaptcha => {
        if (isSettled) {
          return;
        }
        widgetId = hcaptcha.render(captchaContainer, {
          callback: (hcaptchaToken: string) => {
            settle(() => resolve(createSignalCaptchaSolution(hcaptchaToken)));
          },
          'error-callback': () => {
            settle(() => reject(new Error('Signal captcha challenge failed')));
          },
          'expired-callback': () => {
            settle(() => reject(new Error('Signal captcha challenge expired')));
          },
          sitekey: SIGNAL_HCAPTCHA_SITEKEY,
          theme: getCaptchaTheme(),
        });
      })
      .catch(error => {
        settle(() =>
          reject(
            error instanceof Error
              ? error
              : new Error('Signal captcha challenge failed')
          )
        );
      });
  });
}

async function defaultMessageChallengeHandler({
  runtimeSessionId,
  token,
}: WebMessageChallengeRequest): Promise<void> {
  const captcha = await requestWebCaptcha();
  if (!captcha) {
    throw new Error('Signal captcha challenge was cancelled');
  }

  window.reduxActions?.network.setChallengeStatus('pending');
  await submitMessageChallenge({
    captcha,
    runtimeSessionId,
    token,
  });
}

async function solveMessageChallengeIfNeeded(
  error: unknown,
  runtimeSessionId: string | undefined
): Promise<boolean> {
  const request = getMessageChallengeRequest(error, runtimeSessionId);
  if (!request) {
    return false;
  }

  if (request.options && !request.options.includes('captcha')) {
    return false;
  }

  if (window.signalOfficialCaptcha) {
    showOfficialCaptchaPrompt(request, window.signalOfficialCaptcha);
    // 当前发送仍失败。只有人工验证得到 Signal 确认后，用户才能重新发送。
    return false;
  }
  if (window.location.protocol === 'file:') {
    throw new Error('请更新桌面客户端后完成 Signal 人机验证');
  }

  window.reduxActions?.network.setChallengeStatus('required');
  try {
    await (messageChallengeHandler ?? defaultMessageChallengeHandler)(request);
    return true;
  } finally {
    window.reduxActions?.network.setChallengeStatus('idle');
  }
}

async function fetchMessageJson<T>(
  path: string,
  init: RequestInit,
  runtimeSessionId: string | undefined
): Promise<T> {
  try {
    return await parseJsonResponse<T>(await fetch(apiUrl(path), init));
  } catch (error) {
    const solved = await solveMessageChallengeIfNeeded(error, runtimeSessionId);
    if (!solved) {
      throw error;
    }
  }

  return parseJsonResponse<T>(await fetch(apiUrl(path), init));
}

async function parseSignalApiJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const details = await response.text();
    throw new HTTPError(details || response.statusText, {
      code: response.status,
      headers: Object.fromEntries(response.headers),
      response,
    });
  }
  return response.json() as Promise<T>;
}

function getOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function isLinkedPayload(value: unknown): value is LinkedPayload {
  if (!isRecord(value)) {
    return false;
  }

  return isRecord(value.account) && isRecord(value.credentials);
}

function getLinkedPayloadFromProvisioningResponse(
  raw: Record<string, unknown>
): LinkedPayload | undefined {
  if (isLinkedPayload(raw.linkedPayload)) {
    return raw.linkedPayload;
  }
  if (isLinkedPayload(raw)) {
    return raw;
  }
  return undefined;
}

function normalizeProvisioningSession(raw: unknown): ProvisioningSession {
  if (!isRecord(raw)) {
    throw new Error('Provisioning session response is not an object');
  }

  const sessionId =
    getOptionalString(raw.sessionId) ?? getOptionalString(raw.id);
  if (!sessionId) {
    throw new Error('Provisioning session response is missing session id');
  }

  const createdAt = getOptionalNumber(raw.createdAt) ?? Date.now();

  return {
    sessionId,
    status:
      getOptionalString(raw.status) ??
      getOptionalString(raw.state) ??
      'pending',
    url: getOptionalString(raw.url) ?? getOptionalString(raw.provisioningUrl),
    error: getOptionalString(raw.error),
    createdAt,
    updatedAt: getOptionalNumber(raw.updatedAt) ?? createdAt,
    linkedPayload: getLinkedPayloadFromProvisioningResponse(raw),
  };
}

export async function startProvisioningSession(
  deviceName: string
): Promise<ProvisioningSession> {
  const response = await fetch(apiUrl('/provisioning/sessions'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      clientUserAgent: getSignalDesktopUserAgent(),
      deviceName,
    }),
  });
  return normalizeProvisioningSession(await parseJsonResponse(response));
}

export async function getProvisioningSession(
  sessionId: string
): Promise<ProvisioningSession> {
  const response = await fetch(apiUrl(`/provisioning/sessions/${sessionId}`));
  return normalizeProvisioningSession(await parseJsonResponse(response));
}

export async function getProvisioningLinkedSession(
  sessionId: string
): Promise<LinkedPayload> {
  const response = await fetch(
    apiUrl(`/provisioning/sessions/${sessionId}/linked-session`)
  );
  if (response.ok) {
    return parseJsonResponse(response);
  }

  if (response.status === 404) {
    const session = await getProvisioningSession(sessionId);
    if (session.linkedPayload) {
      return session.linkedPayload;
    }
  }

  return parseJsonResponse(response);
}

export async function consumeMessageTransportStream({
  importBackup = true,
  linkedSession,
  includeProtocol = false,
  signal,
  onEvent,
}: Readonly<{
  importBackup?: boolean;
  linkedSession: LinkedSessionRecord;
  includeProtocol?: boolean;
  signal: AbortSignal;
  onEvent: (event: MessageStreamEvent) => void | Promise<void>;
}>): Promise<void> {
  const streamAbortController = new AbortController();
  const abortStream = (): void => {
    streamAbortController.abort();
  };
  if (signal.aborted) {
    abortStream();
  } else {
    signal.addEventListener('abort', abortStream, { once: true });
  }

  let readWatchdog: ReturnType<typeof setTimeout> | undefined;
  const clearReadWatchdog = (): void => {
    if (readWatchdog) {
      clearTimeout(readWatchdog);
      readWatchdog = undefined;
    }
  };
  const resetReadWatchdog = (): void => {
    clearReadWatchdog();
    readWatchdog = setTimeout(() => {
      streamAbortController.abort();
    }, MESSAGE_STREAM_READ_TIMEOUT_MS);
  };

  currentMessageRuntimeSessionId = undefined;
  let runtimeSessionId: string | undefined;
  try {
    resetReadWatchdog();
    const response = await fetch(apiUrl('/messages/stream'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...getLinkedSessionRequestBody(linkedSession, includeProtocol),
        importBackup,
      }),
      signal: streamAbortController.signal,
    });

    if (!response.ok) {
      throw new Error(`Failed to open message stream: ${response.status}`);
    }
    if (!response.body) {
      throw new Error('Message stream did not return a readable body');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const handleStreamEvent = async (event: MessageStreamEvent) => {
      resetReadWatchdog();
      await onEvent(event);
      if (event.type === 'session') {
        runtimeSessionId = event.sessionId;
        if (currentMessageRuntimeSessionId !== runtimeSessionId) {
          dismissOfficialCaptchaPrompt();
        }
        currentMessageRuntimeSessionId = event.sessionId;
      }
      if (event.streamEventId) {
        void acknowledgeMessageStreamEvent({
          aci: linkedSession.credentials?.aci ?? linkedSession.account.aci,
          eventId: event.streamEventId,
          runtimeSessionId,
        });
      }
    };
    while (true) {
      const { value, done } = await reader.read();
      resetReadWatchdog();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
          await handleStreamEvent(JSON.parse(trimmed) as MessageStreamEvent);
        }
      }
    }
    const remaining = buffer.trim();
    if (remaining) {
      await handleStreamEvent(JSON.parse(remaining) as MessageStreamEvent);
    }
  } finally {
    clearReadWatchdog();
    signal.removeEventListener('abort', abortStream);
    if (currentMessageRuntimeSessionId === runtimeSessionId) {
      dismissOfficialCaptchaPrompt();
      currentMessageRuntimeSessionId = undefined;
    }
  }
}

export async function acknowledgeMessageStreamEvent({
  aci,
  eventId,
  runtimeSessionId,
}: Readonly<{
  aci?: string;
  eventId: string;
  runtimeSessionId?: string;
}>): Promise<void> {
  await fetch(apiUrl('/messages/stream/ack'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      aci,
      eventId,
      sessionId: runtimeSessionId,
    }),
  });
}

export async function notifySignalNetworkChange(): Promise<void> {
  await fetch(apiUrl('/network/change'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: currentMessageRuntimeSessionId,
    }),
  });
}

export async function sendDirectTextMessage({
  runtimeSessionId,
  accessKey,
  destinationServiceId,
  destinationE164,
  body,
  timestamp,
  attachments,
  isViewOnce,
  pinMessage,
  unpinMessage,
  quote,
  sticker,
}: Readonly<{
  runtimeSessionId?: string;
  accessKey?: string;
  destinationE164?: string;
  destinationServiceId: string;
  body: string;
  timestamp: number;
  attachments?: ReadonlyArray<WebAttachment>;
  isViewOnce?: boolean;
  pinMessage?: WebPinMessage;
  unpinMessage?: WebUnpinMessage;
  quote?: WebMessage['quote'];
  sticker?: WebMessage['sticker'];
}>): Promise<WebMessage & { attachments?: ReadonlyArray<WebAttachment> }> {
  return fetchMessageJson(
    '/messages/send',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: runtimeSessionId,
        accessKey: normalizeDirectAccessKey(accessKey),
        destinationE164,
        destinationServiceId,
        body,
        timestamp,
        attachments,
        isViewOnce,
        pinMessage,
        unpinMessage,
        quote,
        sticker,
      }),
    },
    runtimeSessionId
  );
}

export async function submitMessageChallenge({
  runtimeSessionId,
  token,
  captcha,
}: Readonly<{
  runtimeSessionId?: string;
  token: string;
  captcha: string;
}>): Promise<{ ok: true }> {
  const response = await fetch(apiUrl('/messages/challenge'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: runtimeSessionId,
      type: 'captcha',
      token,
      captcha,
    }),
  });
  return parseJsonResponse(response);
}

export async function sendDirectExpirationTimerUpdate({
  runtimeSessionId,
  accessKey,
  destinationE164,
  destinationServiceId,
  expireTimer,
  expireTimerVersion,
  timestamp,
}: Readonly<{
  runtimeSessionId?: string;
  accessKey?: string;
  destinationE164?: string;
  destinationServiceId: string;
  expireTimer?: number;
  expireTimerVersion: number;
  timestamp: number;
}>): Promise<WebMessage> {
  return fetchMessageJson(
    '/messages/expiration-timer',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: runtimeSessionId,
        accessKey: normalizeDirectAccessKey(accessKey),
        destinationE164,
        destinationServiceId,
        expireTimer,
        expireTimerVersion,
        timestamp,
      }),
    },
    runtimeSessionId
  );
}

export async function writeProfile({
  aboutEmoji,
  aboutText,
  avatarBase64,
  familyName,
  firstName,
  hasOtherDevices,
  phoneNumberSharing,
  removeAvatar,
  runtimeSessionId,
  timestamp,
}: Readonly<{
  aboutEmoji?: string;
  aboutText?: string;
  avatarBase64?: string;
  familyName?: string;
  firstName: string;
  hasOtherDevices: boolean;
  phoneNumberSharing: boolean;
  removeAvatar?: boolean;
  runtimeSessionId?: string;
  timestamp: number;
}>): Promise<{
  account: WebAccount;
  protocol?: LinkedSessionRecord['protocol'];
  timestamp: number;
}> {
  const response = await fetch(apiUrl('/profile/write'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      aboutEmoji,
      aboutText,
      avatarBase64,
      familyName,
      firstName,
      hasOtherDevices,
      phoneNumberSharing,
      removeAvatar,
      sessionId: runtimeSessionId,
      timestamp,
    }),
  });
  return parseJsonResponse(response);
}

export async function setPhoneNumberDiscoverability({
  discoverable,
  runtimeSessionId,
}: Readonly<{
  discoverable: boolean;
  runtimeSessionId?: string;
}>): Promise<void> {
  const response = await fetch(
    apiUrl('/profile/phone-number-discoverability'),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        discoverable,
        sessionId: runtimeSessionId ?? currentMessageRuntimeSessionId,
      }),
    }
  );
  await parseJsonResponse(response);
}

export async function reserveSignalUsername({
  runtimeSessionId,
  usernameHashes,
}: Readonly<{
  runtimeSessionId?: string;
  usernameHashes: ReadonlyArray<string>;
}>): Promise<{ usernameHash: string }> {
  const response = await fetch(apiUrl('/username/reserve'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: runtimeSessionId ?? currentMessageRuntimeSessionId,
      usernameHashes,
    }),
  });
  return parseSignalApiJsonResponse(response);
}

export async function reserveSignalUsernameByNickname({
  customDiscriminator,
  maxNicknameLength,
  minNicknameLength,
  nickname,
  previousUsername,
  runtimeSessionId,
}: Readonly<{
  customDiscriminator?: string;
  maxNicknameLength: number;
  minNicknameLength: number;
  nickname: string;
  previousUsername?: string;
  runtimeSessionId?: string;
}>): Promise<{ hashBase64: string; username: string }> {
  const response = await fetch(apiUrl('/username/reserve-by-nickname'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      customDiscriminator,
      maxNicknameLength,
      minNicknameLength,
      nickname,
      previousUsername,
      sessionId: runtimeSessionId ?? currentMessageRuntimeSessionId,
    }),
  });
  return parseSignalApiJsonResponse(response);
}

export async function confirmSignalUsername({
  encryptedUsername,
  runtimeSessionId,
  usernameHash,
  zkProof,
}: Readonly<{
  encryptedUsername: string;
  runtimeSessionId?: string;
  usernameHash: string;
  zkProof: string;
}>): Promise<{ usernameLinkHandle: string }> {
  const response = await fetch(apiUrl('/username/confirm'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      encryptedUsername,
      sessionId: runtimeSessionId ?? currentMessageRuntimeSessionId,
      usernameHash,
      zkProof,
    }),
  });
  return parseSignalApiJsonResponse(response);
}

export async function confirmSignalUsernameReservation({
  hashBase64,
  previousLinkEntropyBase64,
  runtimeSessionId,
  username,
}: Readonly<{
  hashBase64: string;
  previousLinkEntropyBase64?: string;
  runtimeSessionId?: string;
  username: string;
}>): Promise<{ entropyBase64: string; usernameLinkHandle: string }> {
  const response = await fetch(apiUrl('/username/confirm-reservation'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      hashBase64,
      previousLinkEntropyBase64,
      sessionId: runtimeSessionId ?? currentMessageRuntimeSessionId,
      username,
    }),
  });
  return parseSignalApiJsonResponse(response);
}

export async function deleteSignalUsername({
  runtimeSessionId,
}: Readonly<{
  runtimeSessionId?: string;
}>): Promise<void> {
  const response = await fetch(apiUrl('/username/delete'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: runtimeSessionId ?? currentMessageRuntimeSessionId,
    }),
  });
  await parseSignalApiJsonResponse(response);
}

export async function replaceSignalUsernameLink({
  keepLinkHandle,
  runtimeSessionId,
  usernameLinkEncryptedValue,
}: Readonly<{
  keepLinkHandle: boolean;
  runtimeSessionId?: string;
  usernameLinkEncryptedValue: string;
}>): Promise<{ usernameLinkHandle: string }> {
  const response = await fetch(apiUrl('/username/link'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      keepLinkHandle,
      sessionId: runtimeSessionId ?? currentMessageRuntimeSessionId,
      usernameLinkEncryptedValue,
    }),
  });
  return parseSignalApiJsonResponse(response);
}

export async function resetSignalUsernameLink({
  runtimeSessionId,
  username,
}: Readonly<{
  runtimeSessionId?: string;
  username: string;
}>): Promise<{ entropyBase64: string; usernameLinkHandle: string }> {
  const response = await fetch(apiUrl('/username/reset-link'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: runtimeSessionId ?? currentMessageRuntimeSessionId,
      username,
    }),
  });
  return parseSignalApiJsonResponse(response);
}

export async function syncSignalUsernameProfile({
  runtimeSessionId,
  timestamp,
  username,
}: Readonly<{
  runtimeSessionId?: string;
  timestamp: number;
  username?: string;
}>): Promise<{
  account: WebAccount;
  protocol?: LinkedSessionRecord['protocol'];
  timestamp: number;
}> {
  const response = await fetch(apiUrl('/username/sync-profile'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: runtimeSessionId ?? currentMessageRuntimeSessionId,
      timestamp,
      username,
    }),
  });
  return parseJsonResponse(response);
}

export async function sendDirectDeleteForEveryone({
  runtimeSessionId,
  accessKey,
  destinationServiceId,
  deleteForEveryone,
  timestamp,
}: Readonly<{
  runtimeSessionId?: string;
  accessKey?: string;
  destinationServiceId: string;
  deleteForEveryone: WebDeleteForEveryone;
  timestamp: number;
}>): Promise<void> {
  await fetchMessageJson(
    '/messages/send',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: runtimeSessionId,
        accessKey: normalizeDirectAccessKey(accessKey),
        destinationServiceId,
        body: '',
        timestamp,
        deleteForEveryone,
      }),
    },
    runtimeSessionId
  );
}

export async function sendDirectUnpinMessage({
  runtimeSessionId,
  accessKey,
  destinationServiceId,
  unpinMessage,
  timestamp,
}: Readonly<{
  runtimeSessionId?: string;
  accessKey?: string;
  destinationServiceId: string;
  unpinMessage: WebUnpinMessage;
  timestamp: number;
}>): Promise<WebMessage> {
  return fetchMessageJson(
    '/messages/send',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: runtimeSessionId,
        accessKey: normalizeDirectAccessKey(accessKey),
        destinationServiceId,
        body: '',
        timestamp,
        unpinMessage,
      }),
    },
    runtimeSessionId
  );
}

async function getImageMetadata(file: File): Promise<Partial<WebAttachment>> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    const loaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('Failed to load image metadata'));
    });
    image.src = objectUrl;
    await loaded;
    return {
      width: image.naturalWidth || undefined,
      height: image.naturalHeight || undefined,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function getVideoMetadata(file: File): Promise<Partial<WebAttachment>> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'metadata';
    video.playsInline = true;

    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error('Failed to load video metadata'));
      video.src = objectUrl;
    });

    const width = video.videoWidth || undefined;
    const height = video.videoHeight || undefined;
    const duration =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : undefined;

    let thumbnailUrl: string | undefined;
    if (width && height) {
      try {
        if (duration && duration > 0.2) {
          await new Promise<void>((resolve, reject) => {
            video.onseeked = () => resolve();
            video.onerror = () => reject(new Error('Failed to seek video'));
            video.currentTime = 0.1;
          });
        } else {
          await new Promise<void>(resolve => {
            if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
              resolve();
              return;
            }
            video.onloadeddata = () => resolve();
          });
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d')?.drawImage(video, 0, 0, width, height);
        thumbnailUrl = canvas.toDataURL('image/jpeg', 0.82);
      } catch {
        thumbnailUrl = undefined;
      }
    }

    video.removeAttribute('src');
    video.load();

    return {
      width,
      height,
      duration,
      thumbnailUrl,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function getLocalAttachmentMetadata(
  file: File
): Promise<Partial<WebAttachment>> {
  const contentType = getWebAttachmentContentType(file);
  if (contentType.startsWith('image/')) {
    return getImageMetadata(file);
  }
  if (contentType.startsWith('video/')) {
    return getVideoMetadata(file);
  }
  return {};
}

export async function uploadMessageAttachment({
  file,
  runtimeSessionId,
}: Readonly<{
  file: File;
  runtimeSessionId?: string;
}>): Promise<WebAttachment> {
  const contentType = getWebAttachmentContentType(file);
  const metadata = await getLocalAttachmentMetadata(file);
  const requestUrl = apiUrl('/messages/attachment/upload');
  const resolvedRuntimeSessionId =
    runtimeSessionId ?? currentMessageRuntimeSessionId;
  if (resolvedRuntimeSessionId) {
    requestUrl.searchParams.set('sessionId', resolvedRuntimeSessionId);
  }
  requestUrl.searchParams.set('contentType', contentType);
  requestUrl.searchParams.set('size', String(file.size));
  const fileName =
    contentType.startsWith('image/') || contentType.startsWith('video/')
      ? undefined
      : file.name;
  if (fileName) {
    requestUrl.searchParams.set('fileName', fileName);
  }

  const response = await fetch(requestUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
    },
    body: file,
  });
  return {
    ...(await parseJsonResponse(response)),
    contentType,
    fileName,
    ...metadata,
  };
}

export async function sendDirectReaction({
  runtimeSessionId,
  accessKey,
  destinationServiceId,
  destinationE164,
  emoji,
  remove,
  targetAuthorAci,
  targetTimestamp,
  timestamp,
}: Readonly<{
  runtimeSessionId?: string;
  accessKey?: string;
  destinationE164?: string;
  destinationServiceId: string;
  emoji?: string;
  remove: boolean;
  targetAuthorAci: string;
  targetTimestamp: number;
  timestamp: number;
}>): Promise<{ ok: true; timestamp: number }> {
  return fetchMessageJson(
    '/messages/reaction',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: runtimeSessionId,
        accessKey: normalizeDirectAccessKey(accessKey),
        destinationE164,
        destinationServiceId,
        emoji,
        remove,
        targetAuthorAci,
        targetTimestamp,
        timestamp,
      }),
    },
    runtimeSessionId
  );
}

export async function sendGroupReaction({
  runtimeSessionId,
  emoji,
  groupId,
  groupV2,
  groupSendEndorsements,
  recipients,
  remove,
  targetAuthorAci,
  targetTimestamp,
  timestamp,
}: Readonly<{
  runtimeSessionId?: string;
  emoji?: string;
  groupId: string;
  groupV2?: Readonly<{
    masterKey: string;
    revision: number;
  }>;
  groupSendEndorsements?: WebGroupSendEndorsements;
  recipients?: ReadonlyArray<string>;
  remove: boolean;
  targetAuthorAci: string;
  targetTimestamp: number;
  timestamp: number;
}>): Promise<{ ok: true; timestamp: number }> {
  return fetchMessageJson(
    '/messages/reaction',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: runtimeSessionId,
        emoji,
        groupId,
        groupV2,
        groupSendEndorsements,
        recipients,
        remove,
        targetAuthorAci,
        targetTimestamp,
        timestamp,
      }),
    },
    runtimeSessionId
  );
}

export async function sendDirectEditMessage({
  runtimeSessionId,
  accessKey,
  destinationServiceId,
  destinationE164,
  body,
  targetTimestamp,
  timestamp,
}: Readonly<{
  runtimeSessionId?: string;
  accessKey?: string;
  destinationE164?: string;
  destinationServiceId: string;
  body: string;
  targetTimestamp: number;
  timestamp: number;
}>): Promise<{ ok: true; timestamp: number }> {
  return fetchMessageJson(
    '/messages/edit',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: runtimeSessionId,
        accessKey: normalizeDirectAccessKey(accessKey),
        destinationE164,
        destinationServiceId,
        body,
        targetTimestamp,
        timestamp,
      }),
    },
    runtimeSessionId
  );
}

export async function sendGroupTextMessage({
  runtimeSessionId,
  groupId,
  body,
  timestamp,
  attachments,
  deleteForEveryone,
  groupV2,
  groupSendEndorsements,
  isViewOnce,
  pinMessage,
  quote,
  recipients,
  sticker,
  unpinMessage,
}: Readonly<{
  runtimeSessionId?: string;
  groupId: string;
  body: string;
  timestamp: number;
  attachments?: ReadonlyArray<WebAttachment>;
  deleteForEveryone?: WebDeleteForEveryone;
  groupV2?: Readonly<{
    masterKey: string;
    revision: number;
  }>;
  groupSendEndorsements?: WebGroupSendEndorsements;
  isViewOnce?: boolean;
  pinMessage?: WebPinMessage;
  quote?: WebMessage['quote'];
  recipients?: ReadonlyArray<string>;
  sticker?: WebMessage['sticker'];
  unpinMessage?: WebUnpinMessage;
}>): Promise<WebMessage & { attachments?: ReadonlyArray<WebAttachment> }> {
  return fetchMessageJson(
    '/messages/send-group',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: runtimeSessionId,
        groupId,
        body,
        timestamp,
        attachments,
        deleteForEveryone,
        groupV2,
        groupSendEndorsements,
        isViewOnce,
        pinMessage,
        quote,
        recipients,
        sticker,
        unpinMessage,
      }),
    },
    runtimeSessionId
  );
}

export async function modifyGroupMember({
  action,
  conversation,
  recipients,
  runtimeSessionId,
  targetConversation,
  targetServiceId,
}: Readonly<{
  action: 'add' | 'make-admin' | 'make-member' | 'remove';
  conversation: WebConversation;
  recipients: ReadonlyArray<string>;
  runtimeSessionId?: string;
  targetConversation?: WebConversation;
  targetServiceId: string;
}>): Promise<{
  groupChangeBase64: string;
  revision: number;
}> {
  const response = await fetch(apiUrl('/groups/member'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      action,
      conversation,
      recipients,
      sessionId: runtimeSessionId,
      targetConversation,
      targetServiceId,
    }),
  });
  return parseJsonResponse(response);
}

export async function modifyGroupSettings({
  action,
  conversation,
  runtimeSessionId,
  recipients,
  value,
}: Readonly<{
  action:
    | 'access-control-add-from-invite-link'
    | 'access-control-attributes'
    | 'access-control-members'
    | 'access-control-member-label'
    | 'announcements-only'
    | 'description'
    | 'title';
  conversation: WebConversation;
  recipients: ReadonlyArray<string>;
  runtimeSessionId?: string;
  value: boolean | number | string;
}>): Promise<{
  groupChangeBase64: string;
  revision: number;
}> {
  const response = await fetch(apiUrl('/groups/settings'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      action,
      conversation,
      recipients,
      sessionId: runtimeSessionId,
      value,
    }),
  });
  return parseJsonResponse(response);
}

export async function lookupUsername({
  username,
}: Readonly<{
  username: string;
}>): Promise<{ aci?: string | null; username: string }> {
  const response = await fetch(apiUrl('/contacts/lookup-username'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: currentMessageRuntimeSessionId,
      username,
    }),
  });
  return parseJsonResponse(response);
}

export async function lookupPhoneNumbers({
  acisAndAccessKeys,
  e164s,
}: Readonly<{
  acisAndAccessKeys: ReadonlyArray<{ aci: string; accessKey: string }>;
  e164s: ReadonlyArray<string>;
}>): Promise<{
  debugPermitsUsed: number;
  entries: ReadonlyArray<readonly [string, { aci?: string; pni?: string }]>;
}> {
  const response = await fetch(apiUrl('/contacts/lookup-phone-numbers'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      acisAndAccessKeys,
      e164s,
      sessionId: currentMessageRuntimeSessionId,
    }),
  });
  return parseJsonResponse(response);
}

export async function createGroupConversation({
  avatar,
  conversationIds,
  conversations,
  expireTimer,
  name,
}: Readonly<{
  avatar?: string;
  conversationIds: ReadonlyArray<string>;
  conversations: Record<string, WebConversation>;
  expireTimer?: number;
  name: string;
}>): Promise<WebConversation> {
  const response = await fetch(apiUrl('/groups/create'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      avatar,
      conversationIds,
      conversations,
      expireTimer,
      sessionId: currentMessageRuntimeSessionId,
      name,
    }),
  });
  return parseJsonResponse(response);
}

export async function sendMessageRequestResponseSync({
  runtimeSessionId,
  threadAci,
  timestamp,
  type,
}: Readonly<{
  runtimeSessionId?: string;
  threadAci: string;
  timestamp: number;
  type: number;
}>): Promise<{
  threadAci: string;
  timestamp: number;
  type: number;
}> {
  return fetchMessageJson(
    '/messages/message-request-response',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sessionId: runtimeSessionId,
        threadAci,
        timestamp,
        type,
      }),
    },
    runtimeSessionId
  );
}

export async function syncContacts({
  runtimeSessionId,
}: Readonly<{
  runtimeSessionId?: string;
}>): Promise<ContactsBootstrap> {
  const response = await fetch(apiUrl('/contacts/sync'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: runtimeSessionId,
    }),
  });
  return parseJsonResponse(response);
}

export async function updateConversationArchive({
  conversationId,
  isArchived,
  runtimeSessionId = currentMessageRuntimeSessionId,
}: Readonly<{
  conversationId: string;
  isArchived: boolean;
  runtimeSessionId?: string;
}>): Promise<{ ok: true; version: number }> {
  const response = await fetch(apiUrl('/conversations/archive'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      conversationId,
      isArchived,
      sessionId: runtimeSessionId,
    }),
  });
  return parseJsonResponse(response);
}

export async function updateConversationMute({
  conversationId,
  muteExpiresAt,
  runtimeSessionId = currentMessageRuntimeSessionId,
}: Readonly<{
  conversationId: string;
  muteExpiresAt: number;
  runtimeSessionId?: string;
}>): Promise<{ ok: true; version: number }> {
  const response = await fetch(apiUrl('/conversations/mute'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      conversationId,
      muteExpiresAt,
      sessionId: runtimeSessionId,
    }),
  });
  return parseJsonResponse(response);
}

export async function updateConversationPin({
  conversationId,
  isPinned,
  runtimeSessionId = currentMessageRuntimeSessionId,
}: Readonly<{
  conversationId: string;
  isPinned: boolean;
  runtimeSessionId?: string;
}>): Promise<{ ok: true; version: number }> {
  const response = await fetch(apiUrl('/conversations/pin'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      conversationId,
      isPinned,
      sessionId: runtimeSessionId,
    }),
  });
  return parseJsonResponse(response);
}

export async function updateConversationMarkedUnread({
  conversationId,
  markedUnread,
  runtimeSessionId = currentMessageRuntimeSessionId,
}: Readonly<{
  conversationId: string;
  markedUnread: boolean;
  runtimeSessionId?: string;
}>): Promise<{ ok: true; version: number }> {
  const response = await fetch(apiUrl('/conversations/marked-unread'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      conversationId,
      markedUnread,
      sessionId: runtimeSessionId,
    }),
  });
  return parseJsonResponse(response);
}

export async function requestAttachmentBackfill({
  conversationId,
  conversationType,
  runtimeSessionId,
  targetAuthorAci,
  targetSentTimestamp,
}: Readonly<{
  conversationId: string;
  conversationType: 'direct' | 'group';
  runtimeSessionId?: string;
  targetAuthorAci: string;
  targetSentTimestamp: number;
}>): Promise<{
  conversationId: string;
  targetAuthorAci: string;
  targetSentTimestamp: number;
  timestamp: number;
}> {
  const response = await fetch(apiUrl('/messages/attachment/backfill'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: runtimeSessionId,
      conversationId,
      conversationType,
      targetAuthorAci,
      targetSentTimestamp,
      timestamp: Date.now(),
    }),
  });
  return parseJsonResponse(response);
}

export function buildAttachmentAccessUrl(attachment: WebAttachment): string {
  const hasTransitTierFields = Boolean(attachment.cdnId || attachment.cdnKey);
  const keyBase64 = hasTransitTierFields
    ? (attachment.key ?? attachment.keyBase64)
    : (attachment.keyBase64 ?? attachment.key);
  const hasBackupMediaTierFields =
    Boolean(attachment.plaintextHash) && Boolean(keyBase64);
  const hasSignalAddressableFields = Boolean(
    attachment.cdnId || attachment.cdnKey || hasBackupMediaTierFields
  );
  if (!hasSignalAddressableFields && attachment.downloadUrl) {
    return attachment.downloadUrl;
  }
  if (!hasSignalAddressableFields && attachment.url) {
    return attachment.url;
  }
  if (attachment.dataBase64 && attachment.contentType) {
    return `data:${attachment.contentType};base64,${attachment.dataBase64}`;
  }
  if (!attachment.cdnId && !attachment.cdnKey && !hasBackupMediaTierFields) {
    return '';
  }

  const params = new URLSearchParams();
  if (attachment.cdnId) {
    params.set('cdnId', attachment.cdnId);
  }
  if (attachment.cdnKey) {
    params.set('cdnKey', attachment.cdnKey);
  }
  const digestBase64 = hasTransitTierFields
    ? (attachment.digest ?? attachment.digestBase64)
    : (attachment.digestBase64 ?? attachment.digest);
  const incrementalMacBase64 = hasTransitTierFields
    ? (attachment.incrementalMac ?? attachment.incrementalMacBase64)
    : (attachment.incrementalMacBase64 ?? attachment.incrementalMac);

  if (keyBase64) {
    params.set('keyBase64', keyBase64);
  }
  if (attachment.size != null) {
    params.set('size', String(attachment.size));
  }
  if (attachment.cdnNumber != null) {
    params.set('cdnNumber', String(attachment.cdnNumber));
  }
  if (attachment.backupCdnNumber != null) {
    params.set('backupCdnNumber', String(attachment.backupCdnNumber));
  }
  if (currentMessageRuntimeSessionId) {
    params.set('sessionId', currentMessageRuntimeSessionId);
  }
  if (digestBase64) {
    params.set('digestBase64', digestBase64);
  }
  if (attachment.plaintextHash) {
    params.set('plaintextHash', attachment.plaintextHash);
  }
  if (incrementalMacBase64) {
    params.set('incrementalMacBase64', incrementalMacBase64);
  }
  if (attachment.chunkSize != null) {
    params.set('chunkSize', String(attachment.chunkSize));
  }
  if (attachment.contentType) {
    params.set('contentType', attachment.contentType);
  }
  if (attachment.fileName) {
    params.set('fileName', attachment.fileName);
  }

  return apiUrl(`/messages/attachment?${params.toString()}`).toString();
}
