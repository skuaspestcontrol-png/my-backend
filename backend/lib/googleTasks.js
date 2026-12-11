const crypto = require('crypto');

const INTEGRATION_KEY = 'google_tasks_integration';
const TASK_LIST_TITLE = 'SKUAS CRM Tasks';

const clean = (v) => String(v ?? '').trim();
let googleClient = null;

const GOOGLE_OAUTH_BASE = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_TASKS_BASE = 'https://tasks.googleapis.com/tasks/v1';
const GOOGLE_USERINFO_ENDPOINT = 'https://www.googleapis.com/oauth2/v2/userinfo';
const GOOGLE_CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';

const googleApiRequest = async (url, { method = 'GET', headers = {}, body } = {}) => {
  const response = await fetch(url, { method, headers, body });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch (_e) {
    data = { raw: text };
  }
  if (!response.ok) {
    throw new Error(data?.error_description || data?.error?.message || data?.error || `Google API request failed (${response.status})`);
  }
  return data;
};

class OAuth2Shim {
  constructor(clientId, clientSecret, redirectUri) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.redirectUri = redirectUri;
    this.credentials = {};
  }
  generateAuthUrl({ access_type = 'offline', prompt = 'consent', scope = [], state = '' } = {}) {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      access_type,
      prompt,
      scope: Array.isArray(scope) ? scope.join(' ') : String(scope || ''),
      state: String(state || '')
    });
    return `${GOOGLE_OAUTH_BASE}?${params.toString()}`;
  }
  async getToken(code) {
    const payload = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: this.redirectUri,
      grant_type: 'authorization_code',
      code: String(code || '')
    });
    const data = await googleApiRequest(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: payload.toString()
    });
    this.credentials = { ...this.credentials, ...data };
    return { tokens: data };
  }
  setCredentials(credentials = {}) {
    this.credentials = { ...this.credentials, ...credentials };
  }
  async getAccessToken() {
    const existing = clean(this.credentials?.access_token);
    if (existing) return existing;
    const refreshToken = clean(this.credentials?.refresh_token);
    if (!refreshToken) throw new Error('Missing refresh token');
    const payload = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    });
    const data = await googleApiRequest(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: payload.toString()
    });
    this.credentials = { ...this.credentials, ...data };
    return clean(data?.access_token);
  }
}

const buildTasksShim = (oauth) => ({
  tasklists: {
    list: async ({ maxResults = 100 } = {}) => {
      const token = await oauth.getAccessToken();
      const data = await googleApiRequest(`${GOOGLE_TASKS_BASE}/users/@me/lists?maxResults=${Number(maxResults) || 100}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      return { data };
    },
    insert: async ({ requestBody = {} } = {}) => {
      const token = await oauth.getAccessToken();
      const data = await googleApiRequest(`${GOOGLE_TASKS_BASE}/users/@me/lists`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody || {})
      });
      return { data };
    }
  },
  tasks: {
    get: async ({ tasklist, task } = {}) => {
      const token = await oauth.getAccessToken();
      const data = await googleApiRequest(`${GOOGLE_TASKS_BASE}/lists/${encodeURIComponent(clean(tasklist))}/tasks/${encodeURIComponent(clean(task))}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      return { data };
    },
    list: async ({ tasklist, maxResults = 100, showCompleted = true, showHidden = false } = {}) => {
      const token = await oauth.getAccessToken();
      const params = new URLSearchParams({
        maxResults: String(Number(maxResults) || 100),
        showCompleted: showCompleted ? 'true' : 'false',
        showHidden: showHidden ? 'true' : 'false'
      });
      const data = await googleApiRequest(`${GOOGLE_TASKS_BASE}/lists/${encodeURIComponent(clean(tasklist))}/tasks?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      return { data };
    },
    insert: async ({ tasklist, requestBody = {} } = {}) => {
      const token = await oauth.getAccessToken();
      const data = await googleApiRequest(`${GOOGLE_TASKS_BASE}/lists/${encodeURIComponent(clean(tasklist))}/tasks`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody || {})
      });
      return { data };
    },
    patch: async ({ tasklist, task, requestBody = {} } = {}) => {
      const token = await oauth.getAccessToken();
      const data = await googleApiRequest(`${GOOGLE_TASKS_BASE}/lists/${encodeURIComponent(clean(tasklist))}/tasks/${encodeURIComponent(clean(task))}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody || {})
      });
      return { data };
    }
  }
});

