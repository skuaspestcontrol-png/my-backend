import test from 'node:test';
import assert from 'node:assert/strict';

test('session lifecycle fences old sign-in and phase changes and accepts only identity-free signals', async () => {
  const storage = new Map([['skuas-theme', 'dark']]);
  const browser = new EventTarget();
  browser.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  globalThis.window = browser;
  const originalChannel = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = undefined;
  try {
    const auth = await import('./portalAuth.js');
    const observed = [];
    auth.subscribePortalSession(() => observed.push(auth.getPortalState().status));
    auth.installPortalSessionSignals();
    assert.equal(auth.getPortalState().status, 'idle');

    const a = { id: 'test-a', role: 'Operations' };
    const b = { id: 'test-b', role: 'Sales' };
    assert.equal(auth.setPortalUser(a).id, 'test-a');
    const old = auth.getPortalSession();
    const revision = auth.getPortalRevision();
    assert.match(storage.get('skuas_portal_session_event_v1'), /^login:[0-9]+:[0-9.]+$/);
    assert.equal(storage.get('skuas-theme'), 'dark');

    const deliver = (newValue) => {
      storage.set('skuas_portal_session_event_v1', newValue);
      const event = new Event('storage');
      Object.assign(event, { key: 'skuas_portal_session_event_v1', newValue });
      browser.dispatchEvent(event);
    };
    deliver('logout:123:0.1');
    assert.equal(auth.getPortalState().status, 'anonymous');
    assert.equal(old.controller.signal.aborted, true);
    assert.equal(auth.setPortalUser(a, revision), null);
    deliver('logout:123:0.1');
    assert.deepEqual(observed, ['authenticated', 'anonymous']);

    deliver('login:124:0.2');
    assert.equal(auth.getPortalState().status, 'idle');
    assert.equal(auth.getPortalUser(), null);
    assert.equal(auth.setPortalUser(b).id, 'test-b');
    const prior = auth.getPortalSession();
    auth.setPortalUser(b);
    assert.notEqual(auth.getPortalSession(), prior);
    assert.ok(prior.controller.signal.aborted);

    auth.suspendPortalSession();
    assert.equal(auth.getPortalUser(), null);
    assert.equal(auth.getPortalState().status, 'suspended');
    assert.equal(await auth.fetchPortalUser(), null);
    auth.resumePortalSession();
    assert.equal(auth.getPortalState().status, 'idle');
    assert.equal(auth.setPortalUser({ id: 'missing-role' }), null);
  } finally {
    delete globalThis.window;
    globalThis.BroadcastChannel = originalChannel;
  }
});
