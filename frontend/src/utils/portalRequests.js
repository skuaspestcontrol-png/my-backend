import axios from 'axios';
import { clearPortalUser, getPortalSession } from './portalAuth.js';
import { denyPortalView, readPortalRoute } from './portalViewAccess.js';

const privateApiPath = (url, apiBase, origin) => {
  try {
    const request = new URL(url, origin);
    const allowed = new URL(apiBase || origin, origin).origin;
    const path = request.pathname.replace(/\/+$/, '');
    const isPrivate = (request.origin === allowed || request.origin === origin)
      && (path.startsWith('/api/') || path.startsWith('/uploads/'))
      && !/^\/api\/(auth|public)(\/|$)/.test(path)
      && !/^\/api\/maps\/(geocode|resolve)$/.test(path);
    return isPrivate ? path : '';
  } catch {
    return '';
  }
};

const stale = () => new axios.CanceledError('Portal access has changed.');

export function installPortalRequests(client, apiBase, origin = globalThis.location?.origin) {
  const requests = new WeakMap();
  const resources = new WeakMap();
  const backedByCurrentSession = (request) => request.session === getPortalSession();
  client.interceptors.request.use((config) => {
    const path = privateApiPath(config.url, apiBase, origin);
    if (!path) return config;
    const session = getPortalSession();
    if (!session) throw stale();
    let endpoints = resources.get(session);
    if (!endpoints) {
      endpoints = new Map();
      resources.set(session, endpoints);
    }
    // A denial fences earlier reads of the same resource. Writes retain their own errors.
    const isRead = config.method === 'get';
    let resource = isRead ? endpoints.get(path) : null;
    if (isRead && !resource) {
      resource = { started: 0, denied: 0 };
      endpoints.set(path, resource);
    }
    requests.set(config, {
      session, path, resource,
      sequence: resource ? ++resource.started : 0,
      route: isRead ? readPortalRoute() : null
    });
    config.signal ??= session.controller.signal;
    return config;
  }, (error) => { throw error; }, { synchronous: true });
  client.interceptors.response.use((response) => {
    const request = requests.get(response.config);
    if (request && (!backedByCurrentSession(request) || (request.resource && request.sequence <= request.resource.denied))) throw stale();
    return response;
  }, (error) => {
    const request = error.config && requests.get(error.config);
    if (request && !backedByCurrentSession(request)) throw stale();
    if (request && error.response?.status === 401) clearPortalUser();
    if (request?.resource && error.response?.status === 403) {
      request.resource.denied = request.resource.started;
      denyPortalView(request.route, request.path);
    }
    throw error;
  });
}

const documentOwners = new WeakMap();

export async function fetchPortalDocument(url, options = {}) {
  const session = getPortalSession();
  if (!session) throw stale();
  const response = await fetch(url, { ...options, cache: 'no-store', signal: options.signal ?? session.controller.signal });
  if (session !== getPortalSession()) throw stale();
  if (response.status === 401) clearPortalUser();
  documentOwners.set(response, session);
  return response;
}

export async function readPortalDocumentBlob(response) {
  const session = documentOwners.get(response);
  if (!session || session !== getPortalSession()) throw stale();
  const blob = await response.blob();
  if (session !== getPortalSession()) throw stale();
  return blob;
}
