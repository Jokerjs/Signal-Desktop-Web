// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState, type JSX } from 'react';
import { AxoButton } from '../../axo/AxoButton.dom.tsx';
import { SettingsControl } from '../../components/PreferencesUtil.dom.tsx';
import {
  getWebNotificationPermission,
  requestWebNotificationPermission,
  type WebNotificationPermission,
} from './webNotifications.dom.ts';

const PERMISSION_TEXT: Record<WebNotificationPermission, string> = {
  default: '允许浏览器通知后，可在收到新消息时显示系统通知。',
  granted: '浏览器通知已获授权。网页保持打开时可接收消息通知。',
  denied: '浏览器已阻止通知，请在浏览器的网站设置中允许通知。',
  unsupported: '当前浏览器不支持网页消息通知。',
  insecure: '消息通知需要通过 HTTPS 或本机地址访问网页。',
  error: '申请通知权限失败，请重试或检查浏览器的网站设置。',
};

export function WebNotificationSettings({
  enabled,
}: Readonly<{ enabled: boolean }>): JSX.Element {
  const [permission, setPermission] = useState(getWebNotificationPermission);
  const [isRequesting, setIsRequesting] = useState(false);

  useEffect(() => {
    const refresh = (): void => {
      setPermission(getWebNotificationPermission());
    };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);

  return (
    <SettingsControl
      left="浏览器通知权限"
      description={PERMISSION_TEXT[permission]}
      right={
        (permission === 'default' || permission === 'error') && (
          <AxoButton.Root
            variant="secondary"
            size="lg"
            disabled={!enabled || isRequesting}
            onClick={async () => {
              setIsRequesting(true);
              const result = await requestWebNotificationPermission();
              setPermission(result);
              setIsRequesting(false);
            }}
          >
            允许通知
          </AxoButton.Root>
        )
      }
    />
  );
}
