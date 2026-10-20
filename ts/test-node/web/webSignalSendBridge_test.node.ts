// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';

import { createDataMessage } from '../../web/provisioning/WebSignalSendBridge.node.ts';

describe('WebSignalSendBridge', () => {
  describe('createDataMessage', () => {
    it('includes the profile key when profile sharing is enabled', () => {
      const profileKey = new Uint8Array(32).fill(7);

      const message = createDataMessage({
        body: 'hello',
        profileKey,
        timestamp: 1,
      });

      assert.deepEqual(message.profileKey, profileKey);
    });

    it('omits the profile key when profile sharing is disabled', () => {
      const message = createDataMessage({
        body: 'hello',
        timestamp: 1,
      });

      assert.isNull(message.profileKey);
    });
  });
});
