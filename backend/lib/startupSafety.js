const fs = require('node:fs');
const requiredSchema = require('./startupSchema.json');

class StartupSafetyError extends Error {}

const mode = process.env.CRM_STARTUP_MODE || 'legacy';
if (!['legacy', 'guarded'].includes(mode)) {
  throw new StartupSafetyError('CRM_STARTUP_MODE must be legacy or guarded');
}
const guardedStartup = mode === 'guarded';

function checkDirectory(directory, label) {
  try {
    if (!fs.statSync(directory).isDirectory()) throw new Error('Expected a directory');
    fs.accessSync(directory, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    throw new StartupSafetyError(label + ' directory must already exist and be accessible');
  }
  return directory;
}

// Identity used by upserts and financial, payroll, private-file and session write paths.
const requiredUniqueKeys = {
  app_settings: [['setting_key']],
  customers: [['external_id']],
  customer_premises: [['premise_id']],
  employees: [['external_id']],
  google_integrations: [['integration_key']],
  invoices: [['external_id']],
  jobs: [['external_id']],
  leads: [['external_id']],
  payroll_records: [['payroll_key']],
  payroll_settings: [['setting_key']],
  quotations: [['quotation_number']],
  renewals: [['external_id'], ['renewal_id']],
  salary_slips: [['payroll_record_id']],
  stock_technician_balances: [['item_id', 'technician_id']],
  technician_live_locations: [['location_key']]
};

const exactColumnTypes = {
  'employees.technician_session_id_hash': /^char\(64\)$/,
  'invoices.discount': /^decimal\(\d+,2\)$/,
  'invoices.round_off': /^decimal\(\d+,2\)$/
};

// Run on a dedicated transaction. Receives no records, only metadata and 0/1 results.
async function validateStartupSchema(pool, readStartupState = async () => {}) {
  const conn = await pool.getConnection();
  let started = false;
  let reusable = false;
  try {
    const [transaction] = await conn.query('START TRANSACTION READ ONLY');
    started = true;
    // MySQL protocol status flags for an active read-only transaction.
    if ((transaction?.serverStatus & 0x2001) !== 0x2001) {
      throw new StartupSafetyError('Database did not confirm a read-only transaction');
    }
    await inspectSchema(conn);
    return await readStartupState(conn);
  } finally {
    try {
      if (started) {
        await conn.rollback();
        reusable = true;
      }
    } finally {
      if (reusable) conn.release();
      else conn.destroy();
    }
  }
}

async function inspectSchema(conn) {
  const [tables] = await conn.query("SELECT TABLE_NAME, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'");
  const [columns] = await conn.query('SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()');
  const [indexes] = await conn.query('SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, SUB_PART FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND NON_UNIQUE = 0');
  const [foreignKeys] = await conn.query(`SELECT 1 FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'customer_premises' AND COLUMN_NAME = 'customer_id'
      AND REFERENCED_TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME = 'customers' AND REFERENCED_COLUMN_NAME = 'id'`);
  const engines = new Map(tables.map(row => [row.TABLE_NAME, row.ENGINE]));
  const types = new Map(columns.map(row => [row.TABLE_NAME + '.' + row.COLUMN_NAME, row.COLUMN_TYPE]));
  const uniqueIndexes = new Map();
  for (const row of indexes) {
    const key = row.TABLE_NAME + '.' + row.INDEX_NAME;
    if (!uniqueIndexes.has(key)) uniqueIndexes.set(key, []);
    uniqueIndexes.get(key).push(row.SUB_PART === null ? row.COLUMN_NAME : null);
  }

  const gaps = [];
  for (const [table, names] of Object.entries(requiredSchema)) {
    if (engines.get(table) !== 'InnoDB') {
      gaps.push(table + ' (InnoDB table)');
      continue;
    }
    for (const name of names) {
      const key = table + '.' + name;
      if (!types.has(key) || (exactColumnTypes[key] && !exactColumnTypes[key].test(types.get(key)))) gaps.push(key);
    }
  }
  for (const [table, keys] of Object.entries(requiredUniqueKeys)) {
    const available = [...uniqueIndexes].filter(([key]) => key.startsWith(table + '.')).map(([, names]) => names.sort().join(','));
    for (const key of keys) {
      if (!available.includes(key.join(','))) gaps.push(table + ' unique (' + key.join(',') + ')');
    }
  }
  if (!foreignKeys.length) gaps.push('customer_premises customer foreign key');
  if (gaps.length) {
    const omitted = gaps.length > 24 ? ' and ' + (gaps.length - 24) + ' more' : '';
    throw new StartupSafetyError('Required schema unavailable: ' + gaps.slice(0, 24).join(', ') + omitted);
  }

  const checks = [
    ['Main settings and invoice balance backfill marker', `EXISTS (
      SELECT 1 FROM app_settings WHERE setting_key = 'main' AND
      CASE WHEN JSON_VALID(setting_value) THEN COALESCE(NULLIF(TRIM(JSON_UNQUOTE(JSON_EXTRACT(setting_value, '$.bankBalancesBackfilledAt'))), ''), 'null') <> 'null' ELSE 0 END)`],
    ['Canonical stock units and categories', "NOT EXISTS (SELECT 1 FROM stock_items WHERE category = 'Rodent Control' OR LOWER(unit) = 'pcs')"],
    ['Stock purchase item links', 'NOT EXISTS (SELECT 1 FROM stock_purchases WHERE item_id IS NULL)'],
    ['Canonical sales targets', "NOT EXISTS (SELECT 1 FROM sales_targets WHERE external_id IS NULL OR external_id = '' OR sales_person_id IS NULL OR sales_person_id <= 0 OR target_year IS NULL OR target_year <= 0 OR target_type IS NULL OR target_type = '')"],
    ['Active customer premises', 'NOT EXISTS (SELECT 1 FROM customers c WHERE NOT EXISTS (SELECT 1 FROM customer_premises p WHERE p.customer_id = c.id AND p.is_active = 1))']
  ];
  for (const table of ['quotation_template_settings', 'quotation_prefix_settings', 'quotation_common_paragraphs', 'quotation_service_templates', 'infestation_levels']) {
    checks.push([table + ' defaults', 'EXISTS (SELECT 1 FROM ' + table + ')']);
  }
  if (types.has('quotation_template_settings.gstin')) {
    checks.push(['Canonical quotation GST details', "NOT EXISTS (SELECT 1 FROM quotation_template_settings WHERE COALESCE(company_gst_number, '') = '' AND COALESCE(gstin, '') <> '')"]);
  }
  if (types.has('sales_targets.month')) {
    checks.push(['Canonical monthly target periods', "NOT EXISTS (SELECT 1 FROM sales_targets WHERE target_type = 'monthly' AND target_month IS NULL AND month IS NOT NULL)"]);
  }
  const incomplete = [];
  for (const [label, expression] of checks) {
    const [rows] = await conn.query('SELECT ' + expression + ' AS ready');
    if (Number(rows[0]?.ready) !== 1) incomplete.push(label);
  }
  if (incomplete.length) throw new StartupSafetyError('Required data readiness checks failed: ' + incomplete.join(', '));
}

module.exports = { guardedStartup, validateStartupSchema, checkDirectory, StartupSafetyError };
