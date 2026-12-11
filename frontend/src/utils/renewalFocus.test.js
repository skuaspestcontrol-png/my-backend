import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearPortalUser, setPortalUser } from './portalAuth.js';

test('renewal focus only hands off an ID in the originating active session', async () => {
  const legacy = new Map([['renewals_focus_row_v1', 'synthetic past customer details'], ['skuas-theme', 'dark']]);
  const window = new EventTarget();
  window.localStorage = { removeItem: (key) => legacy.delete(key) };
  globalThis.window = window;
  const now = Date.now;
  try {
    const { triggerRenewalsFocus, consumeRenewalsFocus } = await import('./renewalFocus.js');
    assert.deepEqual([...legacy], [['skuas-theme', 'dark']]);

    let notifications = 0;
    window.addEventListener('renewals:focus', (event) => {
      notifications += 1;
      assert.equal(event.detail, undefined);
    });
    const alice = setPortalUser({ id: 'qa-a', role: 'Admin' });
    triggerRenewalsFocus('qa-renewal', alice);
    assert.deepEqual(consumeRenewalsFocus(), { renewalId: 'qa-renewal' });
    assert.equal(consumeRenewalsFocus(), null);

    triggerRenewalsFocus('qa-expired', alice);
    Date.now = () => now() + 301_000;
    assert.equal(consumeRenewalsFocus(), null);
    Date.now = now;

    triggerRenewalsFocus('qa-old-page', alice);
    window.dispatchEvent(new Event('pagehide'));
    assert.equal(consumeRenewalsFocus(), null);

    triggerRenewalsFocus('qa-a-only', alice);
    clearPortalUser();
    assert.equal(consumeRenewalsFocus(), null);
    triggerRenewalsFocus('qa-unauthenticated', null);
    const bob = setPortalUser({ id: 'qa-b', role: 'Operations' });
    triggerRenewalsFocus('qa-delayed-a', alice);
    assert.equal(consumeRenewalsFocus(), null);
    triggerRenewalsFocus('qa-b-only', bob);
    setPortalUser({ id: 'qa-b', role: 'Operations' });
    assert.equal(consumeRenewalsFocus(), null);
    assert.equal(notifications, 5);
    assert.deepEqual([...legacy], [['skuas-theme', 'dark']]);
  } finally {
    clearPortalUser();
    Date.now = now;
    delete globalThis.window;
  }
});
