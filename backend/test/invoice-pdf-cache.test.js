const { readFileSync, mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const express = require('express');
const security = require('../lib/security');
const { createPrivateDocuments, redactProviderLinks } = require('../lib/privateDocuments');
const { createPortalSession, readPortalUserFromRequest } = require('../lib/portalAuth');
const { readDocumentShare } = require('../lib/documentShares');
const { generateInvoicePdfBuffer } = require('../invoicePdf');

const source = readFileSync(join(__dirname, '../server.js'), 'utf8');
const secret = 'synthetic-invoice-pdf-cache-testing-only-secret';
const fixtureRequestOrigin = 'http://synthetic-crm.invalid';
const context = {
  invoice: {
    invoiceNumber: 'QA/SAMPLE/001', customerName: 'Synthetic Facilities',
    invoiceType: 'GST', date: '2026-11-15', subtotal: 1000, total: 1180, balanceDue: 1180,
    items: [{ itemName: 'Pest Control', quantity: 1, rate: 1000, taxRate: 18 }],
    billingAddressText: 'Synthetic Facilities\n12 Sample Lane'
  },
  customer: { name: 'Synthetic Facilities' },
  settings: { companyName: 'Synthetic CRM Fixture' }
};

function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert(from >= 0 && to > from, `Expected source section: ${start}`);
  return source.slice(from, to);
}

