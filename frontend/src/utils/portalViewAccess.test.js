import test from 'node:test';
import assert from 'node:assert/strict';
import { clearPortalUser, setPortalUser } from './portalAuth.js';
import { clearPortalViewDenial, denyPortalView, getPortalViewDenial } from './portalViewAccess.js';

test('each protected source covers its primary read without denying another route or logging out', () => {
  const cases = [
    ['/leads','/api/leads'], ['/leads/followup','/api/leads'], ['/sales/customers','/api/customers'],
    ['/quotations','/api/quotations'], ['/quotations/new','/api/quotations/fixture'], ['/sales/invoices','/api/invoices'],
    ['/sales/payment-received','/api/payment-received'], ['/sales/contracts','/api/service-schedules'], ['/sales/renewal','/api/renewals'],
    ['/schedule-job','/api/jobs'], ['/operations/assign-services','/api/invoices'], ['/tasks/detail/index/qa','/api/jobs'],
    ['/operations/assigned-jobs','/api/jobs'], ['/operations/track-technicians','/api/technicians/live'],
    ['/complaints','/api/complaints'], ['/payroll','/api/payroll/salary-structures'], ['/attendance','/api/attendance'],
    ['/employees','/api/employees'], ['/purchase/vendors','/api/vendors'], ['/purchase/bills','/api/vendor-bills'],
    ['/purchase/payment-received','/api/vendor-bills'], ['/items','/api/items'], ['/settings','/api/settings'],
    ['/stock/dashboard','/api/stock/dashboard'], ['/stock/items','/api/stock/items'],
    ['/stock/purchase','/api/stock/purchases'], ['/stock/issue-usage','/api/stock/technician-balances'],
    ['/stock/reports','/api/stock/reports']
  ];
  const user = { id: 'synthetic', role: 'Admin' };
  setPortalUser(user);
  try {
    for (const [pathname, path] of cases) {
      const route = { pathname, key: 'current' };
      denyPortalView(route, path, { ...route, key: 'newer' });
      denyPortalView(route, '/api/public/settings', route);
      assert.equal(getPortalViewDenial(), null, pathname);
      denyPortalView(route, path, route);
      assert.equal(getPortalViewDenial(), route, pathname);
      clearPortalViewDenial();
    }
    const stockRoute = { pathname: '/stock/purchase', key: 'current' };
    denyPortalView(stockRoute, '/api/stock/dashboard', stockRoute);
    assert.equal(getPortalViewDenial(), null, 'unrelated stock resource');
    denyPortalView(stockRoute, '/api/stock/items', stockRoute);
    assert.equal(getPortalViewDenial(), stockRoute);
    clearPortalViewDenial();
    const route = { pathname: '/payroll', key: 'current' };
    denyPortalView(route, '/api/payroll/items', route);
    setPortalUser(user);
    assert.equal(getPortalViewDenial(), null);
  } finally {
    clearPortalUser();
  }
});
