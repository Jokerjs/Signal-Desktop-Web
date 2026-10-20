// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import { assert } from 'chai';

import { applyContactsBootstrap } from '../../web/runtime/stateAdapter.dom.ts';
import type {
  ChatShellState,
  ContactsBootstrap,
  LinkedSessionRecord,
} from '../../web/types.std.ts';

const OUR_ACI = '11111111-1111-4111-8111-111111111111';
const AVATAR_URL = 'data:image/png;base64,YXZhdGFy';

function createLinkedSession(): LinkedSessionRecord {
  const account = {
    aci: OUR_ACI,
    phoneNumber: '+15555550100',
    title: '+15555550100',
  };
  const credentials = {
    aci: OUR_ACI,
    deviceId: 2,
    number: '+15555550100',
    password: 'password',
    username: `${OUR_ACI}.2`,
  };
  return {
    account,
    credentials,
    id: 'current',
    lastUpdatedAt: 1,
    linkedAt: 1,
    linkedPayload: {
      account,
      credentials,
    },
    protocol: {
      identityKeys: {},
      identityRecords: [],
      kyberPreKeys: [],
      preKeys: [],
      registrationIds: {},
      senderKeys: [],
      sessions: [],
      signedPreKeys: [],
    },
    version: 1,
  };
}

describe('applyContactsBootstrap', () => {
  it('applies the first storage-sync profile to Note to Self', () => {
    const shell: ChatShellState = {
      conversationLookup: {},
      messages: [],
    };
    const bootstrap: ContactsBootstrap = {
      account: {
        aci: OUR_ACI,
        avatarUrl: AVATAR_URL,
        profileName: 'Alice',
        title: 'Alice',
      },
      archived: [],
      conversations: [],
      generatedAt: 2,
      pinned: [],
      source: 'storage',
    };

    const result = applyContactsBootstrap(
      shell,
      bootstrap,
      createLinkedSession()
    );

    assert.strictEqual(
      result.conversationLookup[OUR_ACI]?.avatarUrl,
      AVATAR_URL
    );
    assert.strictEqual(
      result.conversationLookup[OUR_ACI]?.profileName,
      'Alice'
    );
  });
});
