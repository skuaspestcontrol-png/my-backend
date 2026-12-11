import test from 'node:test';
import assert from 'node:assert/strict';
import { purgeLegacyPortalStorage } from './legacyPortalStorage.js';

test('the migration purges only the 27 legacy sensitive namespaces and preserves preferences', () => {
  const sensitive = [
    'skuasmaster-dashboard-cache-v1', 'leads_dashboard_cache_v1', 'lead_followups_cache_v1',
    'skuasmaster-customer-dashboard-cache-v1', 'quotation_dashboard_cache_v1', 'create_quote_dependencies_cache_v1',
    'create_quote_edit_cache_v1:a', 'skuasmaster-invoice-dashboard-cache-v1', 'skuasmaster-invoice-new-contract-draft-v1',
    'payment_received_dashboard_cache_v1', 'contracts_dashboard_cache_v1', 'renewal_dashboard_cache_v1',
    'schedule_job_dashboard_cache_v1', 'skuasmaster-technician-portal-cache-v1', 'track_technicians_ops_cache_v1',
    'complaints_dashboard_cache_v1', 'items_dashboard_cache_v1', 'vendor_dashboard_cache_v1',
    'vendor_bills_dashboard_cache_v1', 'vendor_payment_dashboard_cache_v1', 'employee_master_cache_v1',
    'attendance_dashboard_cache_v1', 'payroll_dashboard_cache_v1', 'hr_dashboard_cache_v1',
    'settings_page_cache_v1', 'dashboard_notifications_cache_v1', 'skuas_read_notification_ids'
  ];
  assert.equal(sensitive.length, 27);
  const tab = new Map(sensitive.slice(0, -1).map((key) => [key, 'synthetic record']));
  tab.set('retry-settings', '1');
  tab.set('login_public_settings_cache_v1', 'branding');
  tab.set('create_quote_edit_cache_other', 'unrelated');
  const local = new Map([['skuas_read_notification_ids', 'synthetic customer'], ['skuas-theme', 'dark'], ['invoice_visible_columns', '[]']]);
  const storage = (map) => ({
    get length() { return map.size; },
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => map.delete(key)
  });
  purgeLegacyPortalStorage({ sessionStorage: storage(tab), localStorage: storage(local) });
  assert.deepEqual([...tab.keys()], ['retry-settings', 'login_public_settings_cache_v1', 'create_quote_edit_cache_other']);
  assert.deepEqual([...local], [['skuas-theme', 'dark'], ['invoice_visible_columns', '[]']]);
});
