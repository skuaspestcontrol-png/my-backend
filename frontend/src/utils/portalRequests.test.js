import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { clearPortalUser, getPortalUser, setPortalUser } from './portalAuth.js';
import { installPortalRequests } from './portalRequests.js';

test('late successful and denied requests cannot replace the new session', async () => {
  const requests = [];
  const client = axios.create({ adapter: (config) => new Promise((resolve, reject) => requests.push({ config, resolve, reject })) });
  installPortalRequests(client, '', 'https://sku-test.invalid');
  const reply = (request, status) => {
    const response = { status, config: request.config, headers: {}, data: { fixture: true } };
    if (status < 400) request.resolve(response);
    else request.reject(new axios.AxiosError('Fixture denied', 'ERR_BAD_REQUEST', request.config, null, response));
  };

  try {
    await assert.rejects(client.get('/api/invoices'), { code: 'ERR_CANCELED' });
    assert.equal(requests.length, 0);
    setPortalUser({ id: 'user-a', role: 'Operations' });
    // A caller-owned signal deliberately stays live across session changes.
    const signal = new AbortController().signal;
    const oldSuccess = client.get('/api/invoices', { signal });
    const oldDenied = client.get('/api/payroll/items', { signal });
    setPortalUser({ id: 'user-b', role: 'Admin' });
    reply(requests[0], 200);
    reply(requests[1], 401);
    await assert.rejects(oldSuccess, { code: 'ERR_CANCELED' });
    await assert.rejects(oldDenied, { code: 'ERR_CANCELED' });
    assert.equal(getPortalUser()?.id, 'user-b');

    const earlier = client.get('/api/renewals');
    const denial = client.get('/api/renewals');
    reply(requests[3], 403);
    await assert.rejects(denial, (error) => error.response.status === 403);
    reply(requests[2], 200);
    await assert.rejects(earlier, { code: 'ERR_CANCELED' });
    assert.equal(getPortalUser()?.id, 'user-b');

    const retry = client.get('/api/renewals');
    reply(requests[4], 200);
    assert.equal((await retry).status, 200);
    const expired = client.get('/api/invoices');
    reply(requests[5], 401);
    await assert.rejects(expired, (error) => error.response.status === 401);
    assert.equal(getPortalUser(), null);
  } finally {
    clearPortalUser();
  }
});
