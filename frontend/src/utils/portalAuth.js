import axios from 'axios';

const MAX_VERIFICATION_AGE = 60000;
const SIGNAL_KEY = 'skuas_portal_session_event_v1';
const listeners = new Set();
let state = { status: 'idle', session: null };
let revision = 0;
let validatedAt = 0;
let verification = null;
let expiryTimer;
let seenSignal = '';
let sessionChannel;
let lifecycleInstalled = false;
let pageSuspended = false;

export const getPortalState = () => state;
export const getPortalRevision = () => revision;
export const getPortalSession = () => state.session;
export const getPortalUser = () => state.session?.user ?? null;
export const getPortalUserRole = () => getPortalUser()?.role ?? '';
export const getPortalUserName = () => getPortalUser()?.name ?? '';
export const getPortalUserId = () => getPortalUser()?.employeeId ?? '';
export const buildPortalAuthHeaders = () => ({});
export const getCalendarAccess = getPortalSession;

export const subscribePortalSession = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const subscribeCalendarAccess = subscribePortalSession;

const publish = (status, session = null) => {
  if (status === state.status && session === state.session) return;
  state = { status, session };
  listeners.forEach((listener) => listener());
};

const removeLegacyCalendarCache = () => {
  try {
    globalThis.sessionStorage?.removeItem('service_calendar_cache_v1');
  } catch {
    // Calendar never reads this key.
  }
};
removeLegacyCalendarCache();

const normalize = (source) => {
  const id = String(source?.id || source?.employeeId || source?.userId || source?.sub || '').trim();
  const role = typeof source?.role === 'string' ? source.role.trim() : '';
  if (!id || !role) return null;
  return {
    id,
    employeeId: String(source.employeeId || id).trim(),
    employeeCode: String(source.employeeCode || '').trim(),
    role,
    name: String(source.name || source.userName || source.employeeName || 'User').trim() || 'User',
    type: String(source.type || 'employee').trim() || 'employee',
    sessionVersion: source.sessionVersion ?? null
  };
};

const retire = () => {
  revision += 1;
  validatedAt = 0;
  clearTimeout(expiryTimer);
  verification?.controller.abort();
  verification = null;
  state.session?.controller.abort();
};

const reset = (status) => {
  retire();
  removeLegacyCalendarCache();
  publish(status);
};

export const clearPortalUser = () => reset('anonymous');

const accept = (raw, newSession = false) => {
  const user = normalize(raw);
  if (!user) {
    clearPortalUser();
    return null;
  }
  const identity = JSON.stringify([user.id, user.employeeId, user.employeeCode, user.role, user.type, user.sessionVersion]);
  const issuedAt = Number(raw.iat) || 0;
  let session = state.session;
  if (newSession || identity !== session?.identity || (issuedAt && session.issuedAt && issuedAt !== session.issuedAt)) {
    // This also fences async responses that a transport cannot cancel.
    retire();
    session = { id: revision, identity, issuedAt, user, controller: new AbortController() };
  } else if (issuedAt) {
    session.issuedAt = issuedAt;
  }
  validatedAt = Date.now();
  clearTimeout(expiryTimer);
  const expiry = Number(raw.exp);
  if (expiry > 0) {
    const remaining = expiry - validatedAt;
    if (remaining <= 0) {
      clearPortalUser();
      return null;
    }
    expiryTimer = setTimeout(() => {
      if (state.session === session) clearPortalUser();
    }, Math.min(remaining, 2147483647));
  }
  publish('authenticated', session);
  return session.user;
};

const sendSignal = (kind) => {
  if (typeof window === 'undefined') return;
  const signal = `${kind}:${Date.now()}:${Math.random().toFixed(16)}`;
  seenSignal = signal;
  try {
    window.localStorage.setItem(SIGNAL_KEY, signal);
  } catch {
    sessionChannel?.postMessage(signal);
  }
};

const receiveSignal = (signal) => {
  if (typeof signal !== 'string' || signal === seenSignal || !/^(login|logout):[0-9]+:[0-9.]+$/.test(signal)) return;
  seenSignal = signal;
  reset(signal.startsWith('logout:') ? 'anonymous' : pageSuspended ? 'suspended' : 'idle');
};

const readSignal = () => {
  try {
    return window.localStorage.getItem(SIGNAL_KEY);
  } catch {
    return null;
  }
};

export const setPortalUser = (user, expectedRevision = revision) => {
  if (expectedRevision !== revision) return null;
  const accepted = accept(user, true);
  if (accepted) sendSignal('login');
  return accepted;
};

export const fetchPortalUser = (apiBaseUrl = '', { maxAgeMs = MAX_VERIFICATION_AGE } = {}) => {
  if (state.status === 'anonymous' || state.status === 'suspended') return Promise.resolve(null);
  if (verification) return verification.promise;
  if (state.session && maxAgeMs > 0 && Date.now() - validatedAt < maxAgeMs) {
    return Promise.resolve(state.session.user);
  }
  const token = revision;
  const controller = new AbortController();
  const request = { controller, promise: null };
  verification = request;
  publish('checking', state.session);
  const url = `${String(apiBaseUrl || '').trim()}/api/auth/me`;
  request.promise = axios.get(url, {
    withCredentials: true,
    timeout: 10000,
    adapter: 'fetch',
    fetchOptions: { cache: 'no-store' },
    signal: controller.signal
  }).then(({ data }) => {
    if (token !== revision) return null;
    verification = null;
    return accept(data?.user);
  }).catch(() => {
    if (token === revision) clearPortalUser();
    return null;
  });
  return request.promise;
};

export const logoutPortalUser = async (apiBaseUrl = '') => {
  clearPortalUser();
  sendSignal('logout');
  const baseUrl = String(apiBaseUrl || '').trim();
  await axios.post(`${baseUrl}/api/auth/logout`, {}, { withCredentials: true });
};

export function installPortalSessionSignals() {
  if (lifecycleInstalled || typeof window === 'undefined') return;
  lifecycleInstalled = true;
  receiveSignal(readSignal());
  window.addEventListener('storage', (event) => {
    if (event.key === SIGNAL_KEY && event.newValue === readSignal()) receiveSignal(event.newValue);
  });
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      sessionChannel = new BroadcastChannel(SIGNAL_KEY);
      sessionChannel.onmessage = (event) => receiveSignal(event.data);
    } catch {
      // The storage-event path remains available.
    }
  }
}

export function suspendPortalSession() {
  pageSuspended = true;
  if (state.status !== 'anonymous') reset('suspended');
}

export function resumePortalSession() {
  pageSuspended = false;
  receiveSignal(readSignal());
  if (state.status === 'suspended') publish('idle');
}
