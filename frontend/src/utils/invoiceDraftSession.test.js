import test from 'node:test';
import assert from 'node:assert/strict';
import { clearPortalUser, setPortalUser, suspendPortalSession } from './portalAuth.js';
import { clearInvoiceDraftCache, readInvoiceDraftCache, writeInvoiceDraftCache } from './invoiceDraftSession.js';

test('new invoice draft survives same-session navigation only', () => {
  const draft = { form: { customerName: 'synthetic customer' }, showModal: true };
  const now = Date.now;
  try {
    writeInvoiceDraftCache(draft);
    assert.equal(readInvoiceDraftCache(), null);
    const a = { id: 'A', role: 'Sales' };
    setPortalUser(a);
    writeInvoiceDraftCache(draft);
    assert.deepEqual(readInvoiceDraftCache(), draft);
    Date.now = () => now() + 15 * 60000;
    assert.equal(readInvoiceDraftCache(), null);
    Date.now = now;
    writeInvoiceDraftCache(draft);
    suspendPortalSession();
    setPortalUser(a);
    assert.equal(readInvoiceDraftCache(), null);
    writeInvoiceDraftCache(draft);
    setPortalUser({ id: 'B', role: 'Sales' });
    assert.equal(readInvoiceDraftCache(), null);
  } finally {
    Date.now = now;
    clearInvoiceDraftCache();
    clearPortalUser();
  }
});