test('invoice PDF HTTP responses prevent caching without changing delivery or public asset headers', async (t) => {
  const app = express();
  const pdf = await generateInvoicePdfBuffer(context);
  const directory = mkdtempSync(join(tmpdir(), 'invoice-cache-fixture-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  app.use(security.responseGuard);
  app.use(express.json());
  const mockedDelivery = { email: [], media: [], messages: [], custom: [] };
  const publicPath = join(directory, 'public');
  require('node:fs').mkdirSync(publicPath);
  writeFileSync(join(publicPath, 'fixture.js'), '/* public fixture */');
  const privateDocuments = createPrivateDocuments({ root: join(directory, 'private'), exposedRoots: [publicPath], secret });
  let useCustom = false;
  const sandbox = {
    app, security, express, path: require('node:path'), console,
    activeFrontendBuildDir: publicPath,
    privateDocuments, redactProviderLinks,
    resolveServerOrigin: () => 'https://synthetic-crm.invalid',
    sendWhatsAppMessage: async options => {
      mockedDelivery.custom.push(options);
      return { provider: 'deropo', response: { echoed: options.attachmentUrl } };
    },
    PORTAL_AUTH_SECRET: secret, PORTAL_AUTH_COOKIE_NAME: 'qa_portal_cookie',
    readPortalUserFromRequest, readDocumentShare, sessionRevocations: null, allowedCorsOrigins: [fixtureRequestOrigin],
    resolveInvoiceContext: id => id === 'synthetic' ? context : null,
    generateInvoicePdfBuffer: (invoiceContext) => {
      assert.equal(invoiceContext, context);
      return pdf;
    },
    buildInvoicePdfFileName: () => 'QA-SAMPLE-001.pdf',
    getInvoiceEmailTemplate: () => ({}),
    resolveInvoiceTotalAmount: invoice => invoice.total,
    formatTemplateAmount: String,
    formatINR: String,
    formatDate: String,
    buildDefaultShareMessage: () => 'Synthetic attachment',
    replaceTemplateVariables: text => text,
    loadRuntimeEmailSettings: () => { throw new Error('Real mail settings are forbidden in this fixture'); },
    sendEmailMessage: async options => { mockedDelivery.email.push(options); return {}; },
    normalizeWhatsappPhone: String,
    resolveWhatsappConfig: () => useCustom
      ? { providerType: 'deropo', baseUrl: 'https://fixture-provider.invalid', accessToken: 'fixture' }
      : { providerType: 'meta', apiVersion: 'fixture', phoneNumberId: 'fixture', accessToken: 'fixture' },
    FormData, Blob,
    fetch: async (url, options) => {
      if (url.endsWith('/media')) {
        mockedDelivery.media.push(options.body.get('file'));
        return { ok: true, json: async () => ({ id: 'synthetic-media-id' }) };
      }
      assert(url.endsWith('/messages'));
      mockedDelivery.messages.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ messages: [] }) };
    }
  };
  vm.runInNewContext(section('const portalPublicRoutePatterns', 'app.get("/api/db-test"'), sandbox);
  vm.runInNewContext(section('if (activeFrontendBuildDir) {', 'if (activeFrontendBuildDir && activeFrontendIndexFile)'), sandbox);
  vm.runInNewContext(section("app.get('/api/invoices/:id/pdf'", "app.post('/api/invoices/:id/send-email'"), sandbox);

  vm.runInNewContext(section("app.post('/api/invoices/:id/send-email'", "app.get('/api/invoices',"), sandbox);

  app.get('/api/public/whatsapp-pdfs/:purpose/:id.pdf', privateDocuments.serveProviderPdf);

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cookie = role => 'qa_portal_cookie=' + createPortalSession({ user: { id: 'qa', role }, secret });
  const request = (suffix = '', options = {}) => fetch(`${origin}/api/invoices/synthetic/pdf${suffix}`, {
    ...options, redirect: 'manual', headers: { Cookie: cookie('Admin'), ...options.headers }
  });

  const assertNoCache = response => {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('pragma'), 'no-cache');
    assert.equal(response.headers.get('expires'), '0');
    assert.equal(response.headers.get('location'), null);
  };

  await t.test('preview and download return identical real generator bytes and their existing dispositions', async () => {
    for (const [suffix, disposition] of [['', 'inline'], ['?download=1', 'attachment']]) {
      const response = await request(suffix);
      assert.equal(response.status, 200);
      assertNoCache(response);
      assert.equal(response.headers.get('content-type'), 'application/pdf');
      assert.equal(response.headers.get('content-disposition'), disposition + '; filename="QA-SAMPLE-001.pdf"');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);
      assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    }
  });

  await t.test('HEAD, conditional, and Range requests keep cache protection', async () => {
    const head = await request('', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assertNoCache(head);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    const conditional = await new Promise((resolve, reject) => {
      require('node:http').get(origin + '/api/invoices/synthetic/pdf', {
        headers: { Cookie: cookie('Admin'), 'If-None-Match': head.headers.get('etag') }
      }, response => {
        response.resume();
        resolve(response);
      }).on('error', reject);
    });
    assert.equal(conditional.statusCode, 304);
    assert.equal(conditional.headers['cache-control'], 'private, no-store');
    assert.equal(conditional.headers.pragma, 'no-cache');
    assert.equal(conditional.headers.expires, '0');

    const range = await request('', { headers: { Range: 'bytes=0-16' } });
    assert.equal(range.status, 200);
    assertNoCache(range);
    assert.equal(range.headers.get('content-range'), null);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), pdf);
  });

  await t.test('missing identity, disallowed roles and missing invoice retain existing status', async () => {
    assert.equal((await request('', { headers: { Cookie: '' } })).status, 401);
    for (const role of ['Employee', 'Technician']) {
      const denied = await request('?download=1', { headers: { Cookie: cookie(role) } });
      assert.equal(denied.status, 403);
      assert.match(denied.headers.get('content-type'), /^application\/json/);
    }
    assert.equal((await fetch(origin + '/api/invoices/missing/pdf', { headers: { Cookie: cookie('Admin') } })).status, 404);
  });

  await t.test('mail and WhatsApp Cloud attachment delivery retain the exact PDF through mocked transports', async () => {
    for (const [route, payload] of [
      ['send-email', { to: 'synthetic@example.invalid' }],
      ['send-whatsapp', { phoneNumber: '0000000000' }]
    ]) {
      const response = await fetch(`${origin}/api/invoices/synthetic/${route}`, {
        method: 'POST', headers: { Cookie: cookie('Admin'), Origin: fixtureRequestOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      assert.equal(response.status, 200);
    }
    const [email] = mockedDelivery.email;
    assert.equal(email.to, 'synthetic@example.invalid');
    assert.deepEqual(Array.from(email.attachments, ({ filename, contentType }) => [filename, contentType]), [
      ['QA-SAMPLE-001.pdf', 'application/pdf']
    ]);
    assert.deepEqual(email.attachments[0].content, pdf);
    const [file] = mockedDelivery.media;
    assert.equal(file.name, 'QA-SAMPLE-001.pdf');
    assert.equal(file.type, 'application/pdf');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), pdf);
    assert.equal(mockedDelivery.messages[0].document.id, 'synthetic-media-id');
    assert.equal(mockedDelivery.messages[0].document.filename, 'QA-SAMPLE-001.pdf');
  });

  await t.test('custom provider receives the exact private invoice bytes without a browser-visible ticket', async () => {
    useCustom = true;
    const response = await fetch(origin + '/api/invoices/synthetic/send-whatsapp', {
      method: 'POST',
      headers: { Cookie: cookie('Admin'), Origin: fixtureRequestOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phoneNumber: '0000000000', message: 'Synthetic invoice caption' })
    });
    assert.equal(response.status, 200);
    const [delivery] = mockedDelivery.custom;
    assert.equal(delivery.to, '0000000000');
    assert.equal(delivery.message, 'Synthetic invoice caption');
    assert.equal(delivery.attachmentName, 'QA-SAMPLE-001.pdf');
    const providerUrl = new URL(delivery.attachmentUrl);
    const ticket = providerUrl.searchParams.get('ticket');
    const result = await response.json();
    assert.equal(result.attachmentUrl, undefined);
    assert(!JSON.stringify(result).includes(ticket));
    const attachment = await fetch(origin + providerUrl.pathname + providerUrl.search);
    assert.equal(attachment.status, 200);
    assertNoCache(attachment);
    assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), pdf);
  });

  await t.test('a public JavaScript asset keeps the existing one-year cache', async () => {
    const asset = await fetch(origin + '/fixture.js');
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(await asset.text(), '/* public fixture */');
  });
});
