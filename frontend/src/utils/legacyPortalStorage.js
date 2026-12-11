// Exact legacy entries from P3B-02–P3B-27 and P3B-31.
const SESSION_KEYS = [
  'skuasmaster-dashboard-cache-v1',
  'leads_dashboard_cache_v1',
  'lead_followups_cache_v1',
  'skuasmaster-customer-dashboard-cache-v1',
  'quotation_dashboard_cache_v1',
  'create_quote_dependencies_cache_v1',
  'skuasmaster-invoice-dashboard-cache-v1',
  'skuasmaster-invoice-new-contract-draft-v1',
  'payment_received_dashboard_cache_v1',
  'contracts_dashboard_cache_v1',
  'renewal_dashboard_cache_v1',
  'schedule_job_dashboard_cache_v1',
  'skuasmaster-technician-portal-cache-v1',
  'track_technicians_ops_cache_v1',
  'complaints_dashboard_cache_v1',
  'items_dashboard_cache_v1',
  'vendor_dashboard_cache_v1',
  'vendor_bills_dashboard_cache_v1',
  'vendor_payment_dashboard_cache_v1',
  'employee_master_cache_v1',
  'attendance_dashboard_cache_v1',
  'payroll_dashboard_cache_v1',
  'hr_dashboard_cache_v1',
  'settings_page_cache_v1',
  'dashboard_notifications_cache_v1'
];

export function purgeLegacyPortalStorage(browser = globalThis) {
  try {
    const storage = browser.sessionStorage;
    if (storage) {
      for (const key of SESSION_KEYS) storage.removeItem(key);
      for (let index = storage.length - 1; index >= 0; index -= 1) {
        const key = storage.key(index);
        if (key?.startsWith('create_quote_edit_cache_v1:')) storage.removeItem(key);
      }
    }
  } catch {
    // The corrected views do not read these entries.
  }
  try {
    browser.localStorage?.removeItem('skuas_read_notification_ids');
  } catch {
    // Storage permissions do not affect the session-scoped read receipts.
  }
}
