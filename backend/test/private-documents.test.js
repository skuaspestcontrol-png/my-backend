const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { createPrivateDocuments, PROVIDER_ROUTE } = require('../lib/privateDocuments');

const secret = 'synthetic-private-documents-signing-test-only';
const bytes = Buffer.from('%PDF-1.7\n% synthetic private fixture\n');

async function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'private-docs-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const uploads = path.join(directory, 'uploads');
  const frontend = path.join(directory, 'frontend');
  const root = path.join(directory, 'private');
  fs.mkdirSync(uploads);
  fs.mkdirSync(frontend);
  const store = createPrivateDocuments({ root, exposedRoots: [uploads, frontend], secret });
  const app = express();
  app.get(`${PROVIDER_ROUTE}/:purpose/:id.pdf`, store.serveProviderPdf);
  app.use('/uploads', store.protectStatic(uploads), express.static(uploads));
  app.use(store.protectStatic(frontend), express.static(frontend));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const createUrl = (purpose = 'invoice') => new URL(store.createProviderUrl({
    origin: 'https://synthetic-crm.invalid', purpose, bytes
  }));
  return { uploads, frontend, root, store, createUrl, request: (target, options) => {
    const url = new URL(target, origin);
    return fetch(origin + url.pathname + url.search, options);
  } };
}

test('private attachment requires its own unexpired ticket and permits provider HEAD/GET retries', async t => {
  const { createUrl, request } = await setup(t);
  const url = createUrl();
  const ticket = url.searchParams.get('ticket');
  for (const [target, expected] of [
    [url.pathname, 404],
    [url.pathname + '?ticket=invalid', 404],
    [url.pathname + '?ticket=' + ticket + '&ticket=invalid', 404],
    [url.pathname.replace(/\/[a-f0-9]{48}\.pdf$/, '/' + '0'.repeat(48) + '.pdf') + url.search, 404],
    [url.pathname.replace('/invoice/', '/other/') + url.search, 404],
    [url.pathname.replace(/\/[^/]+$/, '/%2F.pdf') + url.search, 404]
  ]) {
    const response = await request(target);
    assert.equal(response.status, expected);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  const head = await request(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('content-type'), 'application/pdf');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  const oldNow = Date.now;
  let expired;
  try {
    Date.now = () => oldNow() - 16 * 60 * 1000;
    expired = createUrl();
  } finally {
    Date.now = oldNow;
  }
  assert.equal((await request(expired)).status, 404);
});

test('static upload and frontend mounts protect legacy and private documents while serving public assets', async t => {
  const { createUrl, request, uploads, frontend, root } = await setup(t);
  const legacy = 'whatsapp-invoice-123-fixture.pdf';
  const attachment = createUrl();
  fs.writeFileSync(path.join(uploads, legacy), bytes);
  fs.symlinkSync(path.join(uploads, legacy), path.join(frontend, 'old-copy.pdf'));
  fs.symlinkSync(path.join(root, 'provider-pdfs'), path.join(uploads, 'private-alias'));
  fs.writeFileSync(path.join(uploads, 'company-logo.svg'), '<svg/>');
  fs.writeFileSync(path.join(frontend, 'favicon.ico'), 'public icon');
  fs.writeFileSync(path.join(uploads, 'public-brochure.pdf'), bytes);

  for (const name of ['/uploads/' + legacy, '/uploads/%77hatsapp-invoice-123-fixture.pdf',
    '/old-copy.pdf', '/uploads/private-alias/' + path.basename(attachment.pathname)]) {
    const response = await request(name);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  for (const name of ['/uploads/company-logo.svg', '/favicon.ico', '/uploads/public-brochure.pdf']) {
    assert.equal((await request(name)).status, 200);
  }
});

test('provider reads reject substituted symbolic links and configuration rejects overlapping roots', async t => {
  const { createUrl, request, uploads, root } = await setup(t);
  const url = createUrl();
  const target = path.join(root, 'provider-pdfs', path.basename(url.pathname));
  const other = path.join(root, 'other.pdf');
  fs.renameSync(target, other);
  fs.symlinkSync(other, target);
  assert.equal((await request(url)).status, 404);
  const withOverlap = createPrivateDocuments({ root: path.join(uploads, 'nested'), exposedRoots: [uploads], secret });
  assert.throws(() => withOverlap.createProviderUrl({ origin: 'https://synthetic-crm.invalid', purpose: 'invoice', bytes }), /overlaps/);
  assert.equal(fs.existsSync(path.join(uploads, 'nested')), false);
});
