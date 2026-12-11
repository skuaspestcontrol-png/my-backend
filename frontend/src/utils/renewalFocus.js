import { getPortalUser } from './portalAuth.js';

const FOCUS_LIFETIME_MS = 5 * 60 * 1000;
let pendingFocus = null;

if (typeof window !== 'undefined') {
  try {
    window.localStorage.removeItem('renewals_focus_row_v1');
  } catch {
    // The current handoff does not depend on storage availability.
  }
  window.addEventListener('pagehide', () => { pendingFocus = null; });
}

export function triggerRenewalsFocus(value, owner) {
  const renewalId = String(value || '').trim();
  if (!renewalId || !owner?.id || owner !== getPortalUser()) return;
  pendingFocus = { renewalId, owner, expiresAt: Date.now() + FOCUS_LIFETIME_MS };
  window.dispatchEvent(new Event('renewals:focus'));
}

export function consumeRenewalsFocus() {
  const hint = pendingFocus;
  pendingFocus = null;
  if (!hint || hint.owner !== getPortalUser() || Date.now() >= hint.expiresAt) return null;
  return { renewalId: hint.renewalId };
}
