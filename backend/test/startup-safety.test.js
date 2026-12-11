const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const mysql = require('mysql2');
const contract = require('../lib/startupSchema.json');
const { createPortalSession, DEFAULT_COOKIE_NAME } = require('../lib/portalAuth');

const secret = 'synthetic-startup-auth-key-at-least-32-characters';
const uniqueKeys = {
  app_settings: [['setting_key']], customers: [['external_id']], customer_premises: [['premise_id']],
  employees: [['external_id']], google_integrations: [['integration_key']], invoices: [['external_id']],
  jobs: [['external_id']], leads: [['external_id']], payroll_records: [['payroll_key']],
  payroll_settings: [['setting_key']], quotations: [['quotation_number']], renewals: [['external_id'], ['renewal_id']],
  salary_slips: [['payroll_record_id']], stock_technician_balances: [['technician_id', 'item_id']],
  technician_live_locations: [['location_key']]
};

function startWire(t, options) {
  const seen = [];
  const readOnly = 0x2001;
  const wires = new Set();
  const server = mysql.createServer();
  server.on('connection', wire => {
    wires.add(wire);
    wire.once('end', () => wires.delete(wire));
    // mysql2's synthetic protocol server needs its sequence reset per command.
    const handlePacket = wire.handlePacket.bind(wire);
    wire.handlePacket = packet => {
      if (packet?.sequenceId === 0 && wire.clientHelloReply) wire._resetSequenceId();
      return handlePacket(packet);
    };
    wire.on('error', () => {});
    wire.serverHandshake({
      protocolVersion: 10, serverVersion: '12.3.4-MariaDB-synthetic', connectionId: 1,
      statusFlags: 2, characterSet: 45, capabilityFlags: 0x0008a209
    });
    let inReadOnly = false;
    wire.on('query', statement => {
      const sql = statement.trim();
      seen.push(sql);
      if (sql === 'START TRANSACTION READ ONLY') {
        inReadOnly = !options.unconfirmed;
        return wire.writeOk({ serverStatus: inReadOnly ? readOnly : 2 });
      }
      if (sql === 'ROLLBACK') {
        inReadOnly = false;
        return wire.writeOk({ serverStatus: 2 });
      }
      if (/^INSERT INTO leads\b/i.test(sql) && options.acceptLead && !inReadOnly) {
        return wire.writeOk({ affectedRows: 1, serverStatus: 2 });
      }
      if (!/^SELECT\s/i.test(sql)) return wire.writeError({ code: 1792, message: 'Unexpected fixture write' });

      let rows = [];
      if (sql.includes('information_schema.TABLES')) {
        rows = Object.keys(contract).map(name => ({ TABLE_NAME: name, ENGINE: 'InnoDB' }));
      } else if (sql.includes('information_schema.COLUMNS')) {
        const keyTypes = {
          'employees.technician_session_id_hash': 'char(64)',
          'invoices.discount': 'decimal(12,2)',
          'invoices.round_off': 'decimal(12,2)',
          'app_settings.setting_value': 'longtext'
        };
        rows = Object.entries(contract).flatMap(([table, columns]) => columns
          .filter(column => table + '.' + column !== options.missing)
          .map(column => ({ TABLE_NAME: table, COLUMN_NAME: column, COLUMN_TYPE: keyTypes[table + '.' + column] || 'varchar(120)' })));
      } else if (sql.includes('information_schema.STATISTICS')) {
        rows = Object.entries(uniqueKeys).flatMap(([table, keys]) => keys.flatMap((key, index) =>
          key.map(column => ({ TABLE_NAME: table, INDEX_NAME: String(index), COLUMN_NAME: column, SUB_PART: null }))));
      } else if (sql.includes('information_schema.KEY_COLUMN_USAGE')) {
        rows = [{ found: '1' }];
      } else if (sql.endsWith('AS ready')) {
        rows = [{ ready: options.incomplete && sql.includes(options.incomplete) ? '0' : '1' }];
      } else if (sql.startsWith('SELECT * FROM payroll_records')) {
        rows = [{ payroll_key: 'fixture-draft', employee_id: 'fixture-employee', employee_name: 'Fixture Employee',
          month: '12', year: '2026', payroll_status: 'Draft', workflow_status: 'Draft', net_salary: '1000' }];
      }

      const columns = Object.keys(rows[0] || { fixture_empty: '' }).map(name => ({
        catalog: 'def', schema: '', table: '', orgTable: '', name, orgName: '',
        characterSet: 45, columnLength: 128, columnType: 253, flags: 0, decimals: 0
      }));
      wire.writeColumns(columns);
      for (const row of rows) wire.writeTextRow(columns.map(column => row[column.name]));
      wire.writeEof(0, inReadOnly ? readOnly : 2);
    });
  });
  t.after(() => {
    for (const wire of wires) wire.stream.destroy();
    return new Promise(resolve => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  return { server, seen };
}

async function boot(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-startup-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['data', 'private', 'imports', 'uploads/employees/photos', 'uploads/employees/aadhaar', 'uploads/employees/pan', 'uploads/employees/documents']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true, mode: 0o700 });
  }
  const dueCampaign = JSON.stringify([{ id: 'fixture', status: 'scheduled', scheduleAt: '2020-01-01T00:00:00Z' }]);
  fs.writeFileSync(path.join(root, 'data', 'whatsapp_marketing_campaigns.json'), dueCampaign);
  const preload = path.join(root, 'isolate.cjs');
  fs.writeFileSync(preload, `
    const net = require('node:net');
    const listen = net.Server.prototype.listen;
    net.Server.prototype.listen = function (_port, _host, callback) {
      this.once('listening', () => console.log('FIXTURE_PORT=' + this.address().port));
      return listen.call(this, 0, '127.0.0.1', callback);
    };
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
      const address = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (address?.host !== '127.0.0.1' || Number(address?.port) !== Number(process.env.DB_PORT)) {
        console.error('FIXTURE OUTBOUND ATTEMPT');
        throw new Error('Fixture permits only its loopback database');
      }
      return connect.apply(this, args);
    };
    global.fetch = () => {
      console.error('FIXTURE OUTBOUND ATTEMPT');
      throw new Error('Fixture blocks all outbound application fetches');
    };
  `);
  const { server, seen } = startWire(t, options);
  await once(server._server, 'listening');
  const child = spawn(process.execPath, ['--require', preload, 'server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      NODE_ENV: 'production', CRM_STARTUP_MODE: 'guarded', PATH: process.env.PATH,
      DB_HOST: '127.0.0.1', DB_PORT: String(server._server.address().port), DB_USER: 'fixture', DB_NAME: 'synthetic',
      DATA_DIR: path.join(root, 'data'), UPLOADS_DIR: path.join(root, 'uploads'),
      CUSTOMER_IMPORT_UPLOADS_DIR: path.join(root, 'imports'), PRIVATE_DOCUMENT_ROOT: path.join(root, 'private'),
      PORTAL_AUTH_SECRET: secret, ADMIN_MIGRATION_TOKEN: 'fixture-migration', WEBSITE_LEAD_API_KEY: 'fixture-website',
      SERVER_ORIGIN: 'https://crm-fixture.invalid', CORS_ALLOWED_ORIGINS: 'https://crm-fixture.invalid'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => child.kill());
  let output = '';
  child.stderr.on('data', data => { output += data; });
  const status = once(child, 'close');
  const port = new Promise(resolve => child.stdout.on('data', data => {
    output += data;
    const match = /FIXTURE_PORT=(\d+)/.exec(output);
    if (match) resolve(Number(match[1]));
  }));
  return { root, dueCampaign, seen, status, port, output: () => output };
}

test('guarded worker starts read-only, defers scheduled work and preserves authorised website lead writes', { timeout: 10000 }, async t => {
  const fixture = await boot(t, { acceptLead: true });
  const port = await Promise.race([fixture.port, fixture.status.then(() => assert.fail(fixture.output()))]);
  const origin = 'http://127.0.0.1:' + port;
  const cookie = DEFAULT_COOKIE_NAME + '=' + createPortalSession({
    secret, user: { id: 'fixture-admin', role: 'Admin', name: 'Synthetic admin' }
  });
  assert.equal((await fetch(origin + '/api/health')).status, 200);
  assert.equal((await fetch(origin + '/api/leads')).status, 401);
  assert.equal((await fetch(origin + '/api/leads', { headers: { cookie } })).status, 200);
  assert.equal((await fetch(origin + '/api/email/templates', { headers: { cookie } })).status, 200);
  assert.equal((await fetch(origin + '/api/payroll/meta', { headers: { cookie } })).status, 200);
  assert(fixture.seen.some(sql => sql.startsWith('SELECT * FROM payroll_records')));
  const schedule = await fetch(origin + '/api/whatsapp-marketing/campaigns', {
    method: 'POST', headers: { cookie, 'Content-Type': 'application/json', Origin: 'https://crm-fixture.invalid' },
    body: JSON.stringify({ campaignName: 'Fixture schedule', campaignType: 'Reminder', message: 'Synthetic', scheduleAt: '2026-12-08T00:00:00Z' })
  });
  assert.equal(schedule.status, 409, fixture.output());
  assert.match((await schedule.json()).error, /suspended/);
  assert.equal((await fetch(origin + '/api/public/whatsapp-pdfs/invoice/' + 'a'.repeat(48) + '.pdf')).status, 404);

  assert.equal(fixture.seen[0], 'START TRANSACTION READ ONLY');
  assert.equal(fixture.seen.filter(sql => sql === 'ROLLBACK').length, 1);
  assert(fixture.seen.every(sql => /^(SELECT |START TRANSACTION READ ONLY$|ROLLBACK$)/i.test(sql)));
  assert.deepEqual(fs.readdirSync(path.join(fixture.root, 'data')), ['whatsapp_marketing_campaigns.json']);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'data', 'whatsapp_marketing_campaigns.json'), 'utf8'), fixture.dueCampaign);
  assert.deepEqual(fs.readdirSync(path.join(fixture.root, 'private')), []);
  assert.doesNotMatch(fixture.output(), /FIXTURE OUTBOUND ATTEMPT/);

  const request = await fetch(origin + '/api/public/website-lead', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'fixture-website' },
    body: JSON.stringify({ name: 'Synthetic customer', phone: '9000000000' })
  });
  assert.equal(request.status, 200, fixture.output() + JSON.stringify(await request.json()));
  assert.equal(fixture.seen.filter(sql => !/^(SELECT |START TRANSACTION READ ONLY$|ROLLBACK$)/i.test(sql)).length, 1);
  assert(fixture.seen.some(sql => /^INSERT INTO leads\b/.test(sql)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.root, 'data', 'leads.json'))).length, 1);
  assert.doesNotMatch(fixture.output(), /FIXTURE OUTBOUND ATTEMPT/);
});

for (const [name, options, error] of [
  ['missing required auth column', { missing: 'employees.technician_session_version' }, /employees\.technician_session_version/],
  ['unconfirmed read-only mode', { unconfirmed: true }, /did not confirm a read-only transaction/],
  ['pending canonical data maintenance', { incomplete: 'stock_items' }, /Canonical stock units and categories/]
]) {
  test('guarded startup fails closed on ' + name, { timeout: 10000 }, async t => {
    const fixture = await boot(t, options);
    const [exitCode] = await Promise.race([fixture.status, fixture.port.then(() => assert.fail('Worker unexpectedly listened'))]);
    assert.equal(exitCode, 1, fixture.output());
    assert.match(fixture.output(), error);
    assert.equal(fixture.seen.at(-1), 'ROLLBACK');
    assert.deepEqual(fs.readdirSync(path.join(fixture.root, 'data')), ['whatsapp_marketing_campaigns.json']);
    assert.doesNotMatch(fixture.output(), /FIXTURE OUTBOUND ATTEMPT/);
    if (options.unconfirmed) assert.deepEqual(fixture.seen, ['START TRANSACTION READ ONLY', 'ROLLBACK']);
  });
}
