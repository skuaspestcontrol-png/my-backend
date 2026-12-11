const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const express = require('express');
const auth = require('../lib/portalAuth');
const security = require('../lib/security');
const { createPrivateDocuments, PROVIDER_ROUTE, redactProviderLinks } = require('../lib/privateDocuments');
const { __test__: { buildSalarySlipPdfBuffer } } = require('../payrollModule');

const source = fs.readFileSync(path.join(__dirname, '../payrollModule.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const secret = 'synthetic-payroll-approval-test-secret-only';
const recordedOrigin = 'https://synthetic-payroll.invalid';
const item = {
  _id: 'synthetic-slip', employeeId: 'fixture-employee', employeeCode: 'FIXTURE-1',
  employeeName: 'Synthetic Employee', year: 2026, month: 11, basicSalary: 20000,
  grossSalary: 30000, netSalary: 28000, attendanceSummary: {},
  deductions: {}, allowances: {}, paymentStatus: 'Pending', payrollStatus: 'Generated'
};
const user = { id: item.employeeId, employeeId: item.employeeId, role: 'Employee' };

function extract(input, first, last) {
  const start = input.indexOf(first);
  const end = input.indexOf(last, start + first.length);
  assert(start >= 0 && end > start);
  return input.slice(start, end);
}

test('authorised salary slip uses private storage and retains direct, email and WhatsApp delivery', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'payroll-private-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const publicUploads = path.join(root, 'uploads');
  const privateRoot = path.join(root, 'private');
  const privateDocuments = createPrivateDocuments({
    root: privateRoot, exposedRoots: [publicUploads, publicUploads], secret
  });
  fs.mkdirSync(publicUploads);
  const legacy = 'whatsapp-salary-slip-1000-FIXTURE-1.pdf';
  const legacySlip = '/uploads/payroll/salary-slips/2026/11/FIXTURE-1_2026_11.pdf';
  fs.mkdirSync(path.dirname(path.join(root, legacySlip)), { recursive: true });
  const mockPdf = Buffer.from('%PDF-1.7\n% synthetic legacy slip\n');
  fs.writeFileSync(path.join(root, legacySlip), mockPdf);
  fs.writeFileSync(path.join(publicUploads, legacy), mockPdf);
  fs.symlinkSync(path.join(publicUploads, legacy), path.join(publicUploads, 'older-reference.pdf'));
  const rendered = [];
  const sent = [];
  const emails = [];
  const media = [];
  const messages = [];
  let useCloud = false;
  const app = express();
  app.use(security.responseGuard, express.json());
  const sandbox = {
    app, security, console, privateDocuments, redactProviderLinks, guardedStartup: false,
    PORTAL_AUTH_SECRET: secret, PORTAL_AUTH_COOKIE_NAME: 'fixture',
    readPortalUserFromRequest: auth.readPortalUserFromRequest, readDocumentShare: () => null,
    allowedCorsOrigins: [recordedOrigin], sessionRevocations: null,
    serverOrigin: recordedOrigin,
    normalizeText: value => String(value || '').trim(),
    normalizeRole: value => String(value).toLowerCase(),
    normalizeIndianMobileNumber: value => String(value),
    pad2: value => String(value).padStart(2, '0'),
    findItemById: id => id === item._id ? item : null,
    loadPayrollCompanySettings: async () => ({ companyName: 'Fixture Employer' }),
    resolveCompanyDetails: settings => settings,
    loadRuntimeEmailSettings: async () => ({}),
    buildSalarySlipPdfBuffer: async options => {
      const pdf = await buildSalarySlipPdfBuffer(options);
      rendered.push(pdf);
      return pdf;
    },
    withMysqlConnection: undefined,
    employeesFile: '', payrollAuditFile: '',
    readJsonFile: () => [{ _id: item.employeeId, mobile: '9000000000', emailId: 'employee@example.invalid' }],
    writeAudit: () => {},
    process: { env: {} },
    FormData, Blob,
    fetch: async (url, options) => {
      if (url.endsWith('/media')) {
        media.push(options.body.get('file'));
        return { ok: true, json: async () => ({ id: 'fixture-media' }) };
      }
      assert(url.endsWith('/messages'));
      const body = JSON.parse(options.body);
      messages.push(body);
      return { ok: true, json: async () => ({ reflected: body.document.caption }) };
    },
    createDocumentShare: () => recordedOrigin + '/api/payroll/items/synthetic-slip/slip/pdf?share=fixture-caption-token',
    sendWhatsAppMessage: async details => {
      sent.push(details);
      return { response: { reflected: details.attachmentUrl + ' ' + details.message } };
    },
    sendEmailMessage: async details => { emails.push(details); }
  };
  sandbox.loadPayrollCompanySettings = async () => ({
    companyName: 'Fixture Employer',
    whatsappProviderType: useCloud ? 'meta' : 'custom',
    whatsappApiBaseUrl: 'https://provider.invalid',
    whatsappPhoneNumberId: 'synthetic-instance',
    whatsappAccessToken: 'synthetic-provider-credential'
  });
  vm.runInNewContext(extract(serverSource, 'const portalPublicRoutePatterns', 'app.get("/api/db-test"'), sandbox);
  vm.runInNewContext(extract(source, 'const roleToPermissions', 'const resolveCompanyDetails'), sandbox);
  vm.runInNewContext(extract(source, 'const ensureSalarySlipStored', 'const csvSafeValue'), sandbox);
  vm.runInNewContext(extract(source, '  const getRequestIdentity', "  app.get('/api/payroll/meta'"), sandbox);
  vm.runInNewContext(extract(source, "  app.get('/api/payroll/items/:id/slip/pdf'", "  app.get('/api/payroll/dashboard'"), sandbox);
  app.get(`${PROVIDER_ROUTE}/:purpose/:id.pdf`, privateDocuments.serveProviderPdf);
  app.use('/uploads', privateDocuments.protectStatic(publicUploads), security.privateUploadGuard, express.static(publicUploads));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const payrollRoute = '/api/payroll/items/' + item._id;
  const cookie = identity => 'fixture=' + auth.createPortalSession({ user: identity, secret });
  const other = { id: 'other-fixture', employeeId: 'other-fixture', role: 'Employee' };
  const request = (route, identity, options = {}) => fetch(origin + route, {
    ...options, headers: { ...(identity && { Cookie: cookie(identity) }), ...options.headers }
  });
  const post = (action, identity) => request(payrollRoute + '/' + action, identity, {
    method: 'POST', headers: { Origin: recordedOrigin, 'Content-Type': 'application/json' }, body: '{}'
  });

  assert.equal((await request(payrollRoute + '/slip/pdf')).status, 401);
  assert.equal((await request(payrollRoute + '/slip/pdf', other)).status, 403);
  assert.equal((await post('share-whatsapp', other)).status, 403);
  assert.equal(rendered.length, 0);
  for (const route of [legacySlip, '/uploads/' + legacy, '/uploads/older-reference.pdf']) {
    for (const identity of [null, { ...user, role: 'Admin' }]) {
      const blocked = await request(route, identity);
      assert.equal(blocked.status, 404);
      assert.equal(blocked.headers.get('cache-control'), 'private, no-store');
    }
  }

  sandbox.guardedStartup = true;
  sandbox.withMysqlConnection = async () => { assert.fail('Guarded rendering must not update salary slip metadata'); };
  const guardedHead = await request(payrollRoute + '/slip/pdf', user, {method: 'HEAD'});
  assert.equal(guardedHead.status, 200);
  assert.equal(fs.existsSync(privateRoot), false);
  const guardedDownload = await request(payrollRoute + '/slip/pdf', user);
  assert.equal(guardedDownload.status, 200);
  assert.equal(guardedDownload.headers.get('x-payroll-slip-path'), legacySlip);
  assert.match(guardedDownload.headers.get('cache-control'), /no-store/);
  assert.deepEqual(Buffer.from(await guardedDownload.arrayBuffer()), rendered.at(-1));
  const [guardedFile] = fs.readdirSync(path.join(privateRoot, 'salary-slips'));
  assert.deepEqual(fs.readFileSync(path.join(privateRoot, 'salary-slips', guardedFile)), rendered.at(-1));
  assert.deepEqual(fs.readFileSync(path.join(root, legacySlip)), mockPdf);
  sandbox.guardedStartup = false;
  sandbox.withMysqlConnection = undefined;

  const employeeDocument = '/uploads/employees/documents/synthetic.pdf';
  fs.mkdirSync(path.dirname(path.join(root, employeeDocument)), { recursive: true });
  fs.writeFileSync(path.join(root, employeeDocument), mockPdf);
  assert.equal((await request(employeeDocument)).status, 401);
  assert.equal((await request(employeeDocument, user)).status, 403);
  const hrDocument = await request(employeeDocument, {...user,role:'HR'});
  assert.equal(hrDocument.status, 200);
  assert.equal(hrDocument.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await hrDocument.arrayBuffer()), mockPdf);

  for (const [suffix, identity, disposition] of [
    ['', user, 'inline'], ['?download=1', { ...user, role: 'HR' }, 'attachment']
  ]) {
    const response = await request(payrollRoute + '/slip/pdf' + suffix, identity);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal(response.headers.get('content-type'), 'application/pdf');
    assert.equal(response.headers.get('content-disposition'), disposition + '; filename="FIXTURE-1_2026_11.pdf"');
    assert.equal(response.headers.get('x-payroll-slip-path'), legacySlip);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    assert.deepEqual(bytes, rendered.at(-1));
    const folder = path.join(privateRoot, 'salary-slips');
    const [snapshot] = fs.readdirSync(folder);
    assert.deepEqual(fs.readFileSync(path.join(folder, snapshot)), bytes);
    assert.equal(fs.statSync(path.join(folder, snapshot)).mode & 0o777, 0o600);
  }

  assert.equal((await post('share-email', user)).status, 200);
  assert.equal(emails[0].to, 'employee@example.invalid');
  assert.deepEqual(emails[0].attachments[0].content, rendered.at(-1));
  const whatsapp = await post('share-whatsapp', user);
  assert.equal(whatsapp.status, 200);
  const [delivery] = sent;
  assert.equal(delivery.to, '919000000000');
  assert.equal(delivery.attachmentName, 'FIXTURE-1_2026_11.pdf');
  assert.match(delivery.message, /Salary slip for 11\/2026/);
  const signed = new URL(delivery.attachmentUrl);
  const responseBody = JSON.stringify(await whatsapp.json());
  assert(!responseBody.includes(signed.searchParams.get('ticket')));
  assert(!responseBody.includes('fixture-caption-token'));
  assert.equal((await request(signed.pathname)).status, 404);
  assert.equal((await request(signed.pathname.replace('/salary-slip/', '/invoice/') + signed.search)).status, 404);
  for (let retry = 0; retry < 2; retry++) {
    const retrieved = await request(signed.pathname + signed.search);
    assert.equal(retrieved.status, 200);
    assert.equal(retrieved.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await retrieved.arrayBuffer()), rendered.at(-1));
  }
  useCloud = true;
  const cloudResponse = await post('share-whatsapp', user);
  assert.equal(cloudResponse.status, 200);
  assert(!JSON.stringify(await cloudResponse.json()).includes('fixture-caption-token'));
  assert.equal(media[0].name, 'FIXTURE-1_2026_11.pdf');
  assert.deepEqual(Buffer.from(await media[0].arrayBuffer()), rendered.at(-1));
  assert.equal(messages[0].document.id, 'fixture-media');
  assert.equal(messages[0].to, '919000000000');
  assert.equal(fs.readdirSync(publicUploads).filter(name => name.startsWith('whatsapp-')).length, 1);
});