const buildCalendarShim = (oauth) => ({
  events: {
    insert: async ({ calendarId = 'primary', requestBody = {} } = {}) => {
      const token = await oauth.getAccessToken();
      const data = await googleApiRequest(`${GOOGLE_CALENDAR_BASE}/calendars/${encodeURIComponent(clean(calendarId))}/events`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody || {})
      });
      return { data };
    },
    patch: async ({ calendarId = 'primary', eventId, requestBody = {} } = {}) => {
      const token = await oauth.getAccessToken();
      const data = await googleApiRequest(`${GOOGLE_CALENDAR_BASE}/calendars/${encodeURIComponent(clean(calendarId))}/events/${encodeURIComponent(clean(eventId))}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody || {})
      });
      return { data };
    }
  }
});

const getGoogleClient = () => {
  if (googleClient) return googleClient;
  try {
    const { google } = require('googleapis');
    googleClient = google;
    return googleClient;
  } catch (_error) {
    googleClient = {
      auth: { OAuth2: OAuth2Shim },
      tasks: ({ auth }) => buildTasksShim(auth),
      calendar: ({ auth }) => buildCalendarShim(auth),
      oauth2: ({ auth }) => ({
        userinfo: {
          get: async () => {
            const token = await auth.getAccessToken();
            const data = await googleApiRequest(GOOGLE_USERINFO_ENDPOINT, {
              headers: { Authorization: `Bearer ${token}` }
            });
            return { data };
          }
        }
      })
    };
    return googleClient;
  }
};

const normalizeKey = (raw) => {
  const text = clean(raw);
  if (!text) return null;
  if (/^[0-9a-fA-F]{64}$/.test(text)) {
    return Buffer.from(text, 'hex');
  }
  if (/^[A-Za-z0-9+/=]+$/.test(text)) {
    try {
      const b = Buffer.from(text, 'base64');
      if (b.length === 32) return b;
    } catch (_e) {}
  }
  const b = Buffer.from(text, 'utf8');
  if (b.length === 32) return b;
  return crypto.createHash('sha256').update(b).digest();
};

const encrypt = (plain, key) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plain || ''), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${enc.toString('base64')}`;
};

const decrypt = (payload, key) => {
  const [ivB64, tagB64, dataB64] = String(payload || '').split('.');
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('Invalid encrypted payload');
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const dec = Buffer.concat([decipher.update(data), decipher.final()]);
  return dec.toString('utf8');
};

const buildOAuthClient = () => {
  const google = getGoogleClient();
  const clientId = clean(process.env.GOOGLE_CLIENT_ID);
  const clientSecret = clean(process.env.GOOGLE_CLIENT_SECRET);
  const redirectUri = clean(process.env.GOOGLE_REDIRECT_URI);
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error('Google OAuth env vars missing: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI');
  }
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
};

const ensureGoogleIntegrationTable = async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  await conn.query(`
    CREATE TABLE IF NOT EXISTS google_integrations (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      integration_key VARCHAR(120) NOT NULL,
      google_email VARCHAR(255) NULL,
      encrypted_refresh_token TEXT NULL,
      tasklist_id VARCHAR(255) NULL,
      sync_enabled TINYINT(1) NOT NULL DEFAULT 1,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_google_integrations_key (integration_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
};

const ensureJobsGoogleColumns = async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  try {
    await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS google_task_id VARCHAR(255) NULL');
    await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS google_calendar_event_id VARCHAR(255) NULL');
    await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS google_sync_status VARCHAR(50) NULL');
    await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS google_last_synced_at DATETIME NULL');
  } catch (_error) {
    // fallback for MySQL variants without IF NOT EXISTS
    const [cols] = await conn.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME='jobs'");
    const names = new Set((cols || []).map((c) => String(c.COLUMN_NAME || '')));
    if (!names.has('google_task_id')) await conn.query('ALTER TABLE jobs ADD COLUMN google_task_id VARCHAR(255) NULL');
    if (!names.has('google_calendar_event_id')) await conn.query('ALTER TABLE jobs ADD COLUMN google_calendar_event_id VARCHAR(255) NULL');
    if (!names.has('google_sync_status')) await conn.query('ALTER TABLE jobs ADD COLUMN google_sync_status VARCHAR(50) NULL');
    if (!names.has('google_last_synced_at')) await conn.query('ALTER TABLE jobs ADD COLUMN google_last_synced_at DATETIME NULL');
  }
};

const getIntegrationRow = async (conn) => {
  await ensureGoogleIntegrationTable(conn);
  const [rows] = await conn.query('SELECT * FROM google_integrations WHERE integration_key = ? LIMIT 1', [INTEGRATION_KEY]);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
};

const saveIntegrationRow = async (conn, row = {}) => {
  await ensureGoogleIntegrationTable(conn);
  await conn.query(
    `INSERT INTO google_integrations (integration_key, google_email, encrypted_refresh_token, tasklist_id, sync_enabled)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
      google_email=VALUES(google_email),
      encrypted_refresh_token=VALUES(encrypted_refresh_token),
      tasklist_id=VALUES(tasklist_id),
      sync_enabled=VALUES(sync_enabled)`,
    [
      INTEGRATION_KEY,
      clean(row.google_email),
      clean(row.encrypted_refresh_token),
      clean(row.tasklist_id),
      Number(row.sync_enabled) === 0 ? 0 : 1
    ]
  );
};

const getTasksClient = async (conn) => {
  const google = getGoogleClient();
  const row = await getIntegrationRow(conn);
  if (!row?.encrypted_refresh_token) return null;
  const key = normalizeKey(process.env.GOOGLE_TOKEN_ENCRYPTION_KEY);
  if (!key) throw new Error('GOOGLE_TOKEN_ENCRYPTION_KEY is missing');
  const refreshToken = decrypt(row.encrypted_refresh_token, key);
  const oauth = buildOAuthClient();
  oauth.setCredentials({ refresh_token: refreshToken });
  const tasks = google.tasks({ version: 'v1', auth: oauth });
  const calendar = google.calendar({ version: 'v3', auth: oauth });
  return { tasks, calendar, oauth, row, refreshToken, key };
};

const ensureTaskList = async (tasks) => {
  const listRes = await tasks.tasklists.list({ maxResults: 100 });
  const found = (listRes.data.items || []).find((entry) => clean(entry.title).toLowerCase() === TASK_LIST_TITLE.toLowerCase());
  if (found?.id) return found.id;
  const created = await tasks.tasklists.insert({ requestBody: { title: TASK_LIST_TITLE } });
  return created.data?.id || '';
};

const composeTaskPayload = (job = {}) => {
  const title = clean(job.serviceName || job.service_name || job.jobNumber || 'CRM Service Job');
  const dueDate = clean(job.scheduledDate || job.scheduled_date);
  const due = dueDate ? `${dueDate}T09:00:00.000Z` : undefined;
  const notes = [
    `Job Number: ${clean(job.jobNumber || job.job_number || '-')}`,
    `Customer: ${clean(job.customerName || job.customer_name || '-')}`,
    `Address: ${clean(job.serviceAddress || job.address || '-')}`,
    `Date: ${clean(job.scheduledDate || job.scheduled_date || '-')}`,
    `Time: ${clean(job.scheduledTime || job.scheduled_time || '-')}`,
    `Technician: ${clean(job.technicianName || '-')}`,
    `Status: ${clean(job.status || '-')}`
  ].join('\n');
  return { title, due, notes };
};

const syncGoogleTaskForJob = async ({ conn, job = {}, markCompleted = false }) => {
  const client = await getTasksClient(conn);
  if (!client) return { skipped: true, reason: 'google_not_connected' };
  const { tasks, row } = client;
  const tasklistId = clean(row.tasklist_id) || await ensureTaskList(tasks);

  const payload = composeTaskPayload(job);
  const existingTaskId = clean(job.google_task_id);
  let taskId = existingTaskId;

  if (existingTaskId) {
    await tasks.tasks.patch({ tasklist: tasklistId, task: existingTaskId, requestBody: payload });
  } else {
    const created = await tasks.tasks.insert({ tasklist: tasklistId, requestBody: payload });
    taskId = clean(created.data?.id);
  }

  if (markCompleted || clean(job.status).toLowerCase() === 'completed') {
    await tasks.tasks.patch({ tasklist: tasklistId, task: taskId, requestBody: { status: 'completed' } });
  }

  const nowIso = new Date().toISOString();
  await saveIntegrationRow(conn, { ...row, tasklist_id: tasklistId, sync_enabled: 1 });

  return {
    google_task_id: taskId,
    google_sync_status: 'synced',
    google_last_synced_at: nowIso,
    tasklist_id: tasklistId
  };
};

const composeCalendarPayload = (job = {}) => {
  const title = clean(job.serviceName || job.service_name || job.jobNumber || 'CRM Service Job');
  const date = clean(job.scheduledDate || job.scheduled_date);
  const time = clean(job.scheduledTime || job.scheduled_time) || '10:00';
  const [hh, mm] = time.split(':');
  const startDate = new Date(`${date || new Date().toISOString().slice(0, 10)}T${String(hh || '10').padStart(2, '0')}:${String(mm || '00').padStart(2, '0')}:00`);
  const endDate = new Date(startDate.getTime() + (60 * 60 * 1000));
  const description = [
    `Job Number: ${clean(job.jobNumber || job.job_number || '-')}`,
    `Customer: ${clean(job.customerName || job.customer_name || '-')}`,
    `Address: ${clean(job.serviceAddress || job.address || '-')}`,
    `Technician: ${clean(job.technicianName || '-')}`,
    `Status: ${clean(job.status || '-')}`
  ].join('\n');
  return {
    summary: title,
    description,
    start: { dateTime: startDate.toISOString() },
    end: { dateTime: endDate.toISOString() }
  };
};

const syncGoogleCalendarEventForJob = async ({ conn, job = {} }) => {
  const client = await getTasksClient(conn);
  if (!client) return { skipped: true, reason: 'google_not_connected' };
  const { calendar } = client;
  const payload = composeCalendarPayload(job);
  const existingEventId = clean(job.google_calendar_event_id);
  let eventId = existingEventId;

  if (existingEventId) {
    await calendar.events.patch({
      calendarId: 'primary',
      eventId: existingEventId,
      requestBody: payload
    });
  } else {
    const created = await calendar.events.insert({
      calendarId: 'primary',
      requestBody: payload
    });
    eventId = clean(created?.data?.id);
  }

  return {
    google_calendar_event_id: eventId
  };
};

module.exports = {
  INTEGRATION_KEY,
  TASK_LIST_TITLE,
  getGoogleClient,
  encrypt,
  decrypt,
  normalizeKey,
  buildOAuthClient,
  ensureGoogleIntegrationTable,
  ensureJobsGoogleColumns,
  getIntegrationRow,
  saveIntegrationRow,
  getTasksClient,
  ensureTaskList,
  syncGoogleTaskForJob,
  syncGoogleCalendarEventForJob
};
