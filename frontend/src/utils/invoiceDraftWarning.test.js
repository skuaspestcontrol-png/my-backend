import test from 'node:test';
import assert from 'node:assert/strict';
import { clearPortalUser, setPortalUser, suspendPortalSession } from './portalAuth.js';
import { clearPortalViewDenial, denyPortalView, readPortalRoute } from './portalViewAccess.js';
import { readInvoiceDraftCache, writeInvoiceDraftCache } from './invoiceDraftSession.js';
import { guardInvoiceDraftNavigation } from './invoiceDraftWarning.js';

const actor = { id: 'fixture-a', role: 'Sales' };
const draft = { form: { customerName: 'Synthetic Facilities' }, dirty: true };
function browserFixture(t) {
  clearPortalUser();
  setPortalUser(actor);
  writeInvoiceDraftCache(draft);
  const listeners = new Map();
  const browser = {
    location: new URL('https://fixture.invalid/sales/invoices'),
    history: { state: { key: 'fixture-route' } },
    addEventListener(name, listener) { listeners.set(name, listener); },
    removeEventListener(name) { listeners.delete(name); },
    prompts: 0,
    accept: false,
    confirm() { this.prompts++; return this.accept; }
  };
  const cleanup = guardInvoiceDraftNavigation(browser);
  t.after(() => { cleanup(); clearPortalUser(); clearPortalViewDenial(); });
  function emit(name, props) {
    const event = {
      button: 0,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      ...props
    };
    listeners.get(name)?.(event);
    return event;
  }
  function click(href, linkProps = {}, eventProps = {}) {
    return emit('click', {
      target: { closest: () => ({ href, hasAttribute: () => false, ...linkProps }) },
      ...eventProps
    });
  }
  return { browser, emit, click, cleanup };
}

test('dirty invoice warns before reload and removes the listener on teardown', t => {
  const { emit, cleanup } = browserFixture(t);
  assert.equal(emit('beforeunload').defaultPrevented, true);
  cleanup();
  assert.equal(emit('beforeunload').defaultPrevented, undefined);
});

test('navigation cancellation preserves the draft and acceptance discards it once', t => {
  const { browser, click, emit } = browserFixture(t);
  const cancelled = click('/sales/renewal');
  assert.equal(cancelled.defaultPrevented, true);
  assert.equal(cancelled.propagationStopped, true);
  assert.equal(browser.prompts, 1);
  assert.deepEqual(readInvoiceDraftCache(), draft);
  click('/sales/invoices#details');
  click('/sales/invoices?page=2');
  click('/sales/renewal', { target: '_blank' });
  click('/sales/renewal', { hasAttribute: () => true });
  click('/sales/renewal', {}, { metaKey: true });
  assert.equal(browser.prompts, 1);
  browser.accept = true;
  assert.equal(click('/sales/renewal').defaultPrevented, undefined);
  assert.equal(browser.prompts, 2);
  assert.equal(readInvoiceDraftCache(), null);
  assert.equal(emit('beforeunload').defaultPrevented, undefined);
});

test('session suspension and account switching clear drafts without an unload warning', t => {
  const { emit } = browserFixture(t);
  suspendPortalSession();
  assert.equal(emit('beforeunload').defaultPrevented, undefined);
  assert.equal(readInvoiceDraftCache(), null);
  setPortalUser({ ...actor, id: 'fixture-b' });
  assert.equal(emit('beforeunload').defaultPrevented, undefined);
  assert.equal(readInvoiceDraftCache(), null);
});

test('invoice view denial clears the draft and prevents re-caching and unload warnings', t => {
  const { browser, emit, click } = browserFixture(t);
  const route = readPortalRoute(browser);
  denyPortalView(route, '/api/invoices', route);
  assert.equal(readInvoiceDraftCache(), null);
  writeInvoiceDraftCache(draft);
  assert.equal(readInvoiceDraftCache(), null);
  assert.equal(emit('beforeunload').defaultPrevented, undefined);
  click('/sales/customers');
  assert.equal(browser.prompts, 0);
});
