import { getPortalSession, subscribePortalSession } from './portalAuth.js';

const handoffs = new Map();
const HANDOFF_AGE_MS = 5 * 60 * 1000;
const MAX_HANDOFFS = 16;
let owner = null;

subscribePortalSession(() => {
  const current = getPortalSession();
  if (owner === current) return;
  handoffs.clear();
  owner = current;
});

export function portalHandoff(payload, expectedSession = getPortalSession()) {
  if (!owner || owner !== expectedSession) return null;
  const id = globalThis.crypto.randomUUID?.() ?? Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4))).join('-');
  if (handoffs.size >= MAX_HANDOFFS) handoffs.delete(handoffs.keys().next().value);
  handoffs.set(id, { payload, expiresAt: Date.now() + HANDOFF_AGE_MS });
  return { portalHandoff: id };
}

export function readPortalHandoff(state) {
  if (!owner || !state?.portalHandoff) return null;
  const entry = handoffs.get(state.portalHandoff);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    handoffs.delete(state.portalHandoff);
    return null;
  }
  return entry.payload;
}

export function scrubLegacyPortalHistory() {
  const entry = window.history.state;
  const data = entry?.usr;
  if (!data || !['/quotations/new', '/sales/customers', '/schedule-job', '/operations/assign-services'].includes(window.location.pathname)) return;
  const { lead, prefillCustomerFromLead, customerName, contractNumber, ...rest } = data;
  if ('lead' in data || 'prefillCustomerFromLead' in data || 'customerName' in data || 'contractNumber' in data) {
    if (prefillCustomerFromLead) {
      delete rest.openNewCustomer;
      delete rest.sourceLeadId;
    }
    window.history.replaceState({ ...entry, usr: rest }, '');
  }
}
