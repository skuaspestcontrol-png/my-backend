import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { clearPortalUser, getPortalSession, setPortalUser, suspendPortalSession } from './portalAuth.js';
import { portalHandoff, readPortalHandoff } from './portalHandoff.js';

test('history entries carry only a handle and cannot restore previous-session payloads', () => {
  const originalCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  try {
    const payload = { lead: { name: 'Synthetic customer', phone: 'test number' } };
    assert.equal(portalHandoff(payload), null);
    setPortalUser({ id: 'A', role: 'Sales' });
    const session = getPortalSession();
    const state = portalHandoff(payload, session);
    assert.deepEqual(Object.keys(state), ['portalHandoff']);
    assert.deepEqual(readPortalHandoff(state), payload);
    assert.equal(readPortalHandoff(payload), null);
    suspendPortalSession();
    assert.equal(readPortalHandoff(state), null);
    setPortalUser({ id: 'B', role: 'Sales' });
    assert.equal(readPortalHandoff(state), null);
    assert.equal(portalHandoff(payload, session), null);
  } finally {
    clearPortalUser();
    if (originalCrypto) Object.defineProperty(globalThis, 'crypto', { value: originalCrypto, configurable: true });
    else delete globalThis.crypto;
  }
});
