import { getPortalSession, subscribePortalSession } from './portalAuth.js';
import { getPortalViewDenial, subscribePortalViewDenial } from './portalViewAccess.js';

const MAX_DRAFT_AGE = 15 * 60 * 1000;
let owner;
let draft;

subscribePortalSession(() => {
  if (owner !== getPortalSession()) clearInvoiceDraftCache();
});

function invoiceViewDenied() {
  return getPortalViewDenial()?.pathname === '/sales/invoices';
}

subscribePortalViewDenial(() => {
  if (invoiceViewDenied()) clearInvoiceDraftCache();
});

export function readInvoiceDraftCache() {
  if (!owner || owner !== getPortalSession() || Date.now() >= draft?.expiresAt) return null;
  return draft?.value ?? null;
}

export function writeInvoiceDraftCache(value) {
  const current = getPortalSession();
  if (!current || invoiceViewDenied()) return;
  owner = current;
  draft = { value, expiresAt: Date.now() + MAX_DRAFT_AGE };
}

export function clearInvoiceDraftCache() {
  owner = null;
  draft = null;
}
