import { getPortalSession, subscribePortalSession } from './portalAuth.js';

const PARTS = {
  leads: ['/api/leads'],
  customers: ['/api/customers'],
  quotations: [/^\/api\/quotations(?:\/[^/]+)?$/],
  invoices: ['/api/invoices'],
  payments: ['/api/payment-received', '/api/payments', '/api/invoices'],
  contracts: ['/api/invoices', '/api/customers', '/api/service-schedules'],
  renewals: ['/api/renewals', '/api/renewals/summary'],
  assignments: ['/api/jobs', '/api/customers', '/api/invoices', '/api/employees'],
  jobs: ['/api/jobs'],
  tracking: ['/api/technicians/live', '/api/employees'],
  complaints: ['/api/complaints'],
  payroll: [/^\/api\/payroll\/(dashboard|meta|items|advances|salary-structures|holidays)$/],
  attendance: ['/api/attendance', '/api/employees'],
  employees: ['/api/employees'],
  vendors: ['/api/vendors'],
  bills: ['/api/vendor-bills', '/api/vendors'],
  vendorPayments: ['/api/vendor-bills'],
  items: ['/api/items'],
  stockDashboard: ['/api/stock/dashboard'],
  stockItems: ['/api/stock/items', '/api/vendors'],
  stockPurchases: ['/api/stock/items', '/api/stock/purchases', '/api/vendors'],
  stockMovements: ['/api/stock/items', '/api/stock/technician-balances'],
  stockReports: ['/api/stock/items', '/api/stock/reports'],
  settings: ['/api/settings']
};
const ROUTES = {
  '/leads': 'leads',
  '/leads/followup': 'leads',
  '/sales/customers': 'customers',
  '/quotations': 'quotations',
  '/quotations/new': 'quotations',
  '/sales/invoices': 'invoices',
  '/sales/payment-received': 'payments',
  '/sales/contracts': 'contracts',
  '/sales/renewal': 'renewals',
  '/schedule-job': 'assignments',
  '/operations/assign-services': 'assignments',
  '/tasks/detail': 'jobs',
  '/operations/assigned-jobs': 'jobs',
  '/operations/track-technicians': 'tracking',
  '/complaints': 'complaints',
  '/payroll': 'payroll',
  '/attendance': 'attendance',
  '/employees': 'employees',
  '/purchase/vendors': 'vendors',
  '/purchase/bills': 'bills',
  '/purchase/payment-received': 'vendorPayments',
  '/items': 'items',
  '/stock/dashboard': 'stockDashboard',
  '/stock/items': 'stockItems',
  '/stock/purchase': 'stockPurchases',
  '/stock/issue-usage': 'stockMovements',
  '/stock/reports': 'stockReports',
  '/settings': 'settings'
};

const listeners = new Set();
let denial = null;
let owner = null;

const publish = (value) => {
  if (denial === value) return;
  denial = value;
  listeners.forEach((listener) => listener());
};

subscribePortalSession(() => {
  const current = getPortalSession();
  if (current !== owner) {
    owner = current;
    publish(null);
  }
});

export const getPortalViewDenial = () => denial;
export const clearPortalViewDenial = () => publish(null);

export const subscribePortalViewDenial = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function readPortalRoute(browser = globalThis.window) {
  if (!browser?.location) return null;
  return {
    pathname: browser.location.pathname.replace(/\/+$/, '') || '/',
    key: browser.history?.state?.key || 'default'
  };
}

export function denyPortalView(route, path, current = readPortalRoute()) {
  if (!route || route.key !== current?.key || route.pathname !== current?.pathname) return;
  const group = ROUTES[route.pathname] || (/^\/tasks\/detail\//.test(route.pathname) ? 'jobs' : '');
  if (!(PARTS[group] || []).some((part) => typeof part === 'string' ? part === path : part.test(path))) return;
  publish(route);
}
