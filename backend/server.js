const express = require('express');
const security = require('./lib/security');
const onceAsync = require('./lib/onceAsync');
const renewalLetterIssueDate = require('./lib/renewalLetterIssueDate');
const { createExistingLinkService, buildExistingCandidates } = require('./lib/renewalExistingLink');
const { createPrivateDocuments, PROVIDER_ROUTE, redactProviderLinks } = require('./lib/privateDocuments');
const { createDocumentShare, readDocumentShare } = require('./lib/documentShares');
const { createSessionRevocationStore } = require('./lib/sessionRevocation');
const { safeFetch } = require('./lib/safeFetch');
const { hashPassword, verifyPassword } = require('./lib/passwords');
const cors = require("cors");
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const fs = require('fs');
const path = require('path');
require('dotenv').config({
  path: path.join(__dirname, '.env'),
  override: false
});
if (process.env.CRM_STARTUP_MODE !== 'guarded') {
  throw new Error('Recovery build requires CRM_STARTUP_MODE=guarded before startup');
}
const { guardedStartup, validateStartupSchema, checkDirectory, StartupSafetyError } = require('./lib/startupSafety');
const { resolveRuntimeDataDir } = require('./lib/runtimeData');
const crypto = require('crypto');
const multer = require('multer');
const { execFile } = require('child_process');
const PDFDocument = require('pdfkit');
const { generateInvoicePdfBuffer, formatINR, formatDate, amountToWords } = require('./invoicePdf');
const { formatIndiaDateTime, formatIndiaDate, formatIndiaTime } = require('./lib/indiaTime');
const { resolveUploadAsset } = require('./quotationPdf');
const { pool, query: dbQuery, getConnection } = require('./lib/db');
const { runAutoMigrations, getLastMigrationStatus, syncPortalJsonSnapshotsToMysql } = require('./lib/autoMigrate');
const { readCachedSettings, clearSettingsCache } = require('./lib/settings-cache');
const { sendEmailMessage, normalizeEmailSettings } = require('./services/email.service');
const { sendWhatsAppMessage } = require('./services/whatsapp.service');
const {
  ensureDefaultEmailTemplates,
  replaceTemplateVariables
} = require('./services/emailTemplate.service');
const { encryptSecret } = require('./lib/secretCrypto');
const {
  DEFAULT_COOKIE_NAME,
  createPortalSession,
  buildPortalAuthCookie,
  buildClearPortalAuthCookie,
  readPortalUserFromRequest
} = require('./lib/portalAuth');
const { registerPayrollModule } = require('./payrollModule');
const { registerHrModule } = require('./hrModule');
const { createHrPortalReaders } = require('./lib/hrPortalReaders');
const { registerCustomerDedupModule } = require('./customerDedupModule');
const { createWhatsAppRouter } = require('./routes/whatsapp.routes');
const { createWhatsAppMarketingRouter } = require('./routes/whatsappMarketing.routes');
const { createEmailRouter } = require('./routes/email.routes');
const { quotationRouter } = require('./routes/quotation.routes');
const { salesPerformanceRoutes } = require('./routes/salesPerformanceRoutes');
const { stockRoutes } = require('./routes/stockRoutes');
const {
  PHONE_VALIDATION_ERROR,
  normalizeIndianMobileNumber,
  normalizeOptionalIndianMobileNumber,
  normalizePhoneFields
} = require('./lib/phone');
const {
  INTEGRATION_KEY,
  encrypt,
  normalizeKey,
  buildOAuthClient,
  ensureGoogleIntegrationTable,
  ensureJobsGoogleColumns,
  getIntegrationRow,
  getTasksClient,
  saveIntegrationRow,
  ensureTaskList,
  syncGoogleTaskForJob,
  syncGoogleCalendarEventForJob,
  getGoogleClient
} = require('./lib/googleTasks');
const { resolveGoogleMapsUrl, isAllowedGoogleMapsUrl } = require('./lib/googleMapsResolve');

if (!global.__SKUAS_PROCESS_GUARDS_INSTALLED__) {
  if (!guardedStartup) process.on('uncaughtException', (error) => {
    console.error('UNCAUGHT_EXCEPTION:', error && error.stack ? error.stack : error);
  });

  process.on('unhandledRejection', (reason) => {
    console.error('UNHANDLED_REJECTION:', reason && reason.stack ? reason.stack : reason);
  });

  global.__SKUAS_PROCESS_GUARDS_INSTALLED__ = true;
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback');
let sessionRevocations = null;

const SKUAS_API_URL = String(process.env.SKUAS_API_URL || 'https://api.skuaspestcontrol.com').replace(/\/+$/, '');
const SKUAS_API_KEY = String(process.env.SKUAS_API_KEY || process.env.APP_API_KEY || '').trim();
const EMAIL_SECRET_KEY = process.env.SMTP_ENCRYPTION_KEY
  || process.env.GOOGLE_TOKEN_ENCRYPTION_KEY
  || process.env.APP_API_KEY
  || process.env.SKUAS_API_KEY
  || '';
const isProduction = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
const allowedCorsOrigins = new Set([
  "https://crm.skuaspestcontrol.com",
  "https://api.skuaspestcontrol.com",
  "https://www.skuaspestcontrol.com",
  "https://skuaspestcontrol.com",
  ...(!isProduction ? ["http://localhost:5173", "http://localhost:3000"] : []),
  ...String(process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
].filter(origin => {
  try { const url = new URL(origin); return url.origin === origin && !url.username && !url.password && (url.protocol === 'https:' || (!isProduction && url.protocol === 'http:')); } catch { return false; }
}));
const getClientIp = (req) => String(req.ip || req.socket?.remoteAddress || 'unknown');
const adminDebugToken = () => String(process.env.ADMIN_MIGRATION_TOKEN || process.env.ADMIN_DEBUG_TOKEN || '').trim();
const readSecurityToken = (req) => String(
  req.headers['x-admin-migration-token']
  || req.headers['x-migration-token']
  || req.headers.authorization?.replace(/^Bearer\s+/i, '')
  || ''
).trim();
const requireAdminDebugAccess = (req, res, next) => {
  if (security.isAdmin(req.portalUser)) return next();
  const expectedToken = adminDebugToken();
  if (expectedToken && readSecurityToken(req) === expectedToken) return next();
  return res.status(404).json({ error: 'Not found' });
};
const securityHeaders = (_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  if (isProduction) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  return next();
};
const createRateLimiter = ({ windowMs, max, message }) => rateLimit({
  windowMs,
  limit: max,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: message || 'Too many requests. Please try again later.' }
});
const apiRateLimit = createRateLimiter({
  windowMs: 60 * 1000,
  max: 240,
  message: 'Too many API requests. Please slow down.'
});
const sensitiveRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: 'Too many sensitive requests. Please try again later.'
});

app.use(securityHeaders);
app.use(helmet({
  strictTransportSecurity: isProduction ? { maxAge: 15552000 } : false,
  contentSecurityPolicy: { directives: {
    defaultSrc: ["'self'"], scriptSrc: ["'self'", 'https://maps.googleapis.com', 'https://maps.gstatic.com'],
    styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
    connectSrc: ["'self'", 'https://api.skuaspestcontrol.com', 'https://maps.googleapis.com', 'https://places.googleapis.com', 'https://*.googleapis.com'],
    frameSrc: ["'self'", 'blob:', 'https://api.skuaspestcontrol.com', 'https://www.google.com'],
    frameAncestors: ["'self'", 'https://crm.skuaspestcontrol.com'],
    objectSrc: ["'none'"], upgradeInsecureRequests: isProduction ? [] : null
  } }
}));
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedCorsOrigins.has(origin)) return callback(null, true);
    return callback(new Error('CORS origin denied'));
  },
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With", "x-api-key", "x-website-lead-key", "x-admin-migration-token", "x-migration-token"],
  credentials: true,
  maxAge: 600
}));
app.use(security.responseGuard);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(security.inputGuard);
app.use('/api', apiRateLimit);
app.use('/api/auth/login', rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many login attempts. Try again later.' } }));
app.use('/api/public/website-lead', createRateLimiter({ windowMs: 15 * 60 * 1000, max: 15 }));
app.use(['/api/whatsapp', '/api/whatsapp-marketing', '/api/email'], createRateLimiter({ windowMs: 60 * 1000, max: 40 }));
app.use([
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/admin',
  '/api/upload',
  '/api/uploads/delete',
  '/api/settings/upload-dashboard-image',
  '/api/settings/upload-branding-image',
  '/api/employees/upload-document'
], sensitiveRateLimit);

const PORTAL_AUTH_SECRET = String(
  process.env.PORTAL_AUTH_SECRET
  || process.env.JWT_SECRET
  || process.env.SESSION_SECRET
  || ''
).trim();
const PORTAL_AUTH_COOKIE_NAME = String(process.env.PORTAL_AUTH_COOKIE_NAME || DEFAULT_COOKIE_NAME).trim() || DEFAULT_COOKIE_NAME;
const PORTAL_AUTH_TTL_MS = Math.max(60 * 1000, Number(process.env.PORTAL_AUTH_TTL_MS || 12 * 60 * 60 * 1000) || 12 * 60 * 60 * 1000);
const PORTAL_AUTH_COOKIE_DOMAIN = String(process.env.PORTAL_AUTH_COOKIE_DOMAIN || '').trim();

const portalPublicRoutePatterns = [
  /^\/api\/?$/,
  /^\/api\/health$/,
  /^\/health$/,
  /^\/favicon\.ico$/,
  /^\/api\/db-test$/,
  /^\/api\/auth\/(login|logout|me|forgot-password|reset-password)$/,
  /^\/api\/public\/.*$/,
  /^\/api\/maps\/(geocode|resolve)$/,
  /^\/api\/google\/oauth\/callback$/,
];

const isPortalPublicRoute = (req) => {
  const method = String(req?.method || 'GET').trim().toUpperCase();
  if (method === 'OPTIONS') return true;
  const url = String(req?.originalUrl || req?.url || '').split('?')[0];
  if (!url.startsWith('/api')) return true;
  return portalPublicRoutePatterns.some((pattern) => pattern.test(url));
};

const buildPortalCookieOptions = (req) => {
  return {
    cookieName: PORTAL_AUTH_COOKIE_NAME,
    maxAgeMs: PORTAL_AUTH_TTL_MS,
    domain: PORTAL_AUTH_COOKIE_DOMAIN,
    secure: isProduction,
    sameSite: 'Lax',
    path: '/'
  };
};

const attachPortalUser = (req, _res, next) => {
  req.portalUser = PORTAL_AUTH_SECRET.length >= 32 ? readPortalUserFromRequest(req, {
    secret: PORTAL_AUTH_SECRET,
    cookieName: PORTAL_AUTH_COOKIE_NAME,
    isRevoked: (payload) => sessionRevocations?.isTokenRevoked(payload)
  }) : null;
  const share = readDocumentShare(req);
  if (share) { req.documentShare = share; req.portalUser = share; }
  next();
};

const requirePortalAuth = (req, res, next) => {
  if (isPortalPublicRoute(req)) return next();
  if (req.portalUser) return next();
  return res.status(401).json({ error: 'Unauthorized' });
};

app.use(attachPortalUser);
app.use(requirePortalAuth);
app.use(security.csrfGuard(new Set([...allowedCorsOrigins].filter(origin => !['https://www.skuaspestcontrol.com', 'https://skuaspestcontrol.com'].includes(origin))), PORTAL_AUTH_COOKIE_NAME));
app.use(async (req, res, next) => {
  if (req.documentShare) return next();
  const route = req.path.toLowerCase().replace(/\/+$/, '');
  const user = req.portalUser;
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (/^\/api\/(admin|uploads-test)(\/|$)/.test(route) || route === '/uploads-test') return requireAdminDebugAccess(req, res, next);
  if (!user) return next();
  if ((/^\/api\/settings(\/|$)/.test(route) && write) || /^\/api\/google\/(integration|oauth\/start)/.test(route) || route === '/api/uploads/delete') {
    if (!security.isAdmin(user)) return res.status(403).json({ error: 'Administrator access required' });
  }
  if (/^\/api\/employees(\/|$)/.test(route) && write && !security.isHr(user)) return res.status(403).json({ error: 'HR access required' });
  if (/^\/api\/whatsapp-marketing(\/|$)/.test(route) && !['admin', 'sales', 'sales person', 'sales manager'].includes(security.role(user))) return res.status(403).json({ error: 'Forbidden' });
  if (/^\/api\/technicians\/(live|[^/]+\/route-history)$/.test(route) && !security.isAdmin(user) && !['operations', 'operations manager', 'hr', 'hr manager'].includes(security.role(user))) return res.status(403).json({ error: 'Forbidden' });
  if (route === '/api/attendance' && write && !security.isHr(user)) {
    if (!security.identities(user).includes(String(req.body?.employeeId || ''))) return res.status(403).json({ error: 'Forbidden' });
    req.body.source = 'self';
    delete req.body._id;
  }
  if (/^\/api\/attendance\/.*audit$/.test(route) || route === '/api/attendance/audit') {
    if (!security.isHr(user)) return res.status(403).json({ error: 'Forbidden' });
  }
  if (/^\/api\/hr\/(dashboard-summary|kanban|performance|reports|export|employees)(\/|$)/.test(route) && !security.isHr(user)) return res.status(403).json({ error: 'HR access required' });
  if (['employee', ''].includes(security.role(user)) && !/^\/api\/(auth|public|hr|payroll|attendance|employees)(\/|$)/.test(route)) return res.status(403).json({ error: 'Forbidden' });
  if (security.isTechnician(user)) {
    const permitted = /^\/api\/(auth|public|jobs|service-visits|employees|attendance|upload|customers|invoices|service-schedules|stock\/items|settings|payroll|hr|email\/send|technicians\/location)(\/|$)/.test(route);
    if (!permitted) return res.status(403).json({ error: 'Forbidden' });
    if (/^\/api\/(customers|invoices|service-schedules|stock)(\/|$)/.test(route) && write) return res.status(403).json({ error: 'Forbidden' });
    if (['/api/customers', '/api/invoices', '/api/service-schedules'].includes(route) && !write) {
      try { req.securityJobs = (canUseMysql() ? await loadJobsFromMysql() : readJsonFile(jobsFile, [])).filter(job => security.ownsJob(user, job)); }
      catch { return res.status(500).json({ error: 'Unable to authorize records' }); }
    }
    if (/^\/api\/(customers|invoices|service-schedules)\//.test(route)) return res.status(403).json({ error: 'Use assigned job records' });
    const match = req.path.match(/^\/api\/(jobs|service-visits)\/([^/]+)(?:\/(.*))?$/i);
    if (match) {
      try {
        const jobs = canUseMysql() ? await loadJobsFromMysql() : readJsonFile(jobsFile, []);
        const job = jobs.find(job => [job._id, job.id, job.external_id].filter(Boolean).map(String).includes(decodeURIComponent(match[2])));
        if (!job || !security.ownsJob(user, job)) return res.status(403).json({ error: 'Forbidden' });
        if (req.method === 'PUT') {
          const allowed = new Set(['status', 'punchInTime', 'punchOutTime', 'serviceStartTime', 'serviceEndTime', 'technicianRemarks', 'remarks', 'chemicalsUsed', 'customerObservation', 'infestationLevel', 'recommendation', 'beforePhotos', 'afterPhotos', 'beforePhoto', 'afterPhoto', 'customerRepresentativeName', 'customerRepresentativeMobile', 'customerSignature', 'technicianSignature', 'reviewRemarks']);
          if (Object.keys(req.body || {}).some(key => !allowed.has(key))) return res.status(403).json({ error: 'Assignment changes require operations access' });
        }
      } catch { return res.status(500).json({ error: 'Unable to authorize job' }); }
    }
    if ((route === '/api/jobs' && write) || req.method === 'DELETE') return res.status(403).json({ error: 'Forbidden' });
  }
  next();
});

app.get("/api/db-test", requireAdminDebugAccess, async (req, res) => {
  try {
    await dbQuery('SELECT 1');

    res.json({
      success: true,
      message: "DB Connected ✅",
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});
app.get("/api", (req, res) => {
  res.send("SKUAS CRM API is working ✅");
});

app.get('/api/health', (req, res) => {
  res.json({
    success: true,
    status: 'ok',
    service: 'skuas-backend'
  });
});

app.get('/health', (req, res) => {
  res.status(200).send('ok');
});

app.get('/favicon.ico', (req, res) => {
  res.status(204).end();
});

const notifyTechnicianPush = async (job = {}, event = 'job_updated') => {
  try {
    const technicianName = String(job.technicianName || '').trim();
    const employeeCode = String(job.employeeCode || job.technicianEmpCode || '').trim();
    const mobile = String(job.technicianMobile || '').trim();
    const technicianId = job.technicianId || null;

    if (!technicianName && !employeeCode && !mobile && !technicianId) return;

    const title = event === 'job_assigned'
      ? 'New Job Assigned'
      : event === 'job_completed'
        ? 'Job Completed'
        : 'Job Updated';
    const body = `${String(job.customerName || 'Customer')} • ${String(job.serviceName || 'Service')} • ${String(job.scheduledDate || '-')}`;

    await fetch(`${SKUAS_API_URL}/api/notifications/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(SKUAS_API_KEY ? { 'x-api-key': SKUAS_API_KEY } : {}),
      },
      body: JSON.stringify({
        title,
        body,
        employeeCode: employeeCode || undefined,
        technicianId: technicianId || undefined,
        mobile: mobile || undefined,
        data: {
          route: 'tasks/detail',
          jobId: job.id || job._id || undefined,
          job: {
            id: job.id || job._id || undefined,
            customer_name: job.customerName || '',
            service_type: job.serviceName || '',
            status: job.status || '',
          },
        },
      }),
    });
  } catch (error) {
    console.error('Technician push notify failed:', error.message);
  }
};

app.post('/api/admin/apply-hostinger-quotation-sql', (req, res) => {
  if (guardedStartup) return res.status(409).json({ error: 'Migration is disabled in guarded startup mode.' });
  const token = String(req.headers['x-migration-token'] || req.body?.token || '').trim();
  const expectedToken = String(process.env.ADMIN_MIGRATION_TOKEN || '').trim();

  if (!expectedToken) {
    return res.status(500).json({ error: 'ADMIN_MIGRATION_TOKEN is not configured on server.' });
  }
  if (!token || token !== expectedToken) {
    return res.status(403).json({ error: 'Invalid migration token.' });
  }

  const scriptPath = path.join(__dirname, 'scripts', 'apply-hostinger-quotation-sql.js');
  execFile(process.execPath, [scriptPath], { cwd: __dirname }, (error, stdout, stderr) => {
    if (error) {
      return res.status(500).json({
        error: 'Failed to apply Hostinger quotation SQL',
        details: String(stderr || error.message || 'Unknown error').trim()
      });
    }

    return res.json({
      success: true,
      message: 'Hostinger quotation SQL applied.',
      output: String(stdout || '').trim()
    });
  });
});

app.post('/api/admin/apply-hostinger-all-modules-sql', (req, res) => {
  if (guardedStartup) return res.status(409).json({ error: 'Migration is disabled in guarded startup mode.' });
  const token = String(req.headers['x-migration-token'] || req.body?.token || '').trim();
  const expectedToken = String(process.env.ADMIN_MIGRATION_TOKEN || '').trim();

  if (!expectedToken) {
    return res.status(500).json({ error: 'ADMIN_MIGRATION_TOKEN is not configured on server.' });
  }
  if (!token || token !== expectedToken) {
    return res.status(403).json({ error: 'Invalid migration token.' });
  }

  const scriptPath = path.join(__dirname, 'scripts', 'apply-hostinger-all-modules-sql.js');
  execFile(process.execPath, [scriptPath], { cwd: __dirname }, (error, stdout, stderr) => {
    if (error) {
      return res.status(500).json({
        error: 'Failed to apply Hostinger ALL modules SQL',
        details: String(stderr || error.message || 'Unknown error').trim()
      });
    }

    return res.json({
      success: true,
      message: 'Hostinger ALL modules SQL applied.',
      output: String(stdout || '').trim()
    });
  });
});
const readAdminMigrationToken = (req) => String(
  req.headers['x-admin-migration-token']
  || req.headers.authorization?.replace(/^Bearer\s+/i, '')
  || req.body?.token
  || req.query?.token
  || ''
).trim();

const isAdminRoleRequest = (req) => {
  const role = String(req.portalUser?.role || '').trim().toLowerCase();
  return role === 'admin';
};

const countLegacyAttendanceSources = async (conn, tableName) => {
  const legacySourceExpr = tableName === 'attendance_audit_logs'
    ? `LOWER(TRIM(COALESCE(source, ''))) IN ('', 'manual_admin', 'manual admin', 'technician_app', 'sales_app')`
    : `LOWER(TRIM(COALESCE(source, ''))) IN ('', 'manual_admin', 'manual admin')`;
  const [rows] = await conn.query(`
    SELECT
      COUNT(*) AS total_rows,
      COALESCE(SUM(CASE WHEN ${legacySourceExpr} THEN 1 ELSE 0 END), 0) AS legacy_rows,
      COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(source, ''))) = 'admin' THEN 1 ELSE 0 END), 0) AS admin_rows,
      COALESCE(SUM(CASE WHEN LOWER(TRIM(COALESCE(source, ''))) = 'self' THEN 1 ELSE 0 END), 0) AS self_rows
    FROM ${tableName}
  `);
  const row = Array.isArray(rows) ? rows[0] : {};
  return {
    totalRows: Number(row?.total_rows || 0),
    legacyRows: Number(row?.legacy_rows || 0),
    adminRows: Number(row?.admin_rows || 0),
    selfRows: Number(row?.self_rows || 0)
  };
};

app.get('/api/admin/migration-status', (req, res) => {
  res.json({
    success: true,
    status: getLastMigrationStatus()
  });
});

app.get('/api/admin/persistence-audit', async (req, res) => {
  if (!isAdminRoleRequest(req)) {
    return res.status(403).json({ success: false, error: 'Admin role required' });
  }
  if (!canUseMysql()) {
    return res.status(503).json({ success: false, error: 'MySQL is not configured' });
  }
  try {
    const audit = await withMysqlConnection(async (conn) => {
      const [snapshotRows] = await conn.query(
        'SELECT data_key, source_file, record_count, checksum, snapshot_at FROM portal_data_snapshots ORDER BY data_key'
      );
      const snapshots = new Map((Array.isArray(snapshotRows) ? snapshotRows : []).map((row) => [String(row.data_key || ''), row]));
      const jsonFiles = fs.existsSync(dataDir)
        ? fs.readdirSync(dataDir).filter((name) => name.endsWith('.json')).sort()
        : [];
      const files = jsonFiles.map((fileName) => {
        const raw = fs.readFileSync(path.join(dataDir, fileName), 'utf8').trim() || 'null';
        const checksum = crypto.createHash('sha256').update(raw).digest('hex');
        const snapshot = snapshots.get(fileName);
        return {
          file: fileName,
          mirrored: Boolean(snapshot),
          inSync: Boolean(snapshot && snapshot.checksum === checksum),
          recordCount: Number(snapshot?.record_count || 0),
          snapshotAt: snapshot?.snapshot_at || null
        };
      });
      const criticalTables = ['customers', 'employees', 'leads', 'items', 'invoices', 'jobs', 'attendance', 'complaints', 'vendors', 'vendor_bills', 'payment_received', 'renewals', 'quotations'];
      const tableCounts = {};
      for (const tableName of criticalTables) {
        const [rows] = await conn.query(`SELECT COUNT(*) AS count FROM \`${tableName}\``);
        tableCounts[tableName] = Number(rows?.[0]?.count || 0);
      }
      return { files, tableCounts };
    });
    const outOfSyncFiles = audit.files.filter((entry) => !entry.inSync).map((entry) => entry.file);
    return res.json({
      success: outOfSyncFiles.length === 0,
      mysqlConfigured: true,
      tableCounts: audit.tableCounts,
      jsonSnapshots: audit.files,
      outOfSyncFiles
    });
  } catch (error) {
    console.error('Persistence audit failed:', error.message);
    return res.status(500).json({ success: false, error: 'Unable to audit portal persistence.' });
  }
});

app.get('/api/admin/attendance-source-health', async (req, res) => {
  const expectedToken = String(process.env.ADMIN_MIGRATION_TOKEN || '').trim();
  if (!expectedToken) {
    return res.status(500).json({
      success: false,
      error: 'ADMIN_MIGRATION_TOKEN is not configured'
    });
  }
  if (readAdminMigrationToken(req) !== expectedToken) {
    return res.status(403).json({
      success: false,
      error: 'Invalid migration token'
    });
  }
  if (!canUseMysql()) {
    return res.status(500).json({
      success: false,
      error: 'MySQL is not configured'
    });
  }

  try {
    const health = await withMysqlConnection(async (conn) => {
      await ensureAttendanceTable(conn);
      await ensureAttendanceAuditTable(conn);
      const attendance = await countLegacyAttendanceSources(conn, 'attendance');
      const audit = await countLegacyAttendanceSources(conn, 'attendance_audit_logs');
      return { attendance, audit };
    });

    return res.json({
      success: true,
      health,
      summary: {
        legacyRows: health.attendance.legacyRows + health.audit.legacyRows,
        totalRows: health.attendance.totalRows + health.audit.totalRows
      }
    });
  } catch (error) {
    console.error('Attendance source health lookup failed:', error.message);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to fetch attendance source health'
    });
  }
});

app.get('/api/admin/attendance-source-health-summary', async (req, res) => {
  if (!isAdminRoleRequest(req)) {
    return res.status(403).json({
      success: false,
      error: 'Admin role required'
    });
  }
  if (!canUseMysql()) {
    return res.status(500).json({
      success: false,
      error: 'MySQL is not configured'
    });
  }

  try {
    const health = await withMysqlConnection(async (conn) => {
      await ensureAttendanceTable(conn);
      await ensureAttendanceAuditTable(conn);
      const attendance = await countLegacyAttendanceSources(conn, 'attendance');
      const audit = await countLegacyAttendanceSources(conn, 'attendance_audit_logs');
      return { attendance, audit };
    });

    return res.json({
      success: true,
      health,
      summary: {
        attendanceLegacyRows: health.attendance.legacyRows,
        auditLegacyRows: health.audit.legacyRows,
        legacyRows: health.attendance.legacyRows + health.audit.legacyRows,
        totalRows: health.attendance.totalRows + health.audit.totalRows
      }
    });
  } catch (error) {
    console.error('Attendance source summary lookup failed:', error.message);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to fetch attendance source summary'
    });
  }
});

app.post('/api/admin/run-migrations', async (req, res) => {
  if (guardedStartup) return res.status(409).json({ error: 'Migration is disabled in guarded startup mode.' });
  const expectedToken = String(process.env.ADMIN_MIGRATION_TOKEN || '').trim();
  if (!expectedToken) {
    return res.status(500).json({
      success: false,
      error: 'ADMIN_MIGRATION_TOKEN is not configured'
    });
  }
  if (readAdminMigrationToken(req) !== expectedToken) {
    return res.status(403).json({
      success: false,
      error: 'Invalid migration token'
    });
  }
  if (!canUseMysql()) {
    return res.status(500).json({
      success: false,
      error: 'MySQL is not configured',
      status: getLastMigrationStatus()
    });
  }

  const status = await runAutoMigrations(pool);
  return res.status(status.errors?.length ? 207 : 200).json({
    success: status.errors?.length === 0,
    status
  });
});
app.use('/api', quotationRouter);
app.use('/api/sales-performance', salesPerformanceRoutes);
app.use('/api/stock', stockRoutes);
const resolvePort = () => {
  const candidates = [
    process.env.PORT,
    process.env.APP_PORT,
    process.env.NODEJS_PORT,
    process.env.SERVER_PORT,
    process.env.HTTP_PORT,
    process.env.HOSTINGER_PORT
  ];
  for (const value of candidates) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return 3000;
};
const PORT = resolvePort();
const SERVER_ORIGIN = String(process.env.SERVER_ORIGIN || '').trim();
const resolveServerOrigin = (_req) => SERVER_ORIGIN || (isProduction ? 'https://crm.skuaspestcontrol.com' : `http://localhost:${PORT}`);
const MASTER_RESET_EMAIL = String(process.env.MASTER_RESET_EMAIL || 'skuaspestcontrol@gmail.com').trim().toLowerCase();
const RESET_OTP_TTL_MS = 10 * 60 * 1000;
const resetOtpStore = new Map();
const googleOauthStateStore = new Map();
const hashOtp = (otp) => crypto.createHash('sha256').update(String(otp || '')).digest('hex');
const safeTokenEqual = (left, right) => {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const ensureStartupDir = (preferredDir, fallbackDir, label) => {
  const preferred = String(preferredDir || '').trim();
  if (guardedStartup) return checkDirectory(preferred, label);
  const fallback = String(fallbackDir || '').trim();
  try {
    if (preferred) {
      fs.mkdirSync(preferred, { recursive: true });
      return preferred;
    }
  } catch (error) {
    console.error(`${label} directory unavailable: ${preferred}`, error.message);
  }

  fs.mkdirSync(fallback, { recursive: true });
  console.warn(`${label} directory fallback active: ${fallback}`);
  return fallback;
};

const preferredUploadsRootDir = String(
  process.env.UPLOADS_DIR
  || process.env.UPLOADS_ROOT_DIR
  || '/home/u610009593/uploads-skuas-crm'
).trim();
const uploadsRootDir = ensureStartupDir(
  preferredUploadsRootDir,
  path.join(__dirname, '..', 'storage', 'uploads'),
  'Uploads'
);
const uploadsDir = uploadsRootDir;
const customerImportUploadsDir = String(process.env.CUSTOMER_IMPORT_UPLOADS_DIR || '').trim()
  || path.join(__dirname, '..', 'storage', 'uploads', 'imports');
const employeeUploadsDir = path.join(uploadsDir, 'employees');
const employeePhotoUploadsDir = path.join(employeeUploadsDir, 'photos');
const employeeAadhaarUploadsDir = path.join(employeeUploadsDir, 'aadhaar');
const employeePanUploadsDir = path.join(employeeUploadsDir, 'pan');
const employeeDocumentsUploadsDir = path.join(employeeUploadsDir, 'documents');
const uploadsMirrorDir = String(process.env.UPLOADS_MIRROR_DIR || '').trim();
[
  uploadsDir,
  customerImportUploadsDir,
  employeeUploadsDir,
  employeePhotoUploadsDir,
  employeeAadhaarUploadsDir,
  employeePanUploadsDir,
  employeeDocumentsUploadsDir
].forEach((dir) => {
  if (guardedStartup) checkDirectory(dir, 'Upload storage');
  else fs.mkdirSync(dir, { recursive: true });
});
if (guardedStartup && uploadsMirrorDir) checkDirectory(uploadsMirrorDir, 'Upload mirror');
if (!guardedStartup && uploadsMirrorDir) {
  try {
    fs.mkdirSync(uploadsMirrorDir, { recursive: true });
  } catch (error) {
    console.error('Uploads mirror directory unavailable:', uploadsMirrorDir, error.message);
  }
}
const legacyDataDir = path.join(__dirname, 'data');
const trackedStorageDataDir = path.join(__dirname, '..', 'storage', 'data');
const dataDir = resolveRuntimeDataDir(__dirname);

if (guardedStartup) checkDirectory(dataDir, 'Application data');
else if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
sessionRevocations = createSessionRevocationStore({
  filePath: path.join(dataDir, 'security_session_state.json')
});

const migrateLegacyJsonDataOnce = () => {
  try {
    if (!fs.existsSync(legacyDataDir)) return;
    const legacyEntries = fs.readdirSync(legacyDataDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.json'));
    if (!legacyEntries.length) return;
    legacyEntries.forEach((entry) => {
      const source = path.join(legacyDataDir, entry.name);
      const target = path.join(dataDir, entry.name);
      if (fs.existsSync(target)) return;
      fs.copyFileSync(source, target);
    });
  } catch (error) {
    console.error('Legacy data migration skipped:', error.message);
  }
};
if (!guardedStartup) migrateLegacyJsonDataOnce();

const migrateTrackedStorageJsonDataOnce = () => {
  try {
    if (dataDir === trackedStorageDataDir || !fs.existsSync(trackedStorageDataDir)) return;
    const trackedEntries = fs.readdirSync(trackedStorageDataDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'));
    if (!trackedEntries.length) return;
    trackedEntries.forEach((entry) => {
      const source = path.join(trackedStorageDataDir, entry.name);
      const target = path.join(dataDir, entry.name);
      if (!fs.existsSync(target)) {
        fs.copyFileSync(source, target);
        return;
      }
      const sourceStat = fs.statSync(source);
      const targetStat = fs.statSync(target);
      if (sourceStat.mtimeMs > targetStat.mtimeMs) {
        fs.copyFileSync(source, target);
      }
    });
  } catch (error) {
    console.error('Tracked storage data migration skipped:', error.message);
  }
};
if (!guardedStartup) migrateTrackedStorageJsonDataOnce();

const syncUploadToMirror = (fileName = '') => {
  if (!uploadsMirrorDir) return;
  const safeName = String(fileName || '').trim();
  if (!safeName) return;
  const normalized = safeName.replace(/\\/g, '/');
  if (normalized.includes('..')) return;
  const src = path.join(uploadsDir, normalized);
  const dest = path.join(uploadsMirrorDir, normalized);
  try {
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
  } catch (error) {
    console.error('Failed to mirror uploaded file:', error.message);
  }
};

const deleteUploadFile = (uploadUrlOrPath = '') => {
  const raw = String(uploadUrlOrPath || '').trim();
  if (!raw) return;

  let relative = raw;
  try {
    const parsed = new URL(raw);
    relative = parsed.pathname || '';
  } catch (_error) {
    // Treat non-URL input as a local upload path.
  }

  if (relative.includes('/uploads/')) {
    relative = relative.slice(relative.indexOf('/uploads/') + '/uploads/'.length);
  }
  relative = relative.replace(/^\/?uploads\/?/, '').replace(/^\/+/, '').replace(/\\/g, '/');
  if (!relative || relative.includes('..')) return;

  const deleteFrom = (rootDir) => {
    if (!rootDir) return;
    const root = path.resolve(rootDir);
    const target = path.resolve(rootDir, relative);
    if (!target.startsWith(root + path.sep) && target !== root) return;
    try {
      if (fs.existsSync(target)) fs.unlinkSync(target);
    } catch (error) {
      console.error('Failed to delete uploaded file:', error.message);
    }
  };

  deleteFrom(uploadsDir);
  deleteFrom(uploadsMirrorDir);
};

const recoverUploadsFromMirror = () => {
  if (!uploadsMirrorDir) return;
  const walk = (rootDir, relativePrefix = '') => {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    entries.forEach((entry) => {
      const nextRelative = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      const src = path.join(rootDir, entry.name);
      const dest = path.join(uploadsDir, nextRelative);
      if (entry.isDirectory()) {
        walk(src, nextRelative);
        return;
      }
      if (!entry.isFile()) return;
      if (fs.existsSync(dest)) return;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    });
  };
  try {
    walk(uploadsMirrorDir);
  } catch (error) {
    console.error('Failed to recover uploads from mirror:', error.message);
  }
};
if (!guardedStartup) recoverUploadsFromMirror();

const privateDocuments = createPrivateDocuments({
  root: process.env.PRIVATE_DOCUMENT_ROOT || path.join(path.dirname(path.resolve(uploadsRootDir)), 'skuas-private-documents'),
  exposedRoots: [
    uploadsRootDir, uploadsMirrorDir, process.env.UPLOADS_ROOT,
    path.join(__dirname, 'public'), path.join(__dirname, '..', 'frontend', 'dist')
  ],
  secret: PORTAL_AUTH_SECRET
});
app.get(`${PROVIDER_ROUTE}/:purpose/:id.pdf`, privateDocuments.serveProviderPdf);

app.use(
  '/uploads',
  privateDocuments.protectStatic(uploadsRootDir),
  security.privateUploadGuard,
  express.static(uploadsRootDir, {
    dotfiles: 'deny',
    index: false,
    fallthrough: false,
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  })
);

app.get(['/uploads-test', '/api/uploads-test'], (req, res) => {
  const requestedFile = String(req.query.file || '1779215215733-skuas-pest-control-2.png').trim();
  const candidateRoots = [
    String(process.env.UPLOADS_ROOT || '/home/u610009593/uploads-skuas-crm').trim(),
    uploadsRootDir,
    '/home/u610009593/uploads-skuas-crm',
    String(process.env.UPLOADS_MIRROR_DIR || '').trim(),
    path.join(__dirname, '..', 'storage', 'uploads'),
    path.join(__dirname, 'uploads'),
    path.join(__dirname, '..', 'uploads'),
    path.join(__dirname, '..', 'public', 'uploads')
  ].filter(Boolean);
  const safeName = path.basename(decodeURIComponent(requestedFile));
  const candidates = [];
  candidateRoots.forEach((root) => {
    const normalizedRelative = requestedFile.replace(/^\/+/, '').replace(/^uploads\//, '');
    const direct = path.join(root, normalizedRelative);
    const byBaseName = path.join(root, safeName);
    candidates.push(direct);
    if (byBaseName !== direct) candidates.push(byBaseName);
  });
  const resolvedPath = candidates.find((candidate) => {
    try {
      return fs.existsSync(candidate);
    } catch (_error) {
      return false;
    }
  }) || '';

  res.json({
    requestedFile,
    uploadsRootDir,
    candidateRoots,
    resolvedPath,
    exists: Boolean(resolvedPath),
    rootExists: candidateRoots.map((root) => ({
      root,
      exists: fs.existsSync(root)
    })),
    candidates: candidates.slice(0, 20)
  });
});

const uploadsPublicBaseUrl = String(process.env.UPLOADS_PUBLIC_BASE_URL || '').trim();
const normalizeUploadRelativePath = (value) => {
  const raw = String(value || '').trim().replace(/\\/g, '/');
  if (!raw) return '';
  if (raw.includes('..')) return '';
  if (raw.startsWith('/uploads/')) return raw;
  return `/uploads/${raw.replace(/^\/+/, '')}`;
};
const resolveUploadPublicUrl = (req, relativePathOrFileName) => {
  const normalizedPath = normalizeUploadRelativePath(relativePathOrFileName);
  if (!normalizedPath) return '';
  const encodedPath = normalizedPath
    .split('/')
    .map((part, index) => (index === 0 ? '' : encodeURIComponent(part)))
    .join('/');
  if (uploadsPublicBaseUrl) {
    return `${uploadsPublicBaseUrl.replace(/\/+$/, '')}${encodedPath}`;
  }
  return `${resolveServerOrigin(req)}${encodedPath}`;
};
const resolveUploadRelativePath = (relativePathOrFileName) => normalizeUploadRelativePath(relativePathOrFileName);
const toSafeUploadBaseName = (rawName = '') => {
  const base = String(rawName || '').toLowerCase();
  return base
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '') || 'file';
};
const allowedImageExtensions = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif']);
const allowedImageMimeTypes = new Set(['image/jpeg', 'image/jpg', 'image/pjpeg', 'image/png', 'image/x-png', 'image/webp', 'image/heic', 'image/heif']);
const allowedDocumentExtensions = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif']);
const allowedDocumentMimeTypes = new Set(['application/pdf', ...allowedImageMimeTypes]);
const allowedAttachmentExtensions = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.csv', '.xls', '.xlsx']);
const allowedAttachmentMimeTypes = new Set([
  'application/pdf',
  'text/csv',
  'application/csv',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ...allowedImageMimeTypes
]);
const isAllowedUploadFile = (file, allowedExtensions, allowedMimeTypes) => {
  const ext = path.extname(String(file?.originalname || '')).toLowerCase();
  const mime = String(file?.mimetype || '').toLowerCase();
  const extensionAllowed = allowedExtensions.has(ext);
  const mimeAllowed = allowedMimeTypes.has(mime);
  return extensionAllowed && mimeAllowed;
};
const createUploadFileFilter = (allowedExtensions, allowedMimeTypes, message) => (_req, file, cb) => {
  if (isAllowedUploadFile(file, allowedExtensions, allowedMimeTypes)) return cb(null, true);
  return cb(new Error(message));
};
const isAllowedFlexibleImageUploadFile = (file) => {
  const ext = path.extname(String(file?.originalname || '')).toLowerCase();
  const mime = String(file?.mimetype || '').toLowerCase();
  const extensionAllowed = allowedImageExtensions.has(ext);
  const mimeAllowed = allowedImageMimeTypes.has(mime);
  return extensionAllowed && mimeAllowed;
};
const createFlexibleImageUploadFileFilter = (message) => (_req, file, cb) => {
  if (isAllowedFlexibleImageUploadFile(file)) return cb(null, true);
  return cb(new Error(message));
};
const toDataUrlFromUpload = (file) => {
  try {
    if (!file?.path || !fs.existsSync(file.path)) return '';
    const mime = String(file.mimetype || 'application/octet-stream').trim() || 'application/octet-stream';
    const base64 = fs.readFileSync(file.path).toString('base64');
    return `data:${mime};base64,${base64}`;
  } catch (error) {
    console.error('Failed to convert upload to data URL:', error.message);
    return '';
  }
};

const persistDataUrlToUpload = (dataUrl = '', fileStem = 'signature', req = null) => {
  const raw = String(dataUrl || '').trim();
  if (!/^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(raw)) return '';
  try {
    const match = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.*)$/i);
    if (!match) return '';
    const mime = String(match[1] || '').trim().toLowerCase();
    const base64 = String(match[2] || '').trim();
    if (!base64) return '';
    const ext = mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : '.jpg';
    const safeStem = String(fileStem || 'signature').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '') || 'signature';
    const fileName = `${safeStem}-${Date.now()}${ext}`;
    const filePath = path.join(uploadsDir, fileName);
    const content = Buffer.from(base64, 'base64');
    const type = security.imageType(content);
    if (!type || content.length > 8 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(mime)) return '';
    fs.writeFileSync(filePath, content);
    const origin = req ? resolveServerOrigin(req) : SERVER_ORIGIN;
    return origin ? `${String(origin).replace(/\/+$/, '')}/uploads/${fileName}` : `/uploads/${fileName}`;
  } catch (error) {
    console.error('Failed to persist signature data URL to upload:', error.message);
    return '';
  }
};
const backendPublicDir = path.join(__dirname, 'public');
const backendPublicIndexFile = path.join(backendPublicDir, 'index.html');
const frontendDistDir = path.join(__dirname, '..', 'frontend', 'dist');
const frontendDistIndexFile = path.join(frontendDistDir, 'index.html');
const hasBackendPublicBuild = fs.existsSync(backendPublicDir) && fs.existsSync(backendPublicIndexFile);
const hasFrontendDistBuild = fs.existsSync(frontendDistDir) && fs.existsSync(frontendDistIndexFile);
const shouldServeFrontendShell = (req) => {
  const method = String(req?.method || 'GET').trim().toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;

  const url = String(req?.originalUrl || req?.url || '').split('?')[0];
  if (!url) return false;
  if (url.startsWith('/api') || url.startsWith('/uploads')) return false;
  if (path.extname(url)) return false;

  const accept = String(req?.headers?.accept || '').toLowerCase();
  return accept.includes('text/html') || accept.includes('*/*') || accept === '';
};

let activeFrontendBuildDir = null;
let activeFrontendIndexFile = null;
// Production deployments may retain an old ignored frontend/dist directory.
// Use the tracked backend/public bundle by default; opt into dist for local work.
const serveFrontendDist = /^(1|true|yes)$/i.test(String(process.env.SERVE_FRONTEND_DIST || '').trim());
if (serveFrontendDist && hasFrontendDistBuild) {
  activeFrontendBuildDir = frontendDistDir;
  activeFrontendIndexFile = frontendDistIndexFile;
} else if (hasBackendPublicBuild) {
  activeFrontendBuildDir = backendPublicDir;
  activeFrontendIndexFile = backendPublicIndexFile;
} else if (hasFrontendDistBuild) {
  activeFrontendBuildDir = frontendDistDir;
  activeFrontendIndexFile = frontendDistIndexFile;
}

if (activeFrontendBuildDir) {
  app.use(privateDocuments.protectStatic(activeFrontendBuildDir), express.static(activeFrontendBuildDir, {
    etag: true,
    fallthrough: true,
    maxAge: '1y',
    immutable: true,
    setHeaders: (res, filePath) => {
      const isHtml = path.extname(filePath).toLowerCase() === '.html';
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (isHtml) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        return;
      }
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  }));
}

if (activeFrontendBuildDir && activeFrontendIndexFile) {
  app.use((req, res, next) => {
    if (!shouldServeFrontendShell(req)) return next();

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    return res.sendFile(activeFrontendIndexFile, (error) => {
      if (error) next(error);
    });
  });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => { cb(null, uploadsDir); },
  filename: (req, file, cb) => {
    const timestamp = crypto.randomUUID();
    const ext = path.extname(String(file.originalname || '')).toLowerCase();
    const baseName = path.basename(String(file.originalname || ''), ext);
    const safeBase = toSafeUploadBaseName(baseName);
    cb(null, `${timestamp}-${safeBase}${ext}`);
  }
});
const customerImportStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    fs.mkdirSync(customerImportUploadsDir, { recursive: true });
    cb(null, customerImportUploadsDir);
  },
  filename: (req, file, cb) => {
    const timestamp = crypto.randomUUID();
    const ext = path.extname(String(file.originalname || '')).toLowerCase();
    const baseName = path.basename(String(file.originalname || ''), ext);
    const safeBase = toSafeUploadBaseName(baseName);
    cb(null, `${timestamp}-${safeBase}${ext}`);
  }
});
const employeePhotoStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, employeePhotoUploadsDir);
  },
  filename: (req, file, cb) => {
    const empCode = toSafeUploadBaseName(String(req.body?.empCode || req.body?.emp_code || 'emp').trim());
    const originalBase = toSafeUploadBaseName(path.basename(String(file.originalname || ''), path.extname(String(file.originalname || ''))));
    const timestamp = crypto.randomUUID();
    const ext = path.extname(String(file.originalname || '')).toLowerCase();
    cb(null, `emp-${empCode}-${timestamp}-${originalBase}${ext}`);
  }
});
const resolveEmployeeDocumentType = (rawType = '') => {
  const type = String(rawType || '').trim().toLowerCase();
  if (type === 'aadhaar' || type === 'aadhar') return 'aadhaar';
  if (type === 'pan') return 'pan';
  if (type === 'documents' || type === 'document' || type === 'other') return 'documents';
  return 'documents';
};
const employeeDocumentStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const docType = resolveEmployeeDocumentType(req.body?.documentType || req.body?.docType);
    const destinationByType = {
      aadhaar: employeeAadhaarUploadsDir,
      pan: employeePanUploadsDir,
      documents: employeeDocumentsUploadsDir
    };
    const destination = destinationByType[docType] || employeeDocumentsUploadsDir;
    cb(null, destination);
  },
  filename: (req, file, cb) => {
    const docType = resolveEmployeeDocumentType(req.body?.documentType || req.body?.docType);
    const empCode = toSafeUploadBaseName(String(req.body?.empCode || req.body?.emp_code || 'emp').trim());
    const timestamp = crypto.randomUUID();
    const ext = path.extname(String(file.originalname || '')).toLowerCase();
    const originalBase = toSafeUploadBaseName(path.basename(String(file.originalname || ''), ext));
    cb(null, `${docType}-${empCode}-${timestamp}-${originalBase}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: createFlexibleImageUploadFileFilter(
    'Only image files (jpg, jpeg, png, webp) are allowed'
  )
});
const customerImportUpload = multer({
  storage: customerImportStorage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(String(file.originalname || '')).toLowerCase();
    const allowedExtensions = new Set(['.xlsx', '.xls', '.csv']);
    const allowedMimes = new Set([
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-excel',
      'text/csv',
      'application/csv',
      'text/plain',
      'application/octet-stream'
    ]);
    if (allowedExtensions.has(ext) && allowedMimes.has(String(file.mimetype || '').toLowerCase())) {
      cb(null, true);
      return;
    }
    cb(new Error('Only xlsx, xls, and csv customer import files are allowed'));
  }
});
const employeePhotoUpload = multer({
  storage: employeePhotoStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: createFlexibleImageUploadFileFilter(
    'Only image files (jpg, jpeg, png, webp) are allowed'
  )
});
const employeeDocumentUpload = multer({
  storage: employeeDocumentStorage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: createUploadFileFilter(
    allowedDocumentExtensions,
    allowedDocumentMimeTypes,
    'Only PDF or image documents are allowed'
  )
});
const jobCompletionUpload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: createFlexibleImageUploadFileFilter(
    'Only image files (jpg, jpeg, png, webp) are allowed'
  )
}).fields([
  { name: 'beforePhotoFile', maxCount: 1 },
  { name: 'afterPhotoFile', maxCount: 1 },
  { name: 'customerSignatureFile', maxCount: 1 },
  { name: 'technicianSignatureFile', maxCount: 1 }
]);

const settingsFile = path.join(dataDir, 'settings.json');
const leadsFile = path.join(dataDir, 'leads.json');
const employeesFile = path.join(dataDir, 'employees.json');
const jobsFile = path.join(dataDir, 'jobs.json');
const itemsFile = path.join(dataDir, 'items.json');
const customersFile = path.join(dataDir, 'customers.json');
const vendorsFile = path.join(dataDir, 'vendors.json');
const invoicesFile = path.join(dataDir, 'invoices.json');
const vendorBillsFile = path.join(dataDir, 'vendor_bills.json');
const paymentsFile = path.join(dataDir, 'payments.json');
const emailTemplatesFile = path.join(dataDir, 'email_templates.json');
const attendanceFile = path.join(dataDir, 'attendance.json');
const renewalsFile = path.join(dataDir, 'renewals.json');
const complaintsFile = path.join(dataDir, 'complaints.json');
const salaryStructuresFile = path.join(dataDir, 'salary_structures.json');
const payrollHolidaysFile = path.join(dataDir, 'payroll_holidays.json');
const payrollAdvancesFile = path.join(dataDir, 'advance_salaries.json');
const payrollRunsFile = path.join(dataDir, 'payroll_runs.json');
const payrollItemsFile = path.join(dataDir, 'payroll_items.json');
const salaryPaymentsFile = path.join(dataDir, 'salary_payments.json');
const payrollAuditFile = path.join(dataDir, 'payroll_audit.json');
const hrLeavesFile = path.join(dataDir, 'hr_leaves.json');
const hrNotificationsFile = path.join(dataDir, 'hr_notifications.json');
const hrWorkflowFile = path.join(dataDir, 'hr_workflow.json');
const hrPerformanceFile = path.join(dataDir, 'hr_performance.json');
const customerAddressesFile = path.join(dataDir, 'customer_addresses.json');
const customerContactsFile = path.join(dataDir, 'customer_contacts.json');
const customerImportBatchesFile = path.join(dataDir, 'customer_import_batches.json');
const customerImportRowsFile = path.join(dataDir, 'customer_import_rows.json');
const customerDuplicateMatchesFile = path.join(dataDir, 'customer_duplicate_matches.json');
const customerMergeHistoryFile = path.join(dataDir, 'customer_merge_history.json');
const customerDedupAuditFile = path.join(dataDir, 'customer_dedup_audit.json');

let guardedEmployees = null;
const readJsonFile = (filePath, fallback) => {
  if (filePath === employeesFile && guardedEmployees !== null) return structuredClone(guardedEmployees);
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const data = fs.readFileSync(filePath, 'utf8').trim();
    return data ? JSON.parse(data) : fallback;
  } catch (error) {
    console.error(`Failed to read ${path.basename(filePath)}:`, error.message);
    return fallback;
  }
};

const parseMysqlEmployeeRow = (row = {}) => {
  let payload = {};
  const rawPayload = row?.payload;
  if (rawPayload && typeof rawPayload === 'object') payload = rawPayload;
  if (typeof rawPayload === 'string') {
    try { payload = JSON.parse(rawPayload); } catch { payload = {}; }
  }
  const storedPortalPassword = firstNonEmptyText(row?.password, row?.portal_password, payload?.portalPassword, payload?.password, payload?.loginPassword, payload?.empPassword);
  const toBooleanDbValue = (value) => ['1', 'true', 'yes', 'enabled', 'active', 'on'].includes(String(value ?? '').trim().toLowerCase());
  const firstName = String(payload.firstName ?? row?.first_name ?? '').trim();
  const lastName = String(payload.lastName ?? row?.last_name ?? '').trim();
  const rawStatus = row?.status ?? payload?.status ?? '';
  const portalAccess = typeof payload?.portalAccess === 'boolean'
    ? payload.portalAccess
    : (typeof payload?.webPortalAccessEnabled === 'boolean'
      ? payload.webPortalAccessEnabled
      : toBooleanDbValue(rawStatus));
  const salary = Number(row?.salary ?? payload.salary ?? payload.salaryPerMonth ?? 0) || 0;
  const profilePhoto = String(row?.profile_photo ?? payload.profile_photo ?? payload.employeePhotoUrl ?? '').trim();
  return {
    ...payload,
    _id: String(row?.external_id ?? payload._id ?? row?.id ?? '').trim(),
    id: row?.id ?? null,
    empCode: String(row?.emp_code ?? payload.empCode ?? '').trim(),
    firstName: String(row?.first_name ?? firstName).trim(),
    lastName: String(row?.last_name ?? lastName).trim(),
    mobile: String(row?.mobile ?? payload.mobile ?? '').trim(),
    email: String(row?.email ?? payload.email ?? payload.emailId ?? '').trim(),
    role: String(row?.role ?? payload.role ?? '').trim(),
    roleName: String(row?.role_name ?? payload.roleName ?? '').trim(),
    salary,
    salaryPerMonth: salary,
    dateOfJoining: normalizeDateOnly(row?.joining_date ?? payload.dateOfJoining ?? ''),
    employmentStatus: normalizeEmploymentStatus(payload.employmentStatus ?? row?.employment_status ?? (payload.resignationDate || payload.resignation_date ? 'Resigned' : 'Active'), 'Active'),
    resignationDate: normalizeDateOnly(payload.resignationDate ?? row?.resignation_date ?? ''),
    city: String(row?.city ?? payload.city ?? '').trim(),
    pincode: String(row?.pincode ?? payload.pincode ?? '').trim(),
    employeePhotoUrl: profilePhoto,
    profile_photo: profilePhoto,
    present_address: String(row?.present_address ?? payload.present_address ?? '').trim(),
    appAccessEnabled: toBooleanDbValue(payload.appAccessEnabled ?? row?.app_access_enabled ?? false),
    webPortalAccessEnabled: toBooleanDbValue(row?.web_portal_access_enabled ?? payload.webPortalAccessEnabled ?? payload.portalAccess ?? false),
    portalAccess,
    has_portal_password: Boolean(storedPortalPassword),
    hasPortalPassword: Boolean(storedPortalPassword)
  };
};

const toBooleanFlag = (value) => ['1', 'true', 'yes', 'y', 'enabled', 'active', 'on'].includes(String(value ?? '').trim().toLowerCase());

function firstNonEmptyText(...values) {
  for (const value of values) {
    const text = String(value ?? '').trim();
    if (text) return text;
  }
  return '';
}

const hasPortalAccessEnabled = (employee = {}) => {
  const role = String(employee.role || employee.roleName || employee.role_name || '').trim().toLowerCase();
  return (
    role.includes('technician')
    || role.includes('sales')
    || toBooleanFlag(employee.appAccessEnabled ?? employee.app_access_enabled)
    || toBooleanFlag(employee.webPortalAccessEnabled ?? employee.web_portal_access_enabled ?? employee.portalAccess)
  );
};

const sanitizeEmployeeForClient = (employee = {}) => {
  if (!employee || typeof employee !== 'object') return employee;
  const sanitized = { ...employee };
  const storedPortalPassword = String(
    employee.portalPassword
    ?? employee.password
    ?? employee.portal_password
    ?? employee.loginPassword
    ?? employee.empPassword
    ?? ''
  ).trim();
  delete sanitized.password;
  delete sanitized.portal_password;
  delete sanitized.portalPassword;
  delete sanitized.loginPassword;
  delete sanitized.empPassword;
  delete sanitized._storedPortalPassword;
  if (sanitized.payload) {
    let payload = {};
    if (typeof sanitized.payload === 'object') {
      payload = { ...sanitized.payload };
    } else if (typeof sanitized.payload === 'string') {
      try { payload = JSON.parse(sanitized.payload); } catch { payload = {}; }
    }
    delete payload.password;
    delete payload.portal_password;
    delete payload.portalPassword;
    delete payload.loginPassword;
    delete payload.empPassword;
    sanitized.payload = payload;
  }
  sanitized.has_portal_password = Boolean(employee.has_portal_password || employee.hasPortalPassword || storedPortalPassword);
  sanitized.hasPortalPassword = sanitized.has_portal_password;
  return sanitized;
};

const writeJsonFile = (filePath, value) => {
  if (filePath === employeesFile && guardedEmployees !== null) guardedEmployees = structuredClone(value);
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
  schedulePortalJsonSnapshotSync();
};

const syncEmployeeJsonMirror = (employeeId, nextEmployee = null) => {
  const rows = readJsonFile(employeesFile, []);
  const nextRows = Array.isArray(rows) ? [...rows] : [];
  const id = String(employeeId || '').trim();
  if (!id) return;
  const index = nextRows.findIndex((entry) => String(entry?._id || '').trim() === id);
  if (nextEmployee) {
    if (index >= 0) {
      nextRows[index] = { ...nextRows[index], ...nextEmployee };
    } else {
      nextRows.push(nextEmployee);
    }
  } else if (index >= 0) {
    nextRows.splice(index, 1);
  }
  writeJsonFile(employeesFile, nextRows);
};

const readEmployeesForMirror = async (conn) => {
  await ensureEmployeeAuthColumns(conn);
  const [rows] = await conn.query(
    `SELECT id, external_id, emp_code, first_name, last_name, role, role_name, mobile, password, email, portal_password, city, pincode, profile_photo, present_address, salary, joining_date, employment_status, resignation_date, status, app_access_enabled, web_portal_access_enabled, payload
     FROM employees
     ORDER BY id DESC`
  );
  return (Array.isArray(rows) ? rows : []).map(parseMysqlEmployeeRow);
};

const syncEmployeesJsonFromMysql = async () => {
  if (!canUseMysql()) return;
  try {
    const employees = await withMysqlConnection(readEmployeesForMirror);
    writeJsonFile(employeesFile, employees);
  } catch (error) {
    console.error('Employee mirror sync failed:', error.message);
  }
};

let dashboardSummaryCache = null;
let dashboardSummaryCachedAt = 0;
const DASHBOARD_SUMMARY_TTL_MS = 60 * 1000;
const invalidateDashboardSummaryCache = () => {
  dashboardSummaryCache = null;
  dashboardSummaryCachedAt = 0;
};

const canUseMysql = () => {
  return Boolean(
    String(process.env.MYSQL_HOST || process.env.DB_HOST || '').trim()
    && String(process.env.MYSQL_USER || process.env.DB_USER || '').trim()
    && String(process.env.MYSQL_DATABASE || process.env.DB_NAME || '').trim()
  );
};

let portalJsonSnapshotDebounceTimer = null;
let portalJsonSnapshotSyncPromise = null;
const reconcilePortalJsonSnapshots = async () => {
  if (!canUseMysql()) return null;
  if (portalJsonSnapshotSyncPromise) return portalJsonSnapshotSyncPromise;
  portalJsonSnapshotSyncPromise = syncPortalJsonSnapshotsToMysql(pool);
  try {
    const result = await portalJsonSnapshotSyncPromise;
    if (result.errors.length) {
      console.error('PORTAL JSON SNAPSHOT PARTIAL FAILURE:', JSON.stringify(result.errors));
    }
    return result;
  } finally {
    portalJsonSnapshotSyncPromise = null;
  }
};
const schedulePortalJsonSnapshotSync = (delayMs = 250) => {
  if (guardedStartup) return;
  if (!canUseMysql()) return;
  if (portalJsonSnapshotDebounceTimer) clearTimeout(portalJsonSnapshotDebounceTimer);
  portalJsonSnapshotDebounceTimer = setTimeout(() => {
    portalJsonSnapshotDebounceTimer = null;
    reconcilePortalJsonSnapshots().catch((error) => {
      console.error('PORTAL JSON SNAPSHOT FAILED:', error.message);
    });
  }, Math.max(0, Number(delayMs) || 0));
  if (typeof portalJsonSnapshotDebounceTimer.unref === 'function') portalJsonSnapshotDebounceTimer.unref();
};

const isCustomersJsonFallbackEnabled = () => {
  const value = String(process.env.CUSTOMERS_JSON_FALLBACK || process.env.ENABLE_CUSTOMERS_JSON_FALLBACK || '').trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
};

const withMysqlConnection = async (handler) => {
  if (!canUseMysql()) return null;
  const connection = await getConnection();
  try {
    return await handler(connection);
  } catch (error) {
    if (process.env.NODE_ENV !== 'production') {
      console.error('[MySQL] Query failed:', error.message);
    }
    throw error;
  } finally {
    connection.release();
  }
};

const invoiceColumnKeys = ['date', 'invoiceNumber', 'customerName', 'dueDate', 'amount', 'balanceDue', 'status'];
const defaultInvoiceFieldSettings = {
  showSubject: true,
  showServicePeriod: true,
  showPaymentSummary: true,
  showCustomerNotes: true,
  showTermsAndConditions: true,
  showCompanyGst: true,
  showCompanyWebsite: true
};
const allowedInvoiceTemplates = new Set(['classic', 'clean', 'executive']);
const allowedOnOff = new Set(['On', 'Off']);
const allowedYesNo = new Set(['Yes', 'No']);
const allowedSmtpEncryptions = new Set(['TLS', 'SSL', 'NONE']);
const defaultSettings = {
  gstCompanyName: '',
  gstPanNumber: '',
  gstLicenseNumber: '',
  gstBillingAddress: '',
  gstCity: '',
  gstState: '',
  gstPincode: '',
  gstPhone: '',
  gstAlternatePhone: '',
  gstEmail: '',
  gstCompanyLogoUrl: '',
  gstDigitalSignatureUrl: '',
  gstCompanyStampUrl: '',
  companyName: '',
  companyAddress: '',
  companyCity: '',
  companyState: '',
  companyPincode: '',
  companyGstNumber: '',
  companyEmail: '',
  companyMobile: '',
  companyWebsite: '',
  aboutTagline: '',
  companyServices: '',
  nonGstCompanyName: '',
  nonGstBillingAddress: '',
  nonGstCity: '',
  nonGstAddress: '',
  nonGstState: '',
  nonGstPincode: '',
  nonGstPhone: '',
  nonGstAlternatePhone: '',
  nonGstEmail: '',
  nonGstCompanyLogoUrl: '',
  nonGstDigitalSignatureUrl: '',
  gstBankName: '',
  gstBankAccountName: '',
  gstBankAccountNumber: '',
  gstBankIfsc: '',
  gstBankBranch: '',
  gstBankUpiId: '',
  gstBankOpeningBalance: 0,
  gstBankCurrentBalance: 0,
  gstBankQrUrl: '',
  gstBankPrimary: true,
  nonGstBankName: '',
  nonGstBankAccountName: '',
  nonGstBankAccountNumber: '',
  nonGstBankIfsc: '',
  nonGstBankBranch: '',
  nonGstBankUpiId: '',
  nonGstBankOpeningBalance: 0,
  nonGstBankCurrentBalance: 0,
  nonGstBankQrUrl: '',
  nonGstBankPrimary: false,
  employeeCodePrefix: 'EMP-',
  employeeCodeNextNumber: 1001,
  employeeCodePadding: 4,
  jobPrefix: 'JOB-',
  jobNextNumber: 1,
  jobNumberPadding: 6,
  adminUsername: 'admin',
  adminPassword: '',
  termsAndConditionsDefault: '',
  gstTermsAndConditions: '',
  nonGstTermsAndConditions: '',
  renewalLetterTermsAndConditions: '',
  customerNotesDefault: '',
  settingsAccessPin: '',
  smtpSenderName: '',
  smtpHost: '',
  smtpPort: 587,
  smtpEncryption: 'TLS',
  smtpActive: 'Yes',
  smtpSecure: false,
  smtpUser: '',
  smtpPass: '',
  smtpFromEmail: '',
  smtpTestTargetEmail: '',
  whatsappApiVersion: 'v23.0',
  whatsappPhoneNumber: '',
  whatsappInstanceId: '',
  whatsappPhoneNumberId: '',
  whatsappAccessToken: '',
  whatsappContractExpiryToOwner: 'On',
  whatsappContractExpiryToCustomer: 'Off',
  whatsappLeadFollowupToOwner: 'On',
  whatsappLeadFollowupToCustomer: 'Off',
  whatsappLoginAlertToOwner: 'On',
  whatsappLoginAlertToCustomer: 'Off',
  whatsappBusinessDigestToOwner: 'Off',
  whatsappBusinessDigestToCustomer: 'Off',
  dashboardImageUrl: '',
  brandingAppearance: 'light',
  brandingAccentColor: '#9F174D',
  invoiceNumberMode: 'auto',
  gstInvoicePrefix: `SPC/${new Date().getFullYear()}/`,
  gstInvoiceNextNumber: 66,
  gstInvoiceNumberWidth: 0,
  nonGstInvoicePrefix: `SPC/N-${String(new Date().getFullYear()).slice(-2)}/`,
  nonGstInvoiceNextNumber: 1,
  nonGstInvoiceNumberWidth: 0,
  invoicePrefix: `SPC/${new Date().getFullYear()}/`,
  invoiceNextNumber: 66,
  invoiceNumberPadding: 4,
  renewalPrefix: 'SPC/REN/',
  renewalNextNumber: 1,
  renewalPadding: 3,
  renewalNumberPadding: 3,
  invoiceTemplate: 'classic',
  invoiceVisibleColumns: [...invoiceColumnKeys],
  invoiceFieldSettings: { ...defaultInvoiceFieldSettings },
  profitCostDefaultWorkingDaysPerMonth: 26,
  profitCostDefaultWorkingHoursPerDay: 8,
  profitCostDefaultManpowerCostPerVisit: 0,
  profitCostDefaultConveyanceCostPerVisit: 0,
  profitCostLowMarginWarningPercent: 20,
  profitCostExcludeGstFromRevenue: true
};

const normalizeSettingsText = (value) => String(value ?? '').trim();
const normalizeLegacyInvoicePrefix = (value, fallback = '') => {
  const raw = String(value || '').trim();
  if (!raw) return String(fallback || '').trim();
  const legacyMatch = raw.match(/^(.*[\/\-_ ])(\d+)$/);
  return legacyMatch ? legacyMatch[1] : raw;
};
const currentInvoiceYear = new Date().getFullYear();
const currentInvoiceYearShort = String(currentInvoiceYear).slice(-2);
const defaultGstInvoicePrefix = `SPC/${currentInvoiceYear}/`;
const defaultNonGstInvoicePrefix = `SPC/N-${currentInvoiceYearShort}/`;
const normalizeConfiguredInvoicePrefix = (value, fallback = '', invoiceType = 'GST') => {
  const raw = normalizeLegacyInvoicePrefix(value, fallback);
  if (!raw) return String(fallback || '').trim();
  if (String(invoiceType || '').trim().toUpperCase() === 'NON GST') {
    if (/^SPC\/N-\d{2}\/$/.test(raw) || raw === 'SPC-NG-' || raw === 'SPC/N-' || raw === 'SPC-') {
      return defaultNonGstInvoicePrefix;
    }
    return raw;
  }
  if (/^SPC\/\d{4}\/$/.test(raw) || raw === 'SPC-NG-' || raw === 'SPC/' || raw === 'SPC-' || raw === 'SPC') {
    return defaultGstInvoicePrefix;
  }
  return raw;
};
const normalizeDateOnly = (value) => {
  const raw = String(value || '').trim();
  if (!raw || raw === '0000-00-00') return '';
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  const dmyMatch = raw.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
  if (dmyMatch) return `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return '';
  const year = parsed.getFullYear();
  const month = String(parsed.getMonth() + 1).padStart(2, '0');
  const day = String(parsed.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};
const normalizeEmploymentStatus = (value, fallback = 'Active') => {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return fallback;
  if (['active', 'working', 'currently working'].includes(raw)) return 'Active';
  if (['resigned', 'left', 'quit'].includes(raw)) return 'Resigned';
  if (['inactive', 'not active', 'disabled'].includes(raw)) return 'Inactive';
  return String(value || fallback).trim();
};
const formatCompanyPhoneLine = (phone = '', alternatePhone = '') => {
  const primary = String(phone ?? '').trim();
  const alternate = String(alternatePhone ?? '').trim();
  if (primary && alternate) return `${primary} | ${alternate}`;
  return primary || alternate || '';
};
const normalizeSettingsNumber = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};
const normalizeBoolean = (value, fallback = false) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const raw = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'y', 'on'].includes(raw)) return true;
    if (['false', '0', 'no', 'n', 'off'].includes(raw)) return false;
  }
  if (typeof value === 'number') return value === 1;
  return fallback;
};
const normalizeOnOff = (value, fallback = 'Off') => {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'on') return 'On';
  if (raw === 'off') return 'Off';
  return allowedOnOff.has(fallback) ? fallback : 'Off';
};
const normalizeYesNo = (value, fallback = 'Yes') => {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'yes') return 'Yes';
  if (raw === 'no') return 'No';
  return allowedYesNo.has(fallback) ? fallback : 'Yes';
};
const normalizeSmtpEncryption = (value, fallback = 'TLS') => {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (allowedSmtpEncryptions.has(normalized)) return normalized;
  const safeFallback = String(fallback ?? '').trim().toUpperCase();
  return allowedSmtpEncryptions.has(safeFallback) ? safeFallback : 'TLS';
};

const normalizeInvoiceVisibleColumns = (value) => {
  const source = Array.isArray(value) ? value : defaultSettings.invoiceVisibleColumns;
  const seen = new Set();
  const next = [];
  source.forEach((entry) => {
    const key = String(entry || '').trim();
    if (!invoiceColumnKeys.includes(key)) return;
    if (seen.has(key)) return;
    seen.add(key);
    next.push(key);
  });
  return next.length > 0 ? next : [...defaultSettings.invoiceVisibleColumns];
};

const normalizeInvoiceFieldSettings = (value) => {
  const source = value && typeof value === 'object' ? value : {};
  const next = { ...defaultInvoiceFieldSettings };
  Object.keys(defaultInvoiceFieldSettings).forEach((key) => {
    if (source[key] === undefined) return;
    next[key] = Boolean(source[key]);
  });
  return next;
};

const normalizeUploadBackedAssetPath = (value, fallback = '') => {
  const raw = String(value ?? '').trim();
  const fallbackValue = String(fallback ?? '').trim();
  if (!raw) return fallbackValue;
  if (/^data:image\//i.test(raw)) return fallbackValue;
  if (/^\/uploads\//i.test(raw)) return raw;

  const extractUploadsPath = (input) => {
    const normalized = String(input || '').replace(/\\/g, '/');
    const marker = '/uploads/';
    const index = normalized.toLowerCase().indexOf(marker);
    if (index === -1) return '';
    const filePart = normalized.slice(index + marker.length).split('?')[0].split('#')[0].trim();
    if (!filePart) return '';
    return `/uploads/${filePart}`;
  };

  const fromText = extractUploadsPath(raw);
  if (fromText) return fromText;

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const fromUrl = extractUploadsPath(parsed.pathname || '');
      if (fromUrl) return fromUrl;
      if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') return fallbackValue;
    } catch (_error) {
      // ignore parse error
    }
  }

  if (!raw.includes('/') && !raw.includes('\\') && /\.[a-z0-9]{2,8}$/i.test(raw)) {
    return `/uploads/${raw}`;
  }
  return raw;
};

const sanitizeSettings = (raw = {}) => {
  const source = raw && typeof raw === 'object' ? raw : {};
  const {
    googleReviewLink: _googleReviewLink,
    showGoogleReviewLink: _showGoogleReviewLink,
    ...sourceWithoutRemovedFields
  } = source;
  const invoiceTemplate = String(source.invoiceTemplate || '').trim();
  const smtpEncryption = normalizeSmtpEncryption(
    source.smtpEncryption,
    normalizeBoolean(source.smtpSecure, defaultSettings.smtpSecure) ? 'SSL' : defaultSettings.smtpEncryption
  );
  const smtpSecure = smtpEncryption === 'SSL';
  const gstTermsAndConditions = normalizeSettingsText(
    source.gstTermsAndConditions ?? source.termsAndConditionsDefault ?? defaultSettings.gstTermsAndConditions
  );
  const whatsappInstanceId = normalizeSettingsText(
    source.whatsappInstanceId ?? source.whatsappPhoneNumberId ?? defaultSettings.whatsappInstanceId
  );
  const whatsappPhoneNumberId = normalizeSettingsText(
    source.whatsappPhoneNumberId ?? whatsappInstanceId ?? defaultSettings.whatsappPhoneNumberId
  );
  return {
    ...defaultSettings,
    ...sourceWithoutRemovedFields,
    gstCompanyName: normalizeSettingsText(source.gstCompanyName ?? source.companyName ?? defaultSettings.gstCompanyName),
    gstPanNumber: normalizeSettingsText(source.gstPanNumber ?? defaultSettings.gstPanNumber).toUpperCase(),
    gstLicenseNumber: normalizeSettingsText(source.gstLicenseNumber ?? defaultSettings.gstLicenseNumber),
    gstBillingAddress: normalizeSettingsText(source.gstBillingAddress ?? source.companyAddress ?? defaultSettings.gstBillingAddress),
    gstCity: normalizeSettingsText(source.gstCity ?? source.companyCity ?? defaultSettings.gstCity),
    gstState: normalizeSettingsText(source.gstState ?? source.companyState ?? defaultSettings.gstState),
    gstPincode: normalizeSettingsText(source.gstPincode ?? source.companyPincode ?? defaultSettings.gstPincode),
    gstPhone: normalizeOptionalIndianMobileNumber(source.gstPhone ?? source.companyMobile ?? defaultSettings.gstPhone),
    gstAlternatePhone: normalizeOptionalIndianMobileNumber(source.gstAlternatePhone ?? defaultSettings.gstAlternatePhone),
    gstEmail: normalizeSettingsText(source.gstEmail ?? source.companyEmail ?? defaultSettings.gstEmail),
    gstCompanyLogoUrl: normalizeSettingsText(source.gstCompanyLogoUrl ?? defaultSettings.gstCompanyLogoUrl),
    logo_url: normalizeSettingsText(source.logo_url ?? defaultSettings.logo_url ?? ''),
    logoUrl: normalizeSettingsText(source.logoUrl ?? defaultSettings.logoUrl ?? ''),
    gstDigitalSignatureUrl: normalizeSettingsText(source.gstDigitalSignatureUrl ?? defaultSettings.gstDigitalSignatureUrl),
    gstCompanyStampUrl: normalizeSettingsText(source.gstCompanyStampUrl ?? defaultSettings.gstCompanyStampUrl),
    companyName: normalizeSettingsText(source.companyName ?? source.gstCompanyName ?? defaultSettings.companyName),
    companyAddress: normalizeSettingsText(source.companyAddress ?? source.gstBillingAddress ?? defaultSettings.companyAddress),
    companyCity: normalizeSettingsText(source.companyCity ?? source.gstCity ?? defaultSettings.companyCity),
    companyState: normalizeSettingsText(source.companyState ?? source.gstState ?? defaultSettings.companyState),
    companyPincode: normalizeSettingsText(source.companyPincode ?? source.gstPincode ?? defaultSettings.companyPincode),
    companyGstNumber: normalizeSettingsText(source.companyGstNumber ?? defaultSettings.companyGstNumber).toUpperCase(),
    companyEmail: normalizeSettingsText(source.companyEmail ?? source.gstEmail ?? defaultSettings.companyEmail),
    companyMobile: normalizeOptionalIndianMobileNumber(source.companyMobile ?? source.gstPhone ?? defaultSettings.companyMobile),
    companyWebsite: normalizeSettingsText(source.companyWebsite ?? defaultSettings.companyWebsite),
    aboutTagline: normalizeSettingsText(source.aboutTagline ?? defaultSettings.aboutTagline),
    companyServices: normalizeSettingsText(source.companyServices ?? defaultSettings.companyServices),
    nonGstCompanyName: normalizeSettingsText(source.nonGstCompanyName ?? defaultSettings.nonGstCompanyName),
    nonGstBillingAddress: normalizeSettingsText(source.nonGstBillingAddress ?? source.nonGstAddress ?? defaultSettings.nonGstBillingAddress),
    nonGstCity: normalizeSettingsText(source.nonGstCity ?? defaultSettings.nonGstCity),
    nonGstAddress: normalizeSettingsText(source.nonGstAddress ?? source.nonGstBillingAddress ?? defaultSettings.nonGstAddress),
    nonGstState: normalizeSettingsText(source.nonGstState ?? defaultSettings.nonGstState),
    nonGstPincode: normalizeSettingsText(source.nonGstPincode ?? defaultSettings.nonGstPincode),
    nonGstPhone: normalizeOptionalIndianMobileNumber(source.nonGstPhone ?? defaultSettings.nonGstPhone),
    nonGstAlternatePhone: normalizeOptionalIndianMobileNumber(source.nonGstAlternatePhone ?? defaultSettings.nonGstAlternatePhone),
    nonGstEmail: normalizeSettingsText(source.nonGstEmail ?? defaultSettings.nonGstEmail),
    nonGstCompanyLogoUrl: normalizeSettingsText(source.nonGstCompanyLogoUrl ?? defaultSettings.nonGstCompanyLogoUrl),
    nonGstDigitalSignatureUrl: normalizeSettingsText(source.nonGstDigitalSignatureUrl ?? defaultSettings.nonGstDigitalSignatureUrl),
    gstBankName: normalizeSettingsText(source.gstBankName ?? defaultSettings.gstBankName),
    gstBankAccountName: normalizeSettingsText(source.gstBankAccountName ?? defaultSettings.gstBankAccountName),
    gstBankAccountNumber: normalizeSettingsText(source.gstBankAccountNumber ?? defaultSettings.gstBankAccountNumber),
    gstBankIfsc: normalizeSettingsText(source.gstBankIfsc ?? defaultSettings.gstBankIfsc).toUpperCase(),
    gstBankBranch: normalizeSettingsText(source.gstBankBranch ?? defaultSettings.gstBankBranch),
    gstBankUpiId: normalizeSettingsText(source.gstBankUpiId ?? defaultSettings.gstBankUpiId),
    gstBankOpeningBalance: Number(normalizeSettingsNumber(source.gstBankOpeningBalance ?? defaultSettings.gstBankOpeningBalance, defaultSettings.gstBankOpeningBalance).toFixed(2)),
    gstBankCurrentBalance: Number(normalizeSettingsNumber(source.gstBankCurrentBalance ?? defaultSettings.gstBankCurrentBalance, defaultSettings.gstBankCurrentBalance).toFixed(2)),
    gstBankQrUrl: normalizeSettingsText(source.gstBankQrUrl ?? defaultSettings.gstBankQrUrl),
    gstBankPrimary: normalizeBoolean(source.gstBankPrimary, defaultSettings.gstBankPrimary),
    nonGstBankName: normalizeSettingsText(source.nonGstBankName ?? defaultSettings.nonGstBankName),
    nonGstBankAccountName: normalizeSettingsText(source.nonGstBankAccountName ?? defaultSettings.nonGstBankAccountName),
    nonGstBankAccountNumber: normalizeSettingsText(source.nonGstBankAccountNumber ?? defaultSettings.nonGstBankAccountNumber),
    nonGstBankIfsc: normalizeSettingsText(source.nonGstBankIfsc ?? defaultSettings.nonGstBankIfsc).toUpperCase(),
    nonGstBankBranch: normalizeSettingsText(source.nonGstBankBranch ?? defaultSettings.nonGstBankBranch),
    nonGstBankUpiId: normalizeSettingsText(source.nonGstBankUpiId ?? defaultSettings.nonGstBankUpiId),
    nonGstBankOpeningBalance: Number(normalizeSettingsNumber(source.nonGstBankOpeningBalance ?? defaultSettings.nonGstBankOpeningBalance, defaultSettings.nonGstBankOpeningBalance).toFixed(2)),
    nonGstBankCurrentBalance: Number(normalizeSettingsNumber(source.nonGstBankCurrentBalance ?? defaultSettings.nonGstBankCurrentBalance, defaultSettings.nonGstBankCurrentBalance).toFixed(2)),
    nonGstBankQrUrl: normalizeSettingsText(source.nonGstBankQrUrl ?? defaultSettings.nonGstBankQrUrl),
    nonGstBankPrimary: normalizeBoolean(source.nonGstBankPrimary, defaultSettings.nonGstBankPrimary),
    employeeCodePrefix: normalizeSettingsText(source.employeeCodePrefix ?? defaultSettings.employeeCodePrefix) || defaultSettings.employeeCodePrefix,
    employeeCodeNextNumber: Math.max(1, normalizeSettingsNumber(source.employeeCodeNextNumber ?? defaultSettings.employeeCodeNextNumber, defaultSettings.employeeCodeNextNumber)),
    employeeCodePadding: Math.max(1, normalizeSettingsNumber(source.employeeCodePadding ?? defaultSettings.employeeCodePadding, defaultSettings.employeeCodePadding)),
    jobPrefix: normalizeSettingsText(source.jobPrefix ?? defaultSettings.jobPrefix) || defaultSettings.jobPrefix,
    jobNextNumber: Math.max(1, normalizeSettingsNumber(source.jobNextNumber ?? defaultSettings.jobNextNumber, defaultSettings.jobNextNumber)),
    jobNumberPadding: Math.max(1, normalizeSettingsNumber(source.jobNumberPadding ?? defaultSettings.jobNumberPadding, defaultSettings.jobNumberPadding)),
    adminUsername: normalizeSettingsText(source.adminUsername ?? defaultSettings.adminUsername) || defaultSettings.adminUsername,
    adminPassword: normalizeSettingsText(source.adminPassword ?? defaultSettings.adminPassword) || defaultSettings.adminPassword,
    gstTermsAndConditions,
    nonGstTermsAndConditions: normalizeSettingsText(source.nonGstTermsAndConditions ?? defaultSettings.nonGstTermsAndConditions),
    renewalLetterTermsAndConditions: normalizeSettingsText(source.renewalLetterTermsAndConditions ?? defaultSettings.renewalLetterTermsAndConditions),
    customerNotesDefault: normalizeSettingsText(source.customerNotesDefault ?? defaultSettings.customerNotesDefault),
    termsAndConditionsDefault: normalizeSettingsText(source.termsAndConditionsDefault ?? gstTermsAndConditions),
    settingsAccessPin: normalizeSettingsText(source.settingsAccessPin ?? defaultSettings.settingsAccessPin),
    smtpSenderName: normalizeSettingsText(source.smtpSenderName ?? defaultSettings.smtpSenderName),
    smtpHost: normalizeSettingsText(source.smtpHost ?? defaultSettings.smtpHost),
    smtpPort: Math.max(1, normalizeSettingsNumber(source.smtpPort ?? defaultSettings.smtpPort, defaultSettings.smtpPort)),
    smtpEncryption,
    smtpActive: normalizeYesNo(source.smtpActive ?? defaultSettings.smtpActive, defaultSettings.smtpActive),
    smtpSecure,
    smtpUser: normalizeSettingsText(source.smtpUser ?? defaultSettings.smtpUser),
    smtpPass: normalizeSettingsText(source.smtpPass ?? defaultSettings.smtpPass),
    smtpFromEmail: normalizeSettingsText(source.smtpFromEmail ?? defaultSettings.smtpFromEmail),
    smtpTestTargetEmail: normalizeSettingsText(source.smtpTestTargetEmail ?? defaultSettings.smtpTestTargetEmail),
    whatsappApiVersion: normalizeSettingsText(source.whatsappApiVersion ?? defaultSettings.whatsappApiVersion) || defaultSettings.whatsappApiVersion,
    whatsappApiBaseUrl: normalizeSettingsText(source.whatsappApiBaseUrl ?? source.apiBaseUrl ?? ''),
    whatsappProviderType: normalizeSettingsText(
      source.whatsappProviderType
      ?? source.providerType
      ?? (source.whatsappApiBaseUrl && /deropo/i.test(String(source.whatsappApiBaseUrl)) ? 'deropo' : 'custom')
    ).toLowerCase(),
    whatsappPhoneNumber: normalizeOptionalIndianMobileNumber(source.whatsappPhoneNumber ?? defaultSettings.whatsappPhoneNumber),
    whatsappInstanceId,
    whatsappPhoneNumberId,
    whatsappAccessToken: normalizeSettingsText(source.whatsappAccessToken ?? defaultSettings.whatsappAccessToken),
    whatsappApiActive: source.whatsappApiActive === undefined
      ? undefined
      : normalizeBoolean(source.whatsappApiActive, false),
    whatsappTestNumber: normalizeOptionalIndianMobileNumber(source.whatsappTestNumber ?? ''),
    whatsappContractExpiryToOwner: normalizeOnOff(
      source.whatsappContractExpiryToOwner ?? defaultSettings.whatsappContractExpiryToOwner,
      defaultSettings.whatsappContractExpiryToOwner
    ),
    whatsappContractExpiryToCustomer: normalizeOnOff(
      source.whatsappContractExpiryToCustomer ?? defaultSettings.whatsappContractExpiryToCustomer,
      defaultSettings.whatsappContractExpiryToCustomer
    ),
    whatsappLeadFollowupToOwner: normalizeOnOff(
      source.whatsappLeadFollowupToOwner ?? defaultSettings.whatsappLeadFollowupToOwner,
      defaultSettings.whatsappLeadFollowupToOwner
    ),
    whatsappLeadFollowupToCustomer: normalizeOnOff(
      source.whatsappLeadFollowupToCustomer ?? defaultSettings.whatsappLeadFollowupToCustomer,
      defaultSettings.whatsappLeadFollowupToCustomer
    ),
    whatsappLoginAlertToOwner: normalizeOnOff(
      source.whatsappLoginAlertToOwner ?? defaultSettings.whatsappLoginAlertToOwner,
      defaultSettings.whatsappLoginAlertToOwner
    ),
    whatsappLoginAlertToCustomer: normalizeOnOff(
      source.whatsappLoginAlertToCustomer ?? defaultSettings.whatsappLoginAlertToCustomer,
      defaultSettings.whatsappLoginAlertToCustomer
    ),
    whatsappBusinessDigestToOwner: normalizeOnOff(
      source.whatsappBusinessDigestToOwner ?? defaultSettings.whatsappBusinessDigestToOwner,
      defaultSettings.whatsappBusinessDigestToOwner
    ),
    whatsappBusinessDigestToCustomer: normalizeOnOff(
      source.whatsappBusinessDigestToCustomer ?? defaultSettings.whatsappBusinessDigestToCustomer,
      defaultSettings.whatsappBusinessDigestToCustomer
    ),
    dashboardImageUrl: normalizeSettingsText(source.dashboardImageUrl ?? defaultSettings.dashboardImageUrl),
    brandingAppearance: String(source.brandingAppearance || defaultSettings.brandingAppearance).trim().toLowerCase() === 'dark' ? 'dark' : 'light',
    brandingAccentColor: normalizeSettingsText(source.brandingAccentColor ?? defaultSettings.brandingAccentColor) || defaultSettings.brandingAccentColor,
    invoiceNumberMode: source.invoiceNumberMode === 'manual' ? 'manual' : 'auto',
    gstInvoicePrefix: normalizeConfiguredInvoicePrefix(source.gstInvoicePrefix ?? source.invoicePrefix, defaultSettings.gstInvoicePrefix, 'GST'),
    gstInvoiceNextNumber: Math.max(1, Number(source.gstInvoiceNextNumber ?? source.invoiceNextNumber ?? defaultSettings.gstInvoiceNextNumber) || defaultSettings.gstInvoiceNextNumber),
    gstInvoiceNumberWidth: Math.max(0, Number(source.gstInvoiceNumberWidth ?? defaultSettings.gstInvoiceNumberWidth) || 0),
    nonGstInvoicePrefix: normalizeConfiguredInvoicePrefix(source.nonGstInvoicePrefix, defaultSettings.nonGstInvoicePrefix, 'NON GST'),
    nonGstInvoiceNextNumber: Math.max(1, Number(source.nonGstInvoiceNextNumber ?? defaultSettings.nonGstInvoiceNextNumber) || defaultSettings.nonGstInvoiceNextNumber),
    nonGstInvoiceNumberWidth: Math.max(0, Number(source.nonGstInvoiceNumberWidth ?? defaultSettings.nonGstInvoiceNumberWidth) || 0),
    invoicePrefix: normalizeConfiguredInvoicePrefix(source.invoicePrefix ?? source.gstInvoicePrefix, defaultSettings.invoicePrefix, 'GST'),
    invoiceNextNumber: Math.max(1, Number(source.invoiceNextNumber ?? source.gstInvoiceNextNumber ?? defaultSettings.invoiceNextNumber) || defaultSettings.invoiceNextNumber),
    invoiceNumberPadding: Math.max(1, Number(source.invoiceNumberPadding ?? defaultSettings.invoiceNumberPadding) || defaultSettings.invoiceNumberPadding),
    renewalPrefix: String(source.renewalPrefix ?? defaultSettings.renewalPrefix),
    renewalNextNumber: Math.max(1, Number(source.renewalNextNumber ?? defaultSettings.renewalNextNumber) || defaultSettings.renewalNextNumber),
    renewalPadding: Math.max(1, Number(source.renewalPadding ?? source.renewalNumberPadding ?? defaultSettings.renewalPadding) || defaultSettings.renewalPadding),
    renewalNumberPadding: Math.max(1, Number(source.renewalNumberPadding ?? source.renewalPadding ?? defaultSettings.renewalNumberPadding) || defaultSettings.renewalNumberPadding),
    invoiceTemplate: allowedInvoiceTemplates.has(invoiceTemplate) ? invoiceTemplate : defaultSettings.invoiceTemplate,
    invoiceVisibleColumns: normalizeInvoiceVisibleColumns(source.invoiceVisibleColumns),
    invoiceFieldSettings: normalizeInvoiceFieldSettings(source.invoiceFieldSettings),
    profitCostDefaultWorkingDaysPerMonth: Math.max(
      1,
      normalizeSettingsNumber(source.profitCostDefaultWorkingDaysPerMonth ?? defaultSettings.profitCostDefaultWorkingDaysPerMonth, defaultSettings.profitCostDefaultWorkingDaysPerMonth)
    ),
    profitCostDefaultWorkingHoursPerDay: Math.max(
      1,
      normalizeSettingsNumber(source.profitCostDefaultWorkingHoursPerDay ?? defaultSettings.profitCostDefaultWorkingHoursPerDay, defaultSettings.profitCostDefaultWorkingHoursPerDay)
    ),
    profitCostDefaultManpowerCostPerVisit: Number(
      normalizeSettingsNumber(
        source.profitCostDefaultManpowerCostPerVisit ?? defaultSettings.profitCostDefaultManpowerCostPerVisit,
        defaultSettings.profitCostDefaultManpowerCostPerVisit
      ).toFixed(2)
    ),
    profitCostDefaultConveyanceCostPerVisit: Number(
      normalizeSettingsNumber(
        source.profitCostDefaultConveyanceCostPerVisit ?? defaultSettings.profitCostDefaultConveyanceCostPerVisit,
        defaultSettings.profitCostDefaultConveyanceCostPerVisit
      ).toFixed(2)
    ),
    profitCostLowMarginWarningPercent: Number(
      Math.max(
        0,
        normalizeSettingsNumber(
          source.profitCostLowMarginWarningPercent ?? defaultSettings.profitCostLowMarginWarningPercent,
          defaultSettings.profitCostLowMarginWarningPercent
        )
      ).toFixed(2)
    ),
    profitCostExcludeGstFromRevenue: normalizeBoolean(
      source.profitCostExcludeGstFromRevenue,
      defaultSettings.profitCostExcludeGstFromRevenue
    )
  };
};

const readSettings = () => sanitizeSettings(readJsonFile(settingsFile, {}));
const APP_SETTINGS_KEY_MAIN = 'main';
const APP_SETTINGS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS app_settings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  setting_key VARCHAR(120) NOT NULL,
  setting_value JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uk_app_settings_key (setting_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`;

const ensureAppSettingsTable = async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  await conn.query(APP_SETTINGS_TABLE_SQL);
};

const readSettingsFromMysql = async () => {
  return readCachedSettings(async () => {
    const mysqlSettings = await withMysqlConnection(async (conn) => {
      await ensureAppSettingsTable(conn);
      const [rows] = await conn.query(
        'SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1',
        [APP_SETTINGS_KEY_MAIN]
      );
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) return null;
      const raw = row.setting_value;
      if (!raw) return {};
      if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch { return {}; }
      }
      if (typeof raw === 'object') return raw;
      return {};
    });

    return sanitizeSettings(mysqlSettings || {});
  });
};

const saveSettingsToMysql = async (payload = {}) => {
  const sanitized = sanitizeSettings(payload);
  if (String(sanitized.smtpPass || '').trim()) {
    sanitized.smtpPass = encryptSecret(sanitized.smtpPass, EMAIL_SECRET_KEY);
  } else {
    sanitized.smtpPass = '';
  }
  await withMysqlConnection(async (conn) => {
    await ensureAppSettingsTable(conn);
    await conn.query(
      `INSERT INTO app_settings (setting_key, setting_value)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [APP_SETTINGS_KEY_MAIN, JSON.stringify(sanitized)]
    );
  });
  clearSettingsCache();
  return sanitized;
};

const deprecatedSettingsKeys = ['googleReviewLink', 'showGoogleReviewLink'];

const persistSettingsSnapshot = async (snapshot = {}) => {
  const nextSettings = sanitizeSettings(snapshot);
  if (canUseMysql()) {
    await withMysqlConnection(async (conn) => {
      await ensureAppSettingsTable(conn);
      await conn.query(
        `INSERT INTO app_settings (setting_key, setting_value)
         VALUES (?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        [APP_SETTINGS_KEY_MAIN, JSON.stringify(nextSettings)]
      );
    });
  } else {
    fs.writeFileSync(settingsFile, JSON.stringify(nextSettings, null, 2));
  }
  clearSettingsCache();
  return nextSettings;
};

const cleanupDeprecatedSettingsStorage = async () => {
  try {
    const rawSettings = canUseMysql()
      ? await withMysqlConnection(async (conn) => {
          await ensureAppSettingsTable(conn);
          const [rows] = await conn.query(
            'SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1',
            [APP_SETTINGS_KEY_MAIN]
          );
          const row = Array.isArray(rows) ? rows[0] : null;
          if (!row) return null;
          const raw = row.setting_value;
          if (!raw) return {};
          if (typeof raw === 'string') {
            try {
              return JSON.parse(raw);
            } catch {
              return {};
            }
          }
          if (typeof raw === 'object') return raw;
          return {};
        })
      : readJsonFile(settingsFile, {});

    if (!rawSettings || typeof rawSettings !== 'object') return;
    const nextSettings = sanitizeSettings(rawSettings);
    const needsDeprecatedCleanup = deprecatedSettingsKeys.some((key) => Object.prototype.hasOwnProperty.call(rawSettings, key));
    const needsInvoicePrefixCleanup =
      normalizeConfiguredInvoicePrefix(rawSettings.gstInvoicePrefix ?? rawSettings.invoicePrefix, defaultSettings.gstInvoicePrefix, 'GST') !== String(rawSettings.gstInvoicePrefix ?? rawSettings.invoicePrefix ?? '').trim()
      || normalizeConfiguredInvoicePrefix(rawSettings.nonGstInvoicePrefix, defaultSettings.nonGstInvoicePrefix, 'NON GST') !== String(rawSettings.nonGstInvoicePrefix ?? '').trim()
      || normalizeConfiguredInvoicePrefix(rawSettings.invoicePrefix ?? rawSettings.gstInvoicePrefix, defaultSettings.invoicePrefix, 'GST') !== String(rawSettings.invoicePrefix ?? rawSettings.gstInvoicePrefix ?? '').trim();

    if (!needsDeprecatedCleanup && !needsInvoicePrefixCleanup) return;

    await persistSettingsSnapshot(nextSettings);
  } catch (error) {
    console.error('Failed to clean up deprecated settings:', error.message);
  }
};

const mergeSettingsForSave = (current = {}, incoming = {}) => {
  const base = {
    ...(current && typeof current === 'object' ? current : {}),
    ...(incoming && typeof incoming === 'object' ? incoming : {})
  };
  const preserveIfBlank = [
    'adminPassword',
    'settingsAccessPin',
    'smtpPass',
    'whatsappAccessToken',
    'gstCompanyName',
    'gstBillingAddress',
    'gstCity',
    'gstState',
    'gstPincode',
    'gstPhone',
    'gstEmail',
    'gstCompanyLogoUrl',
    'gstDigitalSignatureUrl',
    'gstCompanyStampUrl',
    'companyName',
    'companyAddress',
    'companyCity',
    'companyState',
    'companyPincode',
    'companyMobile',
    'companyEmail',
    'companyWebsite',
    'aboutTagline',
    'companyServices',
    'logo_url',
    'logoUrl',
    'dashboardImageUrl',
    'brandingAppearance',
    'brandingAccentColor',
    'nonGstCompanyName',
    'nonGstBillingAddress',
    'nonGstCity',
    'nonGstState',
    'nonGstPincode',
    'nonGstPhone',
    'nonGstEmail',
    'nonGstCompanyLogoUrl',
    'nonGstDigitalSignatureUrl',
    'gstDigitalSignatureUrl',
    'gstCompanyStampUrl',
    'nonGstAddress'
  ];
  preserveIfBlank.forEach((key) => {
    if (!Object.prototype.hasOwnProperty.call(incoming || {}, key)) return;
    const nextRaw = incoming[key];
    if (typeof nextRaw === 'string' && nextRaw.trim() === '') {
      const existing = String((current || {})[key] || '').trim();
      if (existing) base[key] = existing;
    }
  });
  const logoLikeKeys = [
    'gstCompanyLogoUrl',
    'logo_url',
    'logoUrl',
    'dashboardImageUrl',
    'nonGstCompanyLogoUrl',
    'gstDigitalSignatureUrl',
    'nonGstDigitalSignatureUrl',
    'gstCompanyStampUrl',
    'gstBankQrUrl',
    'nonGstBankQrUrl'
  ];
  logoLikeKeys.forEach((key) => {
    const currentValue = String((current || {})[key] || '').trim();
    if (!Object.prototype.hasOwnProperty.call(base, key)) {
      base[key] = normalizeUploadBackedAssetPath(currentValue, '');
      return;
    }
    base[key] = normalizeUploadBackedAssetPath(base[key], currentValue);
  });

  return base;
};

const getEmployeeCodeSeq = (empCode, prefix) => {
  const code = String(empCode || '').trim();
  if (!code || !prefix || !code.startsWith(prefix)) return null;
  const suffix = code.slice(prefix.length).match(/(\d+)$/);
  if (!suffix) return null;
  const parsed = Number(suffix[1]);
  return Number.isFinite(parsed) ? parsed : null;
};

const buildNextEmployeeCode = (settings, employees) => {
  const prefix = String(settings?.employeeCodePrefix || defaultSettings.employeeCodePrefix || 'EMP-');
  const padding = Math.max(1, Number(settings?.employeeCodePadding || defaultSettings.employeeCodePadding || 4));
  const configuredNext = Math.max(1, Number(settings?.employeeCodeNextNumber || defaultSettings.employeeCodeNextNumber || 1001));
  const maxExisting = (Array.isArray(employees) ? employees : []).reduce((acc, entry) => {
    const seq = getEmployeeCodeSeq(entry?.empCode, prefix);
    if (!Number.isFinite(seq)) return acc;
    return Math.max(acc, seq);
  }, 0);
  const next = Math.max(configuredNext, maxExisting + 1);
  return {
    prefix,
    padding,
    next,
    employeeCode: `${prefix}${String(next).padStart(padding, '0')}`
  };
};

const extractJobSequence = (jobNumber, prefix = '') => {
  const raw = String(jobNumber || '').trim();
  if (!raw) return null;
  if (prefix && raw.startsWith(prefix)) {
    const suffix = raw.slice(prefix.length).match(/(\d+)$/);
    if (!suffix) return null;
    const parsed = Number(suffix[1]);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const digits = raw.match(/(\d+)$/);
  if (!digits) return null;
  const parsed = Number(digits[1]);
  return Number.isFinite(parsed) ? parsed : null;
};

const createNextJobNumber = (jobs, settings) => {
  const prefix = String(settings?.jobPrefix ?? defaultSettings.jobPrefix);
  const padding = Math.max(1, Number(settings?.jobNumberPadding ?? defaultSettings.jobNumberPadding) || defaultSettings.jobNumberPadding);
  const configuredNext = Math.max(1, Number(settings?.jobNextNumber ?? defaultSettings.jobNextNumber) || defaultSettings.jobNextNumber);
  const max = (Array.isArray(jobs) ? jobs : []).reduce((acc, job) => {
    const seq = extractJobSequence(job?.jobNumber, prefix);
    if (!Number.isFinite(seq)) return acc;
    return Math.max(acc, seq);
  }, 0);
  const next = Math.max(configuredNext, max + 1);
  return `${prefix}${next}`;
};

const extractJobCardSequence = (jobCardNumber, year) => {
  const raw = String(jobCardNumber || '').trim();
  if (!raw) return null;
  const yearPart = String(year || '').trim();
  const match = raw.match(/^JOB-(\d{4})\/(\d+)$/i);
  if (match) {
    if (yearPart && match[1] !== yearPart) return null;
    const seq = Number(match[2]);
    return Number.isFinite(seq) ? seq : null;
  }
  if (yearPart && !raw.startsWith(`JOB-${yearPart}/`)) return null;
  const suffix = raw.split('/').pop() || '';
  const parsed = Number(String(suffix).match(/(\d+)$/)?.[1] || 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

const createNextJobCardNumber = (jobs, serviceDate) => {
  const resolvedDate = parseDateOnly(serviceDate) || new Date();
  const year = String(resolvedDate.getFullYear());
  const configuredStart = 1000001;
  const max = (Array.isArray(jobs) ? jobs : []).reduce((acc, job) => {
    const seq = extractJobCardSequence(job?.jobCardNumber || job?.job_card_number || job?.jobNumber || job?.job_number, year);
    if (!Number.isFinite(seq)) return acc;
    return Math.max(acc, seq);
  }, 0);
  const next = Math.max(configuredStart, max + 1);
  return `JOB-${year}/${String(next).padStart(9, '0')}`;
};

const resolveJobCardNumberForPdf = (job = {}, jobs = []) => {
  const existing = String(job.jobCardNumber || job.job_card_number || '').trim();
  if (existing) return existing;
  const jobNumber = String(job.jobNumber || job.job_number || '').trim();
  if (/^JOB-\d{4}\/\d+$/i.test(jobNumber)) return jobNumber;
  return createNextJobCardNumber(jobs, job.scheduledDate || job.serviceDate || job.createdAt || new Date());
};

const formatPdfDateTime = (value) => {
  if (!value) return '-';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    const raw = String(value || '').trim();
    return raw || '-';
  }
  return formatIndiaDateTime(parsed);
};

const formatPdfDate = (value) => {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return formatIndiaDate(date);
};

const formatPdfTime = (value) => {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return formatIndiaTime(date);
};

const pdfValue = (value) => {
  const text = String(value ?? '').trim();
  return text || '-';
};

const formatRepresentativeDisplay = (name, mobile) => {
  const cleanName = String(name ?? '').trim();
  const cleanMobile = String(mobile ?? '').trim();
  if (cleanName && cleanMobile) return `${cleanName} / ${cleanMobile}`;
  return cleanName || cleanMobile || '-';
};

const joinPdfAddress = (...parts) => {
  const seen = new Set();
  const tokens = [];
  parts.flatMap((part) => String(part || '').split(',')).forEach((part) => {
    const token = String(part || '').trim().replace(/\s+/g, ' ');
    if (!token) return;
    const key = token.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tokens.push(token);
  });
  const text = tokens.join(', ');
  return text || '-';
};

const sanitizePdfAddress = (value, identities = []) => {
  let text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const candidateNames = Array.from(new Set((Array.isArray(identities) ? identities : [])
    .map((entry) => String(entry || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)))
    .sort((a, b) => b.length - a.length);

  for (const identity of candidateNames) {
    const lowerText = text.toLowerCase();
    const lowerIdentity = identity.toLowerCase();
    if (!lowerIdentity || !lowerText.startsWith(lowerIdentity)) continue;
    text = text.slice(identity.length).replace(/^[\s,;:-]+/, '').trim();
    break;
  }

  return text;
};

const cleanRenewalStoredAddressRecord = (record = {}) => {
  const payload = record?.payload && typeof record.payload === 'object'
    ? { ...record.payload }
    : parseMysqlPayloadObject(record?.payload) || {};
  const merged = { ...payload, ...record };
  const identities = [
    merged.customerName,
    merged.customer_name,
    merged.contactPersonName,
    merged.contact_person_name,
    merged.attentionName,
    merged.attention_name
  ];
  const originalAddress = String(
    merged.address ||
    merged.billingAddressText ||
    merged.shippingAddressText ||
    ''
  ).trim();
  const cleanedAddress = sanitizePdfAddress(originalAddress, identities);
  const nextPayload = Object.keys(payload).length > 0
    ? { ...payload, address: cleanedAddress }
    : payload;
  return {
    changed: cleanedAddress !== originalAddress,
    record: {
      ...record,
      address: cleanedAddress,
      payload: Object.keys(nextPayload).length > 0 ? nextPayload : record.payload
    }
  };
};

const normalizePdfChemicalRows = (rows = []) => (Array.isArray(rows) ? rows : []).map((row) => ({
  materialName: String(row?.material_name || row?.materialName || row?.chemicalName || row?.name || row?.itemName || '').trim(),
  quantityUsed: String(row?.quantity_used ?? row?.quantityUsed ?? row?.quantity ?? '').trim(),
  unit: String(row?.unit || row?.measurementUnit || '').trim(),
  dilutionRatio: String(row?.dilution_ratio ?? row?.dilutionRatio ?? row?.ratio ?? '').trim(),
  areaTreated: String(row?.area_treated ?? row?.areaTreated ?? row?.area ?? '').trim()
})).filter((row) => row.materialName || row.quantityUsed || row.unit || row.dilutionRatio || row.areaTreated);

const normalizePdfChemicalRowsFromJob = (job = {}) => normalizePdfChemicalRows([
  ...parseJobChemicals(job),
  ...(Array.isArray(job?.materialRows) ? job.materialRows : []),
  ...(Array.isArray(job?.materialsUsed) ? job.materialsUsed : []),
  ...(Array.isArray(job?.serviceMaterials) ? job.serviceMaterials : [])
]);
const buildJobPdfTechnicianRemarks = (job = {}) => {
  return String(job.technicianRemarks || job.reviewRemarks || job.remarks || '').trim();
};

const resolveJobServiceNameList = (job = {}) => {
  const raw = [
    job.serviceName,
    job.service_type,
    job.serviceType,
    job.serviceInstructions,
    job.service_name
  ].map((value) => String(value || '').trim()).filter(Boolean);
  return Array.from(new Set(raw)).join(', ') || '-';
};

const createJobId = () => {
  const stamp = Date.now().toString(36);
  const randomPart = Math.random().toString(36).slice(2, 10);
  return `JOB-${stamp}-${randomPart}`;
};

const updateSettingsNextJobNumber = async (usedJobNumber, settings) => {
  try {
    const seq = extractJobSequence(usedJobNumber, settings.jobPrefix);
    if (!Number.isFinite(seq)) return;
    const nextValue = Math.max(1, Number(settings.jobNextNumber || defaultSettings.jobNextNumber));
    if (seq >= nextValue) {
      const updated = {
        ...settings,
        jobNextNumber: seq + 1
      };
      if (canUseMysql()) {
        await saveSettingsToMysql(updated);
      } else {
        fs.writeFileSync(settingsFile, JSON.stringify(updated, null, 2));
      }
    }
  } catch (error) {
    console.error('Failed to update next job number settings:', error.message);
  }
};

const ensureServiceMaterialUsageTable = async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  await conn.query(`
    CREATE TABLE IF NOT EXISTS service_material_usage (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      service_visit_id VARCHAR(80) NOT NULL,
      material_name VARCHAR(255) NULL,
      quantity_used DECIMAL(12,2) NULL,
      unit VARCHAR(50) NULL,
      dilution_ratio VARCHAR(100) NULL,
      area_treated TEXT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_service_material_usage_visit (service_visit_id),
      KEY idx_service_material_usage_material (material_name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await ensureColumnsIfMissing(conn, 'service_material_usage', [
    { name: 'service_visit_id', definition: 'VARCHAR(80) NOT NULL' },
    { name: 'material_name', definition: 'VARCHAR(255) NULL' },
    { name: 'quantity_used', definition: 'DECIMAL(12,2) NULL' },
    { name: 'unit', definition: 'VARCHAR(50) NULL' },
    { name: 'dilution_ratio', definition: 'VARCHAR(100) NULL' },
    { name: 'area_treated', definition: 'TEXT NULL' }
  ]);
};

const syncServiceMaterialUsageToMysql = async (job = {}) => {
  const visitId = String(job?._id || '').trim();
  if (!visitId || !canUseMysql()) return;
  const rows = normalizePdfChemicalRowsFromJob(job);
  await withMysqlConnection(async (conn) => {
    await ensureServiceMaterialUsageTable(conn);
    await conn.query('DELETE FROM service_material_usage WHERE service_visit_id = ?', [visitId]);
    for (const row of rows) {
      await conn.query(
        `INSERT INTO service_material_usage (
          service_visit_id, material_name, quantity_used, unit, dilution_ratio, area_treated
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          visitId,
          row.materialName || null,
          row.quantityUsed ? Number(row.quantityUsed) : null,
          row.unit || null,
          row.dilutionRatio || null,
          row.areaTreated || null
        ]
      );
    }
  });
};

const loadServiceMaterialUsageMap = async (visitIds = []) => {
  const ids = Array.from(new Set((Array.isArray(visitIds) ? visitIds : []).map((value) => String(value || '').trim()).filter(Boolean)));
  const emptyMap = new Map(ids.map((id) => [id, []]));
  if (!canUseMysql() || ids.length === 0) return emptyMap;
  try {
    return await withMysqlConnection(async (conn) => {
      await ensureServiceMaterialUsageTable(conn);
      const placeholders = ids.map(() => '?').join(', ');
      const [rows] = await conn.query(
        `SELECT service_visit_id, material_name, quantity_used, unit, dilution_ratio, area_treated
         FROM service_material_usage
         WHERE service_visit_id IN (${placeholders})
         ORDER BY id ASC`,
        ids
      );
      const grouped = new Map(ids.map((id) => [id, []]));
      (Array.isArray(rows) ? rows : []).forEach((row) => {
        const visitId = String(row.service_visit_id || '').trim();
        if (!grouped.has(visitId)) grouped.set(visitId, []);
        grouped.get(visitId).push({
          materialName: String(row.material_name || '').trim(),
          quantityUsed: row.quantity_used === null || row.quantity_used === undefined ? '' : String(row.quantity_used),
          unit: String(row.unit || '').trim(),
          dilutionRatio: String(row.dilution_ratio || '').trim(),
          areaTreated: String(row.area_treated || '').trim()
        });
      });
      return grouped;
    });
  } catch (error) {
    console.error('Failed to load service material usage from MySQL, using job payload:', error.message);
    return emptyMap;
  }
};

const loadJobPdfLogoBuffer = async (input = '') => {
  const raw = String(input || '').trim();
  if (!raw) return null;
  if (/^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(raw)) {
    try {
      const base64 = raw.split(',')[1] || '';
      return base64 ? Buffer.from(base64, 'base64') : null;
    } catch (_error) {
      return null;
    }
  }

  const localPath = resolveUploadAsset(raw);
  if (localPath && fs.existsSync(localPath)) {
    try {
      return fs.readFileSync(localPath);
    } catch (_error) {
      return null;
    }
  }

  if (/^https?:\/\//i.test(raw)) {
    const tryUrls = [raw];
    try {
      const parsed = new URL(raw);
      parsed.pathname = encodeURI(parsed.pathname);
      tryUrls.push(parsed.toString());
    } catch (_error) {}
    for (const url of tryUrls) {
      try {
        const response = await safeFetch(url);
        if (!response.ok) continue;
        return Buffer.from(await response.arrayBuffer());
      } catch (_error) {
        // Try the next variant.
      }
    }
    return null;
  }

  return null;
};

const resolveGstCompanyLogoPath = (settings = {}) => {
  const candidates = [
    ['gstCompanyLogo', settings.gstCompanyLogo],
    ['gstCompanyLogoUrl', settings.gstCompanyLogoUrl],
    ['nonGstCompanyLogoUrl', settings.nonGstCompanyLogoUrl],
    ['dashboardImageUrl', settings.dashboardImageUrl],
    ['logo', settings.logo],
    ['gstLogoUrl', settings.gstLogoUrl],
    ['gstBrandingLogoUrl', settings.gstBrandingLogoUrl],
    ['companyLogoUrl', settings.companyLogoUrl],
    ['logo_url', settings.logo_url],
    ['logoUrl', settings.logoUrl]
  ];
  for (const [source, value] of candidates) {
    const candidate = String(value || '').trim();
    if (!candidate) continue;
    const resolved = resolveUploadAsset(candidate);
    if (resolved) return { path: resolved, source, value: candidate };
  }
  return { path: '', source: '', value: '' };
};

const resolveJobPdfLogoFilesystemPath = (input = '') => {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (/^data:image\//i.test(raw)) return '';

  const persistentUploadRoot = String(process.env.UPLOADS_ROOT || '/home/u610009593/uploads-skuas-crm').trim();
  const joinIfExists = (filename = '') => {
    const cleanName = path.basename(String(filename || '').trim());
    if (!cleanName) return '';
    const candidate = path.join(persistentUploadRoot, cleanName);
    return security.safeLocalFile(persistentUploadRoot, candidate);
  };

  if (raw.startsWith('/uploads/')) {
    return joinIfExists(raw.split('/uploads/').pop());
  }

  if (raw.includes('/uploads/')) {
    return joinIfExists(raw.split('/uploads/').pop());
  }

  if (raw.startsWith('/')) {
    return security.safeLocalFile(persistentUploadRoot, raw) || joinIfExists(raw);
  }

  if (!/^https?:\/\//i.test(raw)) {
    const local = joinIfExists(raw);
    if (local) return local;
    if (security.safeLocalFile(persistentUploadRoot, raw)) return security.safeLocalFile(persistentUploadRoot, raw);
  }

  return '';
};

const rewriteLocalhostLogoUrl = (value = '', req = null) => {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
      const origin = resolveServerOrigin(req || {});
      const originUrl = new URL(origin);
      url.protocol = originUrl.protocol;
      url.host = originUrl.host;
      return url.toString();
    }
  } catch (_error) {}
  return raw;
};

const normalizeJobPdfSettings = (settings = {}, req = null) => ({
  ...settings,
  gstCompanyLogoUrl: rewriteLocalhostLogoUrl(settings.gstCompanyLogoUrl, req),
  nonGstCompanyLogoUrl: rewriteLocalhostLogoUrl(settings.nonGstCompanyLogoUrl, req),
  dashboardImageUrl: rewriteLocalhostLogoUrl(settings.dashboardImageUrl, req),
  gstLogoUrl: rewriteLocalhostLogoUrl(settings.gstLogoUrl, req),
  gstBrandingLogoUrl: rewriteLocalhostLogoUrl(settings.gstBrandingLogoUrl, req),
  companyLogoUrl: rewriteLocalhostLogoUrl(settings.companyLogoUrl, req),
  logo_url: rewriteLocalhostLogoUrl(settings.logo_url, req),
  logoUrl: rewriteLocalhostLogoUrl(settings.logoUrl, req)
});

const publicBranding = (settings) => Object.fromEntries(['companyName', 'dashboardImageUrl', 'profilePictureUrl', 'profilePicture', 'gstCompanyLogoUrl', 'companyLogoUrl', 'logoUrl', 'logo_url', 'brandingAppearance', 'brandingAccentColor'].map(key => [key, settings[key]]));

const maskClientSettings = (settings = {}) => {
  const smtpPasswordSet = Boolean(String(settings.smtpPass || '').trim());
  const whatsappAccessToken = String(settings.whatsappAccessToken || '').trim();
  const whatsappAccessTokenMasked = whatsappAccessToken.length > 4
    ? `********${whatsappAccessToken.slice(-4)}`
    : whatsappAccessToken ? '********' : '';
  return {
    ...settings,
    smtpPass: '',
    smtpPassword: '',
    smtpPasswordSet,
    whatsappAccessToken: '',
    whatsappAccessTokenConfigured: Boolean(whatsappAccessToken),
    whatsappAccessTokenMasked
  };
};

const renderJobCardHeader = (doc, settings = {}, title = 'JOB CARD', options = {}) => {
  const {
    prefix = 'JOB PDF',
    logLogo = true
  } = options;
  const gstBrandingLogo = resolveGstCompanyLogoPath(settings);
  const logoSource = String(
    gstBrandingLogo.value
    || settings.gstCompanyLogo
    || settings.gstCompanyLogoUrl
    || settings.logo
    || settings.logoUrl
    || settings.logo_url
    || settings.gstLogoUrl
    || settings.gstBrandingLogoUrl
    || settings.companyLogoUrl
    || ''
  ).trim();
  const logoFilesystemPath = resolveJobPdfLogoFilesystemPath(logoSource);
  const logoExists = Boolean(logoFilesystemPath && fs.existsSync(logoFilesystemPath));
  if (logLogo && logoSource && !logoExists) {
    console.error('Job PDF logo file missing from persistent uploads root. Re-upload GST Company Branding logo or copy file to uploads root.');
  }

  const companyName = String(settings.gstCompanyName || settings.companyName || '').trim() || 'SKUAS Pest Control Private Limited';
  const companyAddress = String(settings.gstBillingAddress || settings.companyAddress || '').trim();
  const companyCityLine = [
    String(settings.gstCity || settings.companyCity || '').trim(),
    String(settings.gstState || settings.companyState || '').trim()
  ].filter(Boolean).join(',');
  const companyPin = String(settings.gstPincode || settings.companyPincode || '').trim();
  const companyEmail = String(settings.gstEmail || settings.companyEmail || '').trim();
  const companyPhone = String(settings.gstPhone || settings.companyMobile || '').trim();
  const companyAlternatePhone = String(settings.gstAlternatePhone || settings.nonGstAlternatePhone || '').trim();
  const companyWebsite = String(settings.companyWebsite || '').trim();
  const companyGst = String(settings.companyGstNumber || '').trim();
  const maroonColor = '#9F174D';
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;
  const headerTopY = 45;
  const companyDetailLines = [
    companyAddress,
    companyCityLine || companyPin ? `${companyCityLine}${companyPin ? ` - ${companyPin}` : ''}, India` : '',
    `Email: ${companyEmail || '-'}`,
    `Tel: ${formatCompanyPhoneLine(companyPhone, companyAlternatePhone) || '-'}`,
    `Web: ${companyWebsite || '-'}`,
    `GST Details: ${companyGst || '-'}`
  ].filter(Boolean);

  doc.font('Helvetica-Bold').fontSize(10.2);
  const companyNameWidth = doc.widthOfString(companyName);
  const headerX = Math.max(left + 240, right - companyNameWidth);
  const headerWidth = right - headerX;
  const detailLineHeight = 9.1;
  const headerBoxHeight = 11.2 + (companyDetailLines.length * detailLineHeight);
  const logoX = left;
  const logoY = headerTopY + ((headerBoxHeight - 160) / 2);

  if (logoExists) {
    try {
      doc.image(logoFilesystemPath, logoX, logoY, {
        fit: [400, 160],
        align: 'left',
        valign: 'center'
      });
    } catch (_error) {}
  }

  doc.font('Helvetica-Bold').fontSize(10.2).fillColor('#111827')
    .text(companyName, headerX, headerTopY, { width, align: 'left', lineBreak: false });
  doc.font('Helvetica').fontSize(8.1).fillColor('#475569');
  companyDetailLines.forEach((line) => {
    doc.text(line, headerX, doc.y + 1, { width: headerWidth, align: 'left', lineGap: 0 });
  });

  doc.y = 145;
  doc.font('Helvetica-Bold').fontSize(16).fillColor(maroonColor).text(title, left, doc.y, { width, align: 'center' });

  return { left, right, width, maroonColor, bodyTop: 175, headerTopY, headerX, headerWidth, logoExists, logoFilesystemPath };
};

const buildJobPdfBuffer = async ({ job = {}, settings = {}, req = null, allJobs = [] }) => {
  return new Promise(async (resolve, reject) => {
  const doc = new PDFDocument({ size: 'A4', margin: 42 });
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  doc.on('end', () => resolve(Buffer.concat(chunks)));
  doc.on('error', reject);
  try {
  const header = renderJobCardHeader(doc, settings, 'SERVICE JOB CARD', { prefix: 'JOB PDF', logLogo: true });
  const jobCardNumber = resolveJobCardNumberForPdf(job, allJobs);
  const serviceStart = pdfValue(formatPdfDateTime(job.serviceStartTime || job.service_start_time || job.punchInTime));
  const serviceEnd = pdfValue(formatPdfDateTime(job.serviceEndTime || job.service_end_time || job.punchOutTime));
  const technicianName = pdfValue(job.technicianName || job.assignedTo || job.employeeName);
  const serviceName = pdfValue(job.serviceName || job.service_type || job.serviceType || job.serviceInstructions);
  const rodentService = /rodent/i.test(String(serviceName || ''));
  const technicianRemarksText = buildJobPdfTechnicianRemarks(job);
  const invoices = await loadInvoicesForContext().catch(() => []);
  const linkedContract = findInvoiceByPdfReference(
    invoices,
    job.contractId || job.invoiceId || job.contractNumber || job.invoiceNumber || ''
  ) || null;
  const linkedContractWindow = linkedContract ? deriveInvoiceContractWindow(linkedContract) : { contractStartDate: '', contractEndDate: '' };
  const contractStartDate = job.contractStartDate || job.serviceStartDate || linkedContractWindow.contractStartDate || '';
  const contractEndDate = job.contractEndDate || job.serviceEndDate || linkedContractWindow.contractEndDate || '';
  const contractRange = contractStartDate && contractEndDate
    ? `${formatPdfDate(contractStartDate)} to ${formatPdfDate(contractEndDate)}`
    : contractStartDate
      ? formatPdfDate(contractStartDate)
      : contractEndDate
        ? formatPdfDate(contractEndDate)
        : '-';
  const customerRepresentativeName = pdfValue(
    job.customerRepresentativeName
    || job.customer_representative_name
    || job.contactPersonName
    || job.contact_person_name
    || job.customerContactPersonName
    || job.customerContactPerson
    || job.customerName
  );
  const customerRepresentativeMobile = pdfValue(
    job.customerRepresentativeMobile
    || job.customer_representative_mobile
    || job.contactPersonMobile
    || job.contact_person_mobile
    || job.customerContactPersonMobile
    || job.customerPhone
    || job.mobileNumber
    || job.mobile
  );
  const resolveSignatureSource = (value, fileStem) => {
    const raw = String(value || '').trim();
    if (!raw) return '';
    if (/^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(raw)) {
      return persistDataUrlToUpload(raw, fileStem, req) || raw;
    }
    return raw;
  };
  const signatureBuffer = await loadJobPdfLogoBuffer(resolveSignatureSource(
    job.customerSignature
    || job.customer_signature_url
    || job.customer_signature
    || job.signature
    || job.signatureUrl
    || '',
    `${job._id || 'job'}-customer-signature`
  ));
  const technicianSignatureBuffer = await loadJobPdfLogoBuffer(resolveSignatureSource(
    job.technicianSignature
    || job.technician_signature_url
    || job.technician_signature
    || job.technicianSignatureUrl
    || '',
    `${job._id || 'job'}-technician-signature`
  ));

  const formatVisitOrdinalLabel = (value) => {
    const text = String(value || '').trim().replace(/^#/, '');
    const numeric = Number(text);
    if (!Number.isFinite(numeric) || numeric <= 0) return pdfValue(text || '-');
    const mod100 = numeric % 100;
    const suffix = mod100 >= 11 && mod100 <= 13
      ? 'th'
      : (numeric % 10 === 1 ? 'st' : numeric % 10 === 2 ? 'nd' : numeric % 10 === 3 ? 'rd' : 'th');
    return `${numeric}${suffix} Visit`;
  };

  const renderSectionTitle = (y, text) => {
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#9F174D').text(text, header.left, y, { width: header.width, align: 'left' });
    return y + 15;
  };

  const pageBottom = doc.page.height - doc.page.margins.bottom - 20;
  const ensureJobCardSpace = (y, requiredHeight) => {
    if (y + requiredHeight <= pageBottom) return y;
    doc.addPage();
    return 48;
  };

  const customerNameText = pdfValue(job.customerName || '-');
  const customerAddressText = joinPdfAddress(
    job.shippingAddress,
    job.serviceAddress,
    job.premiseAddress,
    job.address,
    job.areaName,
    job.city,
    job.state,
    job.pincode
  );

  const renderTopLine = (y, label, value) => {
    const labelText = `${label} :`;
    const labelWidth = doc.widthOfString(labelText);
    const lineHeight = Math.max(
      doc.heightOfString(`${labelText} ${value}`, { width: header.width }),
      11
    );
    doc.font('Helvetica-Bold').fontSize(9.6).fillColor('#9F174D')
      .text(labelText, header.left, y, { width: header.width, continued: true, lineBreak: false });
    doc.font('Helvetica').fontSize(9.6).fillColor('#0F172A')
      .text(` ${value}`, {
        width: Math.max(0, header.width - labelWidth),
        lineBreak: true
      });
    return lineHeight;
  };

  const renderTableCell = (x, y, width, item, options = {}) => {
    const label = String(item?.label || '').trim();
    const valueText = String(item?.value ?? '').trim();
    const hasValue = Boolean(valueText && valueText !== '-');
    const fullText = hasValue ? `${label}-${valueText}` : label;
    const innerWidth = Math.max(0, width - 14);
    const minHeight = options.minHeight || 28;
    const paddingX = 5;
    const paddingY = 3;
    const textHeight = Math.max(doc.heightOfString(fullText, { width: innerWidth }), doc.heightOfString('Ag', { width: innerWidth }));
    const cellHeight = Math.max(minHeight, textHeight + (paddingY * 2));
    const verticalOffset = options.verticalOffset || 0;
    const textY = y + Math.max(0, (cellHeight - textHeight) / 2) + verticalOffset;

    doc.rect(x, y, width, cellHeight).lineWidth(0.8).strokeColor('#111111').stroke();
    doc.font('Helvetica-Bold').fontSize(options.labelFontSize || 8).fillColor('#9F174D')
      .text(label, x + paddingX, textY, {
        width: innerWidth,
        continued: hasValue,
        lineBreak: false
      });
    if (hasValue) {
      doc.font('Helvetica').fontSize(options.valueFontSize || 9.1).fillColor('#0F172A')
        .text(`-${valueText}`, {
          width: innerWidth,
          lineBreak: true
        });
    }
    return cellHeight;
  };

  const renderAddressLine = (y, label, value) => {
    const labelText = `${label} :`;
    const labelWidth = doc.widthOfString(labelText);
    const textWidth = Math.max(0, header.width - labelWidth);
    const textHeight = Math.max(doc.heightOfString(`${labelText} ${value}`, { width: header.width }), 11);
    doc.font('Helvetica-Bold').fontSize(9.6).fillColor('#9F174D')
      .text(labelText, header.left, y, { width: header.width, continued: true, lineBreak: false });
    doc.font('Helvetica').fontSize(9.6).fillColor('#0F172A')
      .text(` ${value}`, {
        width: textWidth,
        align: 'left',
        lineBreak: true
      });
    return textHeight;
  };

  let y = header.bodyTop;
  y += renderTopLine(y, 'Customer Name', customerNameText) + 1;
  y += renderAddressLine(y, 'Customer Address', customerAddressText) + 10;

  const tableRows = [
    [
      { label: 'Contract Number', value: job.contractNumber || job.invoiceNumber || job.contractId || job.invoiceId },
      { label: 'Contract Period', value: contractRange }
    ],
    [
      { label: 'Job Number', value: jobCardNumber },
      { label: 'Visit No.', value: formatVisitOrdinalLabel(job.scheduleVisit || job.serviceNumber || job.visitNumber || job.visitNo || job.visit || '') }
    ],
    [
      { label: 'Service Start Time', value: serviceStart },
      { label: 'Service End Time', value: serviceEnd }
    ],
    [
      { label: 'Service Name', value: serviceName },
      { label: 'Technician Name', value: technicianName }
    ],
    [
      {
        label: 'Customer Representative(at the time of Service)',
        value: formatRepresentativeDisplay(customerRepresentativeName, customerRepresentativeMobile)
      }
    ]
  ];

  const rowGap = 0;
  const colGap = 0;
  const colWidth = header.width / 2;
  for (const row of tableRows) {
    const rowTop = y;
    if (row.length === 1) {
      const cellHeight = renderTableCell(header.left, rowTop, header.width, row[0], {
        minHeight: 30,
        labelFontSize: 8,
        valueFontSize: 9.1,
        verticalOffset: -1
      });
      y = rowTop + cellHeight + rowGap;
      continue;
    }
    const leftHeight = renderTableCell(header.left, rowTop, colWidth - colGap / 2, row[0], { minHeight: 28 });
    const rightHeight = renderTableCell(header.left + colWidth + colGap / 2, rowTop, colWidth - colGap / 2, row[1], { minHeight: 28 });
    y = rowTop + Math.max(leftHeight, rightHeight) + rowGap;
  }

  const sitePhotoSources = [
    job.beforePhoto || job.before_photo_url || '',
    job.afterPhoto || job.after_photo_url || ''
  ].map((value) => String(value || '').trim());
  const sitePhotos = await Promise.all(sitePhotoSources.map((source) => (
    source ? loadJobPdfLogoBuffer(source) : Promise.resolve('')
  )));
  const validSitePhotos = sitePhotos
    .map((buffer, index) => ({ buffer, index }))
    .filter(({ buffer }) => Boolean(buffer));
  const hasSitePhotos = validSitePhotos.length > 0;
  if (hasSitePhotos) {
    y += 10;
    y = ensureJobCardSpace(y, 112);
    y = renderSectionTitle(y, 'Site Photos');
    const photoGap = 12;
    const singlePhotoWidth = header.width;
    const photoBoxHeight = 84;
    const renderPhotoBox = (x, width, label, buffer) => {
      doc.roundedRect(x, y, width, photoBoxHeight, 8).lineWidth(0.8).strokeColor('#E2E8F0').stroke();
      doc.font('Helvetica-Bold').fontSize(8.4).fillColor('#9F174D').text(label, x + 10, y + 8, { width: width - 20 });
      if (buffer) {
        try {
          doc.image(buffer, x + 10, y + 24, { fit: [width - 20, 46], align: 'center', valign: 'center' });
        } catch (_error) {
          doc.font('Helvetica').fontSize(8.8).fillColor('#64748B').text('-', x + 10, y + 40, { width: width - 20, align: 'center' });
        }
      } else {
        doc.font('Helvetica').fontSize(8.8).fillColor('#64748B').text('-', x + 10, y + 40, { width: width - 20, align: 'center' });
      }
    };
    if (validSitePhotos.length === 1) {
      const photo = validSitePhotos[0];
      renderPhotoBox(header.left, singlePhotoWidth, photo.index === 0 ? 'Before Service Photo' : 'After Service Photo', photo.buffer);
      y += photoBoxHeight + 8;
    } else {
      const photoWidth = (header.width - photoGap) / 2;
      renderPhotoBox(header.left, photoWidth, 'Before Service Photo', sitePhotos[0]);
      renderPhotoBox(header.left + photoWidth + photoGap, photoWidth, 'After Service Photo', sitePhotos[1]);
      y += photoBoxHeight + 8;
    }
  }
  const pestInfestationLevelText = `Pest Infestation Level-${pdfValue(job.infestationLevel || job.infestation_level || '-')}`;
  if (technicianRemarksText || pestInfestationLevelText) {
    y += 4;
    y = renderSectionTitle(y, 'Observations & Remarks');
    const remarksInnerWidth = header.width - 20;
    const technicianRemarksLine = technicianRemarksText
      ? `Technician Remarks-${technicianRemarksText}`
      : 'Technician Remarks-';
    const technicianRemarksLineHeight = Math.max(
      doc.heightOfString(technicianRemarksLine, { width: remarksInnerWidth }),
      13
    );
    const pestLevelLineHeight = Math.max(
      doc.heightOfString(pestInfestationLevelText, { width: remarksInnerWidth }),
      11
    );
    const remarksHeight = technicianRemarksLineHeight + pestLevelLineHeight + 20;
    const remarksPaddingTop = 5;
    doc.roundedRect(header.left, y, header.width, remarksHeight, 8).lineWidth(0.8).strokeColor('#E2E8F0').stroke();
    doc.font('Helvetica-Bold').fontSize(8.2).fillColor('#9F174D').text('Technician Remarks-', header.left + 10, y + remarksPaddingTop, {
      width: remarksInnerWidth,
      continued: Boolean(technicianRemarksText),
      lineBreak: false
    });
    if (technicianRemarksText) {
      doc.font('Helvetica').fontSize(9).fillColor('#0F172A').text(technicianRemarksText, {
        width: remarksInnerWidth,
        lineBreak: true
      });
    }
    doc.font('Helvetica-Bold').fontSize(8.2).fillColor('#9F174D').text('Pest Infestation Level-', header.left + 10, y + technicianRemarksLineHeight + 10, {
      width: remarksInnerWidth,
      continued: true,
      lineBreak: false
    });
    doc.font('Helvetica').fontSize(9).fillColor('#0F172A').text(pdfValue(job.infestationLevel || job.infestation_level || '-'), {
      width: remarksInnerWidth,
      lineBreak: true
    });
    y += remarksHeight + 8;
  }

  const sigBoxHeight = 92;
  const sigGap = 12;
  const sigBoxWidth = (header.width - sigGap) / 2;
  const renderSignatureBox = (x, label, buffer) => {
    doc.roundedRect(x, y, sigBoxWidth, sigBoxHeight, 8).lineWidth(0.8).strokeColor('#E2E8F0').stroke();
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#9F174D').text(label, x + 10, y + 8, { width: sigBoxWidth - 20 });
    if (buffer) {
      try {
        doc.image(buffer, x + 10, y + 24, { fit: [sigBoxWidth - 20, 48], align: 'center', valign: 'center' });
      } catch (_error) {
        doc.font('Helvetica').fontSize(8.8).fillColor('#64748B').text('-', x + 10, y + 40, { width: sigBoxWidth - 20, align: 'center' });
      }
    } else {
      doc.font('Helvetica').fontSize(8.8).fillColor('#64748B').text('-', x + 10, y + 40, { width: sigBoxWidth - 20, align: 'center' });
    }
  };
  const hasSignatures = Boolean(signatureBuffer || technicianSignatureBuffer);
  if (hasSignatures) {
    y += 8;
    y = renderSectionTitle(y, 'Signatures');
    renderSignatureBox(header.left, 'Customer Signature', signatureBuffer);
    renderSignatureBox(header.left + sigBoxWidth + sigGap, 'Technician Signature', technicianSignatureBuffer);
    y += sigBoxHeight + 14;
  }
  const footerTop = doc.page.height - doc.page.margins.bottom - 28;
  doc.font('Helvetica').fontSize(8.4).fillColor('#64748B').text(`Generated by SKUAS CRM`, header.left, footerTop, { width: header.width, align: 'left' });
  doc.text(`Generated on: ${formatIndiaDateTime(new Date())}`, header.left, footerTop + 10, { width: header.width, align: 'left' });

  doc.end();
  } catch (error) {
    reject(error);
  }
  });
};

const buildContractJobCardSummaryPdfBuffer = async ({ invoice = {}, jobs = [], settings = {} }) => {
  const doc = new PDFDocument({ size: 'A4', margin: 42 });
  const chunks = [];
  return new Promise(async (resolve, reject) => {
  try {
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const header = renderJobCardHeader(doc, settings, 'CONTRACT SERVICE HISTORY', { prefix: 'CONTRACT JOB PDF', logLogo: false });
  const completedJobs = (Array.isArray(jobs) ? jobs : []).filter((job) => String(job?.status || '').trim().toLowerCase() === 'completed');
  const contractWindow = deriveInvoiceContractWindow(invoice);
  const uniqueServiceNames = Array.from(new Set(completedJobs.map((job) => String(job.serviceName || job.service_type || job.serviceType || '').trim()).filter(Boolean))).join(', ') || contractWindow.serviceType || '-';
  const scheduledServices = buildServiceScheduleEntries(invoice);
  const totalScheduled = scheduledServices.length > 0 ? scheduledServices.length : (Array.isArray(invoice?.items) ? invoice.items.reduce((sum, line) => sum + Math.max(0, Number(line?.totalServices || 0)), 0) : 0);
  const totalCompleted = completedJobs.length;
  const pendingServices = Math.max(totalScheduled - totalCompleted, 0);
  const mobileNumber = String(invoice.mobileNumber || invoice.mobile || invoice.whatsappNumber || '').trim() || (completedJobs[0] ? String(completedJobs[0].mobileNumber || completedJobs[0].mobile || completedJobs[0].phone || '').trim() : '');
  const representativeName = String(
    completedJobs[0]?.customerRepresentativeName
    || completedJobs[0]?.customer_representative_name
    || invoice.contactPersonName
    || invoice.contactPerson
    || invoice.contact_person_name
    || invoice.customerName
    || ''
  ).trim() || '-';
  const representativeMobile = String(
    completedJobs[0]?.customerRepresentativeMobile
    || completedJobs[0]?.customer_representative_mobile
    || invoice.contactPersonMobile
    || invoice.mobileNumber
    || invoice.mobile
    || invoice.whatsappNumber
    || ''
  ).trim() || '-';
  const address = joinPdfAddress(invoice.shippingAddress, invoice.serviceAddress, invoice.billingAddress, completedJobs[0]?.address, completedJobs[0]?.premiseAddress, completedJobs[0]?.areaName, completedJobs[0]?.city, completedJobs[0]?.state, completedJobs[0]?.pincode);
    const serviceMaterialMap = await loadServiceMaterialUsageMap(completedJobs.map((job) => job._id));
    const getMaterialsForJob = (job) => {
      const fromTable = serviceMaterialMap.get(String(job._id || '').trim()) || [];
      const tableRows = normalizePdfChemicalRows(fromTable);
      return tableRows.length > 0 ? tableRows : normalizePdfChemicalRowsFromJob(job);
    };
    const signatureBufferForJob = async (job) => loadJobPdfLogoBuffer(
      job.customerSignature
      || job.customer_signature_url
      || job.customer_signature
      || job.signature
      || job.signatureUrl
      || ''
    );
    const technicianSignatureBufferForJob = async (job) => loadJobPdfLogoBuffer(
      job.technicianSignature
      || job.technician_signature_url
      || job.technician_signature
      || job.technicianSignatureUrl
      || ''
    );

    const renderSectionTitle = (y, text) => {
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#9F174D').text(text, header.left, y, { width: header.width, align: 'left' });
      return y + 13;
    };

    let y = header.bodyTop;
    const overviewRows = [
      ['Contract Number', invoice.invoiceNumber || invoice.contractNumber || '-'],
      ['Customer Name', invoice.customerName || completedJobs[0]?.customerName || '-'],
      ['Customer Representative', representativeName],
      ['Representative Mobile', representativeMobile],
      ['Address', address],
      ['Service Name', uniqueServiceNames],
      ['Contract Start Date', formatPdfDate(contractWindow.contractStartDate || invoice.contractStartDate || invoice.servicePeriodStart)],
      ['Contract End Date', formatPdfDate(contractWindow.contractEndDate || invoice.contractEndDate || invoice.servicePeriodEnd)],
      ['Frequency', pdfValue(invoice.frequency || invoice.serviceFrequency || (scheduledServices.length > 1 ? `${scheduledServices.length} Visits` : '-'))],
      ['Total Services', pdfValue(totalScheduled)],
      ['Completed Services', pdfValue(totalCompleted)],
      ['Pending Services', pdfValue(pendingServices)]
    ];
    const renderOverviewRow = (rowY, leftField, rightField = null) => {
      const rowHeight = 22;
      const gap = 0;
      const leftWidth = rightField ? Math.floor(header.width * 0.5) : header.width;
      const rightWidth = rightField ? header.width - leftWidth - gap : 0;
      const renderItem = (cellX, label, value, cellW) => {
        const cellPaddingX = 8;
        const labelText = `${String(label || '').trim()}:`;
        const valueText = pdfValue(value);
        const labelWidth = Math.max(96, Math.min(120, Math.floor(cellW * 0.38)));
        doc.font('Helvetica-Bold').fontSize(8.6).fillColor('#9F174D').text(labelText, cellX + cellPaddingX, rowY + 2, {
          width: labelWidth,
          ellipsis: true,
          align: 'left'
        });
        doc.font('Helvetica').fontSize(9).fillColor('#0F172A').text(valueText, cellX + cellPaddingX + labelWidth + 4, rowY + 2, {
          width: Math.max(0, cellW - (cellPaddingX * 2) - labelWidth - 4),
          ellipsis: true,
          align: 'left'
        });
      };
      renderItem(header.left, leftField[0], leftField[1], leftWidth);
      if (rightField) renderItem(header.left + leftWidth + gap, rightField[0], rightField[1], rightWidth);
      return rowHeight;
    };
    for (let index = 0; index < overviewRows.length; index += 2) {
      const leftField = overviewRows[index];
      const rightField = overviewRows[index + 1] || null;
      const rowHeight = renderOverviewRow(y, leftField, rightField);
      y += rowHeight;
    }

    y += 10;
    y = renderSectionTitle(y, 'Service History');
    const tableX = header.left;
    const tableW = header.width;
    const cols = [
      { key: 'visitNo', label: 'Visit No.', width: 28 },
      { key: 'jobNumber', label: 'Job No.', width: 54 },
      { key: 'serviceDate', label: 'Date', width: 42 },
      { key: 'timeIn', label: 'Time In', width: 38 },
      { key: 'timeOut', label: 'Time Out', width: 38 },
      { key: 'technicianName', label: 'Technician', width: 52 },
      { key: 'infestationLevel', label: 'Infestation', width: 42 },
      { key: 'materialUsed', label: 'Material Used', width: 74 },
      { key: 'remarks', label: 'Remarks', width: 96 },
      { key: 'signatureStatus', label: 'Signature', width: tableW - (28 + 54 + 42 + 38 + 38 + 52 + 42 + 74 + 96) }
    ];
    const drawTableHeader = (rowY) => {
      let x = tableX;
      doc.font('Helvetica-Bold').fontSize(7.3).fillColor('#6B7280');
      cols.forEach((col) => {
        doc.rect(x, rowY, col.width, 18).lineWidth(0.55).strokeColor('#D9DEE8').stroke();
        doc.text(col.label, x + 3, rowY + 4, { width: col.width - 6, align: 'left' });
        x += col.width;
      });
    };
    const ordinalLabel = (value) => {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return String(value || '-');
      const mod100 = n % 100;
      if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
      const mod10 = n % 10;
      if (mod10 === 1) return `${n}st`;
      if (mod10 === 2) return `${n}nd`;
      if (mod10 === 3) return `${n}rd`;
      return `${n}th`;
    };
    const getServiceVisitLabel = (job, index) => {
      const visitLabel = ordinalLabel(job.scheduleVisit || index + 1 || '-');
      const serviceName = String(job.serviceName || job.service_type || job.serviceType || '').trim();
      if (!serviceName) return visitLabel;
      return `${visitLabel} ${serviceName}`.trim();
    };
    const drawTableRow = (rowY, job, index) => {
      const materials = getMaterialsForJob(job).map((row) => row.materialName).filter(Boolean).join(', ') || '-';
      const customerSigned = Boolean(job.customerSignature || job.customer_signature || job.customer_signature_url);
      const technicianSigned = Boolean(job.technicianSignature || job.technician_signature || job.technician_signature_url);
      const signatureStatus = customerSigned && technicianSigned
        ? 'Customer + Technician'
        : customerSigned
          ? 'Customer'
          : technicianSigned
            ? 'Technician'
            : '-';
      const values = [
        getServiceVisitLabel(job, index),
        resolveJobCardNumberForPdf(job, completedJobs),
        formatPdfDate(job.scheduledDate || job.serviceDate || job.createdAt),
        formatPdfTime(job.serviceStartTime || job.service_start_time || job.punchInTime),
        formatPdfTime(job.serviceEndTime || job.service_end_time || job.punchOutTime),
        pdfValue(job.technicianName || job.assignedTo || '-'),
        materials,
        pdfValue(job.infestationLevel || job.infestation_level || '-'),
        pdfValue(job.customerObservation || job.customer_observation || job.technicianRemarks || job.reviewRemarks || job.remarks || '-'),
        signatureStatus
      ];
      const heights = values.map((value, idx) => doc.heightOfString(pdfValue(value), { width: cols[idx].width - 6 }));
      const rowHeight = Math.max(24, Math.max(...heights) + 10);
      let x = tableX;
      doc.font('Helvetica').fontSize(7.5).fillColor('#0F172A');
      values.forEach((value, idx) => {
        const col = cols[idx];
        doc.rect(x, rowY, col.width, rowHeight).lineWidth(0.55).strokeColor('#D9DEE8').stroke();
        doc.text(pdfValue(value), x + 3, rowY + 5, { width: col.width - 6, align: 'left' });
        x += col.width;
      });
      return rowHeight;
    };
    const pageBottom = doc.page.height - doc.page.margins.bottom - 40;
    if (completedJobs.length === 0) {
      doc.rect(header.left, y, header.width, 24).lineWidth(0.55).strokeColor('#D9DEE8').stroke();
      doc.font('Helvetica').fontSize(9.6).fillColor('#64748B').text('No completed service visits found for this contract.', header.left + 8, y + 7, { width: header.width - 16 });
    } else {
      drawTableHeader(y);
      y += 22;
      completedJobs.forEach((job, index) => {
        const rowHeight = Math.max(24, doc.heightOfString(String(job.customerObservation || job.customer_observation || job.technicianRemarks || job.reviewRemarks || job.remarks || '-'), { width: 98 }) + 10);
        if (y + rowHeight > pageBottom) {
          doc.addPage();
          y = 48;
          drawTableHeader(y);
          y += 22;
        }
        const actualHeight = drawTableRow(y, job, index);
        y += actualHeight;
      });
    }

    const hasProofRows = completedJobs.some((job) => (
      Boolean(job.customerSignature || job.customer_signature || job.customer_signature_url)
      || Boolean(job.technicianSignature || job.technician_signature || job.technician_signature_url)
    ));

    if (hasProofRows) {
      y += 8;
      y = renderSectionTitle(y, 'Signature Proof');
      for (let index = 0; index < completedJobs.length; index += 1) {
        const job = completedJobs[index];
        const customerSig = await signatureBufferForJob(job);
        const technicianSig = await technicianSignatureBufferForJob(job);
        const proofHeight = 96;
        if (y + proofHeight > pageBottom) {
          doc.addPage();
          y = 48;
        }
        doc.roundedRect(header.left, y, header.width, proofHeight, 8).lineWidth(0.8).strokeColor('#E2E8F0').stroke();
        doc.font('Helvetica-Bold').fontSize(8.7).fillColor('#9F174D').text(`Visit Date: ${formatPdfDate(job.scheduledDate || job.serviceDate || job.createdAt)}`, header.left + 10, y + 8, { width: header.width - 20 });
        const thumbWidth = (header.width - 30) / 2;
        const renderThumb = (x, label, buffer) => {
          doc.font('Helvetica-Bold').fontSize(8).fillColor('#334155').text(label, x, y + 24, { width: thumbWidth });
          if (buffer) {
            try {
              doc.image(buffer, x, y + 38, { fit: [thumbWidth, 40], align: 'left', valign: 'center' });
            } catch (_error) {
              doc.font('Helvetica').fontSize(8).fillColor('#64748B').text('-', x, y + 52, { width: thumbWidth });
            }
          } else {
            doc.font('Helvetica').fontSize(8).fillColor('#64748B').text('-', x, y + 52, { width: thumbWidth });
          }
        };
        renderThumb(header.left + 10, 'Customer Signature', customerSig);
        renderThumb(header.left + thumbWidth + 20, 'Technician Signature', technicianSig);
        y += proofHeight + 10;
      }
    }

    doc.end();
  } catch (error) {
    reject(error);
  }
  });
};

const buildContractJobCardPdfBuffer = (...args) => buildContractJobCardSummaryPdfBuffer(...args);

const normalizePdfReference = (value) => String(value || '').trim();
const normalizePdfReferenceLoose = (value) => normalizePdfReference(value).toLowerCase().replace(/[^a-z0-9]+/g, '');

const matchesPdfReference = (candidate, reference) => {
  const left = normalizePdfReference(candidate);
  const right = normalizePdfReference(reference);
  if (!left || !right) return false;
  if (left === right || left.toLowerCase() === right.toLowerCase()) return true;
  const leftLoose = normalizePdfReferenceLoose(left);
  const rightLoose = normalizePdfReferenceLoose(right);
  return Boolean(leftLoose && rightLoose && leftLoose === rightLoose);
};

const findInvoiceByPdfReference = (invoices = [], reference = '') => {
  const ref = normalizePdfReference(reference);
  if (!ref) return null;
  const lowerRef = ref.toLowerCase();
  const looseRef = normalizePdfReferenceLoose(ref);
  return (Array.isArray(invoices) ? invoices : []).find((entry) => {
    const candidates = [
      entry?._id,
      entry?.invoiceId,
      entry?.invoiceNumber,
      entry?.invoiceNo,
      entry?.invoice_no,
      entry?.contractId,
      entry?.contractNumber,
      entry?.contractNo,
      entry?.payload?.invoiceNumber,
      entry?.payload?.invoice_number,
      entry?.payload?.invoiceNo,
      entry?.payload?.contractNo,
      entry?.payload?.contractNumber,
      entry?.payload?.contractId
    ];
    return candidates.some((candidate) => {
      const value = normalizePdfReference(candidate);
      if (!value) return false;
      if (value === ref || value.toLowerCase() === lowerRef) return true;
      return normalizePdfReferenceLoose(value) === looseRef;
    });
  }) || null;
};

const findJobByPdfReference = (jobs = [], reference = '') => {
  const ref = normalizePdfReference(reference);
  if (!ref) return null;
  const lowerRef = ref.toLowerCase();
  return (Array.isArray(jobs) ? jobs : []).find((entry) => {
    const candidates = [
      entry?._id,
      entry?.jobCardNumber,
      entry?.job_card_number,
      entry?.jobNumber,
      entry?.jobNo,
      entry?.job_number,
      entry?.contractId,
      entry?.invoiceId,
      entry?.contractNumber,
      entry?.contractNo,
      entry?.invoiceNumber,
      entry?.invoiceNo
    ];
    return candidates.some((candidate) => {
      const value = normalizePdfReference(candidate);
      return value && (value === ref || value.toLowerCase() === lowerRef);
    });
  }) || null;
};

const allowedAttendanceStatus = new Set(['present', 'absent', 'leave', 'half-day', 'weekly-off']);
const attendanceTimePattern = /^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/;
const attendanceLeaveTypeAliases = new Map([
  ['cl', 'Casual Leave (CL)'],
  ['sl', 'Sick Leave (SL)'],
  ['lwp', 'Unpaid Leave (LWP)'],
  ['casual leave', 'Casual Leave (CL)'],
  ['casual leave (cl)', 'Casual Leave (CL)'],
  ['sick leave', 'Sick Leave (SL)'],
  ['sick leave (sl)', 'Sick Leave (SL)'],
  ['paid leave', 'Paid Leave'],
  ['earned leave', 'Paid Leave'],
  ['unpaid leave', 'Unpaid Leave (LWP)'],
  ['unpaid leave (lwp)', 'Unpaid Leave (LWP)'],
  ['half day leave', 'Half Day Leave'],
  ['half day', 'Half Day Leave'],
  ['weekly off', 'Weekly Off'],
  ['public holiday', 'Public Holiday'],
  ['outdoor duty', 'Outdoor Duty'],
  ['absent', 'Absent']
]);

const normalizeAttendanceStatus = (value) => {
  const raw = String(value || '').trim().toLowerCase();
  if (allowedAttendanceStatus.has(raw)) return raw;
  return 'absent';
};

const normalizeAttendanceTime = (value) => {
  const raw = String(value || '').trim();
  return attendanceTimePattern.test(raw) ? raw.slice(0, 5) : '';
};

const normalizeAttendanceLeaveType = (value) => {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return attendanceLeaveTypeAliases.get(raw.toLowerCase()) || raw;
};

const normalizeAttendanceSource = (value) => {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (lower === 'manual_admin' || lower === 'manual admin') return 'admin';
  if (lower === 'technician_app') return 'technician_app';
  if (lower === 'sales_app') return 'sales_app';
  if (lower === 'self') return 'self';
  return raw;
};

const resolveAttendanceSource = ({ source, actorName, portalRole, employeeName }) => {
  const normalizedSource = normalizeAttendanceSource(source);
  if (normalizedSource) {
    if (normalizedSource === 'admin') return 'admin';
    if (normalizedSource === 'self') return String(actorName || employeeName || 'self').trim() || 'self';
    return normalizedSource;
  }

  const actor = String(actorName || '').trim();
  const role = String(portalRole || '').trim().toLowerCase();
  if (!actor || actor.toLowerCase() === 'admin' || role === 'admin' || role.includes('admin')) {
    return 'admin';
  }
  if (role.includes('technician') || role.includes('sales')) {
    return actor || String(employeeName || 'self').trim() || 'self';
  }
  return actor || 'admin';
};

const normalizeAttendanceMapUrl = (value, latitude, longitude) => {
  const raw = String(value || '').trim();
  if (raw) return raw;
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '';
  return `https://www.google.com/maps?q=${lat},${lng}`;
};

const toMinutesFromTime = (value) => {
  const normalized = normalizeAttendanceTime(value);
  if (!normalized) return null;
  const [hours, mins] = normalized.split(':').map(Number);
  if (!Number.isFinite(hours) || !Number.isFinite(mins)) return null;
  return (hours * 60) + mins;
};

const computeWorkingHours = ({ status, checkIn, checkOut }) => {
  if (status === 'absent' || status === 'weekly-off' || status === 'leave') return 0;
  const inMins = toMinutesFromTime(checkIn);
  const outMins = toMinutesFromTime(checkOut);
  if (inMins === null || outMins === null || outMins <= inMins) return 0;
  const rawHours = (outMins - inMins) / 60;
  const clampedHours = status === 'half-day' ? Math.min(rawHours, 4) : rawHours;
  return Number(clampedHours.toFixed(2));
};

const sanitizeAttendanceRecord = (raw = {}) => {
  const status = normalizeAttendanceStatus(raw.status);
  const rawSource = String(raw.source || raw.source_label || raw.source_type || raw.sourceType || '').trim();
  const source = normalizeAttendanceSource(rawSource);
  const isSelfServiceSource = source === 'self' || source === 'technician_app' || source === 'sales_app';
  const defaultCheckIn = status === 'present' && !isSelfServiceSource ? '09:00' : '';
  const defaultCheckOut = status === 'present' && !isSelfServiceSource ? '17:00' : '';
  const checkIn = normalizeAttendanceTime(raw.checkIn || defaultCheckIn);
  const checkOut = normalizeAttendanceTime(raw.checkOut || defaultCheckOut);
  const rawWorkingMinutes = Number(raw.workingMinutes ?? raw.working_minutes);
  const rawWorkingHours = Number(raw.workingHours ?? raw.working_hours);
  const computedWorkingHours = computeWorkingHours({ status, checkIn, checkOut });
  const workingHours = Number.isFinite(rawWorkingMinutes) && rawWorkingMinutes > 0
    ? Number((rawWorkingMinutes / 60).toFixed(2))
    : (Number.isFinite(rawWorkingHours) && rawWorkingHours > 0 ? rawWorkingHours : computedWorkingHours);
  const punchInLatitude = raw.punchInLatitude ?? raw.punch_in_latitude ?? null;
  const punchInLongitude = raw.punchInLongitude ?? raw.punch_in_longitude ?? null;
  const punchOutLatitude = raw.punchOutLatitude ?? raw.punch_out_latitude ?? null;
  const punchOutLongitude = raw.punchOutLongitude ?? raw.punch_out_longitude ?? null;
  return {
    _id: String(raw._id || `ATT-${Date.now()}`),
    employeeId: String(raw.employeeId || '').trim(),
    employeeCode: String(raw.employeeCode || '').trim(),
    employeeName: String(raw.employeeName || '').trim(),
    date: String(raw.date || '').trim(),
    status,
    checkIn,
    checkOut,
    leaveType: normalizeAttendanceLeaveType(raw.leaveType || raw.leave_type),
    leaveReason: String(raw.leaveReason || '').trim(),
    notes: String(raw.notes || '').trim(),
    source,
    punchInLatitude: punchInLatitude === null || punchInLatitude === '' ? null : Number(punchInLatitude),
    punchInLongitude: punchInLongitude === null || punchInLongitude === '' ? null : Number(punchInLongitude),
    punchInAccuracy: raw.punchInAccuracy ?? raw.punch_in_accuracy ?? null,
    punchInAddress: String(raw.punchInAddress || raw.punch_in_address || '').trim(),
    punchInMapUrl: normalizeAttendanceMapUrl(raw.punchInMapUrl || raw.punch_in_map_url, punchInLatitude, punchInLongitude),
    punchOutLatitude: punchOutLatitude === null || punchOutLatitude === '' ? null : Number(punchOutLatitude),
    punchOutLongitude: punchOutLongitude === null || punchOutLongitude === '' ? null : Number(punchOutLongitude),
    punchOutAccuracy: raw.punchOutAccuracy ?? raw.punch_out_accuracy ?? null,
    punchOutAddress: String(raw.punchOutAddress || raw.punch_out_address || '').trim(),
    punchOutMapUrl: normalizeAttendanceMapUrl(raw.punchOutMapUrl || raw.punch_out_map_url, punchOutLatitude, punchOutLongitude),
    editedBy: String(raw.editedBy || raw.edited_by || '').trim(),
    editedAt: String(raw.editedAt || raw.edited_at || '').trim(),
    editReason: String(raw.editReason || raw.edit_reason || '').trim(),
    workingMinutes: Number.isFinite(rawWorkingMinutes) && rawWorkingMinutes >= 0 ? rawWorkingMinutes : Math.round(workingHours * 60),
    workingHours,
    updatedAt: raw.updatedAt || new Date().toISOString()
  };
};

app.get('/api/dashboard/summary', async (req, res) => {
  const now = Date.now();
  if (dashboardSummaryCache && (now - dashboardSummaryCachedAt) < DASHBOARD_SUMMARY_TTL_MS) {
    return res.json(dashboardSummaryCache);
  }

  if (canUseMysql()) {
    try {
      const [rows, customers] = await Promise.all([
        dbQuery(`
        SELECT
          (SELECT COUNT(*) FROM leads) AS leadsCount,
          (SELECT COUNT(*) FROM employees) AS employeesCount,
          (SELECT COUNT(*) FROM jobs) AS jobsCount,
          (SELECT COUNT(*) FROM invoices) AS invoicesCount,
          (SELECT COALESCE(SUM(total_amount), 0) FROM invoices) AS invoicesTotalAmount
      `),
        loadCustomersForContext()
      ]);
      const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      const summary = {
        leadsCount: Number(row?.leadsCount || 0),
        customersCount: countActiveCustomers(customers),
        employeesCount: Number(row?.employeesCount || 0),
        jobsCount: Number(row?.jobsCount || 0),
        invoicesCount: Number(row?.invoicesCount || 0),
        invoicesTotalAmount: Number(row?.invoicesTotalAmount || 0),
        source: 'mysql',
        cachedAt: new Date().toISOString()
      };
      dashboardSummaryCache = summary;
      dashboardSummaryCachedAt = now;
      return res.json(summary);
    } catch (error) {
      if (process.env.NODE_ENV !== 'production') {
        return res.status(500).json({ error: error.message });
      }
      console.error('Dashboard summary MySQL failed, using emergency JSON fallback:', error.message);
    }
  }

  const fallback = {
    leadsCount: readJsonFile(leadsFile, []).length,
    customersCount: countActiveCustomers(readJsonFile(customersFile, [])),
    employeesCount: readJsonFile(employeesFile, []).length,
    jobsCount: readJsonFile(jobsFile, []).length,
    invoicesCount: readJsonFile(invoicesFile, []).length,
    invoicesTotalAmount: readJsonFile(invoicesFile, []).reduce((sum, invoice) => sum + Number(invoice?.totalAmount || invoice?.amount || 0), 0),
    source: 'json-fallback',
    cachedAt: new Date().toISOString()
  };
  dashboardSummaryCache = fallback;
  dashboardSummaryCachedAt = now;
  return res.json(fallback);
});

const buildPortalLoginUser = (user = {}) => ({
  id: String(user.id || user.employeeId || '').trim(),
  employeeId: String(user.employeeId || user.id || '').trim(),
  employeeCode: String(user.employeeCode || '').trim(),
  name: String(user.name || 'User').trim(),
  role: String(user.role || 'Employee').trim(),
  type: String(user.type || 'employee').trim()
});

const resolveEmployeeLoginRecord = async (mobile) => {
  const normalizedMobile = normalizeIndianMobileNumber(mobile);
  if (!normalizedMobile) return null;

  if (canUseMysql()) {
    try {
      const employee = await withMysqlConnection(async (conn) => {
        await ensureEmployeeAuthColumns(conn);
        const [rows] = await conn.query(
          `SELECT id, external_id, emp_code, first_name, last_name, role, role_name, mobile, password, email, portal_password, city, pincode, profile_photo, present_address, salary, joining_date, employment_status, resignation_date, status, payload
           FROM employees
           WHERE REPLACE(REPLACE(REPLACE(COALESCE(mobile, ''), ' ', ''), '-', ''), '+91', '') = ?
           LIMIT 1`,
          [normalizedMobile]
        );
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) return null;
        let payload = {};
        if (row.payload && typeof row.payload === 'object') payload = row.payload;
        if (typeof row.payload === 'string') {
          try { payload = JSON.parse(row.payload); } catch { payload = {}; }
        }
        return {
          ...payload,
          _id: String(payload._id ?? row.external_id ?? row.id ?? '').trim(),
          empCode: String(payload.empCode ?? row.emp_code ?? '').trim(),
          firstName: String(payload.firstName ?? row.first_name ?? '').trim(),
          lastName: String(payload.lastName ?? row.last_name ?? '').trim(),
          role: String(payload.role ?? row.role ?? '').trim(),
          roleName: String(payload.roleName ?? row.role_name ?? '').trim(),
          mobile: String(payload.mobile ?? row.mobile ?? '').trim(),
          portalPassword: firstNonEmptyText(row.password, row.portal_password, payload.portalPassword, payload.password, payload.loginPassword, payload.empPassword),
          webPortalAccessEnabled: toBooleanFlag(payload.webPortalAccessEnabled ?? payload.portalAccess ?? row.status),
          portalAccess: payload.portalAccess ?? row.status ?? '',
          appAccessEnabled: toBooleanFlag(payload.appAccessEnabled),
          email: String(payload.email ?? payload.emailId ?? row.email ?? '').trim(),
          employmentStatus: normalizeEmploymentStatus(payload.employmentStatus ?? row.employment_status ?? (payload.resignationDate || payload.resignation_date ? 'Resigned' : 'Active'), 'Active'),
          resignationDate: normalizeDateOnly(payload.resignationDate ?? row.resignation_date ?? '')
        };
      });
      if (employee) return employee;
    } catch (error) {
      console.error('Portal employee login lookup failed:', error.message);
    }
  }

  const employees = readJsonFile(employeesFile, []);
  return (Array.isArray(employees) ? employees : []).find((entry) => normalizeIndianMobileNumber(entry?.mobile || '') === normalizedMobile) || null;
};

app.get('/api/public/settings', async (req, res) => {
  try {
    const settings = await readSettingsFromMysql();
    return res.json(publicBranding(normalizeJobPdfSettings(settings, req)));
  } catch (error) {
    try {
      return res.json(publicBranding(normalizeJobPdfSettings(readSettings(), req)));
    } catch (fallbackError) {
      console.error('Failed to fetch public settings:', fallbackError.message);
      return res.status(500).json({ error: 'Failed to fetch settings' });
    }
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '').trim();
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }
    if (PORTAL_AUTH_SECRET.length < 32) {
      return res.status(500).json({ error: 'Portal auth secret is not configured on the server.' });
    }

    const settings = await readSettingsFromMysql().catch(() => readSettings());
    const expectedUsername = String(settings.adminUsername || 'admin').trim() || 'admin';
    const expectedPassword = String(settings.adminPassword || '').trim();
    const normalizedMobile = normalizeIndianMobileNumber(username);
    let user = null;

    if (username === expectedUsername && await verifyPassword(password, expectedPassword)) {
      user = buildPortalLoginUser({
        id: 'admin',
        employeeId: 'admin',
        name: 'Admin',
        role: 'Admin',
        type: 'admin'
      });
    } else if (normalizedMobile.length === 10) {
      const employee = await resolveEmployeeLoginRecord(normalizedMobile);
      const hasPortalAccess = Boolean(
        employee?.webPortalAccessEnabled
        || employee?.portalAccess === 'Yes'
        || employee?.portalAccess === true
        || employee?.appAccessEnabled
        || String(employee?.role || '').toLowerCase().includes('technician')
        || String(employee?.role || '').toLowerCase().includes('sales')
      );
      const employeeActive = normalizeEmploymentStatus(employee?.employmentStatus ?? employee?.employment_status ?? 'Active', 'Active') === 'Active';
      const employeePassword = String(employee?.portalPassword || '').trim();
      if (employee && employeeActive && hasPortalAccess && employeePassword && await verifyPassword(password, employeePassword)) {
        const employeeName = [employee.firstName, employee.lastName].filter(Boolean).join(' ').trim() || employee.empCode || 'Employee';
        user = buildPortalLoginUser({
          id: employee._id || employee.empCode || normalizedMobile,
          employeeId: employee._id || employee.empCode || normalizedMobile,
          employeeCode: employee.empCode || '',
          name: employeeName,
          role: employee.role || 'Employee',
          type: 'employee'
        });
      }
    }

    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    user.sessionVersion = sessionRevocations?.getVersion(user) || 1;
    const token = createPortalSession({ user, secret: PORTAL_AUTH_SECRET, ttlMs: PORTAL_AUTH_TTL_MS });
    res.setHeader('Set-Cookie', buildPortalAuthCookie(token, buildPortalCookieOptions(req)));
    return res.json({ success: true, user });
  } catch (error) {
    console.error('Portal login failed:', error.message);
    return res.status(500).json({ error: 'Unable to login right now' });
  }
});

app.get('/api/auth/me', (req, res) => {
  if (!req.portalUser) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return res.json({ user: req.portalUser });
});

app.post('/api/auth/logout', (req, res) => {
  if (req.portalUser) sessionRevocations?.revokeUser(req.portalUser, 'logout');
  res.setHeader('Set-Cookie', buildClearPortalAuthCookie(PORTAL_AUTH_COOKIE_NAME, buildPortalCookieOptions(req).domain));
  return res.json({ success: true });
});

app.post('/api/auth/revoke-sessions', (req, res) => {
  if (!security.isAdmin(req.portalUser)) return res.status(403).json({ error: 'Administrator access required' });
  const target = req.body?.target && typeof req.body.target === 'object'
    ? req.body.target
    : {
        type: req.body?.type || 'employee',
        id: req.body?.id || req.body?.employeeId || req.body?.employeeCode,
        employeeId: req.body?.employeeId || req.body?.id,
        employeeCode: req.body?.employeeCode,
        role: req.body?.role || 'Employee'
      };
  if (!target.id && !target.employeeId && !target.employeeCode) return res.status(400).json({ error: 'Target identity is required' });
  const entry = sessionRevocations?.revokeUser(target, 'admin_forced_logout');
  return res.json({ success: true, sessionVersion: entry?.sessionVersion || 1 });
});

app.get('/api/settings', async (req, res) => {
  try {
    const settings = await readSettingsFromMysql();
    return res.json(maskClientSettings(normalizeJobPdfSettings(settings, req)));
  } catch (error) {
    console.error('Failed to fetch settings from MySQL:', error.message);
    return res.status(500).json({ error: 'Failed to fetch settings' });
  }
});

app.get('/api/public/google-maps-config', (_req, res) => {
  const googleMapsApiKey = String(
    process.env.GOOGLE_MAPS_BROWSER_API_KEY
    || process.env.VITE_GOOGLE_MAPS_API_KEY
    || ''
  ).trim();

  return res.json({
    googleMapsApiKey,
    googleMapsEnabled: Boolean(googleMapsApiKey)
  });
});

app.post('/api/settings', async (req, res) => {
  try {
    const current = await readSettingsFromMysql();
    const allowedKeys = new Set([...Object.keys(defaultSettings), ...Object.keys(current), 'currentPassword']);
    if (Object.keys(req.body || {}).some(key => !allowedKeys.has(key))) return res.status(400).json({ error: 'Unknown settings field' });
    const incoming = { ...(req.body || {}) };
    const adminPasswordChanged = Boolean(incoming.adminPassword);
    if (incoming.adminPassword) {
      if (!await verifyPassword(String(incoming.currentPassword || ''), String(current.adminPassword || ''))) return res.status(403).json({ error: 'Current password is incorrect' });
      incoming.adminPassword = await hashPassword(incoming.adminPassword);
    }
    delete incoming.currentPassword;
    const next = await saveSettingsToMysql(mergeSettingsForSave(current, incoming));
    if (adminPasswordChanged) sessionRevocations?.revokeUser({ type: 'admin', id: 'admin', employeeId: 'admin', role: 'Admin' }, 'admin_password_changed');
    return res.json({ message: 'Saved', settings: maskClientSettings(normalizeJobPdfSettings(next, req)) });
  } catch (error) {
    console.error('Failed to save settings to MySQL:', error.message);
    return res.status(500).json({ error: 'Failed to save settings' });
  }
});

app.post('/api/settings/save', async (req, res) => {
  try {
    const current = await readSettingsFromMysql();
    const allowedKeys = new Set([...Object.keys(defaultSettings), ...Object.keys(current), 'currentPassword']);
    if (Object.keys(req.body || {}).some(key => !allowedKeys.has(key))) return res.status(400).json({ error: 'Unknown settings field' });
    const incoming = { ...(req.body || {}) };
    const adminPasswordChanged = Boolean(incoming.adminPassword);
    if (incoming.adminPassword) {
      if (!await verifyPassword(String(incoming.currentPassword || ''), String(current.adminPassword || ''))) return res.status(403).json({ error: 'Current password is incorrect' });
      incoming.adminPassword = await hashPassword(incoming.adminPassword);
    }
    delete incoming.currentPassword;
    const next = await saveSettingsToMysql(mergeSettingsForSave(current, incoming));
    if (adminPasswordChanged) sessionRevocations?.revokeUser({ type: 'admin', id: 'admin', employeeId: 'admin', role: 'Admin' }, 'admin_password_changed');
    return res.json({ message: 'Saved', settings: maskClientSettings(normalizeJobPdfSettings(next, req)) });
  } catch (error) {
    console.error('Failed to save settings to MySQL:', error.message);
    return res.status(500).json({ error: 'Failed to save settings' });
  }
});

app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const incomingEmail = String(req.body?.email || '').trim().toLowerCase();
    if (!incomingEmail) {
      return res.status(400).json({ error: 'Email is required' });
    }
    if (incomingEmail !== MASTER_RESET_EMAIL) {
      return res.json({ message: 'If this email is authorized, an OTP will be sent.' });
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    const expiresAt = Date.now() + RESET_OTP_TTL_MS;
    resetOtpStore.set(incomingEmail, { otpHash: hashOtp(otp), expiresAt, attempts: 0 });

    const settings = await loadCurrentSettingsForNumbering();
    await sendPasswordResetOtpEmail({ settings, recipient: incomingEmail, otp });

    res.json({ message: 'If this email is authorized, an OTP will be sent.' });
  } catch (error) {
    console.error('Failed to send reset OTP:', error.message);
    res.status(500).json({ error: 'Could not send reset OTP. Check SMTP settings in backend.' });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  const incomingEmail = String(req.body?.email || '').trim().toLowerCase();
  const otp = String(req.body?.otp || '').trim();
  const newPassword = String(req.body?.newPassword || '').trim();

  if (!incomingEmail || !otp || !newPassword) {
    return res.status(400).json({ error: 'Email, OTP and new password are required' });
  }
  if (incomingEmail !== MASTER_RESET_EMAIL) {
    return res.status(403).json({ error: 'Only master email can reset admin password' });
  }
  if (newPassword.length < 10) {
    return res.status(400).json({ error: 'New password must be at least 10 characters' });
  }

  const saved = resetOtpStore.get(incomingEmail);
  if (!saved) {
    return res.status(400).json({ error: 'OTP not found. Request a new OTP.' });
  }
  if (Date.now() > saved.expiresAt) {
    resetOtpStore.delete(incomingEmail);
    return res.status(400).json({ error: 'OTP expired. Request a new OTP.' });
  }
  if (Number(saved.attempts || 0) >= 5) {
    resetOtpStore.delete(incomingEmail);
    return res.status(400).json({ error: 'Too many OTP attempts. Request a new OTP.' });
  }
  if (!safeTokenEqual(saved.otpHash, hashOtp(otp))) {
    saved.attempts = Number(saved.attempts || 0) + 1;
    resetOtpStore.set(incomingEmail, saved);
    return res.status(400).json({ error: 'Invalid OTP' });
  }

  const current = await loadCurrentSettingsForNumbering();
  const next = sanitizeSettings({
    ...current,
    adminPassword: await hashPassword(newPassword)
  });
  if (canUseMysql()) {
    await saveSettingsToMysql(next);
  } else {
    fs.writeFileSync(settingsFile, JSON.stringify(next, null, 2));
  }
  resetOtpStore.delete(incomingEmail);
  sessionRevocations?.revokeUser({ type: 'admin', id: 'admin', employeeId: 'admin', role: 'Admin' }, 'admin_password_reset');
  res.json({ message: 'Password reset successful' });
});

app.post('/api/settings/upload-dashboard-image', upload.single('dashboardImage'), security.validateUploadedFiles, (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  syncUploadToMirror(req.file.filename);
  const relativePath = resolveUploadRelativePath(req.file.filename);
  const imageUrl = resolveUploadPublicUrl(req, req.file.filename);
  res.json({ imageUrl, relativePath });
});

app.post('/api/settings/upload-branding-image', upload.single('brandingImage'), security.validateUploadedFiles, (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  syncUploadToMirror(req.file.filename);
  const relativePath = resolveUploadRelativePath(req.file.filename);
  const imageUrl = resolveUploadPublicUrl(req, req.file.filename);
  res.json({ imageUrl, relativePath });
});

app.post('/api/employees/upload-document', employeeDocumentUpload.single('document'), security.validateUploadedFiles, (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  const docType = resolveEmployeeDocumentType(req.body?.documentType || req.body?.docType);
  const relativePath = `/uploads/employees/${docType}/${req.file.filename}`;
  const mirrorPath = `employees/${docType}/${req.file.filename}`;
  syncUploadToMirror(mirrorPath);
  res.json({
    fileUrl: relativePath,
    filePublicUrl: resolveUploadPublicUrl(req, relativePath),
    fileName: req.file.filename,
    documentType: docType
  });
});
app.post('/api/uploads/delete', (req, res) => {
  const relativePath = normalizeUploadRelativePath(req.body?.fileUrl || req.body?.path || '');
  if (!relativePath) return res.status(400).json({ error: 'Valid upload path is required' });
  if (!relativePath.startsWith('/uploads/')) {
    return res.status(400).json({ error: 'Only /uploads files can be deleted' });
  }
  const filePart = relativePath.replace(/^\/uploads\//, '');
  const normalizedPart = filePart.replace(/\\/g, '/');
  if (!normalizedPart || normalizedPart.includes('..')) {
    return res.status(400).json({ error: 'Unsafe upload path' });
  }

  const localPath = path.join(uploadsDir, normalizedPart);
  const localResolved = path.resolve(localPath);
  const uploadsResolved = path.resolve(uploadsDir);
  if (!localResolved.startsWith(uploadsResolved + path.sep) && localResolved !== uploadsResolved) {
    return res.status(400).json({ error: 'Invalid upload path' });
  }

  let deletedLocal = false;
  try {
    if (fs.existsSync(localPath)) {
      fs.unlinkSync(localPath);
      deletedLocal = true;
    }
  } catch (error) {
    console.error('Upload delete failed (local):', error.message);
    return res.status(500).json({ error: 'Could not delete local upload file' });
  }

  let deletedMirror = false;
  if (uploadsMirrorDir) {
    const mirrorPath = path.join(uploadsMirrorDir, normalizedPart);
    try {
      if (fs.existsSync(mirrorPath)) {
        fs.unlinkSync(mirrorPath);
        deletedMirror = true;
      }
  } catch (error) {
    console.error('Upload delete failed (mirror):', error.message);
  }
}

  return res.json({ message: 'Upload deleted', fileUrl: relativePath, deletedLocal, deletedMirror });
});

const parseMysqlLeadPayload = (rawPayload) => {
  if (!rawPayload) return null;
  if (typeof rawPayload === 'string') {
    try { return JSON.parse(rawPayload); } catch { return null; }
  }
  if (typeof rawPayload === 'object') return rawPayload;
  return null;
};

const normalizeLeadMobile = normalizeIndianMobileNumber;

const normalizeLeadShape = (input = {}, fallbackId = '') => {
  const source = (input && typeof input === 'object') ? input : {};
  const leadId = String(source._id || fallbackId || Date.now().toString()).trim();
  const customerName = String(source.customerName || source.displayName || '').trim();
  const displayName = String(source.displayName || customerName).trim();
  const companyName = String(source.companyName || '').trim();
  const contactPersonName = String(source.contactPersonName || '').trim();
  const title = String(source.title || source.position || '').trim();
  const mobileValue = normalizeOptionalIndianMobileNumber(source.mobile || source.mobileNumber || '');
  const whatsappNumber = normalizeOptionalIndianMobileNumber(source.whatsappNumber || '');
  const emailId = String(source.emailId || '').trim();
  const address = String(source.address || '').trim();
  const areaName = String(source.areaName || source.area || '').trim();
  const city = String(source.city || '').trim();
  const state = String(source.state || '').trim();
  const pincode = String(source.pincode || source.pinCode || source.postalCode || source.postal_code || source.zip || '').trim();
  const pestIssue = String(source.pestIssue || '').trim();
  const leadSource = String(source.leadSource || '').trim();
  const leadStatus = String(source.status || source.leadStatus || '').trim();
  const assignedTo = String(source.assignedTo || '').trim();
  const followupDate = String(source.followupDate || '').trim();
  const quotationValueRaw = String(source.quotationValue ?? source.quotation_value ?? '').trim();
  const quotationValue = quotationValueRaw ? Number(quotationValueRaw) : null;
  const date = String(source.date || source.createdAt || new Date().toISOString()).trim();
  const googlePlaceId = String(source.googlePlaceId || source.google_place_id || '').trim();
  const googlePlaceName = String(source.googlePlaceName || source.google_place_name || '').trim();
  const googlePhone = normalizeOptionalIndianMobileNumber(source.googlePhone || source.google_phone || '');
  const googleWebsite = String(source.googleWebsite || source.google_website || '').trim();
  const latitude = String(source.latitude || '').trim();
  const longitude = String(source.longitude || '').trim();
  const serviceRequired = String(source.serviceRequired || source.serviceName || '').trim();
  const serviceName = String(source.serviceName || serviceRequired).trim();
  const referenceCustomerId = String(source.referenceCustomerId || source.referredByCustomerId || '').trim();
  const referenceCustomerName = String(source.referenceCustomerName || source.referredByCustomerName || '').trim();
  const referenceCustomerDate = String(source.referenceCustomerDate || source.referredByCustomerDate || '').trim();
  const notes = String(source.notes || source.message || source.remarks || '').trim();
  const remarks = String(source.remarks || notes).trim();
  const websitePage = String(source.websitePage || '').trim();
  const sourceName = String(source.source || leadSource).trim();
  const leadDate = String(source.leadDate || source.date || '').trim();
  const createdAt = String(source.createdAt || new Date().toISOString()).trim();
  const sourceCreatedAt = String(source.sourceCreatedAt || source.source_created_at || createdAt).trim();
  const sourceUpdatedAt = String(source.sourceUpdatedAt || source.source_updated_at || '').trim();

  return {
    _id: leadId,
    customerName,
    displayName,
    companyName,
    contactPersonName,
    title,
    mobile: mobileValue,
    mobileNumber: mobileValue,
    whatsappNumber,
    emailId,
    address,
    areaName,
    area: areaName,
    city,
    state,
    pincode,
    pinCode: pincode,
    postalCode: pincode,
    postal_code: pincode,
    zip: pincode,
    pestIssue,
    quotationValue: quotationValueRaw,
    quotation_value: quotationValue,
    serviceRequired,
    serviceName,
    leadSource,
    source: sourceName,
    status: leadStatus,
    leadStatus,
    notes,
    remarks,
    referenceCustomerId,
    referenceCustomerName,
    referenceCustomerDate,
    referredByCustomerId: referenceCustomerId,
    referredByCustomerName: referenceCustomerName,
    referredByCustomerDate: referenceCustomerDate,
    websitePage,
    leadDate,
    assignedTo,
    followupDate,
    date,
    createdAt,
    sourceCreatedAt,
    sourceUpdatedAt,
    googlePlaceId,
    googlePlaceName,
    googlePhone,
    googleWebsite,
    latitude,
    longitude
  };
};

const DEFAULT_LEAD_SOURCES = [
  'Call',
  'GoogleAds',
  'GMB',
  'Website',
  'Reference',
  'Existing Customer',
  'Telecalling',
  'RPCI',
  'Hometriangle',
  'Justdial',
  'Indiamart',
  'Walkin'
];

const toMysqlDateTime = (value) => {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 19).replace('T', ' ');
};

const ensureColumnsIfMissing = async (conn, tableName, requiredColumns = []) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  for (const col of requiredColumns) {
    const [rows] = await conn.query(
      `SELECT COUNT(*) AS count
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [tableName, col.name]
    );
    const exists = Number(rows?.[0]?.count || 0) > 0;
    if (!exists) {
      await conn.query(`ALTER TABLE ${tableName} ADD COLUMN ${col.name} ${col.definition}`);
    }
  }
};

const setPdfNoCacheHeaders = (res) => {
  if (!res || typeof res.setHeader !== 'function') return;
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
};

let leadsPlaceColumnsEnsured = false;
const ensureLeadPlaceColumns = async (conn) => {
  if (leadsPlaceColumnsEnsured) return;
  await ensureColumnsIfMissing(conn, 'leads', [
    { name: 'lead_date', definition: 'DATE NULL' },
    { name: 'pincode', definition: 'VARCHAR(20) NULL' },
    { name: 'quotation_value', definition: 'DECIMAL(18,2) NULL' },
    { name: 'remarks', definition: 'TEXT NULL' },
    { name: 'reference_customer_id', definition: 'VARCHAR(80) NULL' },
    { name: 'reference_customer_name', definition: 'VARCHAR(255) NULL' },
    { name: 'reference_customer_date', definition: 'DATE NULL' },
    { name: 'source_created_at', definition: 'DATETIME NULL' },
    { name: 'source_updated_at', definition: 'DATETIME NULL' },
    { name: 'google_place_id', definition: 'VARCHAR(255) NULL' },
    { name: 'google_place_name', definition: 'VARCHAR(255) NULL' },
    { name: 'google_phone', definition: 'VARCHAR(50) NULL' },
    { name: 'google_website', definition: 'VARCHAR(255) NULL' },
    { name: 'latitude', definition: 'DECIMAL(10,8) NULL' },
    { name: 'longitude', definition: 'DECIMAL(11,8) NULL' }
  ]);
  leadsPlaceColumnsEnsured = true;
};

let customerPlaceColumnsEnsured = false;
const ensureCustomerPlaceColumns = async (conn) => {
  if (customerPlaceColumnsEnsured) return;
  await ensureColumnsIfMissing(conn, 'customers', [
    { name: 'billing_address', definition: 'TEXT NULL' },
    { name: 'shipping_address', definition: 'TEXT NULL' },
    { name: 'city', definition: 'VARCHAR(100) NULL' },
    { name: 'billing_state', definition: 'VARCHAR(255) NULL' },
    { name: 'shipping_state', definition: 'VARCHAR(255) NULL' },
    { name: 'source_created_at', definition: 'DATETIME NULL' },
    { name: 'source_updated_at', definition: 'DATETIME NULL' },
    { name: 'google_place_id', definition: 'VARCHAR(255) NULL' },
    { name: 'google_place_name', definition: 'VARCHAR(255) NULL' },
    { name: 'google_phone', definition: 'VARCHAR(50) NULL' },
    { name: 'google_website', definition: 'VARCHAR(255) NULL' },
    { name: 'latitude', definition: 'DECIMAL(10,8) NULL' },
    { name: 'longitude', definition: 'DECIMAL(11,8) NULL' }
  ]);
  customerPlaceColumnsEnsured = true;
};

const hydrateCustomerMysqlRow = (row = {}) => {
  const payload = safeJsonObject(row?.payload, {});
  const externalId = String(row?.external_id || payload._id || row?.id || '').trim();
  const idText = row?.id != null ? String(row.id).trim() : '';
  const billingAddress = String(row?.billing_address ?? payload.billingAddress ?? payload.address ?? '').trim();
  const shippingAddress = String(row?.shipping_address ?? payload.shippingAddress ?? '').trim();
  const billingStreet1 = String(row?.billing_street1 ?? payload.billingStreet1 ?? '').trim();
  const billingStreet2 = String(row?.billing_street2 ?? payload.billingStreet2 ?? '').trim();
  const shippingStreet1 = String(row?.shipping_street1 ?? payload.shippingStreet1 ?? '').trim();
  const shippingStreet2 = String(row?.shipping_street2 ?? payload.shippingStreet2 ?? '').trim();
  const billingArea = String(row?.area_name ?? payload.billingArea ?? payload.area ?? '').trim();
  const billingCity = String(row?.city ?? payload.billingCity ?? payload.city ?? '').trim();
  const shippingCity = String(payload.shippingCity ?? '').trim();
  const billingState = String(row?.billing_state ?? row?.state ?? payload.billingState ?? payload.state ?? payload.placeOfSupply ?? '').trim();
  const shippingState = String(row?.shipping_state ?? payload.shippingState ?? '').trim();
  const billingPincode = String(row?.pincode ?? payload.billingPincode ?? payload.pincode ?? '').trim();

  return {
    ...payload,
    _id: String(externalId || idText || payload._id || '').trim(),
    billingAddress,
    shippingAddress,
    address: billingAddress,
    billingStreet1,
    billingStreet2,
    shippingStreet1,
    shippingStreet2,
    billingArea,
    billingCity,
    billingSearchAddress: String(payload.billingSearchAddress ?? payload.searchAddress ?? '').trim(),
    billingState,
    shippingState,
    shippingSearchAddress: String(payload.shippingSearchAddress ?? '').trim(),
    shippingCity,
    billingPincode,
    area: billingArea || String(payload.area || '').trim(),
    city: billingCity,
    state: billingState,
    pincode: billingPincode,
    shippingArea: String(payload.shippingArea ?? '').trim(),
    shippingPincode: String(payload.shippingPincode ?? '').trim(),
    billingAddressText: String(payload.billingAddressText ?? '').trim(),
    shippingAddressText: String(payload.shippingAddressText ?? '').trim()
  };
};

const countActiveCustomers = (customers = []) => (
  Array.isArray(customers) ? customers : []
).filter((entry) => entry && String(entry._id || '').trim() && entry.active !== false && !entry.isMerged).length;

const normalizeCustomerGuardText = (value) => String(value || '')
  .replace(/[\n\r,;]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .toLowerCase();

const normalizeCustomerGuardEmail = (value) => normalizeCustomerGuardText(value);
const normalizeCustomerGuardPhone = (value) => normalizeIndianMobileNumber(value);

const buildCustomerDuplicateProfile = (customer = {}) => {
  const nameKeys = [
    customer.displayName,
    customer.name,
    customer.companyName,
    customer.contactPersonName
  ]
    .map((value) => normalizeCustomerGuardText(value))
    .filter(Boolean);
  const billingAddress = normalizeCustomerGuardText(
    customer.billingAddress || customer.address || [customer.billingStreet1, customer.billingStreet2].filter(Boolean).join(', ')
  );
  const shippingAddress = normalizeCustomerGuardText(
    customer.shippingAddress || [customer.shippingStreet1, customer.shippingStreet2].filter(Boolean).join(', ')
  );

  return {
    _id: String(customer._id || '').trim(),
    nameKeys: Array.from(new Set(nameKeys)),
    mobileNumber: normalizeCustomerGuardPhone(customer.mobileNumber || customer.workPhone || ''),
    email: normalizeCustomerGuardEmail(customer.emailId || customer.email || ''),
    billingAddress,
    shippingAddress
  };
};

const isExactCustomerDuplicate = (candidate = {}, existingCustomer = {}) => {
  const importProfile = buildCustomerDuplicateProfile(candidate);
  const existingProfile = buildCustomerDuplicateProfile(existingCustomer);
  const existingNameKeys = new Set(existingProfile.nameKeys);
  const nameMatch = importProfile.nameKeys.some((value) => existingNameKeys.has(value));
  const mobileMatch = Boolean(importProfile.mobileNumber && existingProfile.mobileNumber && importProfile.mobileNumber === existingProfile.mobileNumber);
  const emailMatch = Boolean(importProfile.email && existingProfile.email && importProfile.email === existingProfile.email);
  const billingAddressMatch = Boolean(importProfile.billingAddress && existingProfile.billingAddress && importProfile.billingAddress === existingProfile.billingAddress);
  const shippingAddressMatch = Boolean(importProfile.shippingAddress && existingProfile.shippingAddress && importProfile.shippingAddress === existingProfile.shippingAddress);
  const addressMatch = billingAddressMatch || shippingAddressMatch;

  return (
    (nameMatch && (mobileMatch || emailMatch || addressMatch))
    || (mobileMatch && (emailMatch || addressMatch))
    || (emailMatch && addressMatch)
  );
};

const findExactCustomerDuplicate = (candidate, customers = [], excludedCustomerId = '') => {
  const excludedId = String(excludedCustomerId || '').trim();
  return Array.isArray(customers)
    ? customers.find((existingCustomer) => {
      if (!existingCustomer || existingCustomer.active === false || existingCustomer.isMerged) return false;
      if (excludedId && String(existingCustomer._id || '').trim() === excludedId) return false;
      return isExactCustomerDuplicate(candidate, existingCustomer);
    }) || null
    : null;
};

const premiseSnapshotColumns = [
  { name: 'customer_premise_id', definition: 'VARCHAR(100) NULL' },
  { name: 'premise_label', definition: 'VARCHAR(255) NULL' },
  { name: 'premise_address', definition: 'TEXT NULL' },
  { name: 'premise_area_name', definition: 'VARCHAR(255) NULL' },
  { name: 'premise_city', definition: 'VARCHAR(100) NULL' },
  { name: 'premise_state', definition: 'VARCHAR(100) NULL' },
  { name: 'premise_pincode', definition: 'VARCHAR(20) NULL' },
  { name: 'premise_google_map_url', definition: 'TEXT NULL' }
];

let contractsTableEnsured = false;
const ensureContractsTable = async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  if (contractsTableEnsured) return;
  await conn.query(`
    CREATE TABLE IF NOT EXISTS contracts (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      external_id VARCHAR(120) NULL,
      customer_external_id VARCHAR(120) NULL,
      customer_name VARCHAR(255) NULL,
      contract_number VARCHAR(120) NULL,
      contract_status VARCHAR(80) NULL,
      contract_start_date DATE NULL,
      contract_end_date DATE NULL,
      total_amount DECIMAL(18,2) NULL,
      payload JSON NULL,
      source_created_at DATETIME NULL,
      source_updated_at DATETIME NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_contracts_external_id (external_id),
      KEY idx_contracts_number (contract_number),
      KEY idx_contracts_customer_external (customer_external_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  contractsTableEnsured = true;
};

const profitCostItemTypes = new Set(['chemical', 'manpower', 'conveyance', 'material', 'complaint', 'other']);
const profitCostSources = new Set(['auto', 'manual', 'stock', 'salary']);
let jobCostInfrastructureEnsured = false;

const ensureJobCostInfrastructure = async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  if (jobCostInfrastructureEnsured) return;
  await conn.query(`
    CREATE TABLE IF NOT EXISTS job_cost_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      external_id VARCHAR(120) NOT NULL,
      customer_external_id VARCHAR(120) NULL,
      contract_id VARCHAR(120) NULL,
      service_visit_id VARCHAR(120) NULL,
      item_type ENUM('chemical','manpower','conveyance','material','complaint','other') NOT NULL DEFAULT 'other',
      stock_item_id VARCHAR(120) NULL,
      description TEXT NULL,
      quantity DECIMAL(10,2) NOT NULL DEFAULT 0,
      unit VARCHAR(40) NULL,
      unit_cost DECIMAL(12,2) NOT NULL DEFAULT 0,
      total_cost DECIMAL(12,2) NOT NULL DEFAULT 0,
      source ENUM('auto','manual','stock','salary') NOT NULL DEFAULT 'manual',
      notes TEXT NULL,
      payload JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_job_cost_items_external_id (external_id),
      KEY idx_job_cost_items_customer (customer_external_id),
      KEY idx_job_cost_items_contract (contract_id),
      KEY idx_job_cost_items_visit (service_visit_id),
      KEY idx_job_cost_items_type (item_type)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await ensureColumnsIfMissing(conn, 'job_cost_items', [
    { name: 'customer_external_id', definition: 'VARCHAR(120) NULL' },
    { name: 'contract_id', definition: 'VARCHAR(120) NULL' },
    { name: 'service_visit_id', definition: 'VARCHAR(120) NULL' },
    { name: 'item_type', definition: "ENUM('chemical','manpower','conveyance','material','complaint','other') NOT NULL DEFAULT 'other'" },
    { name: 'stock_item_id', definition: 'VARCHAR(120) NULL' },
    { name: 'description', definition: 'TEXT NULL' },
    { name: 'quantity', definition: 'DECIMAL(10,2) NOT NULL DEFAULT 0' },
    { name: 'unit', definition: 'VARCHAR(40) NULL' },
    { name: 'unit_cost', definition: 'DECIMAL(12,2) NOT NULL DEFAULT 0' },
    { name: 'total_cost', definition: 'DECIMAL(12,2) NOT NULL DEFAULT 0' },
    { name: 'source', definition: "ENUM('auto','manual','stock','salary') NOT NULL DEFAULT 'manual'" },
    { name: 'notes', definition: 'TEXT NULL' },
    { name: 'payload', definition: 'JSON NULL' }
  ]);
  try {
    await conn.query('CREATE UNIQUE INDEX uk_job_cost_items_external_id ON job_cost_items (external_id)');
  } catch (error) {
    if (!/duplicate|already exists/i.test(String(error.message || ''))) throw error;
  }
  jobCostInfrastructureEnsured = true;
};

const normalizeProfitCostType = (value, fallback = 'other') => {
  const raw = String(value || '').trim().toLowerCase();
  if (profitCostItemTypes.has(raw)) return raw;
  const fallbackRaw = String(fallback || '').trim().toLowerCase();
  return profitCostItemTypes.has(fallbackRaw) ? fallbackRaw : 'other';
};

const normalizeProfitCostSource = (value, fallback = 'manual') => {
  const raw = String(value || '').trim().toLowerCase();
  if (profitCostSources.has(raw)) return raw;
  const fallbackRaw = String(fallback || '').trim().toLowerCase();
  return profitCostSources.has(fallbackRaw) ? fallbackRaw : 'manual';
};

const safeJsonArray = (value, fallback = []) => {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return fallback;
  if (typeof value !== 'string') return fallback;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
};

const safeJsonObject = (value, fallback = {}) => {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
};

const normalizeProfitItem = (input = {}, fallbackExternalId = '') => {
  const source = input && typeof input === 'object' ? input : {};
  const nowIso = new Date().toISOString();
  const quantity = Number.isFinite(Number(source.quantity)) ? Number(source.quantity) : 0;
  const unitCost = Number.isFinite(Number(source.unitCost)) ? Number(source.unitCost) : 0;
  const totalCost = Number.isFinite(Number(source.totalCost)) ? Number(source.totalCost) : Number((quantity * unitCost).toFixed(2));
  const profitExternalId = String(source._id || source.external_id || fallbackExternalId || `JCI-${Date.now()}-${Math.floor(Math.random() * 10000)}`).trim();
  return {
    _id: profitExternalId,
    customerId: String(source.customerId || source.customer_id || '').trim(),
    contractId: String(source.contractId || source.contract_id || '').trim(),
    serviceVisitId: String(source.serviceVisitId || source.service_visit_id || '').trim(),
    itemType: normalizeProfitCostType(source.itemType || source.item_type || 'other'),
    stockItemId: String(source.stockItemId || source.stock_item_id || '').trim(),
    description: String(source.description || '').trim(),
    quantity: Number(quantity.toFixed(2)),
    unit: String(source.unit || '').trim(),
    unitCost: Number(unitCost.toFixed(2)),
    totalCost: Number(totalCost.toFixed(2)),
    source: normalizeProfitCostSource(source.source || 'manual'),
    notes: String(source.notes || '').trim(),
    payload: source.payload && typeof source.payload === 'object' ? source.payload : { ...source, _id: profitExternalId },
    createdAt: source.createdAt || source.created_at || nowIso,
    updatedAt: nowIso
  };
};

const mapProfitItemRow = (row = {}) => {
  const payload = safeJsonObject(row.payload, {});
  const merged = { ...payload, ...row };
  const quantity = Number(merged.quantity ?? payload.quantity ?? 0) || 0;
  const unitCost = Number(merged.unit_cost ?? merged.unitCost ?? payload.unitCost ?? 0) || 0;
  const totalCost = Number(merged.total_cost ?? merged.totalCost ?? payload.totalCost ?? quantity * unitCost) || 0;
  return normalizeProfitItem({
    _id: merged.external_id || merged._id || row.id || '',
    customerId: merged.customer_external_id || merged.customerId || '',
    contractId: merged.contract_id || merged.contractId || '',
    serviceVisitId: merged.service_visit_id || merged.serviceVisitId || '',
    itemType: merged.item_type || merged.itemType || 'other',
    stockItemId: merged.stock_item_id || merged.stockItemId || '',
    description: merged.description || payload.description || '',
    quantity,
    unit: merged.unit || payload.unit || '',
    unitCost,
    totalCost,
    source: merged.source || payload.source || 'manual',
    notes: merged.notes || payload.notes || '',
    payload: payload && Object.keys(payload).length > 0 ? payload : safeJsonObject(merged.payload, {})
  }, merged.external_id || merged._id || row.id || '');
};

const loadJobCostItems = async () => {
  if (!canUseMysql()) return [];
  try {
    return await withMysqlConnection(async (conn) => {
      await ensureJobCostInfrastructure(conn);
      const [rows] = await conn.query('SELECT * FROM job_cost_items ORDER BY id ASC');
      return (Array.isArray(rows) ? rows : []).map((row) => mapProfitItemRow(row)).filter((row) => String(row._id || '').trim());
    });
  } catch (error) {
    console.error('Failed to load job cost items:', error.message);
    return [];
  }
};

const loadProfitItemsCatalog = async () => {
  if (!canUseMysql()) return [];
  try {
    return await withMysqlConnection(async (conn) => {
      const [rows] = await conn.query('SELECT payload FROM items ORDER BY id DESC');
      return (Array.isArray(rows) ? rows : [])
        .map((row) => {
          const payload = safeJsonObject(row?.payload, {});
          const name = String(payload.name || payload.itemName || '').trim();
          if (!name) return null;
          return {
            _id: String(payload._id || '').trim(),
            name,
            unit: String(payload.unit || '').trim(),
            purchaseRate: Number(payload.purchaseRate ?? payload.purchase_rate ?? payload.rate ?? 0) || 0,
            rate: Number(payload.rate ?? payload.purchaseRate ?? 0) || 0
          };
        })
        .filter(Boolean);
    });
  } catch (error) {
    console.error('Failed to load stock item catalog for job costing:', error.message);
    return [];
  }
};

const loadProfitEmployees = async () => {
  if (!canUseMysql()) return [];
  try {
    return await withMysqlConnection(async (conn) => {
      await ensureEmployeeAuthColumns(conn);
      const [rows] = await conn.query('SELECT id, external_id, emp_code, first_name, last_name, role, role_name, salary, payload FROM employees ORDER BY id DESC');
      return (Array.isArray(rows) ? rows : [])
        .map((row) => {
          const payload = safeJsonObject(row.payload, {});
          return {
            _id: String(row.external_id || payload._id || row.id || '').trim(),
            empCode: String(row.emp_code || payload.empCode || '').trim(),
            firstName: String(row.first_name || payload.firstName || '').trim(),
            lastName: String(row.last_name || payload.lastName || '').trim(),
            role: String(row.role || payload.role || '').trim(),
            roleName: String(row.role_name || payload.roleName || '').trim(),
            salary: Number(row.salary ?? payload.salary ?? payload.salaryPerMonth ?? 0) || 0,
            payload
          };
        })
        .filter((row) => String(row._id || '').trim());
    });
  } catch (error) {
    console.error('Failed to load employees for job costing:', error.message);
    return [];
  }
};

const normalizeProfitKey = (value) => String(value || '').trim().toLowerCase();
const parseJobChemicals = (job = {}) => safeJsonArray(job.chemicalsUsed || job.chemicalUsed || job.chemicals || []);

const matchStockItemForChemical = (chemicalName, catalog = []) => {
  const target = normalizeProfitKey(chemicalName);
  if (!target) return null;
  return catalog.find((item) => normalizeProfitKey(item.name) === target)
    || catalog.find((item) => normalizeProfitKey(item.name).includes(target) || target.includes(normalizeProfitKey(item.name)))
    || null;
};

const matchEmployeeForJob = (job = {}, employees = []) => {
  const targetId = normalizeProfitKey(job.technicianId || job.employeeId || job.assignedToId || '');
  const targetName = normalizeProfitKey(job.technicianName || job.assignedTo || job.employeeName || '');
  return employees.find((employee) => normalizeProfitKey(employee._id) === targetId)
    || employees.find((employee) => normalizeProfitKey(employee.empCode) === targetId)
    || employees.find((employee) => normalizeProfitKey([employee.firstName, employee.lastName].filter(Boolean).join(' ')) === targetName)
    || null;
};

const parseDateOrNull = (value) => {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const formatIsoDate = (value) => {
  const parsed = parseDateOrNull(value);
  return parsed ? parsed.toISOString().slice(0, 10) : '';
};

const getVisitDurationHours = (job = {}) => {
  const punchIn = parseDateOrNull(job.punchInTime);
  const punchOut = parseDateOrNull(job.punchOutTime);
  if (!punchIn || !punchOut) return 0;
  const hours = (punchOut.getTime() - punchIn.getTime()) / 3600000;
  return Number.isFinite(hours) && hours > 0 ? hours : 0;
};

const getInvoiceBaseRevenue = (invoice = {}, settings = defaultSettings) => {
  const grossTotal = toNumber(invoice.total ?? invoice.amount ?? invoice.totalAmount, 0);
  const totalTax = toNumber(invoice.totalTax ?? invoice.total_tax ?? invoice.taxAmount ?? 0, 0);
  const explicitBase = [
    invoice.subtotal,
    invoice.subtotalWithoutGst,
    invoice.subtotal_without_gst,
    invoice.amountWithoutGst,
    invoice.baseAmount,
    invoice.netAmount
  ]
    .map((value) => toNumber(value, 0))
    .find((value) => value > 0);

  if (!normalizeBoolean(settings?.profitCostExcludeGstFromRevenue, defaultSettings.profitCostExcludeGstFromRevenue)) {
    return Number(grossTotal.toFixed(2));
  }
  if (explicitBase > 0) return Number(explicitBase.toFixed(2));
  if (grossTotal > 0 && totalTax > 0 && grossTotal >= totalTax) return Number(Math.max(grossTotal - totalTax, 0).toFixed(2));
  if (String(invoice.invoiceType || '').trim().toUpperCase() === 'NON GST') return Number(grossTotal.toFixed(2));
  return Number(grossTotal.toFixed(2));
};

const getPaymentBaseRevenue = (payment = {}, settings = defaultSettings) => {
  const gross = toNumber(payment.amount, 0);
  if (!normalizeBoolean(settings?.profitCostExcludeGstFromRevenue, defaultSettings.profitCostExcludeGstFromRevenue)) {
    return Number(gross.toFixed(2));
  }
  const explicitBase = toNumber(payment.baseAmount ?? payment.subtotal ?? payment.amountWithoutGst, 0);
  return Number((explicitBase > 0 ? explicitBase : gross).toFixed(2));
};

const groupProfitCostItems = (items = []) => items.reduce((acc, item) => {
  const type = normalizeProfitCostType(item.itemType || item.item_type || 'other');
  const total = Number(item.totalCost ?? item.total_cost ?? 0) || 0;
  acc[type] = Number((acc[type] || 0) + total);
  acc.totalCost = Number((acc.totalCost || 0) + total);
  return acc;
}, {
  chemical: 0,
  manpower: 0,
  conveyance: 0,
  material: 0,
  complaint: 0,
  other: 0,
  totalCost: 0
});

const uniqueByKey = (rows = [], keyFn = (row) => row) => {
  const seen = new Set();
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    const key = String(keyFn(row) || '').trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const customerSummaryDate = (value) => {
  const parsed = parseDateOnly(value);
  return parsed ? formatDateInput(parsed) : '';
};

const getInvoiceTotalAmount = (invoice = {}) => toNumber(invoice.total ?? invoice.amount ?? invoice.totalAmount, 0);

const getInvoiceBalanceAmount = (invoice = {}) => {
  const total = getInvoiceTotalAmount(invoice);
  const normalizedStatus = String(invoice?.status || invoice?.invoiceStatus || '').trim().toUpperCase();
  if (Boolean(invoice?.paymentReceivedEnabled)) return Math.max(0, toNumber(invoice?.balanceDue, total));
  return normalizedStatus === 'PAID' ? 0 : Math.max(0, total);
};

const getLineAmount = (line = {}, fallback = 0) => {
  const explicit = [
    line.totalAmount,
    line.totalWithGst,
    line.amountWithGst,
    line.amount,
    line.lineTotal,
    line.rateWithGst
  ].map((value) => toNumber(value, 0)).find((value) => value > 0);
  if (explicit > 0) return Number(explicit.toFixed(2));
  const qty = Math.max(1, toNumber(line.quantity ?? line.qty, 1));
  const rate = toNumber(line.rate ?? line.unitRate ?? line.price, 0);
  if (rate > 0) return Number((qty * rate).toFixed(2));
  return Number(toNumber(fallback, 0).toFixed(2));
};

const getLineTaxAmount = (line = {}) => {
  const explicit = [
    line.taxAmount,
    line.gstAmount,
    line.totalTax,
    line.cgstAmount,
    line.sgstAmount,
    line.igstAmount
  ].map((value) => toNumber(value, 0)).reduce((sum, value) => sum + value, 0);
  if (explicit > 0) return Number(explicit.toFixed(2));
  const rate = toNumber(line.taxRate ?? line.gstPercentage ?? line.gst, 0);
  const base = toNumber(line.amountWithoutGst ?? line.baseAmount ?? line.rate, 0);
  return rate > 0 && base > 0 ? Number(((base * rate) / 100).toFixed(2)) : 0;
};

const getServiceNameFromLine = (line = {}, invoice = {}) => String(
  line.serviceName
  || line.service_name
  || line.itemName
  || line.name
  || line.serviceTitle
  || line.description
  || invoice.serviceType
  || invoice.subject
  || invoice.invoiceNumber
  || 'Service'
).trim();

const getJobInvoiceReferenceKeys = (job = {}) => [
  job.contractId,
  job.invoiceId,
  job.invoice_external_id,
  job.contractNumber,
  job.invoiceNumber
].map(normalizeProfitKey).filter(Boolean);

const jobMatchesInvoice = (job = {}, invoice = {}) => {
  const keys = new Set([
    invoice._id,
    invoice.external_id,
    invoice.externalId,
    invoice.invoiceNumber
  ].map(normalizeProfitKey).filter(Boolean));
  return getJobInvoiceReferenceKeys(job).some((key) => keys.has(key));
};

const jobMatchesServiceName = (job = {}, serviceName = '') => {
  const target = normalizeProfitKey(serviceName);
  if (!target) return true;
  const jobService = normalizeProfitKey(job.serviceName || job.service_type || job.serviceType || job.serviceInstructions || '');
  if (!jobService) return true;
  return jobService === target || jobService.includes(target) || target.includes(jobService);
};

const statusFromServiceWindow = (relationshipType, startDate, endDate, invoiceStatus = '') => {
  const explicit = String(invoiceStatus || '').trim();
  if (relationshipType === 'ONE_TIME') {
    if (/paid|complete|closed/i.test(explicit)) return 'Completed';
    return 'One-Time';
  }
  if (relationshipType !== 'CONTRACT') return 'Service';
  if (/renew/i.test(explicit)) return 'Renewed';
  const today = parseDateOnly(new Date());
  const start = parseDateOnly(startDate);
  const end = parseDateOnly(endDate);
  if (end && today && end < today) return 'Expired';
  if (start && today && start > today) return 'Upcoming';
  return 'Active';
};

const pickNextAction = (relationships = [], financialSummary = {}) => {
  const today = parseDateOnly(new Date());
  const nextService = relationships
    .filter((row) => row.nextServiceDate && (!today || parseDateOnly(row.nextServiceDate) >= today))
    .sort((a, b) => String(a.nextServiceDate).localeCompare(String(b.nextServiceDate)))[0];
  if (nextService) {
    return { type: 'Next Service', date: nextService.nextServiceDate, label: nextService.serviceName || '' };
  }
  const renewal = relationships
    .filter((row) => row.renewalDueDate)
    .sort((a, b) => String(a.renewalDueDate).localeCompare(String(b.renewalDueDate)))[0];
  if (renewal) {
    return { type: renewal.renewalStatus ? `Renewal ${renewal.renewalStatus}` : 'Renewal Due', date: renewal.renewalDueDate, label: renewal.serviceName || '' };
  }
  if (toNumber(financialSummary.outstanding, 0) > 0) {
    return { type: 'Outstanding', amount: financialSummary.outstanding, label: '' };
  }
  return null;
};

const buildCustomerRelationshipSummary = ({
  customer = null,
  invoices = [],
  jobs = [],
  payments = [],
  renewals = [],
  settings = defaultSettings,
  relatedCostItems = []
} = {}) => {
  const matchedRenewalForInvoice = (invoice = {}, line = {}) => {
    const invoiceKeys = new Set([invoice._id, invoice.external_id, invoice.externalId, invoice.invoiceNumber].map(normalizeProfitKey).filter(Boolean));
    const customerId = normalizeProfitKey(invoice.customerId || customer?._id || customer?.external_id || '');
    const customerName = normalizeProfitKey(invoice.customerName || customer?.displayName || customer?.customerName || '');
    const serviceName = normalizeProfitKey(getServiceNameFromLine(line, invoice));
    return (Array.isArray(renewals) ? renewals : []).find((row) => {
      if (row?.renewalExcluded) return false;
      const contractMatch = invoiceKeys.has(normalizeProfitKey(row?.contractId || row?.convertedContractId || ''));
      const rowCustomerId = normalizeProfitKey(row?.customerId);
      const customerMatch = customerId
        ? rowCustomerId === customerId
        : (customerName && normalizeProfitKey(row?.customerName) === customerName);
      const serviceMatch = !serviceName || !row?.serviceType || normalizeProfitKey(row.serviceType) === serviceName;
      return (contractMatch || customerMatch) && serviceMatch;
    }) || null;
  };

  const relationships = [];
  (Array.isArray(invoices) ? invoices : []).forEach((invoice) => {
    const lines = Array.isArray(invoice.items) && invoice.items.length > 0 ? invoice.items : [{}];
    const classification = classifyRenewalSource(invoice);
    const sourceSchedules = normalizeServiceSchedules(invoice.serviceSchedules, invoice.serviceScheduleDefaultTime);
    const fallbackSchedules = sourceSchedules.length > 0 ? sourceSchedules : buildServiceScheduleEntries(invoice);
    const lineFallbackAmount = lines.length === 1 ? getInvoiceTotalAmount(invoice) : 0;

    lines.forEach((line, lineIndex) => {
      const serviceName = getServiceNameFromLine(line, invoice);
      const relationshipType = normalizeRenewalRelationshipType(
        line.serviceRelationshipType || line.service_relationship_type || invoice.serviceRelationshipType || invoice.service_relationship_type || classification.relationshipType,
        classification.relationshipType || 'NEEDS_REVIEW'
      );
      const isContractRelationship = relationshipType === 'CONTRACT';
      const isOneTimeRelationship = relationshipType === 'ONE_TIME';
      const lineStart = customerSummaryDate(line.contractStartDate || line.serviceStartDate || classification.contractStartDate || invoice.servicePeriodStart || invoice.date);
      const lineEnd = customerSummaryDate(
        line.contractEndDate
        || line.serviceEndDate
        || line.renewalDate
        || classification.contractEndDate
        || invoice.servicePeriodEnd
        || (line.contractStartDate ? buildContractEndDate(line.contractStartDate, line.contractPeriod || '') : '')
      );
      const relevantJobs = (Array.isArray(jobs) ? jobs : []).filter((job) => jobMatchesInvoice(job, invoice) && jobMatchesServiceName(job, serviceName));
      const completedJobs = relevantJobs.filter((job) => String(job?.status || '').trim().toLowerCase() === 'completed');
      const lineSchedules = fallbackSchedules.filter((schedule) => {
        const itemName = normalizeProfitKey(schedule?.itemName || schedule?.itemDescription || '');
        const itemId = normalizeProfitKey(schedule?.itemId || '');
        const lineItemName = normalizeProfitKey(line.itemName || line.serviceName || line.description || '');
        const lineItemId = normalizeProfitKey(line.itemId || line.serviceTemplateId || '');
        if (!itemName && !itemId) return lines.length === 1;
        return (lineItemId && itemId === lineItemId) || (lineItemName && itemName && (itemName === lineItemName || itemName.includes(lineItemName) || lineItemName.includes(itemName)));
      });
      const today = parseDateOnly(new Date());
      const nextSchedule = lineSchedules
        .filter((schedule) => {
          const status = String(schedule?.status || '').trim().toLowerCase();
          const date = parseDateOnly(schedule?.serviceDate);
          return date && (!today || date >= today) && !status.includes('complete') && !status.includes('cancel');
        })
        .sort((a, b) => String(a.serviceDate).localeCompare(String(b.serviceDate)))[0] || null;
      const renewal = matchedRenewalForInvoice(invoice, line);
      const relationshipId = [
        invoice._id || invoice.invoiceNumber || 'invoice',
        line.itemId || line.serviceTemplateId || lineIndex,
        serviceName
      ].map((value) => String(value || '').trim()).join(':');

      relationships.push({
        id: relationshipId,
        relationshipType,
        serviceName,
        pestCategory: String(line.pestName || line.pest || line.category || '').trim(),
        contractId: isContractRelationship ? String(invoice._id || '').trim() : '',
        contractNumber: isContractRelationship ? String(invoice.invoiceNumber || '').trim() : '',
        status: statusFromServiceWindow(relationshipType, lineStart, lineEnd, invoice.status || invoice.invoiceStatus),
        serviceDate: isOneTimeRelationship ? (lineStart || customerSummaryDate(invoice.date)) : '',
        startDate: isContractRelationship ? lineStart : '',
        endDate: isContractRelationship ? lineEnd : '',
        duration: isContractRelationship && classification.durationValue
          ? `${classification.durationValue} ${String(classification.durationUnit || '').toLowerCase()}${Number(classification.durationValue) === 1 ? '' : 's'}`
          : '',
        frequency: isContractRelationship ? String(line.serviceFrequency || line.frequency || '').trim() : '',
        amount: getLineAmount(line, lineFallbackAmount),
        tax: getLineTaxAmount(line),
        totalAmount: getLineAmount(line, lineFallbackAmount),
        totalServices: isContractRelationship ? Math.max(0, toNumber(line.totalServices, 0), lineSchedules.length) : 0,
        completedServices: Math.max(0, completedJobs.length, lineSchedules.filter((schedule) => String(schedule?.status || '').toLowerCase().includes('complete')).length),
        nextServiceDate: nextSchedule ? customerSummaryDate(nextSchedule.serviceDate) : '',
        renewalDueDate: isContractRelationship && renewal ? customerSummaryDate(renewal.renewalDueDate || renewal.previousContractEnd) : '',
        renewalStatus: isContractRelationship && renewal ? renewal.status || renewal.renewalStatus || '' : '',
        invoiceId: String(invoice._id || '').trim(),
        invoiceNumber: String(invoice.invoiceNumber || '').trim(),
        jobCount: relevantJobs.length
      });
    });
  });

  const relatedPayments = Array.isArray(payments) ? payments : [];
  const totalInvoiced = invoices.reduce((sum, invoice) => sum + getInvoiceTotalAmount(invoice), 0);
  const paidFromReceipts = relatedPayments.reduce((sum, payment) => sum + toNumber(payment.amount, 0), 0);
  const outstanding = invoices.reduce((sum, invoice) => sum + getInvoiceBalanceAmount(invoice), 0);
  const paidFromInvoices = Math.max(0, totalInvoiced - outstanding);
  const paidAmount = Math.max(paidFromReceipts, paidFromInvoices);
  const revenueExGst = invoices.reduce((sum, invoice) => sum + getInvoiceBaseRevenue(invoice, settings), 0);
  const recordedCostDataAvailable = Array.isArray(relatedCostItems) && relatedCostItems.length > 0;
  const costBreakdown = groupProfitCostItems(recordedCostDataAvailable ? relatedCostItems : []);
  const cost = recordedCostDataAvailable ? costBreakdown.totalCost : null;
  const profit = recordedCostDataAvailable ? Number((revenueExGst - costBreakdown.totalCost).toFixed(2)) : null;
  const margin = recordedCostDataAvailable && revenueExGst > 0 ? Number(((profit / revenueExGst) * 100).toFixed(2)) : null;
  const allJobs = uniqueByKey((Array.isArray(jobs) ? jobs : []).filter((job) => invoices.some((invoice) => jobMatchesInvoice(job, invoice))), (job) => job._id || job.jobNumber);
  const completedJobs = allJobs.filter((job) => String(job?.status || '').trim().toLowerCase() === 'completed');
  const recentInvoice = [...invoices]
    .sort((a, b) => String(b.date || b.invoiceDate || b.createdAt || '').localeCompare(String(a.date || a.invoiceDate || a.createdAt || '')))[0] || null;
  const financialSummary = {
    contractValue: Number(totalInvoiced.toFixed(2)),
    invoiced: Number(totalInvoiced.toFixed(2)),
    paid: Number(paidAmount.toFixed(2)),
    outstanding: Number(outstanding.toFixed(2)),
    revenueExGst: Number(revenueExGst.toFixed(2)),
    cost,
    profit,
    margin,
    costDataAvailable: recordedCostDataAvailable
  };

  return {
    relationships,
    financialSummary,
    costBreakdown: {
      available: recordedCostDataAvailable,
      ...costBreakdown
    },
    activitySummary: {
      invoices: invoices.length,
      payments: relatedPayments.length,
      services: allJobs.length || relationships.reduce((sum, row) => sum + toNumber(row.totalServices, 0), 0),
      completed: completedJobs.length || relationships.reduce((sum, row) => sum + toNumber(row.completedServices, 0), 0),
      complaints: costBreakdown.complaint > 0 ? allJobs.filter((job) => String(job?.status || '').toLowerCase().includes('complaint')).length : 0
    },
    recentInvoice: recentInvoice ? {
      invoiceId: String(recentInvoice._id || '').trim(),
      invoiceNumber: String(recentInvoice.invoiceNumber || '').trim(),
      date: customerSummaryDate(recentInvoice.date || recentInvoice.invoiceDate),
      total: getInvoiceTotalAmount(recentInvoice),
      due: getInvoiceBalanceAmount(recentInvoice)
    } : null,
    nextAction: pickNextAction(relationships, financialSummary)
  };
};

const buildAutoJobCostItems = async ({ job = {}, settings = defaultSettings, employees = [], catalog = [] }) => {
  const visitId = String(job._id || '').trim();
  if (!visitId) return [];
  const customerId = String(job.customerId || job.customer_external_id || '').trim();
  const contractId = String(job.contractId || job.invoiceId || job.invoice_external_id || '').trim();
  const chemicals = parseJobChemicals(job);
  const autoItems = [];

  chemicals.forEach((chemical, index) => {
    const chemicalName = String(chemical?.chemicalName || chemical?.name || '').trim();
    if (!chemicalName) return;
    const stockItem = matchStockItemForChemical(chemicalName, catalog);
    const qty = Math.max(0, toNumber(chemical?.quantityUsed ?? chemical?.quantity ?? 1, 1));
    const unitCost = stockItem ? toNumber(stockItem.purchaseRate ?? stockItem.rate, 0) : toNumber(chemical?.unitCost ?? chemical?.cost ?? 0, 0);
    const totalCost = Number((qty * unitCost).toFixed(2));
    if (qty <= 0 || (!stockItem && unitCost <= 0)) return;
    autoItems.push(normalizeProfitItem({
      _id: `JCI-${visitId}-CHEM-${index + 1}`,
      customerId,
      contractId,
      serviceVisitId: visitId,
      itemType: 'chemical',
      stockItemId: stockItem?._id || '',
      description: chemicalName,
      quantity: qty || 1,
      unit: String(chemical?.unit || stockItem?.unit || 'unit').trim() || 'unit',
      unitCost,
      totalCost,
      source: stockItem ? 'stock' : 'auto',
      notes: [chemical?.targetPest, chemical?.areaTreated].filter(Boolean).join(' • '),
      payload: chemical
    }, `JCI-${visitId}-CHEM-${index + 1}`));
  });

  const employee = matchEmployeeForJob(job, employees);
  const hoursSpent = getVisitDurationHours(job);
  const monthlySalary = toNumber(employee?.salary, 0);
  const workingDays = Math.max(1, toNumber(settings?.profitCostDefaultWorkingDaysPerMonth, defaultSettings.profitCostDefaultWorkingDaysPerMonth));
  const workingHours = Math.max(1, toNumber(settings?.profitCostDefaultWorkingHoursPerDay, defaultSettings.profitCostDefaultWorkingHoursPerDay));
  const manpowerCost = hoursSpent > 0 && monthlySalary > 0
    ? Number(((monthlySalary / workingDays / workingHours) * hoursSpent).toFixed(2))
    : Number(toNumber(settings?.profitCostDefaultManpowerCostPerVisit, defaultSettings.profitCostDefaultManpowerCostPerVisit).toFixed(2));
  if (manpowerCost > 0) {
    autoItems.push(normalizeProfitItem({
      _id: `JCI-${visitId}-MANPOWER`,
      customerId,
      contractId,
      serviceVisitId: visitId,
      itemType: 'manpower',
      description: employee
        ? `Manpower - ${[employee.firstName, employee.lastName].filter(Boolean).join(' ').trim() || employee.empCode || 'Employee'}`
        : 'Manpower',
      quantity: hoursSpent > 0 ? Number(hoursSpent.toFixed(2)) : 1,
      unit: 'visit',
      unitCost: manpowerCost,
      totalCost: manpowerCost,
      source: employee ? 'salary' : 'auto',
      notes: employee ? `Salary ${formatINR(employee.salary || 0)}` : 'Default manpower cost',
      payload: { hoursSpent, monthlySalary: employee?.salary || 0 }
    }, `JCI-${visitId}-MANPOWER`));
  }

  const conveyanceCost = Number(toNumber(job.conveyanceCost ?? job.travelCost ?? settings?.profitCostDefaultConveyanceCostPerVisit ?? defaultSettings.profitCostDefaultConveyanceCostPerVisit, defaultSettings.profitCostDefaultConveyanceCostPerVisit).toFixed(2));
  if (conveyanceCost > 0) {
    autoItems.push(normalizeProfitItem({
      _id: `JCI-${visitId}-CONVEYANCE`,
      customerId,
      contractId,
      serviceVisitId: visitId,
      itemType: 'conveyance',
      description: 'Conveyance',
      quantity: 1,
      unit: 'visit',
      unitCost: conveyanceCost,
      totalCost: conveyanceCost,
      source: 'auto',
      notes: 'Default conveyance cost',
      payload: { source: 'default' }
    }, `JCI-${visitId}-CONVEYANCE`));
  }

  return autoItems;
};

const persistJobAutoCostItems = async ({ job = {}, settings = defaultSettings }) => {
  if (!canUseMysql() || !job?._id) return [];
  const employees = await loadProfitEmployees();
  const catalog = await loadProfitItemsCatalog();
  const autoItems = await buildAutoJobCostItems({ job, settings, employees, catalog });
  if (autoItems.length === 0) return [];

  await withMysqlConnection(async (conn) => {
    await ensureJobCostInfrastructure(conn);
    await conn.query('DELETE FROM job_cost_items WHERE service_visit_id = ? AND source = ?', [String(job._id || '').trim(), 'auto']);
    for (const item of autoItems) {
      await conn.query(
        `INSERT INTO job_cost_items (
          external_id, customer_external_id, contract_id, service_visit_id, item_type, stock_item_id, description,
          quantity, unit, unit_cost, total_cost, source, notes, payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          item._id,
          item.customerId || null,
          item.contractId || null,
          item.serviceVisitId || null,
          item.itemType,
          item.stockItemId || null,
          item.description || null,
          item.quantity,
          item.unit || null,
          item.unitCost,
          item.totalCost,
          item.source || 'auto',
          item.notes || null,
          JSON.stringify(item.payload || {})
        ]
      );
    }
  });

  return autoItems;
};

const loadProfitSummarySource = async () => {
  const [invoices, jobs, payments, customers, items, costItems, employees] = await Promise.all([
    loadInvoicesForContext(),
    canUseMysql() ? loadJobsFromMysql() : Promise.resolve(readJsonFile(jobsFile, [])),
    Promise.resolve(readJsonFile(paymentsFile, [])),
    canUseMysql()
      ? withMysqlConnection(async (conn) => {
          await ensureCustomerPlaceColumns(conn);
          const [rows] = await conn.query('SELECT id, external_id, billing_address, shipping_address, area_name, city, billing_state, shipping_state, state, pincode, payload FROM customers ORDER BY id DESC');
          return (Array.isArray(rows) ? rows : [])
            .map((row) => hydrateCustomerMysqlRow(row))
            .filter(Boolean);
        })
      : Promise.resolve(readJsonFile(customersFile, [])),
    loadProfitItemsCatalog(),
    loadJobCostItems(),
    loadProfitEmployees()
  ]);

  return { invoices, jobs, payments, customers, items, costItems, employees };
};

const buildProfitSnapshot = async ({
  customerId = '',
  contractId = '',
  serviceVisitId = '',
  includeAllCustomerContracts = false
} = {}) => {
  const settings = await readSettingsFromMysql().catch(() => readSettings());
  const source = await loadProfitSummarySource();
  const customerLookupId = String(customerId || '').trim();
  const contractLookupId = String(contractId || '').trim();
  const visitLookupId = String(serviceVisitId || '').trim();

  const customer = customerLookupId
    ? source.customers.find((row) =>
        String(row?._id || '').trim() === customerLookupId ||
        String(row?.external_id || '').trim() === customerLookupId
      ) || null
    : null;

  const customerKeys = new Set();
  const customerIdKeys = new Set();
  const customerNameKeys = new Set();
  if (customer) {
    [
      customer._id,
      customer.external_id
    ]
      .map(normalizeProfitKey)
      .filter(Boolean)
      .forEach((entry) => {
        customerKeys.add(entry);
        customerIdKeys.add(entry);
      });
    [
      customer.customerName,
      customer.displayName,
      customer.companyName,
      customer.contactPersonName
    ]
      .map(normalizeProfitKey)
      .filter(Boolean)
      .forEach((entry) => {
        customerKeys.add(entry);
        customerNameKeys.add(entry);
      });
  }
  const canUseNameFallback = customerIdKeys.size === 0;

  const invoiceRows = source.invoices.filter((invoice) => {
    const invoiceId = String(invoice?._id || invoice?.external_id || '').trim();
    const invoiceNo = normalizeProfitKey(invoice?.invoiceNumber);
    const invoiceCustomerId = normalizeProfitKey(invoice?.customerId || invoice?.customer_external_id || '');
    const invoiceCustomerName = normalizeProfitKey(invoice?.customerName);
    if (contractLookupId && (invoiceId === contractLookupId || invoiceNo === normalizeProfitKey(contractLookupId))) return true;
    if (!customerLookupId) return !contractLookupId;
    if (invoiceCustomerId && (invoiceCustomerId === normalizeProfitKey(customerLookupId) || customerIdKeys.has(invoiceCustomerId))) return true;
    if (!canUseNameFallback) return false;
    return invoiceCustomerName && customerNameKeys.has(invoiceCustomerName);
  });

  const relatedPayments = source.payments.filter((payment) => {
    const paymentInvoiceId = normalizeProfitKey(payment?.invoiceId || payment?.linkedInvoiceId || payment?.linkedInvoiceExternalId || '');
    const paymentInvoiceNo = normalizeProfitKey(payment?.invoiceNumber || '');
    const paymentCustomerId = normalizeProfitKey(payment?.customerId || payment?.customerExternalId || '');
    const paymentCustomerName = normalizeProfitKey(payment?.customerName);
    if (contractLookupId && (paymentInvoiceId === normalizeProfitKey(contractLookupId) || paymentInvoiceNo === normalizeProfitKey(contractLookupId))) return true;
    if (!customerLookupId) return false;
    if (paymentCustomerId && (paymentCustomerId === normalizeProfitKey(customerLookupId) || customerIdKeys.has(paymentCustomerId))) return true;
    if (!canUseNameFallback) return false;
    return paymentCustomerName && customerNameKeys.has(paymentCustomerName);
  });

  const relevantJobs = source.jobs.filter((job) => {
    const jobId = String(job?._id || '').trim();
    const jobCustomerId = normalizeProfitKey(job?.customerId || job?.customer_external_id || '');
    const jobCustomerName = normalizeProfitKey(job?.customerName);
    const jobContractId = String(job?.contractId || job?.invoiceId || job?.invoice_external_id || '').trim();
    const jobContractNo = normalizeProfitKey(job?.contractNumber || job?.invoiceNumber);
    const completedOrCosted = String(job?.status || '').trim().toLowerCase() === 'completed'
      || source.costItems.some((entry) => String(entry.serviceVisitId || '').trim() === jobId);
    if (visitLookupId) return jobId === visitLookupId;
    if (!completedOrCosted) return false;
    if (contractLookupId) return jobContractId === contractLookupId || jobContractNo === normalizeProfitKey(contractLookupId);
    if (!customerLookupId) return false;
    if (jobCustomerId && (jobCustomerId === normalizeProfitKey(customerLookupId) || customerIdKeys.has(jobCustomerId))) return true;
    return canUseNameFallback && jobCustomerName && customerNameKeys.has(jobCustomerName);
  });

  const allRelatedJobs = source.jobs.filter((job) => {
    const jobCustomerId = normalizeProfitKey(job?.customerId || job?.customer_external_id || '');
    const jobCustomerName = normalizeProfitKey(job?.customerName);
    const jobContractId = normalizeProfitKey(job?.contractId || job?.invoiceId || job?.invoice_external_id || '');
    const jobContractNo = normalizeProfitKey(job?.contractNumber || job?.invoiceNumber);
    if (contractLookupId) return jobContractId === normalizeProfitKey(contractLookupId) || jobContractNo === normalizeProfitKey(contractLookupId);
    if (!customerLookupId) return false;
    if (jobCustomerId && (jobCustomerId === normalizeProfitKey(customerLookupId) || customerIdKeys.has(jobCustomerId))) return true;
    return canUseNameFallback && jobCustomerName && customerNameKeys.has(jobCustomerName);
  });

  const relatedCostItems = source.costItems.filter((item) => {
    const itemCustomerId = normalizeProfitKey(item.customerId || item.customer_external_id || '');
    const itemContractId = String(item.contractId || '').trim();
    const itemVisitId = String(item.serviceVisitId || '').trim();
    if (visitLookupId) return itemVisitId === visitLookupId;
    if (contractLookupId && itemContractId === contractLookupId) return true;
    if (!customerLookupId) return false;
    return itemCustomerId === normalizeProfitKey(customerLookupId);
  });

  const invoiceById = new Map(invoiceRows.map((invoice) => [String(invoice._id || '').trim(), invoice]));
  const invoiceByNumber = new Map(invoiceRows.map((invoice) => [normalizeProfitKey(invoice.invoiceNumber), invoice]));
  const visitRows = [];
  const contractMap = new Map();

  const registerContract = (contractKey, contractInvoice = null) => {
    if (!contractKey) return null;
    if (!contractMap.has(contractKey)) {
      contractMap.set(contractKey, {
        contractKey,
        invoice: contractInvoice,
        jobs: [],
        costItems: [],
        revenue: 0,
        totalCost: 0,
        costBreakdown: {
          chemical: 0,
          manpower: 0,
          conveyance: 0,
          material: 0,
          complaint: 0,
          other: 0,
          totalCost: 0
        }
      });
    }
    if (contractInvoice && !contractMap.get(contractKey).invoice) {
      contractMap.get(contractKey).invoice = contractInvoice;
    }
    return contractMap.get(contractKey);
  };

  const deriveContractKeyFromJob = (job = {}) => {
    const direct = String(job.contractId || job.invoiceId || job.invoice_external_id || '').trim();
    if (direct) return direct;
    const number = String(job.contractNumber || job.invoiceNumber || '').trim();
    if (number) {
      const matched = invoiceByNumber.get(normalizeProfitKey(number));
      if (matched) return String(matched._id || '').trim();
      return number;
    }
    return '';
  };

  invoiceRows.forEach((invoice) => {
    const key = String(invoice._id || invoice.external_id || invoice.invoiceNumber || '').trim();
    if (!key) return;
    registerContract(key, invoice);
  });

  const completedJobs = visitLookupId
    ? relevantJobs
    : relevantJobs.filter((job) => String(job?.status || '').trim().toLowerCase() === 'completed' || source.costItems.some((item) => String(item.serviceVisitId || '').trim() === String(job?._id || '').trim()));

  for (const job of completedJobs) {
    const visitId = String(job._id || '').trim();
    const contractKey = deriveContractKeyFromJob(job) || contractLookupId;
    const contractInvoice = invoiceById.get(contractKey) || invoiceByNumber.get(normalizeProfitKey(job.contractNumber || job.invoiceNumber || '')) || null;
    const contractBucket = registerContract(contractKey || `JOB-${visitId}`, contractInvoice);
    if (contractBucket) contractBucket.jobs.push(job);

    const storedVisitItems = relatedCostItems.filter((entry) => String(entry.serviceVisitId || '').trim() === visitId);
    const visitItems = storedVisitItems.length > 0
      ? storedVisitItems
      : await buildAutoJobCostItems({ job, settings, employees: source.employees, catalog: source.items });
    const grouped = groupProfitCostItems(visitItems);
    const revenueSourceInvoice = contractInvoice || invoiceRows.find((invoice) => String(invoice._id || '').trim() === contractKey) || null;
    const contractRevenue = revenueSourceInvoice ? getInvoiceBaseRevenue(revenueSourceInvoice, settings) : 0;
    const regularJobsCount = Math.max(1, completedJobs.filter((entry) => {
      const entryId = String(entry._id || '').trim();
      const entryItems = relatedCostItems.filter((item) => String(item.serviceVisitId || '').trim() === entryId);
      const currentItems = entryItems.length > 0 ? entryItems : [];
      return !currentItems.some((item) => normalizeProfitCostType(item.itemType || item.item_type || 'other') === 'complaint');
    }).length);
    const hasComplaint = visitItems.some((item) => normalizeProfitCostType(item.itemType || item.item_type || 'other') === 'complaint');
    const allocatedRevenue = hasComplaint || regularJobsCount === 0 ? 0 : Number((contractRevenue / regularJobsCount).toFixed(2));
    const profit = Number((allocatedRevenue - grouped.totalCost).toFixed(2));
    const marginPercent = allocatedRevenue > 0 ? Number(((profit / allocatedRevenue) * 100).toFixed(2)) : 0;

    visitRows.push({
      id: visitId,
      date: formatIsoDate(job.scheduledDate || job.serviceDate || job.createdAt || job.updatedAt || ''),
      contractId: contractKey,
      contract: String(contractInvoice?.invoiceNumber || job.contractNumber || job.invoiceNumber || contractKey || '-'),
      service: String(job.serviceName || job.service_type || job.serviceInstructions || 'Service Visit').trim(),
      visitType: hasComplaint ? 'Complaint / Revisit' : 'Service Visit',
      revenue: allocatedRevenue,
      chemicalCost: grouped.chemical,
      manpowerCost: grouped.manpower,
      conveyanceCost: grouped.conveyance,
      materialCost: grouped.material,
      complaintCost: grouped.complaint,
      otherCost: grouped.other,
      totalCost: grouped.totalCost,
      profit,
      marginPercent,
      notes: String(job.reviewRemarks || job.remarks || job.serviceInstructions || '').trim(),
      costItems: visitItems
    });

    if (contractBucket) {
      contractBucket.costItems.push(...visitItems);
      contractBucket.revenue = contractRevenue;
      contractBucket.totalCost = groupProfitCostItems(contractBucket.costItems).totalCost;
      contractBucket.costBreakdown = groupProfitCostItems(contractBucket.costItems);
      contractBucket.jobs = Array.from(new Map(contractBucket.jobs.map((entry) => [String(entry._id || '').trim(), entry])).values());
    }
  }

  const contractRows = [];
  contractMap.forEach((bucket, key) => {
    const contractInvoice = bucket.invoice || invoiceRows.find((invoice) => String(invoice._id || '').trim() === key) || invoiceRows.find((invoice) => normalizeProfitKey(invoice.invoiceNumber) === normalizeProfitKey(key)) || null;
    const revenue = contractInvoice ? getInvoiceBaseRevenue(contractInvoice, settings) : bucket.revenue;
    const costBreakdown = groupProfitCostItems(bucket.costItems);
    const profit = Number((revenue - costBreakdown.totalCost).toFixed(2));
    const marginPercent = revenue > 0 ? Number(((profit / revenue) * 100).toFixed(2)) : 0;
    const completedCount = bucket.jobs.length;
    const complaintVisits = bucket.jobs.filter((job) => {
      const visitId = String(job._id || '').trim();
      const items = bucket.costItems.filter((item) => String(item.serviceVisitId || '').trim() === visitId);
      return items.some((item) => normalizeProfitCostType(item.itemType || item.item_type || 'other') === 'complaint');
    }).length;
    const scheduleCount = Array.isArray(contractInvoice?.serviceSchedules) && contractInvoice.serviceSchedules.length > 0
      ? contractInvoice.serviceSchedules.length
      : Math.max(1, completedCount);

    contractRows.push({
      contractId: key,
      invoiceId: contractInvoice?._id || key,
      contractNumber: String(contractInvoice?.invoiceNumber || key || '-'),
      customerId: String(contractInvoice?.customerId || bucket.jobs[0]?.customerId || customer?._id || '').trim(),
      customerName: String(contractInvoice?.customerName || customer?.displayName || customer?.companyName || bucket.jobs[0]?.customerName || 'Customer').trim(),
      frequency: scheduleCount,
      invoiceValue: revenue,
      totalCost: costBreakdown.totalCost,
      profit,
      marginPercent,
      totalVisits: completedCount,
      complaintVisits,
      costBreakdown,
      revenue,
      visitRows: visitRows.filter((row) => row.contractId === key)
    });
  });

  const invoiceRevenueFallback = relatedPayments.reduce((sum, payment) => sum + getPaymentBaseRevenue(payment, settings), 0);
  let totalRevenue = contractRows.reduce((sum, row) => sum + Number(row.revenue || 0), 0);
  if (totalRevenue <= 0 && invoiceRows.length === 0 && relatedPayments.length > 0) {
    totalRevenue = invoiceRevenueFallback;
  }
  const totalCost = contractRows.reduce((sum, row) => sum + Number(row.totalCost || 0), 0);
  const totalProfit = Number((totalRevenue - totalCost).toFixed(2));
  const profitMarginPercent = totalRevenue > 0 ? Number(((totalProfit / totalRevenue) * 100).toFixed(2)) : 0;
  const totalVisits = visitRows.length;
  const complaintVisits = visitRows.filter((row) => String(row.visitType || '').toLowerCase().includes('complaint')).length;
  const costBreakdown = groupProfitCostItems(relatedCostItems.length > 0 ? relatedCostItems : visitRows.flatMap((row) => row.costItems || []));
  const lowMarginWarningPercent = Number(settings.profitCostLowMarginWarningPercent ?? defaultSettings.profitCostLowMarginWarningPercent) || defaultSettings.profitCostLowMarginWarningPercent;
  const renewalRows = await loadRenewalRowsReadOnly().catch((error) => {
    console.error('Failed to load renewals for customer profit snapshot:', error.message);
    return [];
  });
  const customerSummary = buildCustomerRelationshipSummary({
    customer,
    invoices: invoiceRows,
    jobs: allRelatedJobs,
    payments: relatedPayments,
    renewals: renewalRows,
    settings,
    relatedCostItems
  });
  const customerDetails = customer ? {
    id: String(customer._id || customer.external_id || '').trim(),
    name: String(customer.displayName || customer.customerName || customer.companyName || customer.name || '').trim(),
    mobile: String(customer.mobileNumber || customer.mobile || customer.workPhone || '').trim(),
    alternateMobile: String(customer.altNumber || customer.alternateMobile || customer.whatsappNumber || '').trim(),
    email: String(customer.emailId || customer.email || '').trim(),
    address: String(customer.billingAddress || customer.address || customer.shippingAddress || '').trim(),
    billingAddress: String(customer.billingAddress || customer.billingAddressText || customer.address || invoiceRows[0]?.billingAddressText || invoiceRows[0]?.billingAddress || '').trim(),
    shippingAddress: String(customer.shippingAddress || customer.shippingAddressText || invoiceRows[0]?.shippingAddressText || invoiceRows[0]?.shippingAddress || '').trim(),
    location: [customer.area || customer.billingArea, customer.city || customer.billingCity || customer.state || customer.billingState].filter(Boolean).join(', '),
    customerType: String(customer.customerType || customer.type || invoiceRows[0]?.customerType || '').trim(),
    gstin: String(customer.gstNumber || customer.gstin || customer.gstNo || '').trim(),
    customerSince: customerSummaryDate(customer.sourceCreatedAt || customer.createdAt || customer.created_at || invoiceRows[invoiceRows.length - 1]?.date || '')
  } : null;

  return {
    customer: customer || null,
    customerDetails,
    customerSummary,
    settings,
    revenue: {
      base: totalRevenue,
      source: invoiceRows.length > 0 ? 'invoice' : (relatedPayments.length > 0 ? 'payment' : 'invoice')
    },
    costs: {
      total: totalCost,
      breakdown: costBreakdown,
      dataAvailable: relatedCostItems.length > 0
    },
    profit: {
      amount: totalProfit,
      marginPercent: profitMarginPercent,
      status: totalProfit >= 0 ? 'Profit' : 'Loss',
      lowMarginWarning: profitMarginPercent > 0 && profitMarginPercent < lowMarginWarningPercent,
      lowMarginWarningPercent,
      dataAvailable: relatedCostItems.length > 0
    },
    totals: {
      totalRevenue,
      totalCost,
      totalProfit,
      profitMarginPercent,
      totalVisits,
      complaintVisits
    },
    contractRows: includeAllCustomerContracts ? contractRows : contractRows.filter((row) => !contractLookupId || row.contractId === contractLookupId || row.invoiceId === contractLookupId),
    visitRows,
    costBreakdown,
    selectedContract: includeAllCustomerContracts ? null : contractRows.find((row) => row.contractId === contractLookupId || row.invoiceId === contractLookupId) || contractRows[0] || null
  };
};

const customerPremiseModernColumns = [
  { name: 'premise_code', definition: 'VARCHAR(100) NULL' },
  { name: 'attention_name', definition: 'VARCHAR(255) NULL' },
  { name: 'mobile', definition: 'VARCHAR(50) NULL' },
  { name: 'alt_mobile', definition: 'VARCHAR(50) NULL' },
  { name: 'gst_number', definition: 'VARCHAR(50) NULL' },
  { name: 'address_line_1', definition: 'TEXT NULL' },
  { name: 'area', definition: 'VARCHAR(255) NULL' },
  { name: 'landmark', definition: 'VARCHAR(255) NULL' }
];

const safeJsonParse = (value, fallback = {}) => {
  if (!value) return fallback;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
};

const toIntId = (value) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : null;
};

const normalizePremisePayload = (body = {}, customer = {}, fallbackId = '') => {
  const address = String(body.address || body.premiseAddress || '').trim();
  return {
    premiseId: String(body.premiseId || body.premise_id || fallbackId || `PREM-${Date.now()}`).trim(),
    premiseCode: String(body.premiseCode || body.premise_code || body.premiseId || body.premise_id || fallbackId || `PREM-${Date.now()}`).trim(),
    premiseLabel: String(body.premiseLabel || body.premise_label || '').trim() || 'Main Premise',
    premiseType: String(body.premiseType || body.premise_type || '').trim().toLowerCase() === 'shipping' ? 'Shipping' : 'Billing',
    contactPerson: String(body.contactPerson || body.contact_person || customer.contactPersonName || customer.name || '').trim(),
    attentionName: String(body.attentionName || body.attention_name || body.contactPerson || body.contact_person || customer.contactPersonName || customer.name || '').trim(),
    phone: normalizeOptionalIndianMobileNumber(body.phone || customer.mobileNumber || customer.workPhone || ''),
    mobile: normalizeOptionalIndianMobileNumber(body.mobile || body.phone || customer.mobileNumber || customer.workPhone || ''),
    altMobile: normalizeOptionalIndianMobileNumber(body.altMobile || body.alt_mobile || customer.altNumber || ''),
    email: String(body.email || customer.emailId || customer.email || '').trim(),
    address,
    addressLine1: String(body.addressLine1 || body.address_line_1 || body.address || body.premiseAddress || '').trim(),
    areaName: String(body.areaName || body.area_name || '').trim(),
    area: String(body.area || body.areaName || body.area_name || '').trim(),
    city: String(body.city || '').trim(),
    state: String(body.state || '').trim(),
    pincode: String(body.pincode || '').trim(),
    googlePlaceId: String(body.googlePlaceId || body.google_place_id || '').trim(),
    googlePlaceName: String(body.googlePlaceName || body.google_place_name || '').trim(),
    googleMapUrl: String(body.googleMapUrl || body.google_map_url || '').trim(),
    gstNumber: String(body.gstNumber || body.gst_number || customer.gstNumber || '').trim(),
    landmark: String(body.landmark || '').trim(),
    isDefault: body.isDefault ?? body.is_default ? 1 : 0,
    isBilling: body.isBilling ?? body.is_billing ? 1 : 0,
    isShipping: body.isShipping ?? body.is_shipping ? 1 : 0,
    isActive: body.isActive === false || body.is_active === 0 ? 0 : 1
  };
};

const mapPremiseRow = (row = {}) => ({
  id: row.id,
  premiseId: row.premise_id,
  premise_id: row.premise_id,
  premiseCode: row.premise_code || row.premise_id || '',
  premise_code: row.premise_code || row.premise_id || '',
  customerId: row.customer_id,
  premiseLabel: row.premise_label || '',
  premise_label: row.premise_label || '',
  premiseType: row.premise_type || 'Service',
  premise_type: row.premise_type || 'Service',
  contactPerson: row.contact_person || '',
  attentionName: row.attention_name || row.contact_person || '',
  phone: row.phone || '',
  mobile: row.mobile || row.phone || '',
  altMobile: row.alt_mobile || '',
  email: row.email || '',
  address: row.address || '',
  addressLine1: row.address_line_1 || row.address || '',
  areaName: row.area_name || '',
  area_name: row.area_name || '',
  area: row.area || row.area_name || '',
  city: row.city || '',
  state: row.state || '',
  pincode: row.pincode || '',
  googlePlaceId: row.google_place_id || '',
  googlePlaceName: row.google_place_name || '',
  googleMapUrl: row.google_map_url || '',
  gstNumber: row.gst_number || '',
  landmark: row.landmark || '',
  isDefault: !!row.is_default,
  isBilling: !!row.is_billing,
  isShipping: !!row.is_shipping,
  isActive: row.is_active !== 0,
  payload: safeJsonParse(row.payload, null)
});

const ensureCustomerPremisesInfrastructure = async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  await conn.query(`
    CREATE TABLE IF NOT EXISTS customer_premises (
      id INT AUTO_INCREMENT PRIMARY KEY,
      premise_id VARCHAR(100) UNIQUE,
      customer_id INT NOT NULL,
      premise_code VARCHAR(100) NULL,
      premise_label VARCHAR(255) NULL,
      premise_type ENUM('Billing','Shipping','Service','Other') DEFAULT 'Service',
      attention_name VARCHAR(255) NULL,
      contact_person VARCHAR(255) NULL,
      mobile VARCHAR(50) NULL,
      alt_mobile VARCHAR(50) NULL,
      phone VARCHAR(50) NULL,
      email VARCHAR(255) NULL,
      gst_number VARCHAR(50) NULL,
      address_line_1 TEXT NULL,
      address TEXT NULL,
      area VARCHAR(255) NULL,
      area_name VARCHAR(255) NULL,
      city VARCHAR(100) NULL,
      state VARCHAR(100) NULL,
      pincode VARCHAR(20) NULL,
      landmark VARCHAR(255) NULL,
      latitude DECIMAL(10,8) NULL,
      longitude DECIMAL(11,8) NULL,
      google_place_id VARCHAR(255) NULL,
      google_place_name VARCHAR(255) NULL,
      google_map_url TEXT NULL,
      gst_number VARCHAR(50) NULL,
      is_default TINYINT(1) DEFAULT 0,
      is_billing TINYINT(1) DEFAULT 0,
      is_shipping TINYINT(1) DEFAULT 0,
      is_active TINYINT(1) DEFAULT 1,
      payload JSON NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await ensureColumnsIfMissing(conn, 'customer_premises', [
    { name: 'premise_id', definition: 'VARCHAR(100) NULL' },
    { name: 'customer_id', definition: 'INT NOT NULL' },
    ...customerPremiseModernColumns,
    { name: 'premise_label', definition: 'VARCHAR(255) NULL' },
    { name: 'premise_type', definition: "ENUM('Billing','Shipping','Service','Other') DEFAULT 'Service'" },
    { name: 'contact_person', definition: 'VARCHAR(255) NULL' },
    { name: 'phone', definition: 'VARCHAR(50) NULL' },
    { name: 'email', definition: 'VARCHAR(255) NULL' },
    { name: 'address', definition: 'TEXT NULL' },
    { name: 'area_name', definition: 'VARCHAR(255) NULL' },
    { name: 'city', definition: 'VARCHAR(100) NULL' },
    { name: 'state', definition: 'VARCHAR(100) NULL' },
    { name: 'pincode', definition: 'VARCHAR(20) NULL' },
    { name: 'latitude', definition: 'DECIMAL(10,8) NULL' },
    { name: 'longitude', definition: 'DECIMAL(11,8) NULL' },
    { name: 'google_place_id', definition: 'VARCHAR(255) NULL' },
    { name: 'google_place_name', definition: 'VARCHAR(255) NULL' },
    { name: 'google_map_url', definition: 'TEXT NULL' },
    { name: 'gst_number', definition: 'VARCHAR(50) NULL' },
    { name: 'is_default', definition: 'TINYINT(1) DEFAULT 0' },
    { name: 'is_billing', definition: 'TINYINT(1) DEFAULT 0' },
    { name: 'is_shipping', definition: 'TINYINT(1) DEFAULT 0' },
    { name: 'is_active', definition: 'TINYINT(1) DEFAULT 1' },
    { name: 'payload', definition: 'JSON NULL' }
  ]);
  try {
    await conn.query('ALTER TABLE customer_premises DROP COLUMN gstin');
  } catch (error) {
    if (!/can't drop|unknown column|doesn't exist/i.test(String(error.message || ''))) {
      console.warn('[MySQL] customer_premises gstin drop failed:', error.message);
    }
  }
  try {
    await conn.query('ALTER TABLE customer_premises DROP COLUMN country');
  } catch (error) {
    if (!/can't drop|unknown column|doesn't exist/i.test(String(error.message || ''))) {
      console.warn('[MySQL] customer_premises country drop failed:', error.message);
    }
  }
  try {
    await conn.query('ALTER TABLE customer_premises DROP COLUMN place_of_supply');
  } catch (error) {
    if (!/can't drop|unknown column|doesn't exist/i.test(String(error.message || ''))) {
      console.warn('[MySQL] customer_premises place_of_supply drop failed:', error.message);
    }
  }
  try {
    await conn.query('ALTER TABLE customer_premises DROP COLUMN premise_name');
  } catch (error) {
    if (!/can't drop|unknown column|doesn't exist/i.test(String(error.message || ''))) {
      console.warn('[MySQL] customer_premises premise_name drop failed:', error.message);
    }
  }
  try {
    await conn.query('ALTER TABLE customer_premises DROP COLUMN address_line_2');
  } catch (error) {
    if (!/can't drop|unknown column|doesn't exist/i.test(String(error.message || ''))) {
      console.warn('[MySQL] customer_premises address_line_2 drop failed:', error.message);
    }
  }
  await ensureColumnsIfMissing(conn, 'jobs', premiseSnapshotColumns);
  await ensureColumnsIfMissing(conn, 'jobs', [
    { name: 'job_card_number', definition: 'VARCHAR(50) NULL' },
    { name: 'service_start_time', definition: 'DATETIME NULL' },
    { name: 'service_end_time', definition: 'DATETIME NULL' },
    { name: 'technician_remarks', definition: 'TEXT NULL' },
    { name: 'customer_observation', definition: 'TEXT NULL' },
    { name: 'infestation_level', definition: 'VARCHAR(30) NULL' },
    { name: 'customer_signature', definition: 'LONGTEXT NULL' },
    { name: 'technician_signature', definition: 'LONGTEXT NULL' },
    { name: 'rat_count', definition: 'INT NULL' },
    { name: 'rodent_box_count', definition: 'INT NULL' },
    { name: 'rodent_box_location', definition: 'TEXT NULL' },
    { name: 'bait_used', definition: 'VARCHAR(255) NULL' },
    { name: 'recommendation', definition: 'TEXT NULL' }
  ]);
  await ensureColumnsIfMissing(conn, 'invoices', premiseSnapshotColumns);
  await ensureColumnsIfMissing(conn, 'quotations', premiseSnapshotColumns);
  await ensureContractsTable(conn);
  await ensureColumnsIfMissing(conn, 'contracts', premiseSnapshotColumns);
  try {
    await conn.query('CREATE UNIQUE INDEX uk_customer_premises_premise_id ON customer_premises (premise_id)');
  } catch (error) {
    if (!/duplicate|already exists/i.test(String(error.message || ''))) throw error;
  }

  for (const indexSql of [
    'CREATE INDEX idx_customer_premises_customer_id ON customer_premises (customer_id)',
    'CREATE INDEX idx_customer_premises_pincode ON customer_premises (pincode)',
    'CREATE INDEX idx_customer_premises_is_default ON customer_premises (is_default)',
    'CREATE INDEX idx_customer_premises_is_active ON customer_premises (is_active)'
  ]) {
    try {
      await conn.query(indexSql);
    } catch (error) {
      if (!/duplicate|already exists/i.test(String(error.message || ''))) throw error;
    }
  }

  if (!customerPremisesCustomerFkEnsured) {
    try {
      const [fkRows] = await conn.query(
        `SELECT COUNT(*) AS count
         FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'customer_premises'
           AND COLUMN_NAME = 'customer_id'
           AND REFERENCED_TABLE_NAME = 'customers'
           AND REFERENCED_COLUMN_NAME = 'id'`
      );
      const hasCustomerFk = Number(fkRows?.[0]?.count || 0) > 0;
      if (!hasCustomerFk) {
        await conn.query(
          `DELETE cp
           FROM customer_premises cp
           LEFT JOIN customers c ON c.id = cp.customer_id
           WHERE c.id IS NULL`
        );
        await conn.query(
          `ALTER TABLE customer_premises
           ADD CONSTRAINT fk_customer_premises_customer
           FOREIGN KEY (customer_id) REFERENCES customers(id)
           ON DELETE CASCADE ON UPDATE CASCADE`
        );
      }
      customerPremisesCustomerFkEnsured = true;
    } catch (error) {
      if (!/Duplicate|already exists|errno: 121|errno: 1452/i.test(String(error.message || ''))) {
        console.warn('[MySQL] customer_premises customer FK ensure failed:', error.message);
      }
    }
  }
};

const fetchCustomerRecordForPremise = async (conn, customerId) => {
  const targetId = String(customerId || '').trim();
  const numericId = toIntId(targetId);
  const [rows] = await conn.query(
    numericId
      ? 'SELECT id, external_id, billing_address, shipping_address, area_name, city, billing_state, shipping_state, state, pincode, payload FROM customers WHERE external_id = ? OR id = ? LIMIT 1'
      : 'SELECT id, external_id, billing_address, shipping_address, area_name, city, billing_state, shipping_state, state, pincode, payload FROM customers WHERE external_id = ? LIMIT 1',
    numericId ? [targetId, numericId] : [targetId]
  );
  const row = Array.isArray(rows) && rows.length ? rows[0] : null;
  if (!row) return null;
  const payload = hydrateCustomerMysqlRow(row);
  return { rowId: Number(row.id), externalId: row.external_id || String(row.id), payload };
};

const legacyCustomerToPremise = (customer = {}, rowId) => {
  const billingAddress = String(customer.billingAddress || customer.billingStreet1 || '').trim();
  const shippingAddress = String(customer.shippingAddress || customer.shippingStreet1 || '').trim();
  return normalizePremisePayload({
    premiseId: `PREM-${customer._id || rowId}-MAIN`,
    premiseLabel: 'Billing Address',
    premiseType: 'Billing',
    contactPerson: customer.contactPersonName || customer.name || '',
    phone: customer.mobileNumber || customer.workPhone || '',
    email: customer.emailId || customer.email || '',
    address: billingAddress || shippingAddress || 'Address not provided',
    areaName: customer.billingArea || customer.area || customer.shippingArea || '',
    city: customer.city || '',
    state: customer.billingState || customer.state || customer.placeOfSupply || customer.shippingState || '',
    pincode: customer.billingPincode || customer.pincode || customer.shippingPincode || '',
    gstNumber: customer.gstNumber || '',
    isDefault: 1,
    isBilling: 1,
    isShipping: billingAddress && shippingAddress && billingAddress === shippingAddress ? 1 : 0,
    googlePlaceId: customer.googlePlaceId || '',
    googlePlaceName: customer.googlePlaceName || '',
  }, customer, `PREM-${rowId}-MAIN`);
};

const insertOrUpdatePremise = async (conn, customerRowId, premise) => {
  if (!String(premise.address || '').trim()) {
    throw new Error('Premise address is required');
  }
  if (premise.isDefault) {
    await conn.query('UPDATE customer_premises SET is_default = 0 WHERE customer_id = ?', [customerRowId]);
  }
  const payload = JSON.stringify(premise);
  await conn.query(
    `INSERT INTO customer_premises (
      premise_id, customer_id, premise_code, premise_label, premise_type,
      attention_name, contact_person, mobile, alt_mobile, phone, email,
      address_line_1, address, area, area_name, city, state, pincode, landmark,
      google_place_id, google_place_name, google_map_url, gst_number, is_default, is_billing, is_shipping, is_active, payload
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      premise_code=VALUES(premise_code),
      premise_label=VALUES(premise_label), premise_type=VALUES(premise_type),
      attention_name=VALUES(attention_name), contact_person=VALUES(contact_person),
      mobile=VALUES(mobile), alt_mobile=VALUES(alt_mobile), phone=VALUES(phone),
      email=VALUES(email), gst_number=VALUES(gst_number),
      address_line_1=VALUES(address_line_1),
      address=VALUES(address), area=VALUES(area), area_name=VALUES(area_name),
      city=VALUES(city), state=VALUES(state), pincode=VALUES(pincode),
      landmark=VALUES(landmark),
      google_place_id=VALUES(google_place_id), google_place_name=VALUES(google_place_name), google_map_url=VALUES(google_map_url),
      is_default=VALUES(is_default), is_billing=VALUES(is_billing),
      is_shipping=VALUES(is_shipping), is_active=VALUES(is_active), payload=VALUES(payload)`,
    [
      premise.premiseId, customerRowId, premise.premiseCode || premise.premiseId,
      premise.premiseLabel, premise.premiseType,
      premise.attentionName || premise.contactPerson, premise.contactPerson,
      premise.mobile || premise.phone, premise.altMobile || '', premise.phone, premise.email,
      premise.addressLine1 || premise.address, premise.address,
      premise.area || premise.areaName, premise.areaName, premise.city, premise.state,
      premise.pincode, premise.landmark || '', premise.googlePlaceId, premise.googlePlaceName,
      premise.googleMapUrl, premise.gstNumber || '', premise.isDefault,
      premise.isBilling, premise.isShipping, premise.isActive, payload
    ]
  );
};

const ensureDefaultPremiseForCustomer = async (conn, customerId, { persist = true } = {}) => {
  await ensureCustomerPremisesInfrastructure(conn);
  const customer = await fetchCustomerRecordForPremise(conn, customerId);
  if (!customer) return [];
  const [existing] = await conn.query(
    'SELECT * FROM customer_premises WHERE customer_id = ? AND is_active = 1 ORDER BY is_default DESC, id ASC',
    [customer.rowId]
  );
  if (Array.isArray(existing) && existing.length > 0) return existing.map(mapPremiseRow);
  if (!persist) {
    const error = new Error('Create an active premise for this customer before selecting a premises address.');
    error.statusCode = 409;
    throw error;
  }
  const premise = legacyCustomerToPremise({ ...customer.payload, _id: customer.externalId }, customer.rowId);
  await insertOrUpdatePremise(conn, customer.rowId, premise);
  const [rows] = await conn.query(
    'SELECT * FROM customer_premises WHERE customer_id = ? AND is_active = 1 ORDER BY is_default DESC, id ASC',
    [customer.rowId]
  );
  return (Array.isArray(rows) ? rows : []).map(mapPremiseRow);
};

let employeeAuthColumnsEnsured = false;
const ensureEmployeeAuthColumns = async (conn) => {
  if (employeeAuthColumnsEnsured) return;
  await ensureColumnsIfMissing(conn, 'employees', [
    { name: 'password', definition: 'VARCHAR(255) NULL' },
    { name: 'portal_password', definition: 'VARCHAR(255) NULL' },
    { name: 'employment_status', definition: 'VARCHAR(40) NULL' },
    { name: 'resignation_date', definition: 'DATE NULL' },
    { name: 'app_access_enabled', definition: 'TINYINT(1) NULL' },
    { name: 'web_portal_access_enabled', definition: 'TINYINT(1) NOT NULL DEFAULT 0' },
    { name: 'status', definition: 'VARCHAR(80) NULL' },
    { name: 'technician_session_version', definition: 'INT NOT NULL DEFAULT 0' },
    { name: 'technician_session_id_hash', definition: 'CHAR(64) NULL' },
    { name: 'technician_session_issued_at', definition: 'DATETIME NULL' }
  ]);
  employeeAuthColumnsEnsured = true;
};

const invalidateTechnicianAppSessionsForEmployee = async (conn, employeeId) => {
  const numericId = Number(employeeId);
  const safeNumericId = Number.isFinite(numericId) ? numericId : -1;
  await conn.query(
    `
    UPDATE employees
    SET technician_session_version = COALESCE(technician_session_version, 0) + 1,
        technician_session_id_hash = NULL,
        technician_session_issued_at = NULL
    WHERE external_id = ? OR id = ?
    `,
    [employeeId, safeNumericId]
  );
};

let customerPremisesCustomerFkEnsured = false;

const upsertLeadToMysql = async (conn, lead) => {
  await ensureLeadPlaceColumns(conn);
  const quotationValueRaw = lead.quotation_value !== undefined && lead.quotation_value !== null && lead.quotation_value !== ''
    ? Number(lead.quotation_value)
    : (String(lead.quotationValue || '').trim() ? Number(lead.quotationValue) : null);
  const quotationValue = Number.isFinite(quotationValueRaw) ? quotationValueRaw : null;
  const referenceCustomerDate = String(lead.referenceCustomerDate || lead.referredByCustomerDate || '').trim() || null;
  const sourceCreatedAt = lead.createdAt || lead.sourceCreatedAt || lead.date || lead.leadDate || null;
  const sourceUpdatedAt = new Date().toISOString();
  await conn.query(
    `INSERT INTO leads (
      external_id, lead_date, customer_name, display_name, company_name, contact_person_name, title, mobile,
      whatsapp_number, email_id, address, area_name, city, state, pincode, pest_issue,
      quotation_value, lead_source, lead_status, assigned_to, followup_date,
      remarks, reference_customer_id, reference_customer_name, reference_customer_date,
      google_place_id, google_place_name, google_phone, google_website, latitude, longitude,
      source_created_at, source_updated_at, payload
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      lead_date=VALUES(lead_date),
      customer_name=VALUES(customer_name),
      display_name=VALUES(display_name),
      company_name=VALUES(company_name),
      contact_person_name=VALUES(contact_person_name),
      title=VALUES(title),
      mobile=VALUES(mobile),
      whatsapp_number=VALUES(whatsapp_number),
      email_id=VALUES(email_id),
      address=VALUES(address),
      area_name=VALUES(area_name),
      city=VALUES(city),
      state=VALUES(state),
      pincode=VALUES(pincode),
      pest_issue=VALUES(pest_issue),
      quotation_value=VALUES(quotation_value),
      lead_source=VALUES(lead_source),
      lead_status=VALUES(lead_status),
      assigned_to=VALUES(assigned_to),
      followup_date=VALUES(followup_date),
      remarks=VALUES(remarks),
      reference_customer_id=VALUES(reference_customer_id),
      reference_customer_name=VALUES(reference_customer_name),
      reference_customer_date=VALUES(reference_customer_date),
      google_place_id=VALUES(google_place_id),
      google_place_name=VALUES(google_place_name),
      google_phone=VALUES(google_phone),
      google_website=VALUES(google_website),
      latitude=VALUES(latitude),
      longitude=VALUES(longitude),
      source_created_at=VALUES(source_created_at),
      source_updated_at=VALUES(source_updated_at),
      payload=VALUES(payload)`,
    [
      lead._id,
      lead.leadDate || lead.date || null,
      lead.customerName || null,
      lead.displayName || null,
      lead.companyName || null,
      lead.contactPersonName || null,
      lead.title || null,
      lead.mobile || null,
      lead.whatsappNumber || null,
      lead.emailId || null,
      lead.address || null,
      lead.areaName || null,
      lead.city || null,
      lead.state || null,
      lead.pincode || null,
      lead.pestIssue || null,
      quotationValue,
      lead.leadSource || null,
      lead.leadStatus || null,
      lead.assignedTo || null,
      lead.followupDate || null,
      lead.remarks || null,
      lead.referenceCustomerId || lead.referredByCustomerId || null,
      lead.referenceCustomerName || lead.referredByCustomerName || null,
      referenceCustomerDate,
      lead.googlePlaceId || null,
      lead.googlePlaceName || null,
      lead.googlePhone || null,
      lead.googleWebsite || null,
      lead.latitude ? Number(lead.latitude) : null,
      lead.longitude ? Number(lead.longitude) : null,
      sourceCreatedAt,
      sourceUpdatedAt,
      JSON.stringify(lead)
    ]
  );
};

const normalizeLeadRow = (row = {}) => {
  const payload = parseMysqlLeadPayload(row?.payload) || {};
  return normalizeLeadShape({
    ...payload,
    _id: row?.external_id || payload?._id || '',
    leadDate: row?.lead_date || payload?.leadDate || payload?.date || '',
    quotation_value: row?.quotation_value ?? payload?.quotation_value ?? payload?.quotationValue ?? '',
    remarks: row?.remarks ?? payload?.remarks ?? payload?.notes ?? '',
    referenceCustomerId: row?.reference_customer_id ?? payload?.referenceCustomerId ?? payload?.referredByCustomerId ?? '',
    referenceCustomerName: row?.reference_customer_name ?? payload?.referenceCustomerName ?? payload?.referredByCustomerName ?? '',
    referenceCustomerDate: row?.reference_customer_date ?? payload?.referenceCustomerDate ?? payload?.referredByCustomerDate ?? '',
    sourceCreatedAt: row?.source_created_at ?? payload?.sourceCreatedAt ?? '',
    sourceUpdatedAt: row?.source_updated_at ?? payload?.sourceUpdatedAt ?? ''
  }, row?.external_id || payload?._id || '');
};

const saveLeadToJsonFallback = (lead) => {
  try {
    const rows = readJsonFile(leadsFile, []);
    const list = Array.isArray(rows) ? rows : [];
    const leadId = String(lead?._id || '').trim();
    const nextRows = leadId && list.some((entry) => String(entry?._id || '').trim() === leadId)
      ? list.map((entry) => (String(entry?._id || '').trim() === leadId ? lead : entry))
      : [lead, ...list];
    fs.writeFileSync(leadsFile, JSON.stringify(nextRows, null, 2));
    return true;
  } catch (error) {
    console.error('Failed to save lead JSON fallback:', error.message);
    return false;
  }
};

const loadRecentLeadPayloads = async () => {
  const payloads = [];
  if (canUseMysql()) {
    try {
      const mysqlRows = await withMysqlConnection(async (conn) => {
        const [rows] = await conn.query('SELECT payload FROM leads ORDER BY id DESC LIMIT 500');
        return Array.isArray(rows) ? rows : [];
      });
      mysqlRows.forEach((row) => {
        const parsed = parseMysqlLeadPayload(row?.payload);
        if (parsed) payloads.push(parsed);
      });
    } catch (error) {
      console.error('Failed to check recent MySQL leads:', error.message);
    }
  }
  const jsonRows = readJsonFile(leadsFile, []);
  if (Array.isArray(jsonRows)) payloads.push(...jsonRows);
  return payloads;
};

const hasRecentWebsiteLeadByMobile = async (mobile) => {
  const normalizedMobile = normalizeLeadMobile(mobile);
  if (!normalizedMobile) return false;
  const tenMinutesAgo = Date.now() - (10 * 60 * 1000);
  const payloads = await loadRecentLeadPayloads();
  return payloads.some((entry) => {
    const entryMobile = normalizeLeadMobile(entry?.mobile || entry?.mobileNumber || entry?.whatsappNumber);
    if (entryMobile !== normalizedMobile) return false;
    const createdSource = entry?.createdAt || entry?.date || entry?.leadDate;
    const createdTime = createdSource ? new Date(createdSource).getTime() : 0;
    return Number.isFinite(createdTime) && createdTime >= tenMinutesAgo;
  });
};

const buildWebsiteLead = (body = {}) => {
  const now = new Date();
  const name = String(body.name || body.customerName || '').trim();
  const mobile = normalizeOptionalIndianMobileNumber(body.phone || body.mobile || body.mobileNumber || '');
  const email = String(body.email || body.emailId || '').trim();
  const serviceRequired = String(body.service || body.serviceRequired || body.serviceName || body.pestIssue || '').trim();
  const message = String(body.message || body.notes || body.remarks || '').trim();
  const city = String(body.city || '').trim();
  const address = String(body.address || '').trim();
  const websitePage = String(body.websitePage || body.source || '').trim();
  const leadId = `web-${now.getTime()}-${crypto.randomBytes(3).toString('hex')}`;

  return normalizeLeadShape({
    _id: leadId,
    customerName: name,
    displayName: name,
    contactPersonName: name,
    mobile,
    mobileNumber: mobile,
    whatsappNumber: mobile,
    emailId: email,
    serviceRequired,
    serviceName: serviceRequired,
    pestIssue: serviceRequired,
    notes: message,
    remarks: message,
    city,
    address,
    source: 'Website',
    leadSource: 'Website',
    websitePage,
    leadDate: now.toISOString().slice(0, 10),
    date: now.toISOString(),
    createdAt: now.toISOString(),
    status: 'Hot',
    leadStatus: 'Hot'
  }, leadId);
};

const getWebsiteLeadAuthKey = (req = {}) => String(
  req.headers?.['x-website-lead-key']
  || req.headers?.['x-api-key']
  || req.body?.websiteLeadKey
  || req.body?.apiKey
  || req.query?.key
  || req.query?.apiKey
  || ''
).trim();

const saveWebsiteLead = async (body = {}) => {
  const name = String(body?.name || body?.customerName || '').trim();
  const mobile = normalizeOptionalIndianMobileNumber(body?.phone || body?.mobile || body?.mobileNumber || '');
  if (!name) {
    const error = new Error('Name is required');
    error.statusCode = 400;
    throw error;
  }
  if (!mobile) {
    const error = new Error('Phone is required');
    error.statusCode = 400;
    throw error;
  }
  if (!/^\d{10}$/.test(mobile)) {
    const error = new Error(PHONE_VALIDATION_ERROR);
    error.statusCode = 400;
    throw error;
  }
  if (await hasRecentWebsiteLeadByMobile(mobile)) {
    const error = new Error('Lead already submitted recently');
    error.statusCode = 429;
    throw error;
  }

  const lead = buildWebsiteLead({ ...body, name, phone: mobile });
  let savedToMysql = false;
  let mysqlError = '';
  if (canUseMysql()) {
    try {
      await withMysqlConnection(async (conn) => {
        await upsertLeadToMysql(conn, lead);
      });
      savedToMysql = true;
    } catch (error) {
      mysqlError = error.message || 'Failed to save lead in MySQL';
      console.error('Website lead MySQL save failed:', mysqlError);
    }
  }
  const savedToJson = saveLeadToJsonFallback(lead);

  if (canUseMysql() && !savedToMysql) {
    const error = new Error(mysqlError || 'Failed to save lead in MySQL');
    error.statusCode = 500;
    error.jsonBackupSaved = savedToJson;
    throw error;
  }
  if (!savedToMysql && !savedToJson) {
    const error = new Error('Failed to save lead');
    error.statusCode = 500;
    throw error;
  }

  invalidateDashboardSummaryCache();

  return { lead, savedToMysql, savedToJson };
};

app.post('/api/website-leads', async (req, res) => {
  try {
    console.log('[Website Leads API] received');
    const expectedApiKey = process.env.WEBSITE_LEAD_API_KEY || '';
    if (!expectedApiKey) {
      console.log('[Website Leads API] WEBSITE_LEAD_API_KEY missing');
    }
    const expectedKey = String(expectedApiKey).trim();
    const suppliedKey = String(req.get('X-API-Key') || '').trim();
    if (!expectedKey || suppliedKey !== expectedKey) {
      console.error('[Website Leads API] invalid api key');
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const body = req.body || {};
    const name = String(body.name || body.customerName || '').trim();
    const mobile = normalizeOptionalIndianMobileNumber(body.phone || body.mobile || body.mobileNumber || '');
    if (!name) {
      return res.status(400).json({ success: false, error: 'Name is required' });
    }
    if (!mobile) {
      return res.status(400).json({ success: false, error: 'Phone is required' });
    }
    if (!/^\d{10}$/.test(mobile)) {
      return res.status(400).json({ success: false, error: PHONE_VALIDATION_ERROR });
    }
    if (await hasRecentWebsiteLeadByMobile(mobile)) {
      return res.status(429).json({ success: false, error: 'Lead already submitted recently' });
    }

    const lead = buildWebsiteLead({ ...body, name, phone: mobile });
    if (!canUseMysql()) {
      throw new Error('MySQL is not configured for website leads');
    }
    await withMysqlConnection(async (conn) => {
      await upsertLeadToMysql(conn, lead);
    });
    invalidateDashboardSummaryCache();
    console.log('[Website Leads API] inserted lead id', lead._id);
    return res.status(201).json({ success: true, message: 'Lead created', leadId: lead._id });
  } catch (error) {
    console.error('[Website Leads API] error', error);
    const status = Number(error.statusCode || 500);
    return res.status(status).json({
      success: false,
      error: error.message || 'Failed to create lead',
      ...(Object.prototype.hasOwnProperty.call(error, 'jsonBackupSaved') ? { jsonBackupSaved: error.jsonBackupSaved } : {})
    });
  }
});

app.post('/api/public/website-lead', async (req, res) => {
  try {
    const expectedApiKey = process.env.WEBSITE_LEAD_API_KEY || '';
    if (!expectedApiKey) {
      console.log('[Website Leads API] WEBSITE_LEAD_API_KEY missing');
    }
    const expectedKey = String(expectedApiKey).trim();
    const suppliedKey = getWebsiteLeadAuthKey(req);
    if (expectedKey && suppliedKey && suppliedKey !== expectedKey) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }

    const { lead } = await saveWebsiteLead(req.body || {});
    return res.json({ success: true, message: 'Lead created', leadId: lead._id });
  } catch (error) {
    console.error('Website lead create failed:', error.message);
    const status = Number(error.statusCode || 500);
    return res.status(status).json({
      success: false,
      error: error.message || 'Failed to create lead',
      ...(Object.prototype.hasOwnProperty.call(error, 'jsonBackupSaved') ? { jsonBackupSaved: error.jsonBackupSaved } : {})
    });
  }
});

app.get('/api/leads', async (req, res) => {
  if (!canUseMysql()) {
    return res.status(500).json({ error: 'MySQL is not configured for leads module' });
  }
  try {
    const mysqlRows = await withMysqlConnection(async (conn) => {
      await ensureLeadPlaceColumns(conn);
      const [rows] = await conn.query(
        `SELECT external_id, lead_date, quotation_value, remarks, reference_customer_id, reference_customer_name,
                reference_customer_date, source_created_at, source_updated_at, payload
         FROM leads
         ORDER BY id DESC`
      );
      return Array.isArray(rows) ? rows : [];
    });
    const parsed = (Array.isArray(mysqlRows) ? mysqlRows : [])
      .map((row) => normalizeLeadRow(row))
      .filter((entry) => String(entry._id || '').trim());
    return res.json(parsed);
  } catch (error) {
    console.error('Failed to fetch leads from MySQL:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to fetch leads from MySQL' });
  }
});

app.get('/api/leads/sources', async (_req, res) => {
  if (!canUseMysql()) {
    return res.json(DEFAULT_LEAD_SOURCES);
  }

  try {
    const mysqlRows = await withMysqlConnection(async (conn) => {
      await ensureLeadPlaceColumns(conn);
      const [rows] = await conn.query(
        `SELECT DISTINCT TRIM(lead_source) AS lead_source
         FROM leads
         WHERE lead_source IS NOT NULL AND TRIM(lead_source) <> ''
         ORDER BY lead_source ASC`
      );
      return Array.isArray(rows) ? rows : [];
    });

    const sourceSet = new Set(DEFAULT_LEAD_SOURCES);
    (Array.isArray(mysqlRows) ? mysqlRows : []).forEach((row) => {
      const raw = String(row?.lead_source || '').trim();
      if (raw) sourceSet.add(raw);
    });

    return res.json(Array.from(sourceSet));
  } catch (error) {
    console.error('Failed to fetch lead sources from MySQL:', error.message);
    return res.json(DEFAULT_LEAD_SOURCES);
  }
});

app.post('/api/leads', async (req, res) => {
  if (!canUseMysql()) {
    return res.status(500).json({ error: 'MySQL is not configured for leads module' });
  }
  try {
    const incoming = normalizePhoneFields(req.body || {}, [
      'mobile', 'mobileNumber', 'whatsappNumber', 'googlePhone', 'google_phone', 'phone'
    ]);
    const generatedId = String(incoming._id || Date.now().toString()).trim();
    const newLead = normalizeLeadShape({ ...incoming, _id: generatedId }, generatedId);
    await withMysqlConnection(async (conn) => {
      await upsertLeadToMysql(conn, newLead);
    });
    invalidateDashboardSummaryCache();
    return res.json(newLead);
  } catch (error) {
    console.error('Failed to save lead in MySQL:', error.message);
    return res.status(error.statusCode || 500).json({ error: error.message || 'Failed to save lead in MySQL' });
  }
});

app.get('/api/maps/resolve', async (req, res) => {
  const url = String(req.query?.url || '').trim();
  if (!url) {
    return res.status(400).json({ success: false, message: 'Could not extract coordinates from link' });
  }

  try {
    const result = await resolveGoogleMapsUrl(url, { timeoutMs: 5000, maxRedirects: 6 });
    if (!result?.success) {
      return res.status(400).json({
        success: false,
        message: 'Could not extract coordinates from link'
      });
    }

    return res.json({
      success: true,
      finalUrl: result.finalUrl,
      latitude: result.latitude,
      longitude: result.longitude
    });
  } catch (_error) {
    return res.status(400).json({
      success: false,
      message: 'Could not extract coordinates from link'
    });
  }
});

const { searchCustomerAddress } = require('./lib/customerAddressSearch');

app.post('/api/maps/geocode', async (req, res) => {
  const address = String(req.body?.address || '').trim();
  const lat = String(req.body?.lat || '').trim();
  const lng = String(req.body?.lng || '').trim();
  const mapsApiKey = String(
    process.env.GOOGLE_MAPS_API_KEY
    || process.env.GOOGLE_GEOCODING_API_KEY
    || process.env.VITE_GOOGLE_MAPS_API_KEY
    || ''
  ).trim();

  if ((!address) && (!lat || !lng)) {
    res.status(400).json({ error: 'Address or coordinates are required.' });
    return;
  }

  if (req.body?.customerAddressSearch === true) {
    const apiKey = String(process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_GEOCODING_API_KEY || '').trim();
    const response = await searchCustomerAddress({ address, lat: req.body?.lat, lng: req.body?.lng, apiKey });
    const { status, ...payload } = response;
    return res.status(status).json(payload);
  }

  const buildGoogleLikeResultFromOsm = (payload = {}) => {
    const osmAddress = payload.address || {};
    const formatted = String(payload.display_name || '').trim();
    const latNum = Number(payload.lat || payload.latitude || 0);
    const lngNum = Number(payload.lon || payload.longitude || 0);
    const components = [];
    const pushPart = (value, types = []) => {
      const text = String(value || '').trim();
      if (!text) return;
      components.push({ long_name: text, short_name: text, types });
    };

    pushPart(osmAddress.suburb || osmAddress.neighbourhood || osmAddress.residential || osmAddress.road, ['sublocality_level_1', 'sublocality']);
    pushPart(osmAddress.city || osmAddress.town || osmAddress.village || osmAddress.hamlet || osmAddress.county, ['locality', 'political']);
    pushPart(osmAddress.state, ['administrative_area_level_1', 'political']);
    pushPart(osmAddress.postcode, ['postal_code']);

    return {
      formatted_address: formatted || [osmAddress.road, osmAddress.city || osmAddress.town || osmAddress.village, osmAddress.state, osmAddress.postcode].filter(Boolean).join(', '),
      address_components: components,
      geometry: { location: { lat: Number.isFinite(latNum) ? latNum : 0, lng: Number.isFinite(lngNum) ? lngNum : 0 } }
    };
  };

  const normalizeGooglePlacesNewResult = (place = {}) => {
    const location = place.location || {};
    const latNum = Number(location.latitude ?? location.lat);
    const lngNum = Number(location.longitude ?? location.lng);
    const addressComponents = Array.isArray(place.addressComponents)
      ? place.addressComponents.map((component) => ({
          long_name: String(component.longText || component.long_name || '').trim(),
          short_name: String(component.shortText || component.short_name || component.longText || '').trim(),
          types: Array.isArray(component.types) ? component.types : []
        }))
      : [];

    return {
      place_id: String(place.id || place.name || '').replace(/^places\//, '').trim(),
      name: String(place.displayName?.text || place.displayName || '').trim(),
      formatted_address: String(place.formattedAddress || '').trim(),
      address_components: addressComponents,
      geometry: {
        location: {
          lat: Number.isFinite(latNum) ? latNum : 0,
          lng: Number.isFinite(lngNum) ? lngNum : 0
        }
      },
      formatted_phone_number: String(place.nationalPhoneNumber || '').trim(),
      international_phone_number: String(place.internationalPhoneNumber || '').trim(),
      website: String(place.websiteUri || place.websiteURI || '').trim(),
      types: Array.isArray(place.types) ? place.types : []
    };
  };

  let googleError = '';
  try {
    const isGoogleMapsUrl = isAllowedGoogleMapsUrl(address);
    const parseLatLngFromUrl = (value = '') => {
      const raw = String(value || '').trim();
      if (!raw) return null;
      const atMatch = raw.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
      if (atMatch) return { lat: atMatch[1], lng: atMatch[2] };
      const markerMatch = raw.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
      if (markerMatch) return { lat: markerMatch[1], lng: markerMatch[2] };
      return null;
    };
    const parsePlaceTextFromUrl = (value = '') => {
      try {
        const target = new URL(value);
        const query = String(target.searchParams.get('q') || target.searchParams.get('query') || '').trim();
        if (query) return query;
        const placeMatch = target.pathname.match(/\/place\/([^/]+)/i);
        if (placeMatch?.[1]) return decodeURIComponent(placeMatch[1]).replace(/\+/g, ' ').trim();
      } catch (_error) {
        // ignore
      }
      return '';
    };

    const extractReadableTextFromPath = (value = '') => {
      const raw = String(value || '').trim();
      if (!raw) return '';
      const normalized = raw.replace(/\+/g, ' ');
      const cleaned = normalized
        .replace(/^\d+\s+/, '')
        .replace(/\bdata=.*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      return cleaned;
    };
    const extractPotentialQueryFromMapsUrl = (value = '') => {
      try {
        const url = new URL(value);
        const byQuery = String(url.searchParams.get('q') || url.searchParams.get('query') || '').trim();
        if (byQuery) return byQuery;
        const placeMatch = url.pathname.match(/\/place\/([^/]+)/i);
        if (placeMatch?.[1]) return extractReadableTextFromPath(decodeURIComponent(placeMatch[1]));
      } catch (_error) {
        // ignore
      }
      return '';
    };
    const expandGoogleMapsShortUrl = async (value = '') => {
      const seen = new Set();
      let current = String(value || '').trim();
      const headers = {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      };

      for (let i = 0; i < 6; i += 1) {
        if (!current || seen.has(current)) break;
        seen.add(current);
        let response = null;
        try {
          if (!isAllowedGoogleMapsUrl(current)) break;
          response = await safeFetch(current, { method: 'GET', headers });
        } catch (_error) {
          response = null;
        }
        if (!response) break;
        const status = Number(response.status || 0);
        const location = String(response.headers?.get?.('location') || '').trim();
        if (status >= 300 && status < 400 && location) {
          try {
            current = new URL(location, current).toString();
            continue;
          } catch (_error) {
            current = location;
            continue;
          }
        }
        break;
      }

      try {
        if (!isAllowedGoogleMapsUrl(current || value)) return value;
        const followResponse = await safeFetch(current || value, { method: 'GET', headers });
        return String(followResponse?.url || current || value).trim();
      } catch (_error) {
        return isAllowedGoogleMapsUrl(current) ? current : String(value || '').trim();
      }
    };

    let geocodeAddress = address;
    let geocodeLat = lat;
    let geocodeLng = lng;

    if (isGoogleMapsUrl) {
      try {
        const expandedUrl = await expandGoogleMapsShortUrl(address);
        const parsedCoords = parseLatLngFromUrl(expandedUrl);
        if (parsedCoords?.lat && parsedCoords?.lng) {
          geocodeLat = String(parsedCoords.lat);
          geocodeLng = String(parsedCoords.lng);
        } else {
          const parsedText = parsePlaceTextFromUrl(expandedUrl)
            || extractPotentialQueryFromMapsUrl(expandedUrl)
            || parsePlaceTextFromUrl(address)
            || extractPotentialQueryFromMapsUrl(address);
          if (parsedText) geocodeAddress = parsedText;
          else geocodeAddress = '';
        }
      } catch (_error) {
        const parsedCoords = parseLatLngFromUrl(address);
        if (parsedCoords?.lat && parsedCoords?.lng) {
          geocodeLat = String(parsedCoords.lat);
          geocodeLng = String(parsedCoords.lng);
        } else {
          const parsedText = parsePlaceTextFromUrl(address) || extractPotentialQueryFromMapsUrl(address);
          geocodeAddress = parsedText || '';
        }
      }
    }

    if (mapsApiKey) {
      if (geocodeAddress && !geocodeLat && !geocodeLng) {
        let candidate = null;
        const placesFindEndpoint = `https://maps.googleapis.com/maps/api/place/findplacefromtext/json?input=${encodeURIComponent(geocodeAddress)}&inputtype=textquery&fields=place_id,name,formatted_address,geometry,types&locationbias=ipbias&key=${mapsApiKey}`;
        const placesFindResponse = await fetch(placesFindEndpoint);
        if (placesFindResponse.ok) {
          const placesFindData = await placesFindResponse.json();
          candidate = Array.isArray(placesFindData.candidates) && placesFindData.candidates[0]
            ? placesFindData.candidates[0]
            : null;
          if (!candidate && placesFindData.status && placesFindData.status !== 'ZERO_RESULTS') {
            googleError = placesFindData.error_message || `Google Places lookup failed (${placesFindData.status}).`;
          }
        }

        if (!candidate) {
          const textSearchEndpoint = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(geocodeAddress)}&region=in&key=${mapsApiKey}`;
          const textSearchResponse = await fetch(textSearchEndpoint);
          if (textSearchResponse.ok) {
            const textSearchData = await textSearchResponse.json();
            const textResult = Array.isArray(textSearchData.results) && textSearchData.results[0]
              ? textSearchData.results[0]
              : null;
            if (textResult) {
              candidate = {
                place_id: textResult.place_id,
                name: textResult.name,
                formatted_address: textResult.formatted_address,
                geometry: textResult.geometry,
                types: textResult.types
              };
            } else if (textSearchData.status && textSearchData.status !== 'ZERO_RESULTS') {
              googleError = textSearchData.error_message || `Google Places text search failed (${textSearchData.status}).`;
            }
          }
        }

        if (!candidate) {
          const placesNewResponse = await fetch('https://places.googleapis.com/v1/places:searchText', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Goog-Api-Key': mapsApiKey,
              'X-Goog-FieldMask': [
                'places.id',
                'places.displayName',
                'places.formattedAddress',
                'places.location',
                'places.addressComponents',
                'places.nationalPhoneNumber',
                'places.internationalPhoneNumber',
                'places.websiteUri',
                'places.types'
              ].join(',')
            },
            body: JSON.stringify({
              textQuery: geocodeAddress,
              regionCode: 'IN',
              maxResultCount: 1
            })
          });
          if (placesNewResponse.ok) {
            const placesNewData = await placesNewResponse.json();
            const placesNewResult = Array.isArray(placesNewData.places) && placesNewData.places[0]
              ? placesNewData.places[0]
              : null;
            if (placesNewResult) {
              res.json({ result: normalizeGooglePlacesNewResult(placesNewResult) });
              return;
            }
          } else {
            googleError = `Google Places text search failed (${placesNewResponse.status}).`;
          }
        }

        if (candidate) {
          const placeId = String(candidate.place_id || '').trim();
          const geocodeByPlaceIdEndpoint = placeId
            ? `https://maps.googleapis.com/maps/api/geocode/json?place_id=${encodeURIComponent(placeId)}&key=${mapsApiKey}`
            : '';
          let geocodeByPlace = null;
          if (geocodeByPlaceIdEndpoint) {
            const geocodeByPlaceResponse = await fetch(geocodeByPlaceIdEndpoint);
            if (geocodeByPlaceResponse.ok) {
              const geocodeByPlaceData = await geocodeByPlaceResponse.json();
              if (geocodeByPlaceData.status === 'OK' && Array.isArray(geocodeByPlaceData.results) && geocodeByPlaceData.results[0]) {
                geocodeByPlace = geocodeByPlaceData.results[0];
              }
            }
          }

          let placeDetails = null;
          if (placeId) {
            const detailsEndpoint = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(placeId)}&fields=formatted_phone_number,international_phone_number,website&key=${mapsApiKey}`;
            const detailsResponse = await fetch(detailsEndpoint);
            if (detailsResponse.ok) {
              const detailsData = await detailsResponse.json();
              if (detailsData.status === 'OK' && detailsData.result) {
                placeDetails = detailsData.result;
              }
            }
          }

          const mergedResult = {
            ...(geocodeByPlace || {}),
            place_id: placeId || geocodeByPlace?.place_id || '',
            name: String(candidate.name || '').trim(),
            types: Array.isArray(candidate.types) ? candidate.types : (Array.isArray(geocodeByPlace?.types) ? geocodeByPlace.types : []),
            formatted_address: String(candidate.formatted_address || geocodeByPlace?.formatted_address || '').trim(),
            geometry: candidate.geometry || geocodeByPlace?.geometry || {},
            formatted_phone_number: String(placeDetails?.formatted_phone_number || '').trim(),
            international_phone_number: String(placeDetails?.international_phone_number || '').trim(),
            website: String(placeDetails?.website || '').trim()
          };
          res.json({ result: mergedResult });
          return;
        }
      }

      const googleEndpoint = (geocodeLat && geocodeLng) || (lat && lng)
        ? `https://maps.googleapis.com/maps/api/geocode/json?latlng=${encodeURIComponent(`${geocodeLat || lat},${geocodeLng || lng}`)}&key=${mapsApiKey}`
        : geocodeAddress
          ? `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(geocodeAddress)}&key=${mapsApiKey}`
          : '';
      if (!googleEndpoint) {
        googleError = 'Unable to resolve map short link. Please paste full map address or coordinates.';
      } else {
      const response = await fetch(googleEndpoint);
      if (response.ok) {
        const data = await response.json();
        if (data.status === 'OK' && Array.isArray(data.results) && data.results.length > 0) {
          res.json({ result: data.results[0] });
          return;
        }
        googleError = data.error_message || `No location found (${data.status || 'UNKNOWN'})`;
      } else {
        googleError = `Google Maps request failed (${response.status}).`;
      }
      }
    }
  } catch (error) {
    googleError = error?.message || 'Google Maps lookup failed';
  }

  try {
    const osmEndpoint = lat && lng
      ? `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&addressdetails=1`
      : `https://nominatim.openstreetmap.org/search?format=jsonv2&q=${encodeURIComponent(address)}&limit=1&addressdetails=1`;
    const osmResponse = await fetch(osmEndpoint, {
      headers: {
        'User-Agent': 'SKUAS-ERP/1.0 (support@skuaspestcontrol.com)'
      }
    });

    if (!osmResponse.ok) {
      throw new Error(`Fallback geocoding failed (${osmResponse.status})`);
    }

    const osmData = await osmResponse.json();
    const best = Array.isArray(osmData) ? osmData[0] : osmData;
    if (!best) {
      throw new Error('No location found');
    }

    res.json({ result: buildGoogleLikeResultFromOsm(best) });
  } catch (error) {
    res.status(400).json({ error: googleError || error?.message || 'Failed to fetch location from maps provider' });
  }
});

app.put('/api/leads/:id', async (req, res) => {
  if (!canUseMysql()) {
    return res.status(500).json({ error: 'MySQL is not configured for leads module' });
  }
  try {
    const leadId = String(req.params.id || '').trim();
    const existingRow = await withMysqlConnection(async (conn) => {
      await ensureLeadPlaceColumns(conn);
      const isNumeric = /^\d+$/.test(leadId);
      const query = isNumeric
        ? `SELECT external_id, lead_date, quotation_value, remarks, reference_customer_id, reference_customer_name,
                  reference_customer_date, source_created_at, source_updated_at, payload
           FROM leads WHERE external_id = ? OR id = ? LIMIT 1`
        : `SELECT external_id, lead_date, quotation_value, remarks, reference_customer_id, reference_customer_name,
                  reference_customer_date, source_created_at, source_updated_at, payload
           FROM leads WHERE external_id = ? LIMIT 1`;
      const params = isNumeric ? [leadId, Number(leadId)] : [leadId];
      const [rows] = await conn.query(query, params);
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    });

    if (!existingRow) return res.status(404).json({ error: 'Lead not found' });

    const existingLead = normalizeLeadRow(existingRow);
    const incoming = normalizePhoneFields(req.body && typeof req.body === 'object' ? req.body : {}, [
      'mobile', 'mobileNumber', 'whatsappNumber', 'googlePhone', 'google_phone', 'phone'
    ]);
    const updatedLead = normalizeLeadShape({
      ...existingLead,
      ...incoming,
      _id: existingLead._id
    }, existingLead._id);

    await withMysqlConnection(async (conn) => {
      await upsertLeadToMysql(conn, updatedLead);
    });
    invalidateDashboardSummaryCache();

    return res.json(updatedLead);
  } catch (error) {
    console.error('Failed to update lead in MySQL:', error.message);
    return res.status(error.statusCode || 500).json({ error: error.message || 'Failed to update lead in MySQL' });
  }
});

app.delete('/api/leads/:id', async (req, res) => {
  if (!canUseMysql()) {
    return res.status(500).json({ error: 'MySQL is not configured for leads module' });
  }
  try {
    const leadId = String(req.params.id || '').trim();
    const deletedRows = await withMysqlConnection(async (conn) => {
      const isNumeric = /^\d+$/.test(leadId);
      const query = isNumeric
        ? 'DELETE FROM leads WHERE external_id = ? OR id = ?'
        : 'DELETE FROM leads WHERE external_id = ?';
      const params = isNumeric ? [leadId, Number(leadId)] : [leadId];
      const [result] = await conn.query(query, params);
      return Number(result?.affectedRows || 0);
    });
    if (!deletedRows) return res.status(404).json({ error: 'Lead not found' });
    invalidateDashboardSummaryCache();
    return res.json({ message: 'Lead deleted' });
  } catch (error) {
    console.error('Failed to delete lead in MySQL:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to delete lead in MySQL' });
  }
});

app.get('/api/employees', async (req, res) => {
  if (!canUseMysql()) {
    const rows = readJsonFile(employeesFile, []);
    return res.json((Array.isArray(rows) ? rows : []).map(sanitizeEmployeeForClient));
  }
  try {
    const mysqlRows = await withMysqlConnection(async (conn) => {
      await ensureEmployeeAuthColumns(conn);
      const [rows] = await conn.query(
        `SELECT id, external_id, emp_code, first_name, last_name, role, role_name, mobile, password, email, portal_password, city, pincode, profile_photo, present_address, salary, joining_date, employment_status, resignation_date, status, app_access_enabled, web_portal_access_enabled, payload
         FROM employees
         ORDER BY id DESC`
      );
      return Array.isArray(rows) ? rows : [];
    });
    return res.json(mysqlRows.map(parseMysqlEmployeeRow).map(sanitizeEmployeeForClient));
  } catch (error) {
    console.error('MySQL employees read failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to fetch employees from MySQL' });
  }
});

app.post("/api/employees", employeePhotoUpload.single('profilePhoto'), security.validateUploadedFiles, async (req, res) => {
  try {
    const emp = normalizePhoneFields(req.body || {}, ['mobile', 'emergencyContactNumber', 'emergency_contact_number'], ['mobile']);
    if (hasPortalAccessEnabled(emp) && !String(emp.portalPassword || '').trim()) {
      return res.status(400).json({ error: 'Password is required when App/Web portal access is enabled.' });
    }
    if (emp.portalPassword) emp.portalPassword = await hashPassword(emp.portalPassword);
    delete emp.password;
    delete emp.portal_password;
    const existingProfilePhoto = String(emp.profile_photo ?? emp.employeePhotoUrl ?? '').trim();
    emp.profile_photo = existingProfilePhoto;
    emp.employeePhotoUrl = existingProfilePhoto;
    emp.dateOfJoining = normalizeDateOnly(emp.dateOfJoining);
    emp.employmentStatus = normalizeEmploymentStatus(emp.employmentStatus, 'Active');
    emp.resignationDate = normalizeDateOnly(emp.resignationDate);
    if (req.file) {
      const relativePath = `/uploads/employees/photos/${req.file.filename}`;
      emp.profile_photo = relativePath;
      emp.employeePhotoUrl = relativePath;
      syncUploadToMirror(`employees/photos/${req.file.filename}`);
    }
    if (!canUseMysql()) {
      const rows = readJsonFile(employeesFile, []);
      const externalId = String(emp._id || Date.now().toString()).trim();
      const next = { ...emp, _id: externalId };
      const nextRows = Array.isArray(rows) ? [...rows] : [];
      const existingIndex = nextRows.findIndex((entry) => String(entry?._id || '').trim() === externalId);
      if (existingIndex >= 0) nextRows[existingIndex] = { ...nextRows[existingIndex], ...next };
      else nextRows.push(next);
      fs.writeFileSync(employeesFile, JSON.stringify(nextRows, null, 2));
      invalidateDashboardSummaryCache();
      return res.json({ success: true, _id: externalId, employee: sanitizeEmployeeForClient(next) });
    }

    const externalId = emp._id || Date.now().toString();

    await withMysqlConnection(async (conn) => {
      await ensureEmployeeAuthColumns(conn);
      await conn.query(
        `INSERT INTO employees (
          external_id,
          emp_code,
          first_name,
          last_name,
          full_name,
          mobile,
          password,
          email,
          portal_password,
          role,
          role_name,
          salary,
          joining_date,
          employment_status,
          resignation_date,
          city,
          pincode,
          profile_photo,
          present_address,
          app_access_enabled,
          web_portal_access_enabled,
          payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          emp_code = VALUES(emp_code),
          first_name = VALUES(first_name),
          last_name = VALUES(last_name),
          full_name = VALUES(full_name),
          mobile = VALUES(mobile),
          password = VALUES(password),
          email = VALUES(email),
          portal_password = VALUES(portal_password),
          role = VALUES(role),
          role_name = VALUES(role_name),
          salary = VALUES(salary),
          joining_date = VALUES(joining_date),
          employment_status = VALUES(employment_status),
          resignation_date = VALUES(resignation_date),
          city = VALUES(city),
          pincode = VALUES(pincode),
          profile_photo = VALUES(profile_photo),
          present_address = VALUES(present_address),
          app_access_enabled = VALUES(app_access_enabled),
          web_portal_access_enabled = VALUES(web_portal_access_enabled),
          payload = VALUES(payload)
        `,
        [
          externalId,
          emp.empCode || "",
          emp.firstName || "",
          emp.lastName || "",
          `${emp.firstName || ""} ${emp.lastName || ""}`,
          emp.mobile || "",
          emp.portalPassword || "",
          emp.email || emp.emailId || "",
          emp.portalPassword || "",
          emp.role || "",
          emp.roleName || "",
          emp.salary || emp.salaryPerMonth || 0,
          normalizeDateOnly(emp.dateOfJoining) || null,
          normalizeEmploymentStatus(emp.employmentStatus, 'Active'),
          normalizeDateOnly(emp.resignationDate) || null,
          emp.city || "",
          emp.pincode || "",
          emp.profile_photo || "",
          emp.present_address || "",
          toBooleanFlag(emp.appAccessEnabled || emp.app_access_enabled),
          toBooleanFlag(emp.webPortalAccessEnabled || emp.web_portal_access_enabled || emp.portalAccess),
          JSON.stringify(emp),
        ]
      );
    });
    syncEmployeeJsonMirror(externalId, {
      ...emp,
      _id: externalId,
      dateOfJoining: normalizeDateOnly(emp.dateOfJoining),
      employmentStatus: normalizeEmploymentStatus(emp.employmentStatus, 'Active'),
      resignationDate: normalizeDateOnly(emp.resignationDate),
      profile_photo: emp.profile_photo || '',
      employeePhotoUrl: emp.employeePhotoUrl || ''
    });

    invalidateDashboardSummaryCache();
    res.json({ success: true, _id: externalId });

  } catch (error) {
    console.error("Employee save failed:", error.message);
    res.status(error.status || error.statusCode || 500).json({ error: error.message });
  }
});

const fetchEmployeeByAnyId = async (employeeId) => {
  const target = String(employeeId || '').trim();
  if (!target) return null;
  if (!canUseMysql()) return null;

  try {
    const mysqlEmployee = await withMysqlConnection(async (conn) => {
      await ensureEmployeeAuthColumns(conn);
      const isNumeric = /^\d+$/.test(target);
      const query = isNumeric
        ? `SELECT id, external_id, emp_code, first_name, last_name, role, role_name, mobile, password, email, portal_password, city, pincode, profile_photo, present_address, salary, joining_date, employment_status, resignation_date, app_access_enabled, web_portal_access_enabled, payload
           FROM employees
           WHERE external_id = ? OR id = ? LIMIT 1`
        : `SELECT id, external_id, emp_code, first_name, last_name, role, role_name, mobile, password, email, portal_password, city, pincode, profile_photo, present_address, salary, joining_date, employment_status, resignation_date, app_access_enabled, web_portal_access_enabled, payload
           FROM employees
           WHERE external_id = ? LIMIT 1`;
      const params = isNumeric ? [target, Number(target)] : [target];
      const [rows] = await conn.query(query, params);
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) return null;
      let payload = {};
      const rawPayload = row.payload;
      if (rawPayload && typeof rawPayload === 'object') payload = rawPayload;
      if (typeof rawPayload === 'string') {
        try { payload = JSON.parse(rawPayload); } catch { payload = {}; }
      }
      return {
        ...payload,
        _id: String(payload._id ?? row.external_id ?? row.id ?? '').trim(),
        empCode: String(payload.empCode ?? row.emp_code ?? '').trim(),
        firstName: String(payload.firstName ?? row.first_name ?? '').trim(),
        lastName: String(payload.lastName ?? row.last_name ?? '').trim(),
        role: String(payload.role ?? row.role ?? '').trim(),
        roleName: String(payload.roleName ?? row.role_name ?? '').trim(),
        mobile: String(payload.mobile ?? row.mobile ?? '').trim(),
        email: String(payload.email ?? payload.emailId ?? row.email ?? '').trim(),
        _storedPortalPassword: firstNonEmptyText(row.password, row.portal_password, payload.portalPassword, payload.password, payload.loginPassword, payload.empPassword),
        has_portal_password: Boolean(firstNonEmptyText(row.password, row.portal_password, payload.portalPassword, payload.password, payload.loginPassword, payload.empPassword)),
        hasPortalPassword: Boolean(firstNonEmptyText(row.password, row.portal_password, payload.portalPassword, payload.password, payload.loginPassword, payload.empPassword)),
        city: String(payload.city ?? row.city ?? '').trim(),
        pincode: String(payload.pincode ?? row.pincode ?? '').trim(),
        employeePhotoUrl: String(row?.profile_photo ?? payload.profile_photo ?? payload.employeePhotoUrl ?? '').trim(),
        profile_photo: String(row?.profile_photo ?? payload.profile_photo ?? payload.employeePhotoUrl ?? '').trim(),
        present_address: String(row?.present_address ?? payload.present_address ?? '').trim(),
        salary: Number(payload.salary ?? payload.salaryPerMonth ?? row.salary ?? 0) || 0,
        dateOfJoining: normalizeDateOnly(payload.dateOfJoining ?? row.joining_date ?? ''),
        employmentStatus: normalizeEmploymentStatus(payload.employmentStatus ?? row.employment_status ?? (payload.resignationDate || payload.resignation_date ? 'Resigned' : 'Active'), 'Active'),
        resignationDate: normalizeDateOnly(payload.resignationDate ?? row.resignation_date ?? '')
      };
    });
    if (mysqlEmployee && typeof mysqlEmployee === 'object') return mysqlEmployee;
  } catch (error) {
    console.error('Employee lookup in MySQL failed:', error.message);
  }

  return null;
};

const employeeSessionIdentity = (employee = {}, fallbackId = '') => ({
  type: 'employee',
  role: employee.role || 'Employee',
  id: employee._id || fallbackId || employee.employeeId || employee.empCode,
  employeeId: employee._id || fallbackId || employee.employeeId || employee.empCode,
  employeeCode: employee.empCode || ''
});

const shouldRevokeEmployeeSessions = ({ passwordChanged = false, previous = {}, next = {} } = {}) => {
  if (passwordChanged) return true;
  const prevStatus = normalizeEmploymentStatus(previous.employmentStatus ?? previous.employment_status ?? 'Active', 'Active');
  const nextStatus = normalizeEmploymentStatus(next.employmentStatus ?? next.employment_status ?? prevStatus, prevStatus);
  if (prevStatus === 'Active' && nextStatus !== 'Active') return true;
  const prevAccess = toBooleanFlag(previous.webPortalAccessEnabled ?? previous.web_portal_access_enabled ?? previous.portalAccess ?? previous.status);
  const nextAccess = toBooleanFlag(next.webPortalAccessEnabled ?? next.web_portal_access_enabled ?? next.portalAccess ?? next.status ?? prevAccess);
  return prevAccess && !nextAccess;
};

const shouldRevokeTechnicianAppSessions = ({ passwordChanged = false, previous = {}, next = {} } = {}) => {
  if (passwordChanged) return true;
  const prevStatus = normalizeEmploymentStatus(previous.employmentStatus ?? previous.employment_status ?? 'Active', 'Active');
  const nextStatus = normalizeEmploymentStatus(next.employmentStatus ?? next.employment_status ?? prevStatus, prevStatus);
  if (prevStatus === 'Active' && nextStatus !== 'Active') return true;
  const prevAccess = toBooleanFlag(previous.appAccessEnabled ?? previous.app_access_enabled);
  const nextAccess = toBooleanFlag(next.appAccessEnabled ?? next.app_access_enabled);
  return prevAccess && !nextAccess;
};

app.put('/api/employees/:id', employeePhotoUpload.single('profilePhoto'), security.validateUploadedFiles, async (req, res) => {
  const employeeId = String(req.params.id || '').trim();
  const incoming = normalizePhoneFields(
    req.body && typeof req.body === 'object' ? req.body : {},
    ['mobile', 'emergencyContactNumber', 'emergency_contact_number'],
    ['mobile']
  );
  const previousEmployeeForRevocation = canUseMysql()
    ? await fetchEmployeeByAnyId(employeeId).catch(() => null)
    : (readJsonFile(employeesFile, []).find(row => String(row._id) === employeeId) || null);
  const employeePasswordChanged = Boolean(String(incoming.portalPassword || '').trim());

  try {
    if (incoming.portalPassword) incoming.portalPassword = await hashPassword(incoming.portalPassword);
    else {
      const existing = previousEmployeeForRevocation;
      incoming.portalPassword = String(existing?._storedPortalPassword || existing?.portalPassword || '');
    }
    if (hasPortalAccessEnabled(incoming) && !String(incoming.portalPassword || '').trim()) {
      return res.status(400).json({ error: 'Password is required when App/Web portal access is enabled.' });
    }
    delete incoming.password;
    delete incoming.portal_password;
  } catch (error) { return res.status(error.status || 500).json({ error: error.status ? error.message : 'Unable to update password' }); }

  // Handle profile photo upload
  if (req.file) {
    const relativePath = `/uploads/employees/photos/${req.file.filename}`;
    incoming.profile_photo = relativePath;
    incoming.employeePhotoUrl = relativePath;
    syncUploadToMirror(`employees/photos/${req.file.filename}`);
  }

  const normalizedProfilePhoto = String(incoming.profile_photo ?? incoming.employeePhotoUrl ?? '').trim();
  incoming.profile_photo = normalizedProfilePhoto;
  incoming.employeePhotoUrl = normalizedProfilePhoto;
  incoming.dateOfJoining = normalizeDateOnly(incoming.dateOfJoining);
  incoming.employmentStatus = normalizeEmploymentStatus(incoming.employmentStatus, 'Active');
  incoming.resignationDate = normalizeDateOnly(incoming.resignationDate);

  const firstName = String(incoming.firstName || '').trim();
  const lastName = String(incoming.lastName || '').trim();
  const portalEnabled = incoming.portalAccess ?? incoming.webPortalAccessEnabled;
  const normalizedStatus = typeof portalEnabled === 'boolean'
    ? (portalEnabled ? 'enabled' : 'disabled')
    : String(portalEnabled || '').trim();
  const updatedEmployee = {
    ...incoming,
    _id: String(incoming._id || employeeId).trim(),
    empCode: String(incoming.empCode || '').trim(),
    firstName,
    lastName,
    mobile: String(incoming.mobile || '').trim(),
    email: String(incoming.email || incoming.emailId || '').trim(),
    role: String(incoming.role || '').trim(),
    roleName: String(incoming.roleName || '').trim(),
    salary: Number(incoming.salary ?? incoming.salaryPerMonth ?? 0) || 0,
    dateOfJoining: normalizeDateOnly(incoming.dateOfJoining),
    employmentStatus: normalizeEmploymentStatus(incoming.employmentStatus, 'Active'),
    resignationDate: incoming.employmentStatus === 'Resigned' ? normalizeDateOnly(incoming.resignationDate) : '',
    city: String(incoming.city || '').trim(),
    pincode: String(incoming.pincode || '').trim(),
    employeePhotoUrl: normalizedProfilePhoto,
    profile_photo: normalizedProfilePhoto,
    appAccessEnabled: toBooleanFlag(incoming.appAccessEnabled || incoming.app_access_enabled),
    webPortalAccessEnabled: toBooleanFlag(incoming.webPortalAccessEnabled || incoming.web_portal_access_enabled || incoming.portalAccess),
    portalAccess: Boolean(portalEnabled)
  };
  const payloadToSave = {
    ...incoming,
    dateOfJoining: updatedEmployee.dateOfJoining,
    employmentStatus: updatedEmployee.employmentStatus,
    resignationDate: updatedEmployee.resignationDate,
    employeePhotoUrl: normalizedProfilePhoto,
    profile_photo: normalizedProfilePhoto,
    appAccessEnabled: updatedEmployee.appAccessEnabled,
    webPortalAccessEnabled: updatedEmployee.webPortalAccessEnabled,
    portalAccess: updatedEmployee.portalAccess,
    _id: updatedEmployee._id
  };

  if (!canUseMysql()) {
    try {
      const rows = readJsonFile(employeesFile, []);
      const nextRows = Array.isArray(rows) ? [...rows] : [];
      const index = nextRows.findIndex((entry) => String(entry?._id || '').trim() === employeeId);
      if (index === -1) return res.status(404).json({ error: 'Employee not found' });
      nextRows[index] = { ...nextRows[index], ...payloadToSave, ...updatedEmployee };
      fs.writeFileSync(employeesFile, JSON.stringify(nextRows, null, 2));
      if (shouldRevokeEmployeeSessions({ passwordChanged: employeePasswordChanged, previous: previousEmployeeForRevocation || {}, next: nextRows[index] })) {
        sessionRevocations?.revokeUser(employeeSessionIdentity(nextRows[index], employeeId), 'employee_access_changed');
      }
      return res.json({ success: true, employee: sanitizeEmployeeForClient(nextRows[index]) });
    } catch (error) {
      console.error('Employees JSON update failed:', error.message);
      return res.status(500).json({ error: error.message || 'Failed to update employee in JSON storage' });
    }
  }

  try {
    const shouldRevokeAccess = shouldRevokeEmployeeSessions({
      passwordChanged: employeePasswordChanged,
      previous: previousEmployeeForRevocation || {},
      next: updatedEmployee
    });
    const shouldRevokeTechnicianAppAccess = shouldRevokeTechnicianAppSessions({
      passwordChanged: employeePasswordChanged,
      previous: previousEmployeeForRevocation || {},
      next: updatedEmployee
    });
    const affectedRows = await withMysqlConnection(async (conn) => {
      await ensureEmployeeAuthColumns(conn);
      const numericId = Number(employeeId);
      const safeNumericId = Number.isFinite(numericId) ? numericId : -1;
      const [result] = await conn.query(
        `UPDATE employees
         SET external_id = ?, emp_code = ?, first_name = ?, last_name = ?, full_name = ?, mobile = ?, password = ?, email = ?, portal_password = ?, role = ?, role_name = ?, salary = ?, joining_date = ?, employment_status = ?, resignation_date = ?, city = ?, pincode = ?, profile_photo = ?, present_address = ?, app_access_enabled = ?, web_portal_access_enabled = ?, status = ?, payload = ?
         WHERE external_id = ? OR id = ?`,
        [
          updatedEmployee._id,
          updatedEmployee.empCode || '',
          updatedEmployee.firstName || '',
          updatedEmployee.lastName || '',
          `${updatedEmployee.firstName || ''} ${updatedEmployee.lastName || ''}`.trim(),
          updatedEmployee.mobile || '',
          String(payloadToSave.portalPassword || '').trim(),
          updatedEmployee.email || '',
          String(payloadToSave.portalPassword || '').trim(),
          updatedEmployee.role || '',
          updatedEmployee.roleName || '',
          updatedEmployee.salary || 0,
          normalizeDateOnly(updatedEmployee.dateOfJoining) || null,
          normalizeEmploymentStatus(updatedEmployee.employmentStatus, 'Active'),
          normalizeDateOnly(updatedEmployee.resignationDate) || null,
          updatedEmployee.city || '',
          updatedEmployee.pincode || '',
          normalizedProfilePhoto,
          String(incoming.present_address || '').trim(),
          toBooleanFlag(incoming.appAccessEnabled || incoming.app_access_enabled),
          toBooleanFlag(incoming.webPortalAccessEnabled || incoming.web_portal_access_enabled || incoming.portalAccess),
          normalizedStatus || null,
          JSON.stringify(payloadToSave),
          employeeId,
          safeNumericId
        ]
      );
      if (shouldRevokeTechnicianAppAccess) {
        await invalidateTechnicianAppSessionsForEmployee(conn, employeeId);
      }
      return Number(result?.affectedRows || 0);
    });
    if (!affectedRows) return res.status(404).json({ error: 'Employee not found' });
    syncEmployeeJsonMirror(employeeId, { ...payloadToSave, ...updatedEmployee });
    if (shouldRevokeAccess) {
      sessionRevocations?.revokeUser(employeeSessionIdentity(updatedEmployee, employeeId), 'employee_access_changed');
    }
    invalidateDashboardSummaryCache();
    return res.json({ success: true, employee: sanitizeEmployeeForClient(updatedEmployee) });
  } catch (error) {
    console.error('MySQL employees update failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to update employee in MySQL' });
  }
});

app.delete('/api/employees/:id', async (req, res) => {
  try {
    const employeeId = String(req.params.id || '').trim();
    if (!canUseMysql()) {
      const rows = readJsonFile(employeesFile, []);
      const nextRows = (Array.isArray(rows) ? rows : []).filter((entry) => String(entry?._id || '').trim() !== employeeId);
      if (nextRows.length === (Array.isArray(rows) ? rows.length : 0)) {
        return res.status(404).json({ error: 'Employee not found' });
      }
      fs.writeFileSync(employeesFile, JSON.stringify(nextRows, null, 2));
      sessionRevocations?.revokeUser(employeeSessionIdentity({ _id: employeeId }, employeeId), 'employee_deleted');
      invalidateDashboardSummaryCache();
      return res.json({ message: 'Employee deleted' });
    }
    const deletedRows = await withMysqlConnection(async (conn) => {
      const numericId = Number(employeeId);
      const safeNumericId = Number.isFinite(numericId) ? numericId : -1;
      const [result] = await conn.query(
        'DELETE FROM employees WHERE external_id = ? OR id = ?',
        [employeeId, safeNumericId]
      );
      return Number(result?.affectedRows || 0);
    });
    if (!deletedRows) return res.status(404).json({ error: 'Employee not found' });
    syncEmployeeJsonMirror(employeeId, null);
    sessionRevocations?.revokeUser(employeeSessionIdentity({ _id: employeeId }, employeeId), 'employee_deleted');
    invalidateDashboardSummaryCache();
    return res.json({ success: true });
  } catch (error) {
    console.error('MySQL employees delete failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to delete employee from MySQL' });
  }
});

app.get('/api/attendance', async (req, res) => {
  if (!canUseMysql()) {
    return res.status(500).json({ error: 'MySQL is not configured for attendance module' });
  }
  let records = [];
  try {
    const mysqlRows = await withMysqlConnection(async (conn) => {
      await ensureAttendanceTable(conn);
      const [rows] = await conn.query(`
        SELECT
          a.id,
          a.external_id,
          a.employee_id,
          a.employee_external_id,
          a.employee_code,
          a.employee_name,
          DATE_FORMAT(a.attendance_date, '%Y-%m-%d') AS attendance_date_value,
          DATE_FORMAT(a.\`date\`, '%Y-%m-%d') AS legacy_date_value,
          TIME_FORMAT(a.check_in, '%H:%i:%s') AS check_in_value,
          TIME_FORMAT(a.check_out, '%H:%i:%s') AS check_out_value,
          TIME_FORMAT(a.check_in_time, '%H:%i:%s') AS legacy_check_in_value,
          TIME_FORMAT(a.check_out_time, '%H:%i:%s') AS legacy_check_out_value,
          a.working_minutes,
          a.working_hours,
          a.status,
          a.leave_type,
          a.notes,
          a.source,
          a.punch_in_latitude,
          a.punch_in_longitude,
          COALESCE(a.punch_in_location_accuracy, a.punch_in_accuracy) AS punch_in_location_accuracy,
          a.punch_in_address,
          a.punch_in_map_url,
          a.punch_out_latitude,
          a.punch_out_longitude,
          COALESCE(a.punch_out_location_accuracy, a.punch_out_accuracy) AS punch_out_location_accuracy,
          a.punch_out_address,
          a.punch_out_map_url,
          a.edited_by,
          a.edited_at,
          a.edit_reason,
          a.payload,
          e.external_id AS resolved_employee_external_id,
          e.emp_code AS resolved_employee_code,
          e.first_name AS resolved_first_name,
          e.last_name AS resolved_last_name
        FROM attendance a
        LEFT JOIN employees e
          ON e.external_id = a.employee_external_id
          OR e.id = a.employee_external_id
          OR e.emp_code = a.employee_code
        ORDER BY a.id DESC
      `);
      return Array.isArray(rows) ? rows : [];
    });
    if (Array.isArray(mysqlRows) && mysqlRows.length > 0) {
      records = mysqlRows
        .map((row) => {
          let raw = row?.payload;
          const leaveType = normalizeAttendanceLeaveType(row?.leave_type);
          if (typeof raw === 'string') {
            try {
              raw = JSON.parse(raw);
            } catch {
              raw = {};
            }
          }
          const parsed = raw && typeof raw === 'object' ? raw : {};
          const employeeName = [
            row?.resolved_first_name,
            row?.resolved_last_name,
          ].filter(Boolean).join(' ').trim() || row?.employee_name || parsed.employeeName || '';
          const dbCheckIn = row?.check_in_value || row?.legacy_check_in_value || '';
          const dbCheckOut = row?.check_out_value || row?.legacy_check_out_value || '';
          return {
            ...parsed,
            _id: parsed._id || row?.external_id || `ATT-${row?.id}`,
            employeeId: parsed.employeeId || row?.resolved_employee_external_id || row?.employee_external_id || row?.employee_id || '',
            employeeCode: parsed.employeeCode || row?.resolved_employee_code || row?.employee_code || '',
            employeeName,
            date: parsed.date || row?.attendance_date_value || row?.legacy_date_value || '',
            status: parsed.status || row?.status,
            checkIn: dbCheckIn || parsed.checkIn || '',
            checkOut: dbCheckOut || parsed.checkOut || '',
            workingMinutes: row?.working_minutes ?? parsed.workingMinutes ?? parsed.working_minutes,
            workingHours: row?.working_hours ?? parsed.workingHours ?? parsed.working_hours,
            leaveType: parsed.leaveType || leaveType,
            notes: parsed.notes || row?.notes || '',
            source: parsed.source || row?.source || '',
            punchInLatitude: parsed.punchInLatitude ?? row?.punch_in_latitude,
            punchInLongitude: parsed.punchInLongitude ?? row?.punch_in_longitude,
            punchInAccuracy: parsed.punchInAccuracy ?? row?.punch_in_location_accuracy,
            punchInAddress: parsed.punchInAddress || row?.punch_in_address || '',
            punchInMapUrl: parsed.punchInMapUrl || row?.punch_in_map_url || '',
            punchOutLatitude: parsed.punchOutLatitude ?? row?.punch_out_latitude,
            punchOutLongitude: parsed.punchOutLongitude ?? row?.punch_out_longitude,
            punchOutAccuracy: parsed.punchOutAccuracy ?? row?.punch_out_location_accuracy,
            punchOutAddress: parsed.punchOutAddress || row?.punch_out_address || '',
            punchOutMapUrl: parsed.punchOutMapUrl || row?.punch_out_map_url || '',
            editedBy: parsed.editedBy || row?.edited_by || '',
            editedAt: parsed.editedAt || row?.edited_at || '',
            editReason: parsed.editReason || row?.edit_reason || '',
          };
        })
        .filter(Boolean)
        .map((entry) => sanitizeAttendanceRecord(entry))
        .filter((entry) => entry.employeeId && entry.date);
    }
  } catch (error) {
    console.error('MySQL attendance read failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to fetch attendance from MySQL' });
  }

  const dateFilter = String(req.query.date || '').trim();
  const employeeFilter = String(req.query.employeeId || '').trim();
  const filtered = records.filter((entry) => {
    if (!security.isHr(req.portalUser) && !security.identities(req.portalUser).includes(String(entry.employeeId))) return false;
    if (dateFilter && entry.date !== dateFilter) return false;
    if (employeeFilter && entry.employeeId !== employeeFilter) return false;
    return true;
  });
  filtered.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return a.employeeName.localeCompare(b.employeeName);
  });
  res.json(filtered);
});

app.get('/api/attendance/audit', async (req, res) => {
  if (!canUseMysql()) {
    return res.status(500).json({ error: 'MySQL is not configured for attendance module' });
  }
  const employeeId = String(req.query.employee_id || req.query.employeeId || '').trim();
  const attendanceDate = String(req.query.date || '').trim();
  if (!employeeId || !attendanceDate) {
    return res.status(400).json({ error: 'employee_id and date are required' });
  }
  try {
    const rows = await withMysqlConnection(async (conn) => {
      await ensureAttendanceAuditTable(conn);
      const [auditRows] = await conn.query(
        `SELECT id, attendance_id, employee_id, attendance_date, changed_by, changed_at, old_status, new_status,
                old_check_in_time, new_check_in_time, old_check_out_time, new_check_out_time, reason, source
         FROM attendance_audit_logs
         WHERE employee_id = ? AND attendance_date = ?
         ORDER BY changed_at DESC, id DESC`,
        [employeeId, attendanceDate]
      );
      return Array.isArray(auditRows) ? auditRows : [];
    });
    return res.json(rows.map((entry) => ({
      id: entry.id,
      attendanceId: entry.attendance_id,
      employeeId: entry.employee_id,
      attendanceDate: entry.attendance_date,
      changedBy: entry.changed_by || '',
      changedAt: entry.changed_at || '',
      oldStatus: entry.old_status || '',
      newStatus: entry.new_status || '',
      oldCheckInTime: entry.old_check_in_time || '',
      newCheckInTime: entry.new_check_in_time || '',
      oldCheckOutTime: entry.old_check_out_time || '',
      newCheckOutTime: entry.new_check_out_time || '',
      reason: entry.reason || '',
      source: entry.source || ''
    })));
  } catch (error) {
    console.error('Attendance audit read failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to fetch attendance audit logs' });
  }
});

app.get('/api/attendance/:id/audit', async (req, res) => {
  if (!canUseMysql()) {
    return res.status(500).json({ error: 'MySQL is not configured for attendance module' });
  }
  const attendanceKey = String(req.params.id || '').trim();
  if (!attendanceKey) {
    return res.status(400).json({ error: 'Attendance id is required' });
  }
  try {
    const rows = await withMysqlConnection(async (conn) => {
      await ensureAttendanceAuditTable(conn);
      let attendanceId = /^\d+$/.test(attendanceKey) ? Number(attendanceKey) : null;
      if (!attendanceId) {
        const [attendanceRows] = await conn.query('SELECT id FROM attendance WHERE external_id = ? LIMIT 1', [attendanceKey]);
        attendanceId = Number(attendanceRows?.[0]?.id || 0) || null;
      }
      if (!attendanceId) return [];
      const [auditRows] = await conn.query(
        `SELECT id, attendance_id, employee_id, attendance_date, changed_by, changed_at, old_status, new_status,
                old_check_in_time, new_check_in_time, old_check_out_time, new_check_out_time, reason, source
         FROM attendance_audit_logs
         WHERE attendance_id = ?
         ORDER BY changed_at DESC, id DESC`,
        [attendanceId]
      );
      return Array.isArray(auditRows) ? auditRows : [];
    });
    return res.json(rows.map((entry) => ({
      id: entry.id,
      attendanceId: entry.attendance_id,
      employeeId: entry.employee_id,
      attendanceDate: entry.attendance_date,
      changedBy: entry.changed_by || '',
      changedAt: entry.changed_at || '',
      oldStatus: entry.old_status || '',
      newStatus: entry.new_status || '',
      oldCheckInTime: entry.old_check_in_time || '',
      newCheckInTime: entry.new_check_in_time || '',
      oldCheckOutTime: entry.old_check_out_time || '',
      newCheckOutTime: entry.new_check_out_time || '',
      reason: entry.reason || '',
      source: entry.source || ''
    })));
  } catch (error) {
    console.error('Attendance audit lookup failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to fetch attendance audit logs' });
  }
});

app.post('/api/attendance', async (req, res) => {
  if (!canUseMysql()) {
    return res.status(500).json({ error: 'MySQL is not configured for attendance module' });
  }
  const employeeId = String(req.body?.employeeId || '').trim();
  const date = String(req.body?.date || '').trim();
  if (!employeeId || !date) {
    return res.status(400).json({ error: 'employeeId and date are required' });
  }

  let employee = null;
  let nextRecord = null;
  try {
    employee = await fetchEmployeeByAnyId(employeeId);
  } catch (error) {
    console.error('Employee lookup failed during attendance save:', error.message);
  }

  const employeeName = employee
    ? ([employee.firstName, employee.lastName].filter(Boolean).join(' ').trim() || employee.empCode || 'Employee')
    : String(req.body?.employeeName || req.body?.name || 'Employee').trim();
  const employeeCode = employee
    ? String(employee.empCode || '').trim()
    : String(req.body?.employeeCode || '').trim();
  try {
    const stableExternalId = `ATT-${employeeId.replace(/[^a-zA-Z0-9_-]/g, '')}-${date.replace(/[^0-9-]/g, '')}`;
    const actorName = String(req.portalUser?.name || req.body?.actor || 'Admin').trim();
    const portalRole = String(req.portalUser?.role || '').trim();
    const source = resolveAttendanceSource({
      source: req.body?.source,
      actorName,
      portalRole,
      employeeName
    });
    const isSelfServiceSource = source !== 'admin';
    const previousRecord = await withMysqlConnection(async (conn) => {
      await ensureAttendanceTable(conn);
      const [rows] = await conn.query('SELECT payload FROM attendance WHERE external_id = ? OR (employee_external_id = ? AND attendance_date = ?) ORDER BY id DESC LIMIT 1', [req.body?._id || stableExternalId, employeeId, date]);
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row?.payload) return null;
      if (typeof row.payload === 'string') {
        try { return sanitizeAttendanceRecord(JSON.parse(row.payload)); } catch { return null; }
      }
      return sanitizeAttendanceRecord(row.payload);
    });

    nextRecord = sanitizeAttendanceRecord({
      _id: req.body?._id || stableExternalId,
      employeeId,
      employeeCode,
      employeeName,
      date,
      status: req.body?.status,
      checkIn: req.body?.checkIn,
      checkOut: req.body?.checkOut,
      leaveType: req.body?.leaveType,
      leaveReason: req.body?.leaveReason,
      notes: req.body?.notes,
      source,
      punchInLatitude: req.body?.punchInLatitude ?? req.body?.punch_in_latitude ?? previousRecord?.punchInLatitude ?? null,
      punchInLongitude: req.body?.punchInLongitude ?? req.body?.punch_in_longitude ?? previousRecord?.punchInLongitude ?? null,
      punchInAccuracy: req.body?.punchInAccuracy ?? req.body?.punch_in_accuracy ?? previousRecord?.punchInAccuracy ?? null,
      punchInAddress: req.body?.punchInAddress ?? req.body?.punch_in_address ?? previousRecord?.punchInAddress ?? '',
      punchInMapUrl: req.body?.punchInMapUrl ?? req.body?.punch_in_map_url ?? previousRecord?.punchInMapUrl ?? '',
      punchOutLatitude: req.body?.punchOutLatitude ?? req.body?.punch_out_latitude ?? previousRecord?.punchOutLatitude ?? null,
      punchOutLongitude: req.body?.punchOutLongitude ?? req.body?.punch_out_longitude ?? previousRecord?.punchOutLongitude ?? null,
      punchOutAccuracy: req.body?.punchOutAccuracy ?? req.body?.punch_out_accuracy ?? previousRecord?.punchOutAccuracy ?? null,
      punchOutAddress: req.body?.punchOutAddress ?? req.body?.punch_out_address ?? previousRecord?.punchOutAddress ?? '',
      punchOutMapUrl: req.body?.punchOutMapUrl ?? req.body?.punch_out_map_url ?? previousRecord?.punchOutMapUrl ?? '',
      editedBy: isSelfServiceSource ? (previousRecord?.editedBy || '') : actorName,
      editedAt: isSelfServiceSource ? (previousRecord?.editedAt || '') : new Date().toISOString(),
      editReason: isSelfServiceSource ? (previousRecord?.editReason || '') : String(req.body?.editReason || req.body?.edit_reason || '').trim(),
      updatedAt: new Date().toISOString()
    });

    let attendanceNumericId = null;
    attendanceNumericId = await syncAttendanceToMysql(nextRecord);
    if (!isSelfServiceSource) {
      await withMysqlConnection(async (conn) => {
        await ensureAttendanceAuditTable(conn);
        await conn.query(
          `INSERT INTO attendance_audit_logs (
            attendance_id, employee_id, attendance_date, changed_by, changed_at,
            old_status, new_status, old_check_in_time, new_check_in_time, old_check_out_time, new_check_out_time,
            reason, source
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            attendanceNumericId,
            employeeId,
            date,
            actorName || null,
            new Date().toISOString().slice(0, 19).replace('T', ' '),
            previousRecord?.status || null,
            nextRecord.status || null,
            previousRecord?.checkIn ? `${date} ${previousRecord.checkIn}:00` : null,
            nextRecord.checkIn ? `${date} ${nextRecord.checkIn}:00` : null,
            previousRecord?.checkOut ? `${date} ${previousRecord.checkOut}:00` : null,
            nextRecord.checkOut ? `${date} ${nextRecord.checkOut}:00` : null,
            String(req.body?.editReason || req.body?.edit_reason || '').trim() || null,
            nextRecord.source || 'admin'
          ]
        );
      });
    }
  } catch (error) {
    console.error('MySQL attendance write failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to save attendance in MySQL' });
  }

  // Keep JSON in sync as fallback cache, but MySQL is source of truth.
  const records = readJsonFile(attendanceFile, []);
  const recordIndex = records.findIndex((entry) => String(entry.employeeId) === employeeId && String(entry.date) === date);
  if (recordIndex === -1) {
    records.push(nextRecord);
  } else {
    const existingRecord = sanitizeAttendanceRecord(records[recordIndex]);
    records[recordIndex] = {
      ...existingRecord,
      ...nextRecord,
      _id: existingRecord._id || nextRecord._id
    };
  }
  fs.writeFileSync(attendanceFile, JSON.stringify(records, null, 2));

  res.json(nextRecord);
});

app.get('/api/jobs', async (req, res) => {
  const includeInactive = String(req.query.includeInactive || '').toLowerCase() === 'true';
  const activeInvoices = await loadInvoicesForContext().catch(() => []);
  const activeInvoiceIds = getActiveInvoiceReferenceIds(activeInvoices);
  const filterJobs = (jobs) => {
    if (includeInactive) return jobs;
    return jobs.filter((job) => {
      const status = String(job?.status || '').trim().toLowerCase();
      if (job?.isDeleted || job?.deletedAt) return false;
      const contractReference = getJobContractReference(job);
      if (contractReference && !activeInvoiceIds.has(contractReference)) return false;
      return !['completed', 'deleted', 'cancelled', 'canceled', 'archived', 'closed'].includes(status);
    });
  };

  if (canUseMysql()) {
    try {
      await pullGoogleTaskUpdatesToCrmSafely();
      const mysqlRows = await withMysqlConnection(async (conn) => {
        const [rows] = await conn.query('SELECT payload FROM jobs ORDER BY id DESC');
        return Array.isArray(rows) ? rows : [];
      });
      const parsed = (Array.isArray(mysqlRows) ? mysqlRows : [])
        .map((row) => {
          const raw = row?.payload;
          if (!raw) return null;
          if (typeof raw === 'string') {
            try { return JSON.parse(raw); } catch { return null; }
          }
          return raw;
        })
        .filter(Boolean);
      return res.json(filterJobs(parsed).filter(job => !security.isTechnician(req.portalUser) || security.ownsJob(req.portalUser, job)));
    } catch (error) {
      console.error('MySQL jobs read failed:', error.message);
      return res.status(500).json({ error: error.message || 'Failed to fetch jobs from MySQL' });
    }
  }

  const jobs = readJsonFile(jobsFile, []);
  res.json(filterJobs(jobs).filter(job => !security.isTechnician(req.portalUser) || security.ownsJob(req.portalUser, job)));
});

const loadJobsFromMysql = async () => {
  if (!canUseMysql()) return [];
  const hydrateJobMysqlRow = (row = {}) => {
    const payload = parseMysqlPayloadObject(row?.payload) || {};
    const externalId = String(row?.external_id || payload._id || row?.id || '').trim();
    return {
      ...payload,
      ...row,
      _id: externalId || String(payload._id || '').trim(),
      status: String(row?.status ?? payload.status ?? '').trim(),
      customerRepresentativeName: String(row?.customer_representative_name ?? payload.customerRepresentativeName ?? payload.customer_representative_name ?? '').trim(),
      customerRepresentativeMobile: String(row?.customer_representative_mobile ?? payload.customerRepresentativeMobile ?? payload.customer_representative_mobile ?? '').trim(),
      beforePhoto: String(row?.before_photo_url ?? payload.beforePhoto ?? '').trim(),
      afterPhoto: String(row?.after_photo_url ?? payload.afterPhoto ?? '').trim(),
      customerSignature: String(row?.customer_signature_url ?? row?.customer_signature ?? payload.customerSignature ?? payload.customer_signature ?? payload.customer_signature_url ?? '').trim(),
      customer_signature: String(row?.customer_signature ?? payload.customer_signature ?? payload.customerSignature ?? '').trim(),
      customer_signature_url: String(row?.customer_signature_url ?? row?.customer_signature ?? payload.customer_signature_url ?? payload.customerSignature ?? '').trim(),
      technicianSignature: String(row?.technician_signature_url ?? row?.technician_signature ?? payload.technician_signature_url ?? payload.technicianSignature ?? payload.technician_signature ?? '').trim(),
      technician_signature: String(row?.technician_signature ?? payload.technician_signature ?? payload.technicianSignature ?? '').trim(),
      technician_signature_url: String(row?.technician_signature_url ?? row?.technician_signature ?? payload.technician_signature_url ?? payload.technicianSignature ?? payload.technician_signature ?? '').trim(),
      serviceStartTime: String(row?.service_start_time ?? payload.serviceStartTime ?? payload.service_start_time ?? '').trim(),
      serviceEndTime: String(row?.service_end_time ?? payload.serviceEndTime ?? payload.service_end_time ?? '').trim(),
      customerObservation: String(row?.customer_observation ?? payload.customerObservation ?? payload.customer_observation ?? '').trim(),
      technicianRemarks: String(row?.technician_remarks ?? payload.technicianRemarks ?? payload.technician_remarks ?? payload.reviewRemarks ?? '').trim(),
      infestationLevel: String(row?.infestation_level ?? payload.infestationLevel ?? payload.infestation_level ?? '').trim(),
      jobCardNumber: String(row?.job_card_number ?? payload.jobCardNumber ?? payload.job_card_number ?? '').trim()
    };
  };
  return withMysqlConnection(async (conn) => {
    const [rows] = await conn.query(`
      SELECT
        id, external_id, status, customer_representative_name, customer_representative_mobile, before_photo_url, after_photo_url,
        customer_signature, customer_signature_url, technician_signature, technician_signature_url,
        service_start_time, service_end_time, customer_observation,
        technician_remarks, infestation_level, job_card_number, payload
      FROM jobs
      ORDER BY id DESC
    `);
    return (Array.isArray(rows) ? rows : [])
      .map((row) => hydrateJobMysqlRow(row))
      .filter(Boolean);
  });
};

const getJobContractReference = (job = {}) =>
  String(job?.contractId || job?.invoiceId || job?.invoice_external_id || '').trim();

const getActiveInvoiceReferenceIds = (invoices = []) => {
  const ids = new Set();
  (Array.isArray(invoices) ? invoices : []).forEach((invoice) => {
    [
      invoice?._id,
      invoice?.external_id,
      invoice?.invoiceId,
      invoice?.invoice_external_id,
      invoice?.invoiceNumber,
      invoice?.invoice_number,
      invoice?.contractNumber,
      invoice?.contract_number
    ]
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .forEach((value) => ids.add(value));
  });
  return ids;
};

const pruneOrphanAssignedJobs = async ({ invoices = null, source = 'system' } = {}) => {
  const activeInvoices = invoices || await loadInvoicesForContext();
  const activeInvoiceIds = getActiveInvoiceReferenceIds(activeInvoices);
  const currentJobs = canUseMysql() ? await loadJobsFromMysql() : readJsonFile(jobsFile, []);
  const orphanedJobs = (Array.isArray(currentJobs) ? currentJobs : []).filter((job) => {
    if (job?.isDeleted || job?.deletedAt) return false;
    const contractReference = getJobContractReference(job);
    return Boolean(contractReference && !activeInvoiceIds.has(contractReference));
  });

  if (!orphanedJobs.length) {
    return { removedCount: 0, archivedCount: 0, keptCount: currentJobs.length, source };
  }

  const archivedAt = new Date().toISOString();
  const orphanedIds = new Set(orphanedJobs.map((job) => String(job?._id || '').trim()).filter(Boolean));
  if (canUseMysql()) {
    await withMysqlConnection(async (conn) => {
      for (const externalId of orphanedIds) {
        await conn.query(
          `UPDATE jobs
           SET status = CASE WHEN LOWER(COALESCE(status, '')) = 'completed' THEN status ELSE 'Archived' END,
               payload = JSON_SET(COALESCE(payload, JSON_OBJECT()), '$.isDeleted', true, '$.deletedAt', ?, '$.orphanedSource', ?)
           WHERE external_id = ?`,
          [archivedAt, source, externalId]
        );
      }
    });
  }

  const archivedJobs = (Array.isArray(currentJobs) ? currentJobs : []).map((job) => (
    orphanedIds.has(String(job?._id || '').trim())
      ? { ...job, isDeleted: true, deletedAt: archivedAt, orphanedSource: source, status: String(job?.status || '').toLowerCase() === 'completed' ? job.status : 'Archived' }
      : job
  ));
  fs.writeFileSync(jobsFile, JSON.stringify(archivedJobs, null, 2));
  schedulePortalJsonSnapshotSync();

  return { removedCount: 0, archivedCount: orphanedJobs.length, keptCount: currentJobs.length, source };
};

const loadJobByIdFromMysql = async (jobId) => {
  if (!canUseMysql()) return null;
  const targetId = String(jobId || '').trim();
  const safeNumericId = /^\d+$/.test(targetId) ? Number(targetId) : null;
  return withMysqlConnection(async (conn) => {
    const selectSql = `
      SELECT
        id, external_id, status, before_photo_url, after_photo_url,
        customer_signature, customer_signature_url, technician_signature, technician_signature_url,
        service_start_time, service_end_time, customer_observation,
        technician_remarks, infestation_level, job_card_number, payload
      FROM jobs
    `;
    const sql = safeNumericId !== null
      ? `${selectSql} WHERE external_id = ? OR id = ? ORDER BY id DESC LIMIT 1`
      : `${selectSql} WHERE external_id = ? ORDER BY id DESC LIMIT 1`;
    const params = safeNumericId !== null ? [targetId, safeNumericId] : [targetId];
    const [rows] = await conn.query(sql, params);
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    if (!row) return null;
    const payload = parseMysqlPayloadObject(row.payload) || {};
    return {
      ...payload,
      ...row,
      _id: String(row.external_id || payload._id || row.id || '').trim(),
      status: String(row.status ?? payload.status ?? '').trim(),
      beforePhoto: String(row.before_photo_url ?? payload.beforePhoto ?? '').trim(),
      afterPhoto: String(row.after_photo_url ?? payload.afterPhoto ?? '').trim(),
      customerSignature: String(row.customer_signature_url ?? row.customer_signature ?? payload.customerSignature ?? payload.customer_signature ?? payload.customer_signature_url ?? '').trim(),
      customer_signature: String(row.customer_signature ?? payload.customer_signature ?? payload.customerSignature ?? '').trim(),
      customer_signature_url: String(row.customer_signature_url ?? row.customer_signature ?? payload.customer_signature_url ?? payload.customerSignature ?? '').trim(),
      technicianSignature: String(row.technician_signature_url ?? row.technician_signature ?? payload.technician_signature_url ?? payload.technicianSignature ?? payload.technician_signature ?? '').trim(),
      technician_signature: String(row.technician_signature ?? payload.technician_signature ?? payload.technicianSignature ?? '').trim(),
      technician_signature_url: String(row.technician_signature_url ?? row.technician_signature ?? payload.technician_signature_url ?? payload.technicianSignature ?? payload.technician_signature ?? '').trim(),
      serviceStartTime: String(row.service_start_time ?? payload.serviceStartTime ?? payload.service_start_time ?? '').trim(),
      serviceEndTime: String(row.service_end_time ?? payload.serviceEndTime ?? payload.service_end_time ?? '').trim(),
      customerObservation: String(row.customer_observation ?? payload.customerObservation ?? payload.customer_observation ?? '').trim(),
      technicianRemarks: String(row.technician_remarks ?? payload.technicianRemarks ?? payload.technician_remarks ?? payload.reviewRemarks ?? '').trim(),
      infestationLevel: String(row.infestation_level ?? payload.infestationLevel ?? payload.infestation_level ?? '').trim(),
      jobCardNumber: String(row.job_card_number ?? payload.jobCardNumber ?? payload.job_card_number ?? '').trim()
    };
  });
};

app.post('/api/jobs', async (req, res) => {
  if (canUseMysql()) {
    try {
      const settings = await readSettingsFromMysql();
      const mysqlRows = await withMysqlConnection(async (conn) => {
        const [rows] = await conn.query('SELECT payload FROM jobs ORDER BY id DESC');
        return Array.isArray(rows) ? rows : [];
      });
      const mysqlJobs = (Array.isArray(mysqlRows) ? mysqlRows : [])
        .map((row) => {
          const raw = row?.payload;
          if (!raw) return null;
          if (typeof raw === 'string') {
            try { return JSON.parse(raw); } catch { return null; }
          }
          return raw;
        })
        .filter(Boolean);

      const generatedJobNumber = createNextJobNumber(mysqlJobs, settings);
      const providedJobNumber = normalizeSettingsText(req.body?.jobNumber || '');
      const jobNumber = providedJobNumber || generatedJobNumber;
      const newJob = {
        _id: createJobId(),
        ...req.body,
        jobNumber,
        status: req.body.status || 'Scheduled',
        createdAt: new Date().toISOString()
      };
      const markCompleted = String(newJob.status || '').trim().toLowerCase() === 'completed';

      await syncJobToMysql(newJob);
      if (markCompleted) {
        const settings = await readSettingsFromMysql().catch(() => readSettings());
        await persistJobAutoCostItems({ job: newJob, settings }).catch((error) => {
          console.error('Failed to seed auto job cost items on create:', error.message);
        });
      }
      await updateSettingsNextJobNumber(jobNumber, settings);

      Promise.allSettled([
        syncJobGoogleTaskSafely(newJob, { markCompleted }),
        syncJobGoogleCalendarSafely(newJob)
      ]).then(() => {
        syncJobToMysql(newJob).catch((error) => {
          console.error('MySQL re-sync after Google sync failed:', error.message);
        });
      }).catch((error) => {
        console.error('Background Google sync failed on create:', error.message);
      });

      notifyTechnicianPush(newJob, 'job_assigned');

      invalidateDashboardSummaryCache();
      return res.json(newJob);
    } catch (error) {
      console.error('MySQL job create failed:', error.message);
      return res.status(500).json({ error: error.message || 'Failed to create job in MySQL' });
    }
  }

  const settings = readSettings();
  const jobs = readJsonFile(jobsFile, []);
  const generatedJobNumber = createNextJobNumber(jobs, settings);
  const providedJobNumber = normalizeSettingsText(req.body?.jobNumber || '');
  const jobNumber = providedJobNumber || generatedJobNumber;
  const newJob = {
    _id: createJobId(),
    ...req.body,
    jobNumber,
    status: req.body.status || 'Scheduled',
    createdAt: new Date().toISOString()
  };
  const markCompleted = String(newJob.status || '').trim().toLowerCase() === 'completed';

  jobs.push(newJob);
  fs.writeFileSync(jobsFile, JSON.stringify(jobs, null, 2));
  await updateSettingsNextJobNumber(jobNumber, settings);

  try {
    await syncJobToMysql(newJob);
    if (markCompleted) {
      const settings = await readSettingsFromMysql().catch(() => readSettings());
      await persistJobAutoCostItems({ job: newJob, settings }).catch((error) => {
        console.error('Failed to seed auto job cost items on create (JSON path):', error.message);
      });
    }
  } catch (error) {
    console.error('MySQL job write failed (JSON saved):', error.message);
  }

  // Google sync should never block job creation response.
  Promise.allSettled([
    syncJobGoogleTaskSafely(newJob, { markCompleted }),
    syncJobGoogleCalendarSafely(newJob)
  ]).then(() => {
    syncJobToMysql(newJob).catch((error) => {
      console.error('MySQL re-sync after Google sync failed:', error.message);
    });
  }).catch((error) => {
    console.error('Background Google sync failed on create:', error.message);
  });

  notifyTechnicianPush(newJob, 'job_assigned');

  invalidateDashboardSummaryCache();
  res.json(newJob);
});

app.put('/api/jobs/:id', async (req, res) => {
  if (canUseMysql()) {
    try {
      const targetId = String(req.params.id || '').trim();
      const safeNumericId = /^\d+$/.test(targetId) ? Number(targetId) : null;
      const mysqlJob = await withMysqlConnection(async (conn) => {
        const sql = safeNumericId !== null
          ? 'SELECT payload, external_id FROM jobs WHERE external_id = ? OR id = ? ORDER BY id DESC LIMIT 1'
          : 'SELECT payload, external_id FROM jobs WHERE external_id = ? ORDER BY id DESC LIMIT 1';
        const params = safeNumericId !== null ? [targetId, safeNumericId] : [targetId];
        const [rows] = await conn.query(sql, params);
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) return null;
        const raw = row.payload;
        if (!raw) return null;
        if (typeof raw === 'string') {
          try { return JSON.parse(raw); } catch { return null; }
        }
        return raw;
      });
      if (!mysqlJob || String(mysqlJob?._id || '').trim() === '') {
        return res.status(404).json({ error: 'Job not found' });
      }

      const nextStatus = String(req.body?.status || '').trim().toLowerCase();
      const serviceStartTime = String(req.body?.serviceStartTime || mysqlJob.serviceStartTime || '').trim() || (nextStatus === 'in progress' ? toMysqlDateTime(new Date()) : String(mysqlJob.serviceStartTime || ''));
      const serviceEndTime = String(req.body?.serviceEndTime || mysqlJob.serviceEndTime || '').trim() || (nextStatus === 'completed' ? toMysqlDateTime(new Date()) : String(mysqlJob.serviceEndTime || ''));
      const updatedJob = {
        ...mysqlJob,
        ...req.body,
        chemicalsUsed: safeJsonArray(req.body?.chemicalsUsed ?? mysqlJob.chemicalsUsed ?? []),
        reviewRemarks: String(req.body?.reviewRemarks ?? req.body?.remarks ?? mysqlJob.reviewRemarks ?? '').trim(),
        technicianRemarks: String(req.body?.technicianRemarks ?? req.body?.reviewRemarks ?? req.body?.remarks ?? mysqlJob.technicianRemarks ?? '').trim(),
        customerObservation: String(req.body?.customerObservation ?? mysqlJob.customerObservation ?? '').trim(),
        infestationLevel: String(req.body?.infestationLevel ?? mysqlJob.infestationLevel ?? '').trim(),
        serviceStartTime,
        serviceEndTime,
        jobCardNumber: String(req.body?.jobCardNumber || mysqlJob.jobCardNumber || mysqlJob.job_card_number || '').trim(),
        customerSignature: req.body?.customerSignature ?? mysqlJob.customerSignature ?? '',
        technicianSignature: req.body?.technicianSignature ?? mysqlJob.technicianSignature ?? '',
        ratCount: req.body?.ratCount ?? mysqlJob.ratCount ?? null,
        rodentBoxCount: req.body?.rodentBoxCount ?? mysqlJob.rodentBoxCount ?? null,
        rodentBoxLocation: String(req.body?.rodentBoxLocation ?? mysqlJob.rodentBoxLocation ?? '').trim(),
        baitUsed: String(req.body?.baitUsed ?? mysqlJob.baitUsed ?? '').trim(),
        recommendation: String(req.body?.recommendation ?? req.body?.technicianRecommendation ?? mysqlJob.recommendation ?? '').trim(),
        _id: mysqlJob._id
      };
      if (nextStatus === 'completed' && !String(updatedJob.jobCardNumber || '').trim()) {
        const allJobsForCard = await loadJobsFromMysql();
        updatedJob.jobCardNumber = createNextJobCardNumber(allJobsForCard.concat([updatedJob]), updatedJob.scheduledDate || updatedJob.serviceDate || updatedJob.createdAt || new Date());
      }

      await syncJobToMysql(updatedJob);
      await syncServiceMaterialUsageToMysql(updatedJob).catch((error) => {
        console.error('Failed to sync service material usage on update:', error.message);
      });
      if (nextStatus === 'completed') {
        const settings = await readSettingsFromMysql().catch(() => readSettings());
        await persistJobAutoCostItems({ job: updatedJob, settings }).catch((error) => {
          console.error('Failed to seed auto job cost items on update:', error.message);
        });
      }

      Promise.allSettled([
        syncJobGoogleTaskSafely(updatedJob, { markCompleted: nextStatus === 'completed' }),
        syncJobGoogleCalendarSafely(updatedJob)
      ]).then(() => {
        syncJobToMysql(updatedJob).catch((error) => {
          console.error('MySQL re-sync after Google sync failed:', error.message);
        });
      }).catch((error) => {
        console.error('Background Google sync failed on update:', error.message);
      });

      notifyTechnicianPush(updatedJob, nextStatus === 'completed' ? 'job_completed' : 'job_updated');

      invalidateDashboardSummaryCache();
      return res.json(updatedJob);
    } catch (error) {
      console.error('MySQL job update failed:', error.message);
      return res.status(500).json({ error: error.message || 'Failed to update job in MySQL' });
    }
  }

  const jobs = readJsonFile(jobsFile, []);
  const jobIndex = jobs.findIndex((job) => job._id === req.params.id);

  if (jobIndex === -1) {
    return res.status(404).json({ error: 'Job not found' });
  }

  const updatedJob = {
    ...jobs[jobIndex],
    ...req.body,
    chemicalsUsed: safeJsonArray(req.body?.chemicalsUsed ?? jobs[jobIndex].chemicalsUsed ?? []),
    reviewRemarks: String(req.body?.reviewRemarks ?? req.body?.remarks ?? jobs[jobIndex].reviewRemarks ?? '').trim(),
    technicianRemarks: String(req.body?.technicianRemarks ?? req.body?.reviewRemarks ?? req.body?.remarks ?? jobs[jobIndex].technicianRemarks ?? '').trim(),
    customerObservation: String(req.body?.customerObservation ?? jobs[jobIndex].customerObservation ?? '').trim(),
    infestationLevel: String(req.body?.infestationLevel ?? jobs[jobIndex].infestationLevel ?? '').trim(),
    serviceStartTime: String(req.body?.serviceStartTime || jobs[jobIndex].serviceStartTime || '').trim() || (nextStatus === 'in progress' ? toMysqlDateTime(new Date()) : String(jobs[jobIndex].serviceStartTime || '')),
    serviceEndTime: String(req.body?.serviceEndTime || jobs[jobIndex].serviceEndTime || '').trim() || (nextStatus === 'completed' ? toMysqlDateTime(new Date()) : String(jobs[jobIndex].serviceEndTime || '')),
    jobCardNumber: String(req.body?.jobCardNumber || jobs[jobIndex].jobCardNumber || jobs[jobIndex].job_card_number || '').trim(),
    customerSignature: req.body?.customerSignature ?? jobs[jobIndex].customerSignature ?? '',
    technicianSignature: req.body?.technicianSignature ?? jobs[jobIndex].technicianSignature ?? '',
    ratCount: req.body?.ratCount ?? jobs[jobIndex].ratCount ?? null,
    rodentBoxCount: req.body?.rodentBoxCount ?? jobs[jobIndex].rodentBoxCount ?? null,
    rodentBoxLocation: String(req.body?.rodentBoxLocation ?? jobs[jobIndex].rodentBoxLocation ?? '').trim(),
    baitUsed: String(req.body?.baitUsed ?? jobs[jobIndex].baitUsed ?? '').trim(),
    recommendation: String(req.body?.recommendation ?? req.body?.technicianRecommendation ?? jobs[jobIndex].recommendation ?? '').trim(),
    _id: jobs[jobIndex]._id
  };
  if (nextStatus === 'completed' && !String(updatedJob.jobCardNumber || '').trim()) {
    updatedJob.jobCardNumber = createNextJobCardNumber(jobs.concat([updatedJob]), updatedJob.scheduledDate || updatedJob.serviceDate || updatedJob.createdAt || new Date());
  }

  jobs[jobIndex] = updatedJob;

  // If one duplicate assignment is completed, close all matching duplicates
  // so stale "In Progress/Scheduled" rows for the same visit don't remain visible.
  const nextStatus = String(req.body?.status || '').trim().toLowerCase();
  if (nextStatus === 'completed') {
    const scheduleKey = String(updatedJob.scheduleKey || '').trim();
    const completionPatch = {
      status: 'Completed',
      punchInTime: req.body?.punchInTime ?? updatedJob.punchInTime,
      punchOutTime: req.body?.punchOutTime ?? updatedJob.punchOutTime,
      beforePhoto: req.body?.beforePhoto ?? updatedJob.beforePhoto,
      afterPhoto: req.body?.afterPhoto ?? updatedJob.afterPhoto,
      customerSignature: req.body?.customerSignature ?? updatedJob.customerSignature,
      completionCardNumber: req.body?.completionCardNumber ?? updatedJob.completionCardNumber,
      completionCardGeneratedAt: req.body?.completionCardGeneratedAt ?? updatedJob.completionCardGeneratedAt
    };

    jobs.forEach((job, index) => {
      if (index === jobIndex) return;
      if (String(job.status || '').trim().toLowerCase() === 'completed') return;
      const jobScheduleKey = String(job.scheduleKey || '').trim();
      if (!scheduleKey) return;
      if (jobScheduleKey === scheduleKey) {
        jobs[index] = {
          ...job,
          ...completionPatch,
          _id: job._id
        };
      }
    });
  }

  fs.writeFileSync(jobsFile, JSON.stringify(jobs, null, 2));

  try {
    await syncJobToMysql(updatedJob);
    await syncServiceMaterialUsageToMysql(updatedJob).catch((error) => {
      console.error('Failed to sync service material usage on update:', error.message);
    });
    if (nextStatus === 'completed') {
      const scheduleKey = String(updatedJob.scheduleKey || '').trim();
      await Promise.all(
        jobs
          .filter((job) => {
            if (String(job?._id || '') === String(updatedJob._id || '')) return false;
            if (String(job?.status || '').trim().toLowerCase() !== 'completed') return false;
            return String(job?.scheduleKey || '').trim() === scheduleKey;
          })
          .map(async (job) => {
            await syncJobToMysql(job);
          })
      );
    }
  } catch (error) {
    console.error('MySQL job update failed (JSON saved):', error.message);
  }

  // Google sync should never block completion/update response.
  Promise.allSettled([
    syncJobGoogleTaskSafely(updatedJob, { markCompleted: nextStatus === 'completed' }),
    syncJobGoogleCalendarSafely(updatedJob)
  ]).then(() => {
    syncJobToMysql(updatedJob).catch((error) => {
      console.error('MySQL re-sync after Google sync failed:', error.message);
    });
  }).catch((error) => {
    console.error('Background Google sync failed on update:', error.message);
  });

  notifyTechnicianPush(updatedJob, nextStatus === 'completed' ? 'job_completed' : 'job_updated');

  invalidateDashboardSummaryCache();
  res.json(updatedJob);
});

app.delete('/api/jobs/:id', async (req, res) => {
  const targetId = String(req.params.id || '').trim();
  if (!targetId) return res.status(400).json({ error: 'Job id is required' });

  if (canUseMysql()) {
    try {
      const safeNumericId = /^\d+$/.test(targetId) ? Number(targetId) : null;
      const mysqlJob = await withMysqlConnection(async (conn) => {
        const sql = safeNumericId !== null
          ? 'SELECT payload, external_id FROM jobs WHERE external_id = ? OR id = ? ORDER BY id DESC LIMIT 1'
          : 'SELECT payload, external_id FROM jobs WHERE external_id = ? ORDER BY id DESC LIMIT 1';
        const params = safeNumericId !== null ? [targetId, safeNumericId] : [targetId];
        const [rows] = await conn.query(sql, params);
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row?.payload) return null;
        if (typeof row.payload === 'string') {
          try { return JSON.parse(row.payload); } catch { return null; }
        }
        return row.payload;
      });
      if (!mysqlJob || String(mysqlJob?._id || '').trim() === '') {
        return res.status(404).json({ error: 'Job not found' });
      }
      if (String(mysqlJob.status || '').trim().toLowerCase() !== 'completed') {
        return res.status(409).json({ error: 'Only completed jobs can be deleted from Assign Pest Service.' });
      }

      const deletedAt = new Date().toISOString();
      await withMysqlConnection(async (conn) => {
        const sql = safeNumericId !== null
          ? `UPDATE jobs
             SET payload = JSON_SET(COALESCE(payload, JSON_OBJECT()), '$.isDeleted', true, '$.deletedAt', ?)
             WHERE external_id = ? OR id = ?`
          : `UPDATE jobs
             SET payload = JSON_SET(COALESCE(payload, JSON_OBJECT()), '$.isDeleted', true, '$.deletedAt', ?)
             WHERE external_id = ?`;
        const params = safeNumericId !== null ? [deletedAt, targetId, safeNumericId] : [deletedAt, targetId];
        await conn.query(sql, params);
      });

      if (fs.existsSync(jobsFile)) {
        const jobs = readJsonFile(jobsFile, []);
        const nextJobs = jobs.map((job) => (
          String(job?._id || '').trim() === String(mysqlJob?._id || targetId).trim()
            ? { ...job, isDeleted: true, deletedAt }
            : job
        ));
        if (nextJobs.some((job, index) => job !== jobs[index])) {
          writeJsonFile(jobsFile, nextJobs);
        }
      }

      invalidateDashboardSummaryCache();
      return res.json({ success: true, deletedId: targetId, status: 'Scheduled' });
    } catch (error) {
      console.error('MySQL job delete failed:', error.message);
      return res.status(500).json({ error: error.message || 'Failed to delete job' });
    }
  }

  const jobs = readJsonFile(jobsFile, []);
  const jobIndex = jobs.findIndex((job) => String(job?._id || '').trim() === targetId);
  if (jobIndex === -1) return res.status(404).json({ error: 'Job not found' });
  if (String(jobs[jobIndex]?.status || '').trim().toLowerCase() !== 'completed') {
    return res.status(409).json({ error: 'Only completed jobs can be deleted from Assign Pest Service.' });
  }

  jobs[jobIndex] = {
    ...jobs[jobIndex],
    isDeleted: true,
    deletedAt: new Date().toISOString()
  };
  writeJsonFile(jobsFile, jobs);

  invalidateDashboardSummaryCache();
  return res.json({ success: true, deletedId: targetId, status: 'Scheduled' });
});

app.post('/api/jobs/:id/complete', jobCompletionUpload, security.validateUploadedFiles, async (req, res) => {
  try {
    const targetId = String(req.params.id || '').trim();
    const safeNumericId = /^\d+$/.test(targetId) ? Number(targetId) : null;
    const uploadedBeforeFile = req.files?.beforePhotoFile?.[0];
    const uploadedAfterFile = req.files?.afterPhotoFile?.[0];
    const uploadedSignatureFile = req.files?.customerSignatureFile?.[0];
    const uploadedTechnicianSignatureFile = req.files?.technicianSignatureFile?.[0];
    const uploadedBeforeUrl = uploadedBeforeFile ? `${resolveServerOrigin(req)}/uploads/${uploadedBeforeFile.filename}` : '';
    const uploadedAfterUrl = uploadedAfterFile ? `${resolveServerOrigin(req)}/uploads/${uploadedAfterFile.filename}` : '';
    const uploadedSignatureUrl = uploadedSignatureFile ? `${resolveServerOrigin(req)}/uploads/${uploadedSignatureFile.filename}` : '';
    const uploadedTechnicianSignatureUrl = uploadedTechnicianSignatureFile ? `${resolveServerOrigin(req)}/uploads/${uploadedTechnicianSignatureFile.filename}` : '';
    const rawCustomerSignature = String(req.body?.customerSignature || '').trim();
    const rawTechnicianSignature = String(req.body?.technicianSignature || '').trim();
    const signature = uploadedSignatureUrl
      || (rawCustomerSignature.startsWith('data:image/') ? persistDataUrlToUpload(rawCustomerSignature, `${targetId}-customer-signature`, req) : '')
      || rawCustomerSignature;
    const technicianSignature = uploadedTechnicianSignatureUrl
      || (rawTechnicianSignature.startsWith('data:image/') ? persistDataUrlToUpload(rawTechnicianSignature, `${targetId}-technician-signature`, req) : '')
      || rawTechnicianSignature;
    const providedBeforeUrl = String(req.body?.beforePhoto || '').trim();
    const providedAfterUrl = String(req.body?.afterPhoto || '').trim();
    const serviceDateForCard = String(req.body?.serviceDate || req.body?.scheduledDate || req.body?.completionCardGeneratedAt || new Date()).trim();
    const allJobsForCard = canUseMysql() ? await loadJobsFromMysql() : readJsonFile(jobsFile, []);

    const nextFields = {
      status: String(req.body?.status || 'Completed').trim() || 'Completed',
      punchInTime: String(req.body?.punchInTime || '').trim(),
      punchOutTime: String(req.body?.punchOutTime || '').trim(),
      serviceStartTime: String(req.body?.serviceStartTime || '').trim() || toMysqlDateTime(new Date()),
      serviceEndTime: String(req.body?.serviceEndTime || '').trim() || toMysqlDateTime(new Date()),
      completionCardNumber: String(req.body?.completionCardNumber || '').trim(),
      completionCardGeneratedAt: String(req.body?.completionCardGeneratedAt || '').trim(),
      customerRepresentativeName: String(req.body?.customerRepresentativeName || '').trim(),
      customerRepresentativeMobile: String(req.body?.customerRepresentativeMobile || '').trim(),
      beforePhoto: uploadedBeforeUrl || providedBeforeUrl || '',
      afterPhoto: uploadedAfterUrl || providedAfterUrl || '',
      customerSignature: signature,
      customer_signature_url: signature,
      technicianSignature,
      technician_signature_url: technicianSignature,
      jobCardNumber: String(req.body?.jobCardNumber || '').trim(),
      technicianRemarks: String(req.body?.technicianRemarks || req.body?.reviewRemarks || req.body?.remarks || '').trim(),
      customerObservation: String(req.body?.customerObservation || '').trim(),
      infestationLevel: String(req.body?.infestationLevel || '').trim(),
      ratCount: req.body?.ratCount ?? null,
      rodentBoxCount: req.body?.rodentBoxCount ?? null,
      rodentBoxLocation: String(req.body?.rodentBoxLocation || '').trim(),
      baitUsed: String(req.body?.baitUsed || '').trim(),
      recommendation: String(req.body?.recommendation || req.body?.technicianRecommendation || '').trim(),
      chemicalsUsed: safeJsonArray(req.body?.chemicalsUsed || []),
      reviewRemarks: String(req.body?.reviewRemarks || req.body?.remarks || '').trim()
    };

    if (canUseMysql()) {
      const mysqlJob = await withMysqlConnection(async (conn) => {
        const sql = safeNumericId !== null
          ? 'SELECT payload FROM jobs WHERE external_id = ? OR id = ? ORDER BY id DESC LIMIT 1'
          : 'SELECT payload FROM jobs WHERE external_id = ? ORDER BY id DESC LIMIT 1';
        const params = safeNumericId !== null ? [targetId, safeNumericId] : [targetId];
        const [rows] = await conn.query(sql, params);
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row?.payload) return null;
        if (typeof row.payload === 'string') {
          try { return JSON.parse(row.payload); } catch { return null; }
        }
        return row.payload;
      });
      if (!mysqlJob || String(mysqlJob?._id || '').trim() === '') {
        return res.status(404).json({ error: 'Job not found' });
      }

      const updatedJob = {
        ...mysqlJob,
        ...nextFields,
        _id: mysqlJob._id
      };
      if (!String(updatedJob.jobCardNumber || '').trim()) {
        updatedJob.jobCardNumber = createNextJobCardNumber(allJobsForCard.concat([updatedJob]), serviceDateForCard || updatedJob.scheduledDate || updatedJob.serviceDate || updatedJob.createdAt || new Date());
      }
      if (!String(updatedJob.serviceStartTime || '').trim()) updatedJob.serviceStartTime = toMysqlDateTime(new Date());
      if (!String(updatedJob.serviceEndTime || '').trim()) updatedJob.serviceEndTime = toMysqlDateTime(new Date());

      await syncJobToMysql(updatedJob);
      await syncServiceMaterialUsageToMysql(updatedJob).catch((error) => {
        console.error('Failed to sync service material usage on complete:', error.message);
      });
      const settings = await readSettingsFromMysql().catch(() => readSettings());
      await persistJobAutoCostItems({ job: updatedJob, settings }).catch((error) => {
        console.error('Failed to seed auto job cost items on complete:', error.message);
      });
      Promise.allSettled([
        syncJobGoogleTaskSafely(updatedJob, { markCompleted: String(updatedJob.status || '').trim().toLowerCase() === 'completed' }),
        syncJobGoogleCalendarSafely(updatedJob)
      ]).catch((error) => {
        console.error('Background Google sync failed on complete:', error.message);
      });

      notifyTechnicianPush(updatedJob, 'job_completed');

      invalidateDashboardSummaryCache();
      return res.json(updatedJob);
    }

    const jobs = readJsonFile(jobsFile, []);
    const jobIndex = jobs.findIndex((job) => String(job?._id || '').trim() === targetId);
    if (jobIndex === -1) return res.status(404).json({ error: 'Job not found' });

    const updatedJob = { ...jobs[jobIndex], ...nextFields, _id: jobs[jobIndex]._id };
    if (!String(updatedJob.jobCardNumber || '').trim()) {
      updatedJob.jobCardNumber = createNextJobCardNumber(allJobsForCard.concat([updatedJob]), serviceDateForCard || updatedJob.scheduledDate || updatedJob.serviceDate || updatedJob.createdAt || new Date());
    }
    if (!String(updatedJob.serviceStartTime || '').trim()) updatedJob.serviceStartTime = toMysqlDateTime(new Date());
    if (!String(updatedJob.serviceEndTime || '').trim()) updatedJob.serviceEndTime = toMysqlDateTime(new Date());
    jobs[jobIndex] = updatedJob;
    fs.writeFileSync(jobsFile, JSON.stringify(jobs, null, 2));
    await syncServiceMaterialUsageToMysql(updatedJob).catch((error) => {
      console.error('Failed to sync service material usage on complete:', error.message);
    });
    notifyTechnicianPush(updatedJob, 'job_completed');
    invalidateDashboardSummaryCache();
    return res.json(updatedJob);
  } catch (error) {
    console.error('Complete job submit failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to complete job' });
  }
});

const handleServiceVisitJobCardPdf = async (req, res) => {
  try {
    const allJobs = canUseMysql() ? await loadJobsFromMysql() : readJsonFile(jobsFile, []);
    const jobRef = normalizePdfReference(req.params.id || req.params.jobId || req.params.jobRef || '');
    const job = findJobByPdfReference(allJobs, jobRef)
      || (canUseMysql() ? await loadJobByIdFromMysql(jobRef) : null);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (String(job.status || '').trim().toLowerCase() !== 'completed') {
      return res.status(409).json({ error: 'Service job card PDF is available only for completed services' });
    }

    const settings = normalizeJobPdfSettings(await loadCurrentSettingsForNumbering(), req);
    const pdfBuffer = await buildJobPdfBuffer({ job, settings, req, allJobs });
    const asAttachment = String(req.query.download || '').trim() === '1';
    const fileNameBase = String(job.jobCardNumber || job.job_card_number || job.jobNumber || job._id || `JOB_${Date.now()}`).replace(/[^\w.-]+/g, '_');
    const fileName = `${fileNameBase}.pdf`;

    setPdfNoCacheHeaders(res);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${asAttachment ? 'attachment' : 'inline'}; filename="${fileName}"`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('Service visit job card PDF failed:', error);
    res.status(500).json({
      error: 'Could not generate service visit job card PDF',
      details: error?.message || 'Unknown error'
    });
  }
};

app.post('/api/service-visits/:id/share-link', (req, res) => {
  const url = createDocumentShare(resolveServerOrigin(req), `/api/service-visits/${encodeURIComponent(req.params.id)}/job-card-pdf`);
  res.json({ url, expiresIn: 3600 });
});
app.get('/api/service-visits/:id/job-card-pdf', handleServiceVisitJobCardPdf);
app.get('/api/jobs/:id/pdf', handleServiceVisitJobCardPdf);

app.post(['/api/service-visits/:id/send-whatsapp', '/api/jobs/:id/send-whatsapp'], async (req, res) => {
  try {
    const allJobs = canUseMysql() ? await loadJobsFromMysql() : readJsonFile(jobsFile, []);
    const jobRef = normalizePdfReference(req.params.id || req.params.jobId || req.params.jobRef || '');
    const job = findJobByPdfReference(allJobs, jobRef)
      || (canUseMysql() ? await loadJobByIdFromMysql(jobRef) : null);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (String(job.status || '').trim().toLowerCase() !== 'completed') {
      return res.status(409).json({ error: 'Service job card WhatsApp sharing is available only for completed services' });
    }

    const settings = normalizeJobPdfSettings(await loadCurrentSettingsForNumbering(), req);
    const pdfBuffer = await buildJobPdfBuffer({ job, settings, req, allJobs });
    const fileNameBase = String(job.jobCardNumber || job.job_card_number || job.jobNumber || job._id || `JOB_${Date.now()}`).replace(/[^\w.-]+/g, '_');
    const fileName = `${fileNameBase}.pdf`;
    const phoneRaw = String(
      req.body?.phoneNumber ||
      req.body?.recipientPhone ||
      job.customerPhone ||
      job.mobileNumber ||
      job.mobile ||
      job.whatsappNumber ||
      ''
    ).trim();
    const phone = normalizeWhatsappPhone(phoneRaw);
    if (!phone) return res.status(400).json({ error: 'Valid WhatsApp phone number is required' });

    const defaultMessage = [
      `Dear ${String(job.customerName || 'Customer').trim() || 'Customer'},`,
      '',
      `Please find attached your service job card for ${String(job.jobCardNumber || job.jobNumber || job._id || 'Job').trim()}.`,
      '',
      'Regards,',
      String(settings.companyName || settings.gstCompanyName || 'SKUAS Pest Control').trim() || 'SKUAS Pest Control'
    ].join('\n');
    const message = String(req.body?.message || defaultMessage).trim();
    const waConfig = resolveWhatsappConfig(settings);
    const useProviderApi = ['custom', 'deropo'].includes(waConfig.providerType) && Boolean(waConfig.baseUrl);

    if (useProviderApi) {
      if (waConfig.providerType === 'deropo') {
        if (!waConfig.baseUrl || !waConfig.accessToken) {
          return res.status(400).json({
            error: 'WhatsApp API settings are incomplete. Configure API Base URL and Access Token in WhatsApp Settings.'
          });
        }
      } else if (!waConfig.baseUrl || !waConfig.instanceId || !waConfig.accessToken) {
        return res.status(400).json({
          error: 'WhatsApp API settings are incomplete. Configure API Base URL, Instance ID, and Access Token in WhatsApp Settings.'
        });
      }

      const attachmentFileName = `whatsapp-job-${Date.now()}-${sanitizeFileName(fileName)}`;
      const attachmentPath = path.join(uploadsDir, attachmentFileName);
      fs.writeFileSync(attachmentPath, pdfBuffer);

      const sent = await sendWhatsAppMessage({
        settings,
        to: phone,
        message,
        attachmentUrl: `${resolveServerOrigin(req)}/uploads/${attachmentFileName}`,
        attachmentName: fileName
      });

      return res.json({
        message: 'Service job card sent on WhatsApp successfully',
        phone,
        provider: sent.provider,
        attachmentUrl: `${resolveServerOrigin(req)}/uploads/${attachmentFileName}`,
        whatsappResponse: sent.response
      });
    }

    if (!waConfig.phoneNumberId || !waConfig.accessToken) {
      return res.status(400).json({
        error: 'WhatsApp API settings are incomplete. Configure Phone Number ID and Access Token in WhatsApp Settings.'
      });
    }

    const graphBase = `https://graph.facebook.com/${waConfig.apiVersion}`;
    const mediaForm = new FormData();
    mediaForm.append('messaging_product', 'whatsapp');
    mediaForm.append('type', 'application/pdf');
    mediaForm.append('file', new Blob([pdfBuffer], { type: 'application/pdf' }), fileName);

    const uploadResponse = await fetch(`${graphBase}/${waConfig.phoneNumberId}/media`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${waConfig.accessToken}`
      },
      body: mediaForm
    });

    if (!uploadResponse.ok) {
      const errorText = await uploadResponse.text();
      console.error('WhatsApp media upload failed:', errorText);
      return res.status(502).json({ error: 'Could not upload job card PDF to WhatsApp API' });
    }

    const uploadJson = await uploadResponse.json();
    const mediaId = uploadJson?.id;
    if (!mediaId) return res.status(502).json({ error: 'WhatsApp media upload did not return media id' });

    const sendDocResponse = await fetch(`${graphBase}/${waConfig.phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${waConfig.accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: phone,
        type: 'document',
        document: {
          id: mediaId,
          filename: fileName,
          caption: message.slice(0, 1024)
        }
      })
    });

    if (!sendDocResponse.ok) {
      const errorText = await sendDocResponse.text();
      console.error('WhatsApp document send failed:', errorText);
      return res.status(502).json({ error: 'Could not send job card document to WhatsApp' });
    }

    const sendDocJson = await sendDocResponse.json();
    res.json({
      message: 'Service job card sent on WhatsApp successfully',
      phone,
      whatsappResponse: sendDocJson
    });
  } catch (error) {
    console.error('Failed to send service job card WhatsApp message:', error.message);
    res.status(500).json({ error: 'Could not send service job card on WhatsApp' });
  }
});

const handleContractJobCardSummaryPdf = async (req, res) => {
  try {
    const contractRef = normalizePdfReference(req.params.id || req.params.invoiceId || req.params.contractRef || '');
    const invoices = await loadInvoicesForContext();
    const jobs = canUseMysql() ? await loadJobsFromMysql() : readJsonFile(jobsFile, []);
    const invoice = findInvoiceByPdfReference(invoices, contractRef);
    if (!invoice) return res.status(404).json({ error: 'Contract not found', contractRef: req.params.id });

    const contractReference = normalizePdfReference(
      invoice._id
      || invoice.invoiceId
      || invoice.invoiceNumber
      || invoice.invoice_no
      || invoice.contractId
      || invoice.contractNumber
    );
    const customers = await loadCustomersForContext();
    const customer = (Array.isArray(customers) ? customers : []).find((entry) => (
      (invoice.customerId && String(entry?._id || '') === String(invoice.customerId || ''))
      || String(entry?.displayName || entry?.name || '').trim().toLowerCase() === String(invoice.customerName || '').trim().toLowerCase()
    )) || null;
    const relatedJobs = (Array.isArray(jobs) ? jobs : []).filter((entry) => (
      matchesPdfReference(entry?.contractId, contractReference)
      || matchesPdfReference(entry?.invoiceId, contractReference)
      || matchesPdfReference(entry?.contractNumber, contractReference)
      || matchesPdfReference(entry?.invoiceNumber, contractReference)
      || matchesPdfReference(entry?.contractNo, contractReference)
    ));
    const settings = normalizeJobPdfSettings(await loadCurrentSettingsForNumbering(), req);
    const pdfBuffer = await buildContractJobCardSummaryPdfBuffer({ invoice, jobs: relatedJobs, settings });
    const fileName = `${String(invoice.invoiceNumber || invoice._id || 'contract').replace(/[^\w.-]+/g, '_')}_job_card_summary.pdf`;

    setPdfNoCacheHeaders(res);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename=\"${fileName}\"`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('Contract job card summary PDF failed:', error);
    res.status(500).json({
      error: 'Could not generate contract job card summary PDF',
      details: error?.message || 'Unknown error'
    });
  }
};

app.get('/api/contracts/:id/job-card-summary-pdf', handleContractJobCardSummaryPdf);
app.get('/api/contracts/:invoiceId/job-card-pdf', handleContractJobCardSummaryPdf);

app.post(['/api/contracts/:id/send-whatsapp', '/api/contracts/:invoiceId/send-whatsapp'], async (req, res) => {
  try {
    const contractRef = normalizePdfReference(req.params.id || req.params.invoiceId || req.params.contractRef || '');
    const invoices = await loadInvoicesForContext();
    const jobs = canUseMysql() ? await loadJobsFromMysql() : readJsonFile(jobsFile, []);
    const customers = await loadCustomersForContext();
    const invoice = findInvoiceByPdfReference(invoices, contractRef);
    if (!invoice) return res.status(404).json({ error: 'Contract not found' });
    const customer = (Array.isArray(customers) ? customers : []).find((entry) => (
      (invoice.customerId && String(entry?._id || '') === String(invoice.customerId || ''))
      || String(entry?.displayName || entry?.name || '').trim().toLowerCase() === String(invoice.customerName || '').trim().toLowerCase()
    )) || null;

    const contractReference = normalizePdfReference(
      invoice._id
      || invoice.invoiceId
      || invoice.invoiceNumber
      || invoice.invoice_no
      || invoice.contractId
      || invoice.contractNumber
    );
    const relatedJobs = (Array.isArray(jobs) ? jobs : []).filter((entry) => (
      matchesPdfReference(entry?.contractId, contractReference)
      || matchesPdfReference(entry?.invoiceId, contractReference)
      || matchesPdfReference(entry?.contractNumber, contractReference)
      || matchesPdfReference(entry?.invoiceNumber, contractReference)
      || matchesPdfReference(entry?.contractNo, contractReference)
    ));

    const settings = normalizeJobPdfSettings(await loadCurrentSettingsForNumbering(), req);
    const pdfBuffer = await buildContractJobCardSummaryPdfBuffer({ invoice, jobs: relatedJobs, settings });
    const phoneRaw = String(
      req.body?.phoneNumber
      || req.body?.recipientPhone
      || invoice.whatsappNumber
      || invoice.mobileNumber
      || invoice.mobile
      || invoice.phoneNumber
      || invoice.phone
      || customer?.whatsappNumber
      || customer?.mobileNumber
      || customer?.workPhone
      || ''
    ).trim();
    const phone = normalizeWhatsappPhone(phoneRaw);
    if (!phone) return res.status(400).json({ error: 'Valid WhatsApp phone number is required' });

    const invoiceNumber = String(invoice.invoiceNumber || invoice._id || contractReference || 'Contract').trim() || 'Contract';
    const message = String(
      req.body?.message
      || `Dear ${String(invoice.customerName || 'Customer').trim() || 'Customer'},\n\nPlease find attached contract service history / job card summary for ${invoiceNumber}.\n\nRegards,\n${String(settings.companyName || settings.gstCompanyName || 'SKUAS Pest Control').trim() || 'SKUAS Pest Control'}`
    ).trim();
    const waConfig = resolveWhatsappConfig(settings);
    const useProviderApi = ['custom', 'deropo'].includes(String(waConfig.providerType || '').trim().toLowerCase()) && Boolean(waConfig.baseUrl);

    if (useProviderApi) {
      if (waConfig.providerType === 'deropo') {
        if (!waConfig.baseUrl || !waConfig.accessToken) {
          return res.status(400).json({
            error: 'WhatsApp API settings are incomplete. Configure API Base URL and Access Token in WhatsApp Settings.'
          });
        }
      } else if (!waConfig.baseUrl || !waConfig.instanceId || !waConfig.accessToken) {
        return res.status(400).json({
          error: 'WhatsApp API settings are incomplete. Configure API Base URL, Instance ID, and Access Token in WhatsApp Settings.'
        });
      }

      fs.mkdirSync(uploadsDir, { recursive: true });
      const fileNameBase = String(invoice.invoiceNumber || invoice._id || `CONTRACT_${Date.now()}`).replace(/[^\w.-]+/g, '_');
      const attachmentFileName = `whatsapp-contract-${Date.now()}-${fileNameBase}.pdf`;
      const attachmentPath = path.join(uploadsDir, attachmentFileName);
      fs.writeFileSync(attachmentPath, pdfBuffer);

      const sent = await sendWhatsAppMessage({
        settings,
        to: phone,
        message,
        attachmentUrl: `${resolveServerOrigin(req)}/uploads/${attachmentFileName}`,
        attachmentName: `${fileNameBase}_job_card_summary.pdf`
      });

      return res.json({
        message: 'Contract job card summary sent on WhatsApp successfully',
        phone,
        provider: sent.provider,
        attachmentUrl: `${resolveServerOrigin(req)}/uploads/${attachmentFileName}`,
        whatsappResponse: sent.response
      });
    }

    if (!waConfig.phoneNumberId || !waConfig.accessToken) {
      return res.status(400).json({
        error: 'WhatsApp API settings are incomplete. Configure Phone Number ID and Access Token in WhatsApp Settings.'
      });
    }

    const graphBase = `https://graph.facebook.com/${waConfig.apiVersion}`;
    const mediaForm = new FormData();
    mediaForm.append('messaging_product', 'whatsapp');
    mediaForm.append('type', 'application/pdf');
    mediaForm.append('file', new Blob([pdfBuffer], { type: 'application/pdf' }), `${invoiceNumber}_job_card_summary.pdf`);

    const uploadResponse = await fetch(`${graphBase}/${waConfig.phoneNumberId}/media`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${waConfig.accessToken}`
      },
      body: mediaForm
    });

    const uploadRaw = await uploadResponse.text();
    let uploadJson;
    try {
      uploadJson = JSON.parse(uploadRaw);
    } catch {
      uploadJson = { raw: uploadRaw };
    }

    if (!uploadResponse.ok) {
      return res.status(400).json({
        error: uploadJson?.error?.message || uploadJson?.message || 'Failed to upload contract PDF to WhatsApp',
        response: uploadJson
      });
    }

    const mediaId = uploadJson.id || uploadJson.media_id || uploadJson.mediaId;
    const sendDocResponse = await fetch(`${graphBase}/${waConfig.phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${waConfig.accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: phone,
        type: 'document',
        document: {
          id: mediaId,
          filename: `${invoiceNumber}_job_card_summary.pdf`
        }
      })
    });

    const sendDocRaw = await sendDocResponse.text();
    let sendDocJson;
    try {
      sendDocJson = JSON.parse(sendDocRaw);
    } catch {
      sendDocJson = { raw: sendDocRaw };
    }

    if (!sendDocResponse.ok) {
      return res.status(400).json({
        error: sendDocJson?.error?.message || sendDocJson?.message || 'Failed to send contract PDF via WhatsApp',
        response: sendDocJson
      });
    }

    res.json({
      message: 'Contract job card summary sent on WhatsApp successfully',
      phone,
      whatsappResponse: sendDocJson
    });
  } catch (error) {
    console.error('Failed to send contract job card summary WhatsApp message:', error.message);
    const statusCode = Number(error.statusCode) >= 400 && Number(error.statusCode) < 600
      ? Number(error.statusCode)
      : 502;
    res.status(statusCode).json({
      error: error.message || 'Could not send contract job card summary on WhatsApp',
      response: error.response || null
    });
  }
});

const normalizeComplaintRecord = (input = {}, fallback = {}) => {
  const source = (input && typeof input === 'object') ? input : {};
  const base = (fallback && typeof fallback === 'object') ? fallback : {};
  const nowIso = new Date().toISOString();
  return {
    _id: String(source._id || base._id || `CMP-${Date.now()}`).trim(),
    ticketNumber: String(source.ticketNumber || base.ticketNumber || '').trim(),
    customerId: String(source.customerId || base.customerId || '').trim(),
    customerName: String(source.customerName || base.customerName || '').trim(),
    mobileNumber: normalizeOptionalIndianMobileNumber(source.mobileNumber || source.phone || base.mobileNumber || ''),
    property: String(source.property || base.property || '').trim(),
    contractId: String(source.contractId || base.contractId || '').trim(),
    contractNumber: String(source.contractNumber || base.contractNumber || '').trim(),
    type: String(source.type || base.type || 'Service Issue').trim(),
    priority: String(source.priority || base.priority || 'Normal').trim(),
    status: String(source.status || base.status || 'Open').trim(),
    subject: String(source.subject || base.subject || '').trim(),
    description: String(source.description || base.description || '').trim(),
    reportedBy: String(source.reportedBy || base.reportedBy || '').trim(),
    reportedVia: String(source.reportedVia || base.reportedVia || '').trim(),
    dueDate: String(source.dueDate || base.dueDate || '').trim(),
    technicians: Array.isArray(source.technicians)
      ? source.technicians.map((entry) => String(entry || '').trim()).filter(Boolean)
      : (Array.isArray(base.technicians) ? base.technicians : []),
    technicianNames: Array.isArray(source.technicianNames)
      ? source.technicianNames.map((entry) => String(entry || '').trim()).filter(Boolean)
      : (Array.isArray(base.technicianNames) ? base.technicianNames : []),
    createdAt: String(base.createdAt || source.createdAt || nowIso).trim(),
    updatedAt: nowIso
  };
};

const ensureComplaintsTable = async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  await conn.query(`
    CREATE TABLE IF NOT EXISTS complaints (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      external_id VARCHAR(120) NOT NULL,
      ticket_number VARCHAR(120) NULL,
      customer_external_id VARCHAR(120) NULL,
      customer_name VARCHAR(255) NULL,
      mobile_number VARCHAR(50) NULL,
      property_name TEXT NULL,
      contract_id VARCHAR(120) NULL,
      contract_number VARCHAR(120) NULL,
      complaint_type VARCHAR(120) NULL,
      priority VARCHAR(80) NULL,
      status VARCHAR(80) NULL,
      subject VARCHAR(255) NULL,
      description TEXT NULL,
      reported_by VARCHAR(255) NULL,
      reported_via VARCHAR(120) NULL,
      due_date DATE NULL,
      technicians_json JSON NULL,
      technician_names_json JSON NULL,
      payload JSON NULL,
      source_created_at DATETIME NULL,
      source_updated_at DATETIME NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_complaints_external_id (external_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await ensureColumnsIfMissing(conn, 'complaints', [
    { name: 'ticket_number', definition: 'VARCHAR(120) NULL' },
    { name: 'customer_external_id', definition: 'VARCHAR(120) NULL' },
    { name: 'customer_name', definition: 'VARCHAR(255) NULL' },
    { name: 'mobile_number', definition: 'VARCHAR(50) NULL' },
    { name: 'property_name', definition: 'TEXT NULL' },
    { name: 'contract_id', definition: 'VARCHAR(120) NULL' },
    { name: 'contract_number', definition: 'VARCHAR(120) NULL' },
    { name: 'complaint_type', definition: 'VARCHAR(120) NULL' },
    { name: 'priority', definition: 'VARCHAR(80) NULL' },
    { name: 'status', definition: 'VARCHAR(80) NULL' },
    { name: 'subject', definition: 'VARCHAR(255) NULL' },
    { name: 'description', definition: 'TEXT NULL' },
    { name: 'reported_by', definition: 'VARCHAR(255) NULL' },
    { name: 'reported_via', definition: 'VARCHAR(120) NULL' },
    { name: 'due_date', definition: 'DATE NULL' },
    { name: 'technicians_json', definition: 'JSON NULL' },
    { name: 'technician_names_json', definition: 'JSON NULL' },
    { name: 'payload', definition: 'JSON NULL' },
    { name: 'source_created_at', definition: 'DATETIME NULL' },
    { name: 'source_updated_at', definition: 'DATETIME NULL' }
  ]);
};

const complaintFromMysqlRow = (row = {}) => {
  const payload = parseMysqlPayloadObject(row.payload) || {};
  return normalizeComplaintRecord({
    ...payload,
    _id: String(row.external_id || payload._id || '').trim(),
    ticketNumber: String(row.ticket_number || payload.ticketNumber || '').trim(),
    customerId: String(row.customer_external_id || payload.customerId || '').trim(),
    customerName: String(row.customer_name || payload.customerName || '').trim(),
    mobileNumber: String(row.mobile_number || payload.mobileNumber || '').trim(),
    property: String(row.property_name || payload.property || '').trim(),
    contractId: String(row.contract_id || payload.contractId || '').trim(),
    contractNumber: String(row.contract_number || payload.contractNumber || '').trim(),
    type: String(row.complaint_type || payload.type || '').trim(),
    priority: String(row.priority || payload.priority || '').trim(),
    status: String(row.status || payload.status || '').trim(),
    subject: String(row.subject || payload.subject || '').trim(),
    description: String(row.description || payload.description || '').trim(),
    reportedBy: String(row.reported_by || payload.reportedBy || '').trim(),
    reportedVia: String(row.reported_via || payload.reportedVia || '').trim(),
    dueDate: String(row.due_date || payload.dueDate || '').trim(),
    technicians: safeJsonArray(row.technicians_json ?? payload.technicians ?? []).map((entry) => String(entry || '').trim()).filter(Boolean),
    technicianNames: safeJsonArray(row.technician_names_json ?? payload.technicianNames ?? []).map((entry) => String(entry || '').trim()).filter(Boolean),
    createdAt: String(row.source_created_at || payload.createdAt || '').trim(),
    updatedAt: String(row.source_updated_at || payload.updatedAt || '').trim()
  });
};

const syncComplaintToMysql = async (complaint) => {
  const normalized = normalizeComplaintRecord(complaint);
  await withMysqlConnection(async (conn) => {
    await ensureComplaintsTable(conn);
    await conn.query(
      `INSERT INTO complaints (
        external_id, ticket_number, customer_external_id, customer_name, mobile_number, property_name,
        contract_id, contract_number, complaint_type, priority, status, subject, description,
        reported_by, reported_via, due_date, technicians_json, technician_names_json, payload,
        source_created_at, source_updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        ticket_number=VALUES(ticket_number),
        customer_external_id=VALUES(customer_external_id),
        customer_name=VALUES(customer_name),
        mobile_number=VALUES(mobile_number),
        property_name=VALUES(property_name),
        contract_id=VALUES(contract_id),
        contract_number=VALUES(contract_number),
        complaint_type=VALUES(complaint_type),
        priority=VALUES(priority),
        status=VALUES(status),
        subject=VALUES(subject),
        description=VALUES(description),
        reported_by=VALUES(reported_by),
        reported_via=VALUES(reported_via),
        due_date=VALUES(due_date),
        technicians_json=VALUES(technicians_json),
        technician_names_json=VALUES(technician_names_json),
        payload=VALUES(payload),
        source_created_at=VALUES(source_created_at),
        source_updated_at=VALUES(source_updated_at)`,
      [
        normalized._id,
        normalized.ticketNumber || null,
        normalized.customerId || null,
        normalized.customerName || null,
        normalized.mobileNumber || null,
        normalized.property || null,
        normalized.contractId || null,
        normalized.contractNumber || null,
        normalized.type || null,
        normalized.priority || null,
        normalized.status || null,
        normalized.subject || null,
        normalized.description || null,
        normalized.reportedBy || null,
        normalized.reportedVia || null,
        renewalSqlDate(normalized.dueDate),
        JSON.stringify(normalized.technicians || []),
        JSON.stringify(normalized.technicianNames || []),
        JSON.stringify(normalized),
        renewalSqlDateTime(normalized.createdAt || new Date()),
        renewalSqlDateTime(normalized.updatedAt || new Date())
      ]
    );
  });
  return normalized;
};

const loadComplaintsForContext = async () => {
  if (!canUseMysql()) return readJsonFile(complaintsFile, []);
  return withMysqlConnection(async (conn) => {
    await ensureComplaintsTable(conn);
    const [rows] = await conn.query('SELECT * FROM complaints ORDER BY created_at DESC, id DESC');
    return (Array.isArray(rows) ? rows : []).map(complaintFromMysqlRow);
  });
};

const syncComplaintJsonShadow = (complaint) => {
  const normalized = normalizeComplaintRecord(complaint);
  const rows = readJsonFile(complaintsFile, []);
  const index = rows.findIndex((entry) => String(entry?._id || '').trim() === normalized._id);
  if (index >= 0) rows[index] = normalized;
  else rows.unshift(normalized);
  fs.writeFileSync(complaintsFile, JSON.stringify(rows, null, 2));
};

app.get('/api/complaints', async (req, res) => {
  try {
    const rows = await loadComplaintsForContext();
    return res.json(rows);
  } catch (error) {
    console.error('Complaints load failed:', error.message);
    return res.status(500).json({ error: 'Unable to load complaints right now.' });
  }
});

app.post('/api/complaints', async (req, res) => {
  try {
    const existingRows = await loadComplaintsForContext();
    const next = normalizeComplaintRecord({
      ...req.body,
      _id: req.body?._id || `CMP-${Date.now()}`,
      ticketNumber: String(req.body?.ticketNumber || `CMP-${existingRows.length + 1}`).trim()
    });
    if (canUseMysql()) {
      await syncComplaintToMysql(next);
    }
    syncComplaintJsonShadow(next);
    return res.status(201).json(next);
  } catch (error) {
    console.error('Complaint create failed:', error.message);
    return res.status(500).json({ error: error.message || 'Unable to save complaint right now.' });
  }
});

app.put('/api/complaints/:id', async (req, res) => {
  try {
    const complaintId = String(req.params.id || '').trim();
    const rows = await loadComplaintsForContext();
    const existing = rows.find((entry) => String(entry?._id || '').trim() === complaintId);
    if (!existing) {
      return res.status(404).json({ error: 'Complaint not found' });
    }
    const updated = normalizeComplaintRecord({ ...existing, ...req.body, _id: existing._id }, existing);
    if (canUseMysql()) {
      await syncComplaintToMysql(updated);
    }
    syncComplaintJsonShadow(updated);
    return res.json(updated);
  } catch (error) {
    console.error('Complaint update failed:', error.message);
    return res.status(500).json({ error: error.message || 'Unable to update complaint right now.' });
  }
});

const parseMysqlJsonPayload = (rawPayload) => {
  if (!rawPayload) return null;
  if (typeof rawPayload === 'string') {
    try { return JSON.parse(rawPayload); } catch { return null; }
  }
  if (typeof rawPayload === 'object') return rawPayload;
  return null;
};

const normalizeItemRecord = (input = {}, fallbackExternalId = '') => {
  const source = (input && typeof input === 'object') ? input : {};
  const externalId = String(source._id || source.external_id || fallbackExternalId || `ITEM-${Date.now()}`).trim();
  const itemType = String(source.itemType || source.item_type || 'service').trim() || 'service';
  const isServiceItem = itemType.toLowerCase() === 'service';
  const nowIso = new Date().toISOString();
  const normalizedFrequency = String(source.frequency || source.description || '').trim();
  return {
    _id: externalId,
    name: String(source.name || '').trim(),
    itemType,
    aboutPest: isServiceItem ? String(source.aboutPest || source.about_pest || '').trim() : '',
    treatmentMethod: isServiceItem ? String(source.treatmentMethod || source.treatment_method || '').trim() : '',
    pestsCovered: isServiceItem ? String(source.pestsCovered || source.pests_covered || '').trim() : '',
    serviceDescription: isServiceItem ? String(source.serviceDescription || source.service_description || '').trim() : '',
    whatWeDo: isServiceItem ? String(source.whatWeDo || source.what_we_do || '').trim() : '',
    unit: String(source.unit || '').trim(),
    sac: String(source.sac || '').trim(),
    hsnSac: String(source.hsnSac || source.hsn_sac || '').trim(),
    taxPreference: String(source.taxPreference || source.tax_preference || 'Taxable').trim() || 'Taxable',
    sellable: source.sellable !== false,
    purchasable: source.purchasable !== false,
    salesAccount: String(source.salesAccount || source.sales_account || 'Sales').trim() || 'Sales',
    purchaseAccount: String(source.purchaseAccount || source.purchase_account || 'Cost of Goods Sold').trim() || 'Cost of Goods Sold',
    preferredVendor: String(source.preferredVendor || source.preferred_vendor || '').trim(),
    salesDescription: String(source.salesDescription || source.sales_description || '').trim(),
    purchaseInfoDescription: String(source.purchaseInfoDescription || source.purchase_info_description || '').trim(),
    intraTaxRate: String(source.intraTaxRate || source.intra_tax_rate || '18%').trim() || '18%',
    interTaxRate: String(source.interTaxRate || source.inter_tax_rate || '18%').trim() || '18%',
    purchaseDescription: String(source.purchaseDescription || source.purchase_description || '').trim(),
    purchaseRate: Number(source.purchaseRate || source.purchase_rate || 0),
    frequency: normalizedFrequency,
    description: normalizedFrequency,
    rate: Number(source.rate || 0),
    createdAt: source.createdAt || source.created_at || nowIso,
    updatedAt: nowIso
  };
};

const stripDeletedItemFields = (item = {}) => {
  const copy = { ...(item && typeof item === 'object' ? item : {}) };
  [
    'sellable',
    'purchasable',
    'salesAccount',
    'purchaseAccount',
    'preferredVendor',
    'salesDescription',
    'purchaseInfoDescription',
    'purchaseDescription',
    'purchaseRate',
    'sellingPrice',
    'costPrice'
  ].forEach((key) => {
    delete copy[key];
  });
  return copy;
};

const upsertItemRow = async (conn, item) => {
  const payload = stripDeletedItemFields(item);
  await conn.query(
    `INSERT INTO items (
      external_id, name, item_type, about_pest, treatment_method, pests_covered, service_description,
      what_we_do, unit, sac, hsn_sac, tax_preference, sellable, purchasable, sales_account, purchase_account,
      preferred_vendor, sales_description, purchase_description, purchase_rate, description, rate, payload
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      name=VALUES(name),
      item_type=VALUES(item_type),
      about_pest=VALUES(about_pest),
      treatment_method=VALUES(treatment_method),
      pests_covered=VALUES(pests_covered),
      service_description=VALUES(service_description),
      what_we_do=VALUES(what_we_do),
      unit=VALUES(unit),
      sac=VALUES(sac),
      hsn_sac=VALUES(hsn_sac),
      tax_preference=VALUES(tax_preference),
      sellable=VALUES(sellable),
      purchasable=VALUES(purchasable),
      sales_account=VALUES(sales_account),
      purchase_account=VALUES(purchase_account),
      preferred_vendor=VALUES(preferred_vendor),
      sales_description=VALUES(sales_description),
      purchase_description=VALUES(purchase_description),
      purchase_rate=VALUES(purchase_rate),
      description=VALUES(description),
      rate=VALUES(rate),
      payload=VALUES(payload)
    `,
    [
      item._id,
      item.name,
      item.itemType,
      item.aboutPest,
      item.treatmentMethod,
      item.pestsCovered,
      item.serviceDescription,
      item.whatWeDo,
      item.unit,
      item.sac,
      item.hsnSac,
      item.taxPreference,
      item.sellable ? 1 : 0,
      item.purchasable ? 1 : 0,
      item.salesAccount,
      item.purchaseAccount,
      item.preferredVendor,
      item.salesDescription,
      item.purchaseDescription,
      Number.isFinite(item.purchaseRate) ? item.purchaseRate : 0,
      item.description,
      Number.isFinite(item.rate) ? item.rate : 0,
      JSON.stringify(payload)
    ]
  );
};

app.get('/api/items', async (req, res) => {
  if (!canUseMysql()) {
    return res.status(500).json({ error: 'MySQL is not configured for items module' });
  }
  try {
    const mysqlRows = await withMysqlConnection(async (conn) => {
      const [rows] = await conn.query('SELECT payload FROM items ORDER BY id DESC');
      return Array.isArray(rows) ? rows : [];
    });
    const parsed = (Array.isArray(mysqlRows) ? mysqlRows : [])
      .map((row) => stripDeletedItemFields(normalizeItemRecord(parseMysqlJsonPayload(row?.payload) || {})))
      .filter((item) => String(item._id || '').trim());
    return res.json(parsed);
  } catch (error) {
    console.error('Failed to fetch items from MySQL:', error.message);
    return res.status(500).json({ error: 'Failed to fetch items' });
  }
});

app.post('/api/items', async (req, res) => {
  if (!canUseMysql()) {
    return res.status(500).json({ error: 'MySQL is not configured for items module' });
  }
  try {
    const newItem = normalizeItemRecord(req.body || {});
    await withMysqlConnection(async (conn) => {
      await upsertItemRow(conn, newItem);
    });
    return res.json(stripDeletedItemFields(newItem));
  } catch (error) {
    console.error('Failed to create item in MySQL:', error.message);
    return res.status(500).json({ error: 'Failed to create item' });
  }
});

app.put('/api/items/:id', async (req, res) => {
  if (!canUseMysql()) {
    return res.status(500).json({ error: 'MySQL is not configured for items module' });
  }
  try {
    const itemId = String(req.params.id || '').trim();
    const mysqlMatch = await withMysqlConnection(async (conn) => {
      const isNumeric = /^\d+$/.test(itemId);
      const query = isNumeric
        ? 'SELECT payload, external_id FROM items WHERE id = ? OR external_id = ? LIMIT 1'
        : 'SELECT payload, external_id FROM items WHERE external_id = ? LIMIT 1';
      const params = isNumeric ? [Number(itemId), itemId] : [itemId];
      const [rows] = await conn.query(query, params);
      return Array.isArray(rows) && rows[0] ? rows[0] : null;
    });

    if (!mysqlMatch) {
      return res.status(404).json({ error: 'Item not found' });
    }

    const existing = normalizeItemRecord(parseMysqlJsonPayload(mysqlMatch.payload) || {}, mysqlMatch.external_id || itemId);
    const merged = normalizeItemRecord({
      ...existing,
      ...(req.body && typeof req.body === 'object' ? req.body : {}),
      _id: existing._id
    }, existing._id);

    await withMysqlConnection(async (conn) => {
      await upsertItemRow(conn, merged);
    });

    return res.json(stripDeletedItemFields(merged));
  } catch (error) {
    console.error('Failed to update item in MySQL:', error.message);
    return res.status(500).json({ error: 'Failed to update item' });
  }
});

app.delete('/api/items/:id', async (req, res) => {
  if (!canUseMysql()) {
    return res.status(500).json({ error: 'MySQL is not configured for items module' });
  }
  try {
    const itemId = String(req.params.id || '').trim();
    const deletedRows = await withMysqlConnection(async (conn) => {
      const isNumeric = /^\d+$/.test(itemId);
      const query = isNumeric
        ? 'DELETE FROM items WHERE id = ? OR external_id = ?'
        : 'DELETE FROM items WHERE external_id = ?';
      const params = isNumeric ? [Number(itemId), itemId] : [itemId];
      const [result] = await conn.query(query, params);
      return Number(result?.affectedRows || 0);
    });

    if (!deletedRows) {
      return res.status(404).json({ error: 'Item not found' });
    }
    return res.json({ message: 'Item deleted' });
  } catch (error) {
    console.error('Failed to delete item in MySQL:', error.message);
    return res.status(500).json({ error: 'Failed to delete item' });
  }
});

app.get('/api/customers', async (req, res) => {
  const allowFallback = isCustomersJsonFallbackEnabled();
  if (!canUseMysql()) {
    if (allowFallback) {
      console.warn('[Customers API] source=fallback-json reason=mysql_not_configured');
      return res.json(readJsonFile(customersFile, []));
    }
    console.error('[Customers API] source=none reason=mysql_not_configured fallback_disabled');
    return res.status(503).json({ error: 'Customer data source unavailable: MySQL is not configured.' });
  }

  try {
    const mysqlRows = await withMysqlConnection(async (conn) => {
      await ensureCustomerPlaceColumns(conn);
      const [rows] = await conn.query('SELECT id, external_id, billing_address, shipping_address, area_name, city, billing_state, shipping_state, state, pincode, payload FROM customers ORDER BY id DESC');
      return Array.isArray(rows) ? rows : [];
    });
    if (Array.isArray(mysqlRows) && mysqlRows.length > 0) {
      const parsed = mysqlRows
        .map((row) => hydrateCustomerMysqlRow(row))
        .filter((row) => row && String(row._id || '').trim() && row.active !== false && !row.isMerged);
      console.info(`[Customers API] source=mysql rows=${parsed.length}`);
      return res.json(parsed);
    }
  } catch (error) {
    console.error('[Customers API] mysql_read_failed:', error.message);
    if (allowFallback) {
      console.warn('[Customers API] source=fallback-json reason=mysql_read_failed');
      return res.json(readJsonFile(customersFile, []));
    }
    return res.status(500).json({ error: error.message || 'Failed to fetch customers from MySQL' });
  }
  console.info('[Customers API] source=mysql rows=0');
  return res.json([]);
});

app.post('/api/customers', async (req, res) => {
  try {
    const body = normalizePhoneFields(req.body, [
      'mobileNumber', 'workPhone', 'whatsappNumber', 'altNumber', 'billingPhone', 'shippingPhone', 'billingGooglePhone', 'googlePhone', 'google_phone'
    ]);
    const allowFallback = isCustomersJsonFallbackEnabled();
    const positionValue = body.position === 'Edit type'
      ? (body.positionCustom || '').trim() || 'Edit type'
      : (body.position || '');
    const emailValue = body.emailId || body.email || '';
    const mobileValue = body.mobileNumber || body.workPhone || '';
    const whatsappValue = body.whatsappNumber || mobileValue;
    const altNumberValue = body.altNumber || '';
    const duplicateOverrideReason = String(body.duplicateOverrideReason || '').trim();
    const billingPhoneValue = body.billingPhone || '';
    const shippingPhoneValue = body.shippingPhone || '';
    const googlePhoneValue = body.googlePhone || body.google_phone || body.billingGooglePhone || '';
    const billingStateValue = body.billingState || body.state || body.placeOfSupply || '';
    const hasGstValue = !!body.hasGst || !!body.gstRegistered;
    const displayNameValue =
      (body.displayName || '').trim() ||
      body.contactPersonName ||
      body.companyName ||
      body.name ||
      '';
    const nowIso = new Date().toISOString();
    const newCustomer = {
      _id: `CUST-${Date.now()}`,
      name: displayNameValue,
      displayName: displayNameValue,
      segment: body.segment || 'Residential',
      companyName: body.companyName || body.name || '',
      contactPersonName: body.contactPersonName || body.name || '',
      position: positionValue,
      positionCustom: body.positionCustom || '',
      mobileNumber: mobileValue,
      whatsappSameAsMobile: !!body.whatsappSameAsMobile,
      whatsappNumber: whatsappValue,
      altNumber: altNumberValue,
      emailId: emailValue,
      email: emailValue,
      hasGst: hasGstValue,
      gstRegistered: hasGstValue,
      gstNumber: hasGstValue ? (body.gstNumber || '') : '',
      billingAttention: body.billingAttention || '',
      billingSearchAddress: body.billingSearchAddress || '',
      billingStreet1: body.billingStreet1 || '',
      billingStreet2: body.billingStreet2 || '',
      billingAddress: body.billingAddress || '',
      billingArea: body.billingArea || body.area || '',
      billingCity: body.billingCity || body.city || '',
      billingState: billingStateValue,
      billingPincode: body.billingPincode || body.pincode || '',
      billingLatitude: body.billingLatitude || body.latitude || '',
      billingLongitude: body.billingLongitude || body.longitude || '',
      billingGooglePlaceId: body.billingGooglePlaceId || body.googlePlaceId || body.google_place_id || '',
      billingGooglePlaceName: body.billingGooglePlaceName || body.googlePlaceName || body.google_place_name || '',
      billingGooglePhone: body.billingGooglePhone || googlePhoneValue,
      billingGoogleWebsite: body.billingGoogleWebsite || body.googleWebsite || body.google_website || '',
      billingPhoneCode: body.billingPhoneCode || '+91',
      billingPhone: billingPhoneValue,
      shippingSameAsBilling: !!body.shippingSameAsBilling,
      shippingAttention: body.shippingAttention || '',
      shippingSearchAddress: body.shippingSearchAddress || '',
      shippingStreet1: body.shippingStreet1 || '',
      shippingStreet2: body.shippingStreet2 || '',
      shippingAddress: body.shippingAddress || '',
      shippingArea: body.shippingArea || '',
      shippingCity: body.shippingCity || '',
      shippingState: body.shippingState || '',
      shippingPincode: body.shippingPincode || '',
      shippingLatitude: body.shippingLatitude || '',
      shippingLongitude: body.shippingLongitude || '',
      shippingGooglePlaceId: body.shippingGooglePlaceId || '',
      shippingGooglePlaceName: body.shippingGooglePlaceName || '',
      shippingPhoneCode: body.shippingPhoneCode || '+91',
      shippingPhone: shippingPhoneValue,
      area: body.area || '',
      city: body.billingCity || body.city || billingStateValue || '',
      state: billingStateValue,
      pincode: body.pincode || '',
      areaSqft: Number(body.areaSqft || 0),
      workPhone: mobileValue,
      placeOfSupply: billingStateValue,
      receivables: Number(body.receivables || 0),
      unusedCredits: Number(body.unusedCredits || 0),
      googlePlaceId: body.googlePlaceId || body.google_place_id || body.billingGooglePlaceId || '',
      googlePlaceName: body.googlePlaceName || body.google_place_name || body.billingGooglePlaceName || '',
      googlePhone: googlePhoneValue,
      googleWebsite: body.googleWebsite || body.google_website || body.billingGoogleWebsite || '',
      latitude: body.latitude || body.billingLatitude || '',
      longitude: body.longitude || body.billingLongitude || '',
      duplicateOverrideReason,
      createdAt: nowIso
    };

    if (!canUseMysql()) {
      if (allowFallback) {
        const rows = readJsonFile(customersFile, []);
        const exactDuplicate = findExactCustomerDuplicate(newCustomer, rows);
        if (exactDuplicate && !duplicateOverrideReason) {
          return res.status(409).json({
            error: 'Exact duplicate customer already exists. Review the existing customer before saving this one.',
            duplicateCustomer: {
              _id: exactDuplicate._id || '',
              displayName: exactDuplicate.displayName || exactDuplicate.name || '',
              mobileNumber: exactDuplicate.mobileNumber || exactDuplicate.workPhone || '',
              email: exactDuplicate.emailId || exactDuplicate.email || '',
              billingAddress: exactDuplicate.billingAddress || '',
              shippingAddress: exactDuplicate.shippingAddress || ''
            }
          });
        }
        const nextRows = Array.isArray(rows) ? [...rows, newCustomer] : [newCustomer];
        fs.writeFileSync(customersFile, JSON.stringify(nextRows, null, 2));
        invalidateDashboardSummaryCache();
        console.warn('[Customers API] source=fallback-json action=create reason=mysql_not_configured');
        return res.json(newCustomer);
      }
      return res.status(503).json({ error: 'Customer create unavailable: MySQL is not configured.' });
    }

    const existingCustomers = await withMysqlConnection(async (conn) => {
      await ensureCustomerPlaceColumns(conn);
      const [rows] = await conn.query('SELECT id, external_id, billing_address, shipping_address, area_name, city, billing_state, shipping_state, state, pincode, payload FROM customers ORDER BY id DESC');
      return Array.isArray(rows) ? rows.map((row) => hydrateCustomerMysqlRow(row)).filter((row) => row && row._id && row.active !== false && !row.isMerged) : [];
    });
    const exactDuplicate = findExactCustomerDuplicate(newCustomer, existingCustomers, newCustomer._id);
    if (exactDuplicate && !duplicateOverrideReason) {
      return res.status(409).json({
        error: 'Exact duplicate customer already exists. Review the existing customer before saving this one.',
        duplicateCustomer: {
          _id: exactDuplicate._id || '',
          displayName: exactDuplicate.displayName || exactDuplicate.name || '',
          mobileNumber: exactDuplicate.mobileNumber || exactDuplicate.workPhone || '',
          email: exactDuplicate.emailId || exactDuplicate.email || '',
          billingAddress: exactDuplicate.billingAddress || '',
          shippingAddress: exactDuplicate.shippingAddress || ''
        }
      });
    }

    await withMysqlConnection(async (conn) => {
      await ensureCustomerPlaceColumns(conn);
      await conn.query(
        `INSERT INTO customers (
          external_id, display_name, customer_name, company_name, contact_person_name, mobile_number,
          whatsapp_number, email_id, billing_address, shipping_address, area_name, city, billing_state, shipping_state, state, pincode,
          google_place_id, google_place_name, google_phone, google_website, latitude, longitude,
          payload, source_created_at, source_updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          display_name=VALUES(display_name),
          customer_name=VALUES(customer_name),
          company_name=VALUES(company_name),
          contact_person_name=VALUES(contact_person_name),
          mobile_number=VALUES(mobile_number),
          whatsapp_number=VALUES(whatsapp_number),
          email_id=VALUES(email_id),
          billing_address=VALUES(billing_address),
          shipping_address=VALUES(shipping_address),
          area_name=VALUES(area_name),
          city=VALUES(city),
          billing_state=VALUES(billing_state),
          shipping_state=VALUES(shipping_state),
          state=VALUES(state),
          pincode=VALUES(pincode),
          google_place_id=VALUES(google_place_id),
          google_place_name=VALUES(google_place_name),
          google_phone=VALUES(google_phone),
          google_website=VALUES(google_website),
          latitude=VALUES(latitude),
          longitude=VALUES(longitude),
          payload=VALUES(payload),
          source_created_at=VALUES(source_created_at),
          source_updated_at=VALUES(source_updated_at)`,
        [
          newCustomer._id,
          newCustomer.displayName || null,
          newCustomer.name || null,
          newCustomer.companyName || null,
          newCustomer.contactPersonName || null,
          newCustomer.mobileNumber || null,
          newCustomer.whatsappNumber || null,
          newCustomer.emailId || null,
          newCustomer.billingAddress || null,
          newCustomer.shippingAddress || null,
          newCustomer.billingArea || newCustomer.area || null,
          newCustomer.city || null,
          newCustomer.billingState || newCustomer.state || null,
          newCustomer.shippingState || null,
          newCustomer.state || newCustomer.billingState || null,
          newCustomer.pincode || newCustomer.billingPincode || null,
          newCustomer.googlePlaceId || null,
          newCustomer.googlePlaceName || null,
          newCustomer.googlePhone || null,
          newCustomer.googleWebsite || null,
          newCustomer.latitude ? Number(newCustomer.latitude) : null,
          newCustomer.longitude ? Number(newCustomer.longitude) : null,
          JSON.stringify(newCustomer),
          toMysqlDateTime(newCustomer.createdAt),
          toMysqlDateTime(newCustomer.createdAt)
        ]
      );
      await ensureDefaultPremiseForCustomer(conn, newCustomer._id);
    });

    invalidateDashboardSummaryCache();
    return res.json(newCustomer);
  } catch (error) {
    console.error('Failed to create customer in MySQL:', error.message);
    return res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Failed to create customer' });
  }
});

app.get('/api/customers/:customerId/premises', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'Customer premises require MySQL.' });
  try {
    const premises = await withMysqlConnection(async (conn) => ensureDefaultPremiseForCustomer(conn, req.params.customerId, { persist: !guardedStartup }));
    return res.json(premises);
  } catch (error) {
    console.error('Failed to load customer premises:', error.message);
    return res.status(error.statusCode || 500).json({ error: error.message || 'Failed to load premises' });
  }
});

app.post('/api/customers/:customerId/premises', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'Customer premises require MySQL.' });
  try {
    const saved = await withMysqlConnection(async (conn) => {
      await ensureCustomerPremisesInfrastructure(conn);
      const customer = await fetchCustomerRecordForPremise(conn, req.params.customerId);
      if (!customer) throw new Error('Customer not found');
      const premise = normalizePremisePayload(req.body, customer.payload, `PREM-${customer.externalId}-${Date.now()}`);
      const [existingActive] = await conn.query('SELECT COUNT(*) AS count FROM customer_premises WHERE customer_id = ? AND is_active = 1', [customer.rowId]);
      if (!Number(existingActive?.[0]?.count || 0)) premise.isDefault = 1;
      await insertOrUpdatePremise(conn, customer.rowId, premise);
      const [rows] = await conn.query('SELECT * FROM customer_premises WHERE premise_id = ? LIMIT 1', [premise.premiseId]);
      return mapPremiseRow(rows?.[0] || {});
    });
    return res.status(201).json(saved);
  } catch (error) {
    console.error('Failed to create customer premise:', error.message);
    return res.status(/not found/i.test(error.message) ? 404 : 500).json({ error: error.message || 'Failed to create premise' });
  }
});

app.put('/api/customers/:customerId/premises/:premiseId', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'Customer premises require MySQL.' });
  try {
    const saved = await withMysqlConnection(async (conn) => {
      await ensureCustomerPremisesInfrastructure(conn);
      const customer = await fetchCustomerRecordForPremise(conn, req.params.customerId);
      if (!customer) throw new Error('Customer not found');
      const [existingRows] = await conn.query(
        'SELECT * FROM customer_premises WHERE customer_id = ? AND premise_id = ? LIMIT 1',
        [customer.rowId, req.params.premiseId]
      );
      if (!Array.isArray(existingRows) || existingRows.length === 0) throw new Error('Premise not found');
      const existing = mapPremiseRow(existingRows[0]);
      const premise = normalizePremisePayload({ ...existing, ...req.body, premiseId: existing.premiseId }, customer.payload, existing.premiseId);
      await insertOrUpdatePremise(conn, customer.rowId, premise);
      const [rows] = await conn.query('SELECT * FROM customer_premises WHERE premise_id = ? LIMIT 1', [existing.premiseId]);
      return mapPremiseRow(rows?.[0] || {});
    });
    return res.json(saved);
  } catch (error) {
    console.error('Failed to update customer premise:', error.message);
    return res.status(/not found/i.test(error.message) ? 404 : 500).json({ error: error.message || 'Failed to update premise' });
  }
});

app.delete('/api/customers/:customerId/premises/:premiseId', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'Customer premises require MySQL.' });
  try {
    const result = await withMysqlConnection(async (conn) => {
      await ensureCustomerPremisesInfrastructure(conn);
      const customer = await fetchCustomerRecordForPremise(conn, req.params.customerId);
      if (!customer) throw new Error('Customer not found');
      const [activeRows] = await conn.query(
        'SELECT premise_id, is_default FROM customer_premises WHERE customer_id = ? AND is_active = 1 ORDER BY is_default DESC, id ASC',
        [customer.rowId]
      );
      if ((activeRows || []).length <= 1) {
        throw new Error('At least one active premise is required.');
      }
      const target = (activeRows || []).find((row) => String(row.premise_id) === String(req.params.premiseId));
      if (!target) throw new Error('Premise not found');
      await conn.query('UPDATE customer_premises SET is_active = 0, is_default = 0 WHERE customer_id = ? AND premise_id = ?', [customer.rowId, req.params.premiseId]);
      if (Number(target.is_default || 0)) {
        const replacement = (activeRows || []).find((row) => String(row.premise_id) !== String(req.params.premiseId));
        if (replacement?.premise_id) {
          await conn.query('UPDATE customer_premises SET is_default = 1 WHERE customer_id = ? AND premise_id = ?', [customer.rowId, replacement.premise_id]);
        }
      }
      return { message: 'Premise deleted' };
    });
    return res.json(result);
  } catch (error) {
    console.error('Failed to delete customer premise:', error.message);
    return res.status(/not found/i.test(error.message) ? 404 : 400).json({ error: error.message || 'Failed to delete premise' });
  }
});

app.post('/api/customers/:customerId/premises/:premiseId/set-default', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'Customer premises require MySQL.' });
  try {
    const premise = await withMysqlConnection(async (conn) => {
      await ensureCustomerPremisesInfrastructure(conn);
      const customer = await fetchCustomerRecordForPremise(conn, req.params.customerId);
      if (!customer) throw new Error('Customer not found');
      const [rows] = await conn.query(
        'SELECT * FROM customer_premises WHERE customer_id = ? AND premise_id = ? AND is_active = 1 LIMIT 1',
        [customer.rowId, req.params.premiseId]
      );
      if (!Array.isArray(rows) || rows.length === 0) throw new Error('Premise not found');
      await conn.query('UPDATE customer_premises SET is_default = 0 WHERE customer_id = ?', [customer.rowId]);
      await conn.query('UPDATE customer_premises SET is_default = 1 WHERE customer_id = ? AND premise_id = ?', [customer.rowId, req.params.premiseId]);
      const [nextRows] = await conn.query('SELECT * FROM customer_premises WHERE customer_id = ? AND premise_id = ? LIMIT 1', [customer.rowId, req.params.premiseId]);
      return mapPremiseRow(nextRows?.[0] || {});
    });
    return res.json(premise);
  } catch (error) {
    console.error('Failed to set default premise:', error.message);
    return res.status(/not found/i.test(error.message) ? 404 : 500).json({ error: error.message || 'Failed to set default premise' });
  }
});

app.put('/api/customers/:id', async (req, res) => {
  try {
    const body = normalizePhoneFields(req.body, [
      'mobileNumber', 'workPhone', 'whatsappNumber', 'altNumber', 'billingPhone', 'shippingPhone', 'billingGooglePhone', 'googlePhone', 'google_phone'
    ]);
    const allowFallback = isCustomersJsonFallbackEnabled();
    const duplicateOverrideReason = String(body.duplicateOverrideReason || '').trim();
    if (!canUseMysql()) {
      if (!allowFallback) {
        return res.status(503).json({ error: 'Customer update unavailable: MySQL is not configured.' });
      }
      const rows = readJsonFile(customersFile, []);
      const targetId = String(req.params.id || '').trim();
      const list = Array.isArray(rows) ? [...rows] : [];
      const index = list.findIndex((row) => String(row?._id || '').trim() === targetId);
      if (index === -1) return res.status(404).json({ error: 'Customer not found' });
      const existingCustomer = list[index] || {};
      const updatedCustomer = { ...existingCustomer, ...body, _id: existingCustomer._id || targetId, duplicateOverrideReason };
      const exactDuplicate = findExactCustomerDuplicate(updatedCustomer, list, targetId);
      if (exactDuplicate && !duplicateOverrideReason) {
        return res.status(409).json({
          error: 'Exact duplicate customer already exists. Review the existing customer before saving this one.',
          duplicateCustomer: {
            _id: exactDuplicate._id || '',
            displayName: exactDuplicate.displayName || exactDuplicate.name || '',
            mobileNumber: exactDuplicate.mobileNumber || exactDuplicate.workPhone || '',
            email: exactDuplicate.emailId || exactDuplicate.email || '',
            billingAddress: exactDuplicate.billingAddress || '',
            shippingAddress: exactDuplicate.shippingAddress || ''
          }
        });
      }
      list[index] = updatedCustomer;
      fs.writeFileSync(customersFile, JSON.stringify(list, null, 2));
      invalidateDashboardSummaryCache();
      console.warn('[Customers API] source=fallback-json action=update reason=mysql_not_configured');
      return res.json(updatedCustomer);
    }

    const existingCustomer = await withMysqlConnection(async (conn) => {
      await ensureCustomerPlaceColumns(conn);
      const targetId = String(req.params.id || '').trim();
      const numericId = Number(targetId);
      const isNumeric = Number.isFinite(numericId) && /^\d+$/.test(targetId);
      const [rows] = await conn.query(
        isNumeric
          ? 'SELECT id, external_id, billing_address, shipping_address, area_name, city, billing_state, shipping_state, state, pincode, payload FROM customers WHERE external_id = ? OR id = ? LIMIT 1'
          : 'SELECT id, external_id, billing_address, shipping_address, area_name, city, billing_state, shipping_state, state, pincode, payload FROM customers WHERE external_id = ? LIMIT 1',
        isNumeric ? [targetId, numericId] : [targetId]
      );
      const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      if (!row) return null;
      return hydrateCustomerMysqlRow(row);
    });

    if (!existingCustomer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const existingCustomers = await withMysqlConnection(async (conn) => {
      const [rows] = await conn.query('SELECT id, external_id, billing_address, shipping_address, area_name, city, billing_state, shipping_state, state, pincode, payload FROM customers ORDER BY id DESC');
      return Array.isArray(rows) ? rows.map((row) => hydrateCustomerMysqlRow(row)).filter((row) => row && row._id && row.active !== false && !row.isMerged) : [];
    });

    const updatedCustomer = {
      ...existingCustomer,
      ...body,
      _id: existingCustomer._id || req.params.id,
      duplicateOverrideReason,
      displayName:
        (body.displayName || '').trim() ||
        body.contactPersonName ||
        body.companyName ||
        body.name ||
        existingCustomer.displayName ||
        existingCustomer.name ||
        '',
      name:
        (body.displayName || '').trim() ||
        body.contactPersonName ||
        body.companyName ||
        body.name ||
        existingCustomer.name ||
        '',
      position:
        body.position === 'Edit type'
          ? (body.positionCustom || '').trim() || 'Edit type'
          : (body.position ?? existingCustomer.position ?? ''),
      emailId: body.emailId ?? body.email ?? existingCustomer.emailId ?? existingCustomer.email ?? '',
      email: body.emailId ?? body.email ?? existingCustomer.email ?? existingCustomer.emailId ?? '',
      mobileNumber: body.mobileNumber ?? body.workPhone ?? existingCustomer.mobileNumber ?? existingCustomer.workPhone ?? '',
      workPhone: body.mobileNumber ?? body.workPhone ?? existingCustomer.workPhone ?? existingCustomer.mobileNumber ?? '',
      whatsappNumber: body.whatsappNumber ?? existingCustomer.whatsappNumber ?? body.mobileNumber ?? body.workPhone ?? existingCustomer.mobileNumber ?? existingCustomer.workPhone ?? '',
      altNumber: body.altNumber ?? existingCustomer.altNumber ?? '',
      billingPhone: body.billingPhone ?? existingCustomer.billingPhone ?? '',
      shippingPhone: body.shippingPhone ?? existingCustomer.shippingPhone ?? '',
      billingSearchAddress: body.billingSearchAddress ?? existingCustomer.billingSearchAddress ?? '',
      billingLatitude: body.billingLatitude ?? body.latitude ?? existingCustomer.billingLatitude ?? existingCustomer.latitude ?? '',
      billingLongitude: body.billingLongitude ?? body.longitude ?? existingCustomer.billingLongitude ?? existingCustomer.longitude ?? '',
      billingGooglePlaceId: body.billingGooglePlaceId ?? body.googlePlaceId ?? body.google_place_id ?? existingCustomer.billingGooglePlaceId ?? existingCustomer.googlePlaceId ?? existingCustomer.google_place_id ?? '',
      billingGooglePlaceName: body.billingGooglePlaceName ?? body.googlePlaceName ?? body.google_place_name ?? existingCustomer.billingGooglePlaceName ?? existingCustomer.googlePlaceName ?? existingCustomer.google_place_name ?? '',
      billingGooglePhone: body.billingGooglePhone ?? body.googlePhone ?? body.google_phone ?? existingCustomer.billingGooglePhone ?? existingCustomer.googlePhone ?? existingCustomer.google_phone ?? '',
      billingGoogleWebsite: body.billingGoogleWebsite ?? body.googleWebsite ?? body.google_website ?? existingCustomer.billingGoogleWebsite ?? existingCustomer.googleWebsite ?? existingCustomer.google_website ?? '',
      shippingSearchAddress: body.shippingSearchAddress ?? existingCustomer.shippingSearchAddress ?? '',
      shippingLatitude: body.shippingLatitude ?? existingCustomer.shippingLatitude ?? '',
      shippingLongitude: body.shippingLongitude ?? existingCustomer.shippingLongitude ?? '',
      shippingGooglePlaceId: body.shippingGooglePlaceId ?? existingCustomer.shippingGooglePlaceId ?? '',
      shippingGooglePlaceName: body.shippingGooglePlaceName ?? existingCustomer.shippingGooglePlaceName ?? '',
      googlePlaceId: body.googlePlaceId ?? body.google_place_id ?? body.billingGooglePlaceId ?? existingCustomer.googlePlaceId ?? existingCustomer.google_place_id ?? existingCustomer.billingGooglePlaceId ?? '',
      googlePlaceName: body.googlePlaceName ?? body.google_place_name ?? body.billingGooglePlaceName ?? existingCustomer.googlePlaceName ?? existingCustomer.google_place_name ?? existingCustomer.billingGooglePlaceName ?? '',
      googlePhone: body.googlePhone ?? body.google_phone ?? body.billingGooglePhone ?? existingCustomer.googlePhone ?? existingCustomer.google_phone ?? existingCustomer.billingGooglePhone ?? '',
      googleWebsite: body.googleWebsite ?? body.google_website ?? body.billingGoogleWebsite ?? existingCustomer.googleWebsite ?? existingCustomer.google_website ?? existingCustomer.billingGoogleWebsite ?? '',
      latitude: body.latitude ?? body.billingLatitude ?? existingCustomer.latitude ?? existingCustomer.billingLatitude ?? '',
      longitude: body.longitude ?? body.billingLongitude ?? existingCustomer.longitude ?? existingCustomer.billingLongitude ?? '',
      billingArea: body.billingArea ?? body.area ?? existingCustomer.billingArea ?? existingCustomer.area ?? '',
      billingCity: body.billingCity ?? body.city ?? existingCustomer.billingCity ?? existingCustomer.city ?? '',
      billingState: body.billingState ?? body.state ?? body.placeOfSupply ?? existingCustomer.billingState ?? existingCustomer.state ?? existingCustomer.placeOfSupply ?? '',
      billingPincode: body.billingPincode ?? body.pincode ?? existingCustomer.billingPincode ?? existingCustomer.pincode ?? '',
      shippingArea: body.shippingArea ?? existingCustomer.shippingArea ?? '',
      shippingCity: body.shippingCity ?? existingCustomer.shippingCity ?? '',
      shippingState: body.shippingState ?? existingCustomer.shippingState ?? '',
      shippingPincode: body.shippingPincode ?? existingCustomer.shippingPincode ?? '',
      state: body.billingState ?? body.state ?? body.placeOfSupply ?? existingCustomer.state ?? existingCustomer.placeOfSupply ?? '',
      city: body.billingCity ?? body.city ?? body.billingState ?? body.state ?? body.placeOfSupply ?? existingCustomer.billingCity ?? existingCustomer.city ?? existingCustomer.billingState ?? existingCustomer.state ?? existingCustomer.placeOfSupply ?? '',
      placeOfSupply: body.billingState ?? body.state ?? body.placeOfSupply ?? existingCustomer.placeOfSupply ?? existingCustomer.state ?? '',
      hasGst: body.hasGst ?? body.gstRegistered ?? existingCustomer.hasGst ?? existingCustomer.gstRegistered ?? false,
      gstRegistered: body.hasGst ?? body.gstRegistered ?? existingCustomer.gstRegistered ?? existingCustomer.hasGst ?? false,
      gstNumber:
        (body.hasGst ?? body.gstRegistered ?? existingCustomer.hasGst ?? existingCustomer.gstRegistered)
          ? (body.gstNumber ?? existingCustomer.gstNumber ?? '')
          : '',
      areaSqft: Number(body.areaSqft ?? existingCustomer.areaSqft ?? 0),
      receivables: Number(body.receivables ?? existingCustomer.receivables ?? 0),
      unusedCredits: Number(body.unusedCredits ?? existingCustomer.unusedCredits ?? 0)
    };

    await withMysqlConnection(async (conn) => {
      await ensureCustomerPlaceColumns(conn);
      await conn.query(
        `INSERT INTO customers (
          external_id, display_name, customer_name, company_name, contact_person_name, mobile_number,
          whatsapp_number, email_id, billing_address, shipping_address, area_name, city, billing_state, shipping_state, state, pincode,
          google_place_id, google_place_name, google_phone, google_website, latitude, longitude,
          payload, source_created_at, source_updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          display_name=VALUES(display_name),
          customer_name=VALUES(customer_name),
          company_name=VALUES(company_name),
          contact_person_name=VALUES(contact_person_name),
          mobile_number=VALUES(mobile_number),
          whatsapp_number=VALUES(whatsapp_number),
          email_id=VALUES(email_id),
          billing_address=VALUES(billing_address),
          shipping_address=VALUES(shipping_address),
          area_name=VALUES(area_name),
          city=VALUES(city),
          billing_state=VALUES(billing_state),
          shipping_state=VALUES(shipping_state),
          state=VALUES(state),
          pincode=VALUES(pincode),
          google_place_id=VALUES(google_place_id),
          google_place_name=VALUES(google_place_name),
          google_phone=VALUES(google_phone),
          google_website=VALUES(google_website),
          latitude=VALUES(latitude),
          longitude=VALUES(longitude),
          payload=VALUES(payload),
          source_created_at=VALUES(source_created_at),
          source_updated_at=VALUES(source_updated_at)`,
        [
          updatedCustomer._id,
          updatedCustomer.displayName || null,
          updatedCustomer.name || null,
          updatedCustomer.companyName || null,
          updatedCustomer.contactPersonName || null,
          updatedCustomer.mobileNumber || null,
          updatedCustomer.whatsappNumber || null,
          updatedCustomer.emailId || null,
          updatedCustomer.billingAddress || null,
          updatedCustomer.shippingAddress || null,
          updatedCustomer.billingArea || updatedCustomer.area || null,
          updatedCustomer.city || updatedCustomer.billingCity || updatedCustomer.billingState || null,
          updatedCustomer.billingState || updatedCustomer.state || null,
          updatedCustomer.shippingState || null,
          updatedCustomer.state || updatedCustomer.billingState || null,
          updatedCustomer.pincode || updatedCustomer.billingPincode || null,
          updatedCustomer.googlePlaceId || null,
          updatedCustomer.googlePlaceName || null,
          updatedCustomer.googlePhone || null,
          updatedCustomer.googleWebsite || null,
          updatedCustomer.latitude ? Number(updatedCustomer.latitude) : null,
          updatedCustomer.longitude ? Number(updatedCustomer.longitude) : null,
          JSON.stringify(updatedCustomer),
          toMysqlDateTime(updatedCustomer.createdAt),
          toMysqlDateTime(new Date())
        ]
      );
      await ensureDefaultPremiseForCustomer(conn, updatedCustomer._id);
    });

    invalidateDashboardSummaryCache();
    return res.json(updatedCustomer);
  } catch (error) {
    console.error('Failed to update customer in MySQL:', {
      id: req.params.id,
      message: error.message,
      code: error.code,
      sqlMessage: error.sqlMessage,
      stack: error.stack
    });
    return res.status(error.statusCode || 500).json({
      error: error.sqlMessage || error.message || 'Failed to update customer'
    });
  }
});

app.delete('/api/customers/:id', async (req, res) => {
  try {
    const allowFallback = isCustomersJsonFallbackEnabled();
    if (!canUseMysql()) {
      if (!allowFallback) {
        return res.status(503).json({ error: 'Customer delete unavailable: MySQL is not configured.' });
      }
      const rows = readJsonFile(customersFile, []);
      const targetId = String(req.params.id || '').trim();
      const list = Array.isArray(rows) ? rows : [];
      const nextRows = list.filter((row) => String(row?._id || '').trim() !== targetId);
      if (nextRows.length === list.length) {
        return res.status(404).json({ error: 'Customer not found' });
      }
      fs.writeFileSync(customersFile, JSON.stringify(nextRows, null, 2));
      invalidateDashboardSummaryCache();
      console.warn('[Customers API] source=fallback-json action=delete reason=mysql_not_configured');
      return res.json({ message: 'Customer deleted' });
    }

    const deletedRows = await withMysqlConnection(async (conn) => {
      const targetId = String(req.params.id || '').trim();
      const numericId = Number(targetId);
      const isNumeric = Number.isFinite(numericId) && /^\d+$/.test(targetId);
      const [externalRows] = await conn.query(
        'SELECT id FROM customers WHERE external_id = ? LIMIT 1',
        [targetId]
      );
      let customerRow = Array.isArray(externalRows) && externalRows.length ? externalRows[0] : null;
      if (!customerRow && isNumeric) {
        const [internalRows] = await conn.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [numericId]);
        customerRow = Array.isArray(internalRows) && internalRows.length ? internalRows[0] : null;
      }
      if (!customerRow) return 0;

      await conn.beginTransaction();
      try {
        await conn.query('DELETE FROM customer_premises WHERE customer_id = ?', [customerRow.id]);
        const [result] = await conn.query('DELETE FROM customers WHERE id = ?', [customerRow.id]);
        await conn.commit();
        return Number(result?.affectedRows || 0);
      } catch (error) {
        await conn.rollback();
        throw error;
      }
    });

    if (!deletedRows) {
      console.warn(`[Customers API] source=mysql action=delete id=${String(req.params.id || '').trim()} result=not_found`);
      return res.status(404).json({ error: 'Customer not found' });
    }
    console.info(`[Customers API] source=mysql action=delete id=${String(req.params.id || '').trim()} result=deleted`);
    invalidateDashboardSummaryCache();
    return res.json({ message: 'Customer deleted' });
  } catch (error) {
    console.error('Failed to delete customer in MySQL:', error.message);
    return res.status(500).json({ error: 'Failed to delete customer' });
  }
});

const toNumber = (value, fallback = 0) => {
  const normalizedValue = typeof value === 'string' ? value.replace(/,/g, '').trim() : value;
  const n = Number(normalizedValue);
  return Number.isFinite(n) ? n : fallback;
};

const paymentDepositToValues = {
  CASH: 'Cash',
  CURRENT: 'Current Account',
  SAVING: 'Saving Account'
};

const getDefaultPaymentDepositTo = (invoiceType = 'GST') => String(invoiceType || '').trim().toUpperCase() === 'NON GST'
  ? paymentDepositToValues.SAVING
  : paymentDepositToValues.CURRENT;

const normalizePaymentDepositTo = (value, invoiceType = 'GST') => {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return getDefaultPaymentDepositTo(invoiceType);
  if (['cash', 'billing', 'undeposited funds', 'undeposited fund'].includes(raw)) return paymentDepositToValues.CASH;
  if (['current account', 'current', 'bank', 'bank transfer'].includes(raw)) return paymentDepositToValues.CURRENT;
  if (['saving account', 'savings account', 'saving', 'savings'].includes(raw)) return paymentDepositToValues.SAVING;
  return getDefaultPaymentDepositTo(invoiceType);
};

const getDefaultPaymentModeForDepositTo = (depositTo, invoiceType = 'GST') => {
  const normalizedDepositTo = normalizePaymentDepositTo(depositTo, invoiceType);
  if (normalizedDepositTo === paymentDepositToValues.SAVING) return 'UPI';
  if (normalizedDepositTo === paymentDepositToValues.CURRENT) return 'Bank Transfer';
  if (normalizedDepositTo === paymentDepositToValues.CASH) return 'Cash';
  return 'Cheque';
};

const resolvePaymentDepositTo = async (payment = {}) => {
  const explicit = String(payment.depositTo || payment.deposit_to || '').trim();
  if (explicit) {
    const invoiceTypeHint = String(payment.invoiceType || payment.invoice_type || (toNumber(payment.totalTax, 0) > 0 ? 'GST' : 'NON GST')).trim().toUpperCase() === 'NON GST' ? 'NON GST' : 'GST';
    return normalizePaymentDepositTo(explicit, invoiceTypeHint);
  }

  const linkedInvoiceId = String(
    payment.linkedInvoiceId ||
    payment.linkedInvoiceExternalId ||
    payment.linked_invoice_external_id ||
    payment.invoiceId ||
    payment.invoiceNumber ||
    payment.invoiceNo ||
    ''
  ).trim();
  if (!linkedInvoiceId) return getDefaultPaymentDepositTo('GST');

  const invoices = await loadInvoicesForContext().catch(() => []);
  const linkedInvoice = (Array.isArray(invoices) ? invoices : []).find((invoice) =>
    String(invoice?._id || '').trim() === linkedInvoiceId ||
    String(invoice?.invoiceNumber || '').trim() === linkedInvoiceId
  ) || null;
  const invoiceType = String(linkedInvoice?.invoiceType || (toNumber(linkedInvoice?.totalTax, 0) > 0 ? 'GST' : 'NON GST')).trim().toUpperCase() === 'NON GST' ? 'NON GST' : 'GST';
  return getDefaultPaymentDepositTo(invoiceType);
};

const summarizePaymentDepositBalances = (rawSplits, invoiceType = 'GST') => {
  return (Array.isArray(rawSplits) ? rawSplits : []).reduce((totals, split) => {
    const amount = toNumber(split?.amount, 0);
    const depositTo = normalizePaymentDepositTo(split?.depositTo, invoiceType);
    if (depositTo === paymentDepositToValues.CURRENT) {
      totals.gstBankCurrentBalance += amount;
    } else if (depositTo === paymentDepositToValues.SAVING) {
      totals.nonGstBankCurrentBalance += amount;
    }
    return totals;
  }, {
    gstBankCurrentBalance: 0,
    nonGstBankCurrentBalance: 0
  });
};

const normalizePaymentSplits = (rawSplits, invoiceType = 'GST') => {
  if (!Array.isArray(rawSplits)) return [];
  return rawSplits.map((split) => ({
    mode: split?.mode || getDefaultPaymentModeForDepositTo(split?.depositTo, invoiceType),
    depositTo: normalizePaymentDepositTo(split?.depositTo, invoiceType),
    amount: toNumber(split?.amount, 0)
  }));
};

const extractInvoicePaymentSplitsForBackfill = (invoice = {}) => {
  const invoiceType = String(invoice?.invoiceType || (toNumber(invoice?.totalTax, 0) > 0 ? 'GST' : 'NON GST')).trim().toUpperCase() === 'NON GST' ? 'NON GST' : 'GST';
  const normalizedSplits = normalizePaymentSplits(invoice.paymentSplits, invoiceType);
  if (normalizedSplits.length > 0) return normalizedSplits;

  const paymentReceivedTotal = toNumber(invoice.paymentReceivedTotal, 0);
  if (Boolean(invoice.paymentReceivedEnabled) && paymentReceivedTotal > 0) {
    return [{
      mode: 'Cheque',
      depositTo: getDefaultPaymentDepositTo(invoiceType),
      amount: paymentReceivedTotal
    }];
  }

  return [];
};

const computeBankBalancesFromInvoices = (invoices = [], settings = {}) => {
  const totals = (Array.isArray(invoices) ? invoices : []).reduce((acc, invoice) => {
    const splits = extractInvoicePaymentSplitsForBackfill(invoice);
    splits.forEach((split) => {
      const amount = toNumber(split.amount, 0);
      if (!amount) return;
      const depositTo = normalizePaymentDepositTo(split.depositTo, String(invoice?.invoiceType || 'GST'));
      if (depositTo === paymentDepositToValues.CURRENT) acc.gstBankCurrentBalance += amount;
      if (depositTo === paymentDepositToValues.SAVING) acc.nonGstBankCurrentBalance += amount;
    });
    return acc;
  }, {
    gstBankCurrentBalance: 0,
    nonGstBankCurrentBalance: 0
  });

  return sanitizeSettings({
    ...settings,
    gstBankCurrentBalance: Number((toNumber(settings?.gstBankOpeningBalance, 0) + totals.gstBankCurrentBalance).toFixed(2)),
    nonGstBankCurrentBalance: Number((toNumber(settings?.nonGstBankOpeningBalance, 0) + totals.nonGstBankCurrentBalance).toFixed(2))
  });
};

const updateSettingsCurrentBalancesFromInvoicePayments = async ({ previousInvoice = null, nextInvoice = null } = {}) => {
  const previousInvoiceType = String(previousInvoice?.invoiceType || (toNumber(previousInvoice?.totalTax, 0) > 0 ? 'GST' : 'NON GST')).trim().toUpperCase() === 'NON GST' ? 'NON GST' : 'GST';
  const nextInvoiceType = String(nextInvoice?.invoiceType || (toNumber(nextInvoice?.totalTax, 0) > 0 ? 'GST' : 'NON GST')).trim().toUpperCase() === 'NON GST' ? 'NON GST' : 'GST';
  const previousTotals = previousInvoice && previousInvoice.paymentReceivedEnabled
    ? summarizePaymentDepositBalances(normalizePaymentSplits(previousInvoice.paymentSplits, previousInvoiceType), previousInvoiceType)
    : { gstBankCurrentBalance: 0, nonGstBankCurrentBalance: 0 };
  const nextTotals = nextInvoice && nextInvoice.paymentReceivedEnabled
    ? summarizePaymentDepositBalances(normalizePaymentSplits(nextInvoice.paymentSplits, nextInvoiceType), nextInvoiceType)
    : { gstBankCurrentBalance: 0, nonGstBankCurrentBalance: 0 };

  const gstDelta = Number((nextTotals.gstBankCurrentBalance - previousTotals.gstBankCurrentBalance).toFixed(2));
  const nonGstDelta = Number((nextTotals.nonGstBankCurrentBalance - previousTotals.nonGstBankCurrentBalance).toFixed(2));
  if (!gstDelta && !nonGstDelta) return null;

  const settings = await loadCurrentSettingsForNumbering();
  const nextSettings = sanitizeSettings({
    ...settings,
    gstBankCurrentBalance: Number((toNumber(settings.gstBankCurrentBalance, 0) + gstDelta).toFixed(2)),
    nonGstBankCurrentBalance: Number((toNumber(settings.nonGstBankCurrentBalance, 0) + nonGstDelta).toFixed(2))
  });

  if (canUseMysql()) {
    await saveSettingsToMysql(nextSettings);
  } else {
    fs.writeFileSync(settingsFile, JSON.stringify(nextSettings, null, 2));
  }
  return nextSettings;
};

const backfillBankBalancesFromInvoices = async ({ force = false } = {}) => {
  const settings = await loadCurrentSettingsForNumbering();
  if (!force && String(settings.bankBalancesBackfilledAt || '').trim()) {
    return { skipped: true, reason: 'already_backfilled', settings };
  }

  const invoices = await loadInvoicesForContext().catch(() => []);
  const nextSettings = computeBankBalancesFromInvoices(invoices, {
    ...settings,
    bankBalancesBackfilledAt: new Date().toISOString()
  });

  if (canUseMysql()) {
    await saveSettingsToMysql(nextSettings);
  } else {
    fs.writeFileSync(settingsFile, JSON.stringify(nextSettings, null, 2));
  }

  return {
    skipped: false,
    invoiceCount: Array.isArray(invoices) ? invoices.length : 0,
    settings: nextSettings
  };
};

const serviceFrequencyConfig = {
  initial_treatment_one_year_warranty: { type: 'single_once' },
  initial_treatment_two_year_warranty: { type: 'single_once' },
  initial_treatment_three_year_warranty: { type: 'single_once' },
  single_treatment_no_followup: { type: 'single_once' },
  single_followup_7: { type: 'followup_days', value: 7 },
  single_followup_10: { type: 'followup_days', value: 10 },
  weekly: { type: 'interval_days', value: 7 },
  fortnightly: { type: 'interval_days', value: 14 },
  monthly: { type: 'interval_months', value: 1 },
  bi_monthly: { type: 'interval_months', value: 2 },
  quarterly_visits: { type: 'interval_months', value: 3 },
  three_treatment_every_4_months: { type: 'interval_months', value: 4, maxServices: 3 },
  initial_spray_gel_batting_7_then_4m: { type: 'followup_then_interval_months', followupDays: 7, intervalMonths: 4 }
};
const parseWeekdayValue = (value) => {
  const weekday = Number(value);
  return Number.isInteger(weekday) && weekday >= 0 && weekday <= 6 ? weekday : null;
};

const contractPeriodConfig = {
  single_time: { unit: 'days', value: 1, endOffset: 1 },
  single_time_plus_7: { unit: 'days', value: 7, endOffset: 0 },
  single_time_plus_10: { unit: 'days', value: 10, endOffset: 0 },
  weekly: { unit: 'days', value: 7 },
  fortnightly_visits: { unit: 'days', value: 14 },
  monthly: { unit: 'months', value: 1 },
  three_months: { unit: 'months', value: 3 },
  bi_monthly: { unit: 'months', value: 2 },
  quarterly: { unit: 'months', value: 3 },
  half_yearly: { unit: 'months', value: 6 },
  annual: { unit: 'months', value: 12 },
  two_years: { unit: 'months', value: 24 },
  three_years: { unit: 'months', value: 36 },
  five_years: { unit: 'months', value: 60 },
  ten_years: { unit: 'months', value: 120 }
};

const parseDateOnly = (value) => {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return null;
  const raw = String(value || '').trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  const date = match
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  date.setHours(0, 0, 0, 0);
  return date;
};

const formatDateInput = (date) => {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const addMonthsClamped = (date, months) => {
  const next = new Date(date);
  const originalDay = next.getDate();
  next.setDate(1);
  next.setMonth(next.getMonth() + months);
  const monthLastDay = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
  next.setDate(Math.min(originalDay, monthLastDay));
  return next;
};

const addDays = (date, days) => {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
};

const shiftDateToWeekday = (date, weekday) => {
  const cursor = new Date(date);
  const target = Number(weekday);
  if (!Number.isInteger(target) || target < 0 || target > 6) return cursor;
  const offset = (target - cursor.getDay() + 7) % 7;
  cursor.setDate(cursor.getDate() + offset);
  return cursor;
};

const alignDatesToWeekday = (dates = [], weekday, endDate = null) => {
  const target = parseWeekdayValue(weekday);
  const aligned = (Array.isArray(dates) ? dates : [])
    .map((stamp) => {
      const date = parseDateOnly(stamp);
      if (!date || target === null) return '';
      return formatDateInput(shiftDateToWeekday(date, target));
    })
    .filter(Boolean)
    .filter((stamp) => {
      if (!endDate) return true;
      const date = parseDateOnly(stamp);
      return date ? date <= endDate : false;
    });
  return Array.from(new Set(aligned)).sort();
};

const inclusiveDaysBetween = (start, end) => {
  if (!(start instanceof Date) || !(end instanceof Date) || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 0;
  const startUtc = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const endUtc = Date.UTC(end.getFullYear(), end.getMonth(), end.getDate());
  return Math.floor((endUtc - startUtc) / 86400000) + 1;
};

const contractDurationLabel = (start, end) => {
  const days = inclusiveDaysBetween(start, end);
  if (!days) return '0 days';
  let months = 0;
  while (months < 600) {
    const candidateEnd = addDays(addMonthsClamped(start, months + 1), -1);
    if (candidateEnd > end) break;
    months += 1;
  }
  if (months >= 1) return `${months} ${months === 1 ? 'month' : 'months'}`;
  return `${days} ${days === 1 ? 'day' : 'days'}`;
};

const buildContractEndDate = (contractStartDate, contractPeriod) => {
  const cfg = contractPeriodConfig[contractPeriod];
  const start = parseDateOnly(contractStartDate);
  if (!cfg || !start) return '';

  let end = new Date(start);
  if (cfg.unit === 'days') {
    const offset = Number.isFinite(Number(cfg.endOffset)) ? Number(cfg.endOffset) : 1;
    end.setDate(end.getDate() + cfg.value - offset);
  } else {
    end = addMonthsClamped(start, cfg.value);
    end.setDate(end.getDate() - 1);
  }
  return formatDateInput(end);
};

const normalizeServiceScheduleTime = (value, fallback = '10:00') => {
  const raw = String(value || '').trim();
  const match = raw.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!match) return fallback;
  return `${match[1]}:${match[2]}`;
};

const buildServiceDatesByFrequency = (startDateStr, endDateStr, frequency, serviceWeekday = '', maxServices = 500) => {
  const cfg = serviceFrequencyConfig[frequency];
  const start = parseDateOnly(startDateStr);
  const end = parseDateOnly(endDateStr);
  if (!cfg || !start || !end || end < start) return [];
  const targetWeekday = parseWeekdayValue(serviceWeekday);

  if (cfg.type === 'single_once') {
    return targetWeekday === null
      ? [formatDateInput(start)]
      : alignDatesToWeekday([formatDateInput(start)], targetWeekday, end);
  }

  if (cfg.type === 'followup_days') {
    const dates = [formatDateInput(start)];
    const followup = new Date(start);
    followup.setDate(followup.getDate() + cfg.value);
    if (followup <= end) dates.push(formatDateInput(followup));
    return targetWeekday === null ? dates : alignDatesToWeekday(dates, targetWeekday, end);
  }

  if (cfg.type === 'followup_then_interval_months') {
    const dates = [formatDateInput(start)];
    const intervalMonths = Number(cfg.intervalMonths || 0);
    if (intervalMonths <= 0) return dates;
    const followup = new Date(start);
    followup.setDate(followup.getDate() + Number(cfg.followupDays || 0));
    if (followup <= end && dates.length < maxServices) {
      dates.push(formatDateInput(followup));
    }

    let cursor = new Date(start);
    while (dates.length < maxServices) {
      cursor = addMonthsClamped(cursor, intervalMonths);
      if (cursor > end) break;
      const nextDate = formatDateInput(cursor);
      if (!dates.includes(nextDate)) dates.push(nextDate);
    }
    return targetWeekday === null ? dates : alignDatesToWeekday(dates, targetWeekday, end);
  }

  if (targetWeekday !== null && cfg.type === 'interval_days' && cfg.value > 0) {
    const dates = [];
    const cursor = new Date(start);
    const offset = (targetWeekday - cursor.getDay() + 7) % 7;
    cursor.setDate(cursor.getDate() + offset);
    while (cursor <= end && dates.length < maxServices) {
      const nextDate = formatDateInput(cursor);
      if (!dates.includes(nextDate)) {
        dates.push(nextDate);
      }
      cursor.setDate(cursor.getDate() + cfg.value);
    }
    const baseDates = dates.length > 0 ? dates : [formatDateInput(start)];
    return alignDatesToWeekday(baseDates, targetWeekday, end);
  }

  const dates = [formatDateInput(start)];
  let cursor = new Date(start);
  let guard = 1;
  while (guard < maxServices) {
    if (cfg.type === 'interval_days') {
      cursor = new Date(cursor);
      cursor.setDate(cursor.getDate() + cfg.value);
    } else {
      cursor = addMonthsClamped(cursor, cfg.value);
    }
    if (cursor > end) break;
    const nextDate = formatDateInput(cursor);
    if (!dates.includes(nextDate)) {
      dates.push(nextDate);
      guard += 1;
    }
    if (cfg.maxServices && dates.length >= cfg.maxServices) break;
  }
  const baseDates = dates.length > 0 ? dates : [formatDateInput(start)];
  return targetWeekday === null ? baseDates : alignDatesToWeekday(baseDates, targetWeekday, end);
};

const normalizeServiceSchedulePreferredDay = (value) => {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw === 'normal' || raw === 'normal dates') return '';
  const numeric = Number(raw);
  return Number.isInteger(numeric) && numeric >= 0 && numeric <= 6 ? String(numeric) : '';
};

const getServiceSchedulePreferredDayLabel = (value) => {
  const normalized = normalizeServiceSchedulePreferredDay(value);
  if (normalized === '') return 'Normal dates';
  return ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][Number(normalized)] || 'Normal dates';
};

const buildWeekdayCandidatesInRange = (start, end, weekday) => {
  const target = parseWeekdayValue(weekday);
  if (target === null || !start || !end || end < start) return [];
  const candidates = [];
  const cursor = new Date(start);
  const offset = (target - cursor.getDay() + 7) % 7;
  cursor.setDate(cursor.getDate() + offset);
  while (cursor <= end) {
    const stamp = formatDateInput(cursor);
    if (stamp) candidates.push(stamp);
    cursor.setDate(cursor.getDate() + 7);
  }
  return candidates;
};

const findNearestPreferredDate = (baseDateValue, preferredDay, start, end) => {
  const target = normalizeServiceSchedulePreferredDay(preferredDay);
  const base = parseDateOnly(baseDateValue);
  if (!base) return '';
  if (target === '') return formatDateInput(base);
  const candidates = buildWeekdayCandidatesInRange(start, end, target).map(parseDateOnly).filter(Boolean);
  if (candidates.length === 0) return '';

  let best = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  candidates.forEach((candidate) => {
    const distance = Math.abs(candidate.getTime() - base.getTime());
    if (distance < bestDistance || (distance === bestDistance && (!best || candidate.getTime() > best.getTime()))) {
      best = candidate;
      bestDistance = distance;
    }
  });
  return best ? formatDateInput(best) : '';
};

const normalizeServiceSchedules = (rawSchedules, defaultTime = '10:00') => {
  if (!Array.isArray(rawSchedules)) return [];
  return rawSchedules
    .map((schedule, index) => ({
      serviceNumber: Number.isFinite(Number(schedule?.serviceNumber)) && Number(schedule?.serviceNumber) > 0
        ? Number(schedule.serviceNumber)
        : index + 1,
      baseServiceDate: String(schedule?.baseServiceDate || schedule?.baseDate || schedule?.serviceDate || '').slice(0, 10),
      preferredDay: normalizeServiceSchedulePreferredDay(schedule?.preferredDay || schedule?.serviceWeekday || ''),
      preferredDayLabel: String(schedule?.preferredDayLabel || getServiceSchedulePreferredDayLabel(schedule?.preferredDay || schedule?.serviceWeekday || '')).trim(),
      serviceDate: String(schedule?.finalServiceDate || schedule?.serviceDate || '').slice(0, 10),
      finalServiceDate: String(schedule?.finalServiceDate || schedule?.serviceDate || '').slice(0, 10),
      serviceTime: normalizeServiceScheduleTime(schedule?.serviceTime, defaultTime),
      itemId: schedule?.itemId || '',
      itemName: schedule?.itemName || '',
      itemDescription: schedule?.itemDescription || '',
      scheduleRuleLabel: String(schedule?.scheduleRuleLabel || schedule?.scheduleRule || '').trim(),
      status: schedule?.status || 'Scheduled'
    }))
    .filter((schedule) => parseDateOnly(schedule.serviceDate));
};

const buildServiceScheduleEntries = (invoiceLike) => {
  const defaultTime = normalizeServiceScheduleTime(invoiceLike?.serviceScheduleDefaultTime, '10:00');
  const lines = Array.isArray(invoiceLike?.items) ? invoiceLike.items : [];
  const schedules = [];

  lines.forEach((line, lineIndex) => {
    const lineStartDate = line?.contractStartDate || line?.serviceStartDate || '';
    const lineEndDate =
      line?.contractEndDate ||
      line?.serviceEndDate ||
      buildContractEndDate(line?.contractStartDate || '', line?.contractPeriod || '');
    const preferredDay = normalizeServiceSchedulePreferredDay(line?.serviceWeekday || '');
    const contractPeriod = String(line?.contractPeriod || '').trim();

    if (['single_time_plus_7', 'single_time_plus_10'].includes(contractPeriod)) {
      [lineStartDate, lineEndDate].filter(Boolean).forEach((serviceDate, serviceIndex) => {
        schedules.push({
          serviceNumber: serviceIndex + 1,
          baseServiceDate: serviceDate,
          preferredDay,
          preferredDayLabel: getServiceSchedulePreferredDayLabel(preferredDay),
          serviceDate,
          finalServiceDate: serviceDate,
          serviceTime: defaultTime,
          itemId: line?.itemId || '',
          itemName: line?.itemName || `Item ${lineIndex + 1}`,
          itemDescription: line?.description || '',
          scheduleRuleLabel: '',
          status: 'Scheduled'
        });
      });
      return;
    }

    const baseDates = buildServiceDatesByFrequency(lineStartDate, lineEndDate, line?.serviceFrequency || '', '', 500);
    if (baseDates.length === 0) return;

    const requestedServices = toNumber(line?.totalServices, 0);
    const dates = requestedServices > 0 ? baseDates.slice(0, requestedServices) : baseDates;
    const anchoredStartDate = String(lineStartDate || '').trim();

    dates.forEach((baseServiceDate, serviceIndex) => {
      const finalServiceDate = preferredDay === ''
        ? baseServiceDate
        : findNearestPreferredDate(baseServiceDate, preferredDay, parseDateOnly(lineStartDate), parseDateOnly(lineEndDate));
      if (!finalServiceDate) return;
      schedules.push({
        serviceNumber: serviceIndex + 1,
        baseServiceDate: serviceIndex === 0 && anchoredStartDate ? anchoredStartDate : baseServiceDate,
        preferredDay,
        preferredDayLabel: getServiceSchedulePreferredDayLabel(preferredDay),
        serviceDate: serviceIndex === 0 && anchoredStartDate ? anchoredStartDate : finalServiceDate,
        finalServiceDate: serviceIndex === 0 && anchoredStartDate ? anchoredStartDate : finalServiceDate,
        serviceTime: defaultTime,
        itemId: line?.itemId || '',
        itemName: line?.itemName || `Item ${lineIndex + 1}`,
        itemDescription: line?.description || '',
        scheduleRuleLabel: '',
        status: 'Scheduled'
      });
    });
  });

  return schedules;
};

const extractInvoiceSequence = (invoiceNumber, prefix = '') => {
  const raw = String(invoiceNumber || '').trim();
  if (!raw) return null;
  if (prefix && raw.startsWith(prefix)) {
    const suffix = raw.slice(prefix.length).match(/(\d+)$/);
    if (suffix) return Number(suffix[1]);
  }
  const match = raw.match(/(\d+)$/);
  return match ? Number(match[1]) : null;
};

const getInvoiceNumberConfig = (settings = {}, invoiceType = 'GST') => {
  const normalizedType = String(invoiceType || '').trim().toUpperCase() === 'NON GST' ? 'NON GST' : 'GST';
  const prefix = normalizedType === 'NON GST'
    ? normalizeConfiguredInvoicePrefix(settings?.nonGstInvoicePrefix, defaultSettings.nonGstInvoicePrefix, 'NON GST')
    : normalizeConfiguredInvoicePrefix(settings?.gstInvoicePrefix ?? settings?.invoicePrefix, defaultSettings.gstInvoicePrefix, 'GST');
  const nextNumber = normalizedType === 'NON GST'
    ? Math.max(1, Number(settings?.nonGstInvoiceNextNumber ?? defaultSettings.nonGstInvoiceNextNumber) || defaultSettings.nonGstInvoiceNextNumber)
    : Math.max(1, Number(settings?.gstInvoiceNextNumber ?? settings?.invoiceNextNumber ?? defaultSettings.gstInvoiceNextNumber) || defaultSettings.gstInvoiceNextNumber);
  const numberWidth = normalizedType === 'NON GST'
    ? Math.max(0, Number(settings?.nonGstInvoiceNumberWidth ?? defaultSettings.nonGstInvoiceNumberWidth) || 0)
    : Math.max(0, Number(settings?.gstInvoiceNumberWidth ?? defaultSettings.gstInvoiceNumberWidth) || 0);
  return {
    invoiceType: normalizedType,
    prefix,
    nextNumber,
    numberWidth,
    padding: Math.max(1, Number(settings?.invoiceNumberPadding ?? defaultSettings.invoiceNumberPadding) || defaultSettings.invoiceNumberPadding)
  };
};

const formatInvoiceSequence = (value, width = 0) => {
  const safeNumber = Math.max(1, Number(value) || 1);
  const digits = String(safeNumber);
  const minWidth = Math.max(0, Number(width) || 0);
  return minWidth > digits.length ? digits.padStart(minWidth, '0') : digits;
};

const normalizeInvoiceNumberKey = (value) => String(value || '').trim().toLowerCase();

const createNextInvoiceNumber = (invoices, settings, invoiceType = 'GST') => {
  const { prefix, nextNumber, numberWidth } = getInvoiceNumberConfig(settings, invoiceType);
  const usedNumbers = new Set(
    (Array.isArray(invoices) ? invoices : [])
      .map((invoice) => normalizeInvoiceNumberKey(invoice?.invoiceNumber))
      .filter(Boolean)
  );
  let candidate = Math.max(1, Number(nextNumber) || 1);
  let guard = 0;
  while (guard < 100000) {
    const invoiceNumber = `${prefix}${formatInvoiceSequence(candidate, numberWidth)}`;
    if (!usedNumbers.has(normalizeInvoiceNumberKey(invoiceNumber))) return invoiceNumber;
    candidate += 1;
    guard += 1;
  }
  return `${prefix}${formatInvoiceSequence(candidate, numberWidth)}`;
};

const findDuplicateInvoiceNumber = (invoices, invoiceNumber, excludeId = '') => {
  const normalizedInvoiceNumber = normalizeInvoiceNumberKey(invoiceNumber);
  if (!normalizedInvoiceNumber) return null;
  return (Array.isArray(invoices) ? invoices : []).find((invoice) => {
    if (excludeId && String(invoice?._id || '') === String(excludeId)) return false;
    return normalizeInvoiceNumberKey(invoice?.invoiceNumber) === normalizedInvoiceNumber;
  }) || null;
};

const loadCurrentSettingsForNumbering = async () => {
  const fileSettings = readSettings();
  if (canUseMysql()) {
    try {
      const mysqlSettings = await readSettingsFromMysql();
      const firstNonEmpty = (...values) => {
        for (const value of values) {
          const text = String(value || '').trim();
          if (text) return text;
        }
        return '';
      };
      const firstDefined = (...values) => values.find((value) => value !== undefined && value !== null);
      return sanitizeSettings({
        ...(fileSettings || {}),
        ...(mysqlSettings || {}),
        whatsappApiBaseUrl: firstNonEmpty(mysqlSettings?.whatsappApiBaseUrl, mysqlSettings?.apiBaseUrl, fileSettings.whatsappApiBaseUrl, fileSettings.apiBaseUrl),
        whatsappPhoneNumber: firstNonEmpty(mysqlSettings?.whatsappPhoneNumber, mysqlSettings?.phoneNumber, fileSettings.whatsappPhoneNumber, fileSettings.phoneNumber),
        whatsappInstanceId: firstNonEmpty(mysqlSettings?.whatsappInstanceId, mysqlSettings?.whatsappPhoneNumberId, mysqlSettings?.instanceId, fileSettings.whatsappInstanceId, fileSettings.whatsappPhoneNumberId, fileSettings.instanceId),
        whatsappPhoneNumberId: firstNonEmpty(mysqlSettings?.whatsappPhoneNumberId, mysqlSettings?.whatsappInstanceId, mysqlSettings?.instanceId, fileSettings.whatsappPhoneNumberId, fileSettings.whatsappInstanceId, fileSettings.instanceId),
        whatsappAccessToken: firstNonEmpty(mysqlSettings?.whatsappAccessToken, mysqlSettings?.accessToken, fileSettings.whatsappAccessToken, fileSettings.accessToken),
        whatsappProviderType: firstNonEmpty(mysqlSettings?.whatsappProviderType, mysqlSettings?.providerType, fileSettings.whatsappProviderType, fileSettings.providerType).toLowerCase(),
        whatsappApiActive: firstDefined(mysqlSettings?.whatsappApiActive, mysqlSettings?.whatsappActive, mysqlSettings?.active, fileSettings.whatsappApiActive, fileSettings.whatsappActive, fileSettings.active),
        whatsappTestNumber: firstNonEmpty(mysqlSettings?.whatsappTestNumber, fileSettings.whatsappTestNumber)
      });
    } catch (error) {
      console.error('Failed to load settings from MySQL for invoice numbering, using JSON fallback:', error.message);
    }
  }
  return fileSettings;
};

const loadRuntimeEmailSettings = async () => {
  if (canUseMysql()) {
    try {
      return await withMysqlConnection(async (conn) => {
        await ensureAppSettingsTable(conn);
        const [rows] = await conn.query(
          'SELECT setting_value FROM app_settings WHERE setting_key = ? LIMIT 1',
          [APP_SETTINGS_KEY_MAIN]
        );
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) return {};
        const raw = row.setting_value;
        if (!raw) return {};
        if (typeof raw === 'string') {
          try { return normalizeEmailSettings(JSON.parse(raw)); } catch { return {}; }
        }
        if (typeof raw === 'object') return normalizeEmailSettings(raw);
        return {};
      });
    } catch (error) {
      console.error('Failed to load runtime email settings from MySQL, using JSON fallback:', error.message);
    }
  }
  return normalizeEmailSettings(readSettings());
};

const updateSettingsNextInvoiceNumber = async (usedInvoiceNumber, settings, invoiceType = 'GST') => {
  const { prefix, invoiceType: normalizedType } = getInvoiceNumberConfig(settings, invoiceType);
  const seq = extractInvoiceSequence(usedInvoiceNumber, prefix);
  if (!Number.isFinite(seq)) return;
  const nextValue = normalizedType === 'NON GST'
    ? Math.max(1, Number(settings.nonGstInvoiceNextNumber || defaultSettings.nonGstInvoiceNextNumber))
    : Math.max(1, Number(settings.gstInvoiceNextNumber || settings.invoiceNextNumber || defaultSettings.gstInvoiceNextNumber));
  if (seq >= nextValue) {
    const updated = {
      ...settings,
      ...(normalizedType === 'NON GST'
        ? { nonGstInvoiceNextNumber: seq + 1 }
        : {
            gstInvoiceNextNumber: seq + 1,
            invoiceNextNumber: seq + 1
          })
    };
    if (canUseMysql()) {
      await saveSettingsToMysql(updated);
    } else {
      fs.writeFileSync(settingsFile, JSON.stringify(updated, null, 2));
    }
  }
};
const readLockedSettingsForNumbering = async (conn) => {
  const fileSettings = readSettings();
  let [rows] = await conn.query('SELECT setting_value FROM app_settings WHERE setting_key = ? FOR UPDATE', [APP_SETTINGS_KEY_MAIN]);
  if (!Array.isArray(rows) || rows.length === 0) {
    await conn.query(
      `INSERT INTO app_settings (setting_key, setting_value)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [APP_SETTINGS_KEY_MAIN, JSON.stringify(fileSettings)]
    );
    [rows] = await conn.query('SELECT setting_value FROM app_settings WHERE setting_key = ? FOR UPDATE', [APP_SETTINGS_KEY_MAIN]);
  }
  const raw = rows?.[0]?.setting_value;
  let mysqlSettings = {};
  if (typeof raw === 'string') {
    try { mysqlSettings = JSON.parse(raw); } catch { mysqlSettings = {}; }
  } else if (raw && typeof raw === 'object') {
    mysqlSettings = raw;
  }
  return sanitizeSettings({ ...(fileSettings || {}), ...(mysqlSettings || {}) });
};
const persistLockedSettingsForNumbering = async (conn, settings = {}, usedInvoiceNumber = '', invoiceType = 'GST') => {
  const { prefix, invoiceType: normalizedType } = getInvoiceNumberConfig(settings, invoiceType);
  const seq = extractInvoiceSequence(usedInvoiceNumber, prefix);
  if (!Number.isFinite(seq)) return settings;
  const nextValue = normalizedType === 'NON GST'
    ? Math.max(1, Number(settings.nonGstInvoiceNextNumber || defaultSettings.nonGstInvoiceNextNumber))
    : Math.max(1, Number(settings.gstInvoiceNextNumber || settings.invoiceNextNumber || defaultSettings.gstInvoiceNextNumber));
  if (seq < nextValue) return settings;
  const updated = {
    ...settings,
    ...(normalizedType === 'NON GST'
      ? { nonGstInvoiceNextNumber: seq + 1 }
      : { gstInvoiceNextNumber: seq + 1, invoiceNextNumber: seq + 1 })
  };
  await conn.query(
    `INSERT INTO app_settings (setting_key, setting_value)
     VALUES (?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [APP_SETTINGS_KEY_MAIN, JSON.stringify(updated)]
  );
  return updated;
};
const createNextInvoiceNumberFromLockedMysql = async (conn, settings = {}, invoiceType = 'GST') => {
  const [invoiceRows] = await conn.query('SELECT invoice_number AS invoiceNumber FROM invoices WHERE invoice_number IS NOT NULL');
  return createNextInvoiceNumber(Array.isArray(invoiceRows) ? invoiceRows : [], settings, invoiceType);
};

const sanitizeFileName = (value) => {
  const base = String(value || '').trim().replace(/[^\w.-]+/g, '_');
  return base || `invoice_${Date.now()}`;
};

const buildInvoicePdfFileName = (invoice) => {
  const invoiceNo = sanitizeFileName(invoice?.invoiceNumber || invoice?._id || `INV_${Date.now()}`);
  return `${invoiceNo}.pdf`;
};

const parseMysqlPayloadObject = (raw) => {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return null; }
  }
  if (typeof raw === 'object') return raw;
  return null;
};

const parseMysqlPayloadArray = (raw, fallback = []) => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : fallback;
    } catch {
      return fallback;
    }
  }
  return fallback;
};

const hydrateInvoiceMysqlRow = (row = {}) => {
  const payload = safeJsonObject(row?.payload, {});
  const customShippingAddresses = parseMysqlPayloadArray(
    row?.custom_shipping_addresses ?? payload.customShippingAddresses ?? payload.custom_shipping_addresses,
    []
  );
  const serviceSchedules = parseMysqlPayloadArray(
    row?.service_schedules ?? payload.serviceSchedules ?? payload.service_schedules,
    []
  );
  const externalId = String(row?.external_id || payload._id || row?.id || '').trim();
  const invoiceDate = String(row?.invoice_date ?? payload.date ?? payload.invoice_date ?? '').trim();
  const dueDate = String(row?.due_date ?? payload.dueDate ?? payload.due_date ?? '').trim();
  return {
    ...payload,
    ...row,
    _id: String(externalId || payload._id || '').trim(),
    customerId: String(row?.customer_external_id ?? payload.customerId ?? payload.customer_external_id ?? '').trim(),
    customerName: String(row?.customer_name ?? payload.customerName ?? payload.customer_name ?? '').trim(),
    customerType: String(row?.customer_type ?? payload.customerType ?? payload.customer_type ?? 'New').trim() || 'New',
    leadSource: String(row?.lead_source ?? payload.leadSource ?? payload.lead_source ?? '').trim(),
    invoiceNumber: String(row?.invoice_number ?? payload.invoiceNumber ?? payload.invoice_number ?? '').trim(),
    invoiceType: String(row?.invoice_type ?? payload.invoiceType ?? payload.invoice_type ?? '').trim(),
    status: String(row?.invoice_status ?? payload.status ?? payload.invoice_status ?? '').trim(),
    date: invoiceDate,
    dueDate,
    total: payload.total ?? row?.total_amount ?? payload.amount ?? 0,
    amount: payload.amount ?? row?.total_amount ?? 0,
    balanceDue: payload.balanceDue ?? row?.balance_due ?? 0,
    billingAddressSource: String(row?.billing_address_source ?? payload.billingAddressSource ?? payload.billing_address_source ?? payload.billingAddressSource ?? 'billing').trim() || 'billing',
    shippingAddressSource: String(row?.shipping_address_source ?? payload.shippingAddressSource ?? payload.shipping_address_source ?? payload.shippingAddressSource ?? 'shipping').trim() || 'shipping',
    billingAddressText: String(row?.billing_address_text ?? payload.billingAddressText ?? payload.billing_address_text ?? '').trim(),
    shippingAddressText: String(row?.shipping_address_text ?? payload.shippingAddressText ?? payload.shipping_address_text ?? '').trim(),
    customShippingAddresses,
    serviceScheduleDefaultTime: String(row?.service_schedule_default_time ?? payload.serviceScheduleDefaultTime ?? payload.service_schedule_default_time ?? '10:00').trim() || '10:00',
    serviceSchedules,
    customerPremiseId: String(row?.customer_premise_id ?? payload.customerPremiseId ?? payload.customer_premise_id ?? '').trim(),
    premiseLabel: String(row?.premise_label ?? payload.premiseLabel ?? payload.premise_label ?? '').trim(),
    premiseAddress: String(row?.premise_address ?? payload.premiseAddress ?? payload.premise_address ?? '').trim(),
    premiseAreaName: String(row?.premise_area_name ?? payload.premiseAreaName ?? payload.premise_area_name ?? '').trim(),
    premiseCity: String(row?.premise_city ?? payload.premiseCity ?? payload.premise_city ?? '').trim(),
    premiseState: String(row?.premise_state ?? payload.premiseState ?? payload.premise_state ?? '').trim(),
    premisePincode: String(row?.premise_pincode ?? payload.premisePincode ?? payload.premise_pincode ?? '').trim(),
    premiseGoogleMapUrl: String(row?.premise_google_map_url ?? payload.premiseGoogleMapUrl ?? payload.premise_google_map_url ?? '').trim(),
    discount: toNumber(payload.discount ?? row?.discount, 0),
    roundOff: toNumber(payload.roundOff ?? row?.round_off, 0)
  };
};

const ensureInvoiceMysqlColumns = onceAsync(async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  try {
    await conn.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS service_schedule_default_time VARCHAR(10) NULL DEFAULT \'10:00\'');
    await conn.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS service_schedules JSON NULL');
    await conn.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS discount DECIMAL(12,2) NULL DEFAULT 0');
    await conn.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS round_off DECIMAL(12,2) NULL DEFAULT 0');
    await conn.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS customer_type VARCHAR(80) NULL DEFAULT \'New\'');
    await conn.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS lead_source VARCHAR(120) NULL');
    await conn.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS service_relationship_type VARCHAR(30) NULL');
    await conn.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS renewal_eligible TINYINT(1) NULL');
    await conn.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS contract_duration_value INT NULL');
    await conn.query('ALTER TABLE invoices ADD COLUMN IF NOT EXISTS contract_duration_unit VARCHAR(20) NULL');
  } catch (_error) {
    const [cols] = await conn.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME='invoices'");
    const names = new Set((cols || []).map((c) => String(c.COLUMN_NAME || '')));
    if (!names.has('service_schedule_default_time')) await conn.query('ALTER TABLE invoices ADD COLUMN service_schedule_default_time VARCHAR(10) NULL DEFAULT \'10:00\'');
    if (!names.has('service_schedules')) await conn.query('ALTER TABLE invoices ADD COLUMN service_schedules JSON NULL');
    if (!names.has('discount')) await conn.query('ALTER TABLE invoices ADD COLUMN discount DECIMAL(12,2) NULL DEFAULT 0');
    if (!names.has('round_off')) await conn.query('ALTER TABLE invoices ADD COLUMN round_off DECIMAL(12,2) NULL DEFAULT 0');
    if (!names.has('customer_type')) await conn.query('ALTER TABLE invoices ADD COLUMN customer_type VARCHAR(80) NULL DEFAULT \'New\'');
    if (!names.has('lead_source')) await conn.query('ALTER TABLE invoices ADD COLUMN lead_source VARCHAR(120) NULL');
    if (!names.has('service_relationship_type')) await conn.query('ALTER TABLE invoices ADD COLUMN service_relationship_type VARCHAR(30) NULL');
    if (!names.has('renewal_eligible')) await conn.query('ALTER TABLE invoices ADD COLUMN renewal_eligible TINYINT(1) NULL');
    if (!names.has('contract_duration_value')) await conn.query('ALTER TABLE invoices ADD COLUMN contract_duration_value INT NULL');
    if (!names.has('contract_duration_unit')) await conn.query('ALTER TABLE invoices ADD COLUMN contract_duration_unit VARCHAR(20) NULL');
  }
});

const loadInvoicesForContext = async () => {
  try {
    const mysqlRows = await withMysqlConnection(async (conn) => {
      await ensureInvoiceMysqlColumns(conn);
      const [rows] = await conn.query(`
        SELECT
          external_id, customer_external_id, customer_name, invoice_number, invoice_type, invoice_status,
          invoice_date, due_date, total_amount, balance_due, customer_type, lead_source, service_relationship_type, renewal_eligible, contract_duration_value, contract_duration_unit, service_schedule_default_time, service_schedules, discount, round_off,
          billing_address_source, shipping_address_source,
          billing_address_text, shipping_address_text, custom_shipping_addresses, customer_premise_id,
          premise_label, premise_address, premise_area_name, premise_city, premise_state, premise_pincode,
          premise_google_map_url, payload
        FROM invoices
        ORDER BY id DESC
      `);
      return Array.isArray(rows) ? rows : [];
    });
    const parsed = (Array.isArray(mysqlRows) ? mysqlRows : [])
      .map((row) => hydrateInvoiceMysqlRow(row))
      .filter(Boolean);
    if (parsed.length > 0) return parsed;
  } catch (error) {
    console.error('Invoice context MySQL load failed, using JSON fallback:', error.message);
  }
  return readJsonFile(invoicesFile, []);
};

const loadCustomersForContext = async () => {
  try {
    const mysqlRows = await withMysqlConnection(async (conn) => {
      const [rows] = await conn.query('SELECT id, external_id, billing_address, shipping_address, area_name, city, billing_state, shipping_state, state, pincode, payload FROM customers ORDER BY id DESC');
      return Array.isArray(rows) ? rows : [];
    });
    const parsed = (Array.isArray(mysqlRows) ? mysqlRows : [])
      .map((row) => hydrateCustomerMysqlRow(row))
      .filter(Boolean);
    if (parsed.length > 0) return parsed;
  } catch (error) {
    console.error('Customer context MySQL load failed, using JSON fallback:', error.message);
  }
  return readJsonFile(customersFile, []);
};

const renewalCustomerKey = (value) => String(value ?? '').trim();
const renewalCustomerNameKey = (value) => String(value ?? '').trim().toLowerCase();
const resolveCustomerForInvoice = (invoice = {}, customers = []) => {
  const invoiceCustomerId = renewalCustomerKey(invoice.customerId || invoice.customer_external_id || invoice.customerExternalId);
  const invoiceCustomerName = renewalCustomerNameKey(invoice.customerName || invoice.customer_name);
  const list = Array.isArray(customers) ? customers : [];
  if (invoiceCustomerId) {
    return list.find((entry) => [
      entry?._id,
      entry?.external_id,
      entry?.externalId,
      entry?.customerId,
      entry?.id
    ].some((candidate) => renewalCustomerKey(candidate) === invoiceCustomerId)) || {};
  }
  if (!invoiceCustomerName) return {};
  return list.find((entry) => renewalCustomerNameKey(entry?.displayName || entry?.name || entry?.customerName) === invoiceCustomerName) || {};
};

const resolveInvoiceContext = async (invoiceId) => {
  const invoices = await loadInvoicesForContext();
  const invoiceReference = normalizePdfReference(invoiceId);
  const invoice = findInvoiceByPdfReference(invoices, invoiceReference);
  if (!invoice) return null;

  const customers = await loadCustomersForContext();
  const customer = resolveCustomerForInvoice(invoice, customers) || null;

  const settings = await loadCurrentSettingsForNumbering();

  return {
    invoice,
    customer,
    settings
  };
};

const normalizeWhatsappPhone = (raw) => {
  const digits = normalizeIndianMobileNumber(raw);
  if (/^\d{10}$/.test(digits)) return `91${digits}`;
  return '';
};

const sendPasswordResetOtpEmail = async ({ settings, recipient, otp }) => {
  await sendEmailMessage({
    loadSettings: loadRuntimeEmailSettings,
    to: recipient,
    subject: 'SKUAS CRM Password Reset OTP',
    textBody: `Your SKUAS CRM password reset OTP is ${otp}. It will expire in 10 minutes.`,
    htmlBody: `<p>Your SKUAS CRM password reset OTP is <b>${otp}</b>.</p><p>This OTP will expire in 10 minutes.</p>`
  });
};

const resolveWhatsappConfig = (settings = {}) => {
  const baseUrl = String(settings.whatsappApiBaseUrl || settings.apiBaseUrl || '').trim();
  const accessToken = settings.whatsappAccessToken || process.env.WHATSAPP_ACCESS_TOKEN || '';
  const phoneNumberId = settings.whatsappInstanceId || settings.whatsappPhoneNumberId || process.env.WHATSAPP_PHONE_NUMBER_ID || '';
  const configuredProviderType = String(settings.whatsappProviderType || settings.providerType || '').trim().toLowerCase();
  const providerType = configuredProviderType === 'meta'
    ? 'meta'
    : configuredProviderType === 'deropo'
      ? 'deropo'
      : configuredProviderType === 'custom' && baseUrl && accessToken && !phoneNumberId
        ? 'deropo'
        : configuredProviderType || (baseUrl ? 'deropo' : 'meta');
  return {
    apiVersion: settings.whatsappApiVersion || process.env.WHATSAPP_API_VERSION || 'v23.0',
    providerType,
    baseUrl,
    phoneNumber: String(settings.whatsappPhoneNumber || settings.phoneNumber || '').trim(),
    phoneNumberId,
    accessToken
  };
};

const resolveInvoiceTotalAmount = (invoice = {}) => toNumber(
  invoice.total
  ?? invoice.amount
  ?? invoice.totalAmount
  ?? invoice.total_amount
  ?? invoice.grandTotal
  ?? invoice.grand_total
  ?? invoice.invoiceAmount
  ?? invoice.invoice_amount,
  0
);

const formatTemplateAmount = (value) => {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount)) return '0';
  const formatted = amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return formatted.endsWith('.00') ? formatted.slice(0, -3) : formatted;
};

const buildDefaultShareMessage = (invoice, settings) => {
  const totalAmount = resolveInvoiceTotalAmount(invoice);
  const lines = [
    `${settings.companyName || 'Service Team'} Invoice`,
    `Invoice No: ${invoice.invoiceNumber || '-'}`,
    `Invoice Date: ${formatDate(invoice.date)}`,
    `Total Amount: ${formatINR(totalAmount)}`,
    `Balance Due: ${formatINR(invoice.balanceDue || 0)}`
  ];
  if (settings.companyWebsite) lines.push(`Website: ${settings.companyWebsite}`);
  return lines.join('\n');
};

const getInvoiceEmailTemplate = (preferredType = 'invoice_send') => {
  const templates = ensureDefaultEmailTemplates(readJsonFile(emailTemplatesFile, []));
  const requestedType = String(preferredType || '').trim().toLowerCase();
  return (
    (requestedType
      ? templates.find((entry) => entry.isActive && String(entry.templateType || '').trim().toLowerCase() === requestedType)
        || templates.find((entry) => String(entry.templateType || '').trim().toLowerCase() === requestedType)
      : null)
    || templates.find((entry) => entry.isActive && String(entry.templateType || '').trim().toLowerCase() === 'invoice_send')
    || templates.find((entry) => String(entry.templateType || '').trim().toLowerCase() === 'invoice_send')
    || templates.find((entry) => entry.isActive && String(entry.templateType || '').trim().toLowerCase() === 'custom_email')
    || templates[0]
    || null
  );
};

const renewalStatusOptions = new Set(['Upcoming', 'Contacted', 'Follow-up', 'Confirmed', 'Renewed', 'Lost']);
const renewalPaymentStatusOptions = new Set(['Pending', 'Paid', 'Partial']);
const renewalReminderChannels = new Set(['whatsapp', 'email', 'sms']);

const normalizeRenewalStatus = (value, fallback = 'Upcoming') => {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'upcoming') return 'Upcoming';
  if (raw === 'contacted') return 'Contacted';
  if (raw === 'follow-up' || raw === 'followup') return 'Follow-up';
  if (raw === 'confirmed') return 'Confirmed';
  if (raw === 'renewed') return 'Renewed';
  if (raw === 'lost') return 'Lost';
  return renewalStatusOptions.has(fallback) ? fallback : 'Upcoming';
};

const normalizeRenewalPaymentStatus = (value, fallback = 'Pending') => {
  const raw = String(value || '').trim().toLowerCase();
  if (raw === 'pending') return 'Pending';
  if (raw === 'paid') return 'Paid';
  if (raw === 'partial') return 'Partial';
  return renewalPaymentStatusOptions.has(fallback) ? fallback : 'Pending';
};

const normalizeReminderChannelList = (value) => {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const next = [];
  value.forEach((entry) => {
    const channel = String(entry || '').trim().toLowerCase();
    if (!renewalReminderChannels.has(channel) || seen.has(channel)) return;
    seen.add(channel);
    next.push(channel);
  });
  return next;
};

const toDateInputSafe = (value) => {
  const parsed = parseDateOnly(value);
  if (!parsed) return '';
  return formatDateInput(parsed);
};

const getExpiryBucket = (daysToExpiry) => {
  if (!Number.isFinite(daysToExpiry)) return 'later';
  if (daysToExpiry < 0) return 'expired';
  if (daysToExpiry === 0) return 'today';
  if (daysToExpiry <= 7) return '7_days';
  if (daysToExpiry <= 15) return '15_days';
  if (daysToExpiry <= 30) return '30_days';
  return 'later';
};

const deriveInvoiceContractWindow = (invoice) => {
  const lines = Array.isArray(invoice?.items) && invoice.items.length > 0 ? invoice.items : [{}];
  const startCandidates = lines
    .map((line) => line?.contractStartDate || line?.serviceStartDate || invoice?.servicePeriodStart || invoice?.date)
    .filter(Boolean);
  const endCandidates = lines
    .map((line) => line?.contractEndDate || line?.serviceEndDate || line?.renewalDate || invoice?.servicePeriodEnd || invoice?.dueDate)
    .filter(Boolean);
  let firstServiceType = '';

  lines.forEach((line) => {
    if (!firstServiceType) firstServiceType = String(line?.itemName || line?.name || '').trim();
    const explicitEnd = line?.contractEndDate || line?.serviceEndDate || line?.renewalDate;
    if (!explicitEnd) {
      const builtEnd = buildContractEndDate(line?.contractStartDate || line?.serviceStartDate || '', line?.contractPeriod || '');
      if (builtEnd) endCandidates.push(builtEnd);
    }
  });

  const starts = startCandidates.map(parseDateOnly).filter(Boolean);
  const ends = endCandidates.map(parseDateOnly).filter(Boolean);
  const startDate = starts.length > 0 ? new Date(Math.min(...starts.map((entry) => entry.getTime()))) : null;
  const endDate = ends.length > 0 ? new Date(Math.max(...ends.map((entry) => entry.getTime()))) : startDate;

  return {
    contractStartDate: startDate ? formatDateInput(startDate) : '',
    contractEndDate: endDate ? formatDateInput(endDate) : '',
    serviceType: firstServiceType || 'General Pest Control'
  };
};

const createRenewalRecordBase = (invoice) => ({
  _id: `REN-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
  invoiceId: String(invoice?._id || ''),
  invoiceNumber: String(invoice?.invoiceNumber || ''),
  customerId: String(invoice?.customerId || ''),
  customerName: String(invoice?.customerName || ''),
  status: 'Upcoming',
  followUpNotes: [],
  lostReason: '',
  reminderPlan: {
    autoEnabled: false,
    channels: [],
    nextReminderDate: ''
  },
  reminderLogs: [],
  quotation: null,
  convertedInvoiceId: '',
  technicianAssignments: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString()
});

const normalizeFollowUpNotes = (value) => {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => ({
      _id: String(entry?._id || `NOTE-${Date.now()}-${Math.floor(Math.random() * 10000)}`),
      note: String(entry?.note || '').trim(),
      createdAt: String(entry?.createdAt || new Date().toISOString()),
      createdBy: String(entry?.createdBy || 'System')
    }))
    .filter((entry) => entry.note);
};

const buildRenewalDataset = () => {
  const invoices = readJsonFile(invoicesFile, []);
  const customers = readJsonFile(customersFile, []);
  const jobs = readJsonFile(jobsFile, []);
  const payments = readJsonFile(paymentsFile, []);
  const storedRecords = readJsonFile(renewalsFile, []);
  const normalizedStoredRecords = [];
  let storedRecordsChanged = false;
  storedRecords.forEach((entry) => {
    const cleaned = cleanRenewalStoredAddressRecord(entry);
    normalizedStoredRecords.push(cleaned.record);
    if (cleaned.changed) storedRecordsChanged = true;
  });
  if (storedRecordsChanged) saveRenewalRecords(normalizedStoredRecords);
  const today = parseDateOnly(new Date());
  const customerById = new Map();
  const customerByName = new Map();

  customers.forEach((customer) => {
    const id = String(customer?._id || '').trim();
    const name = String(customer?.displayName || customer?.name || '').trim().toLowerCase();
    if (id) customerById.set(id, customer);
    if (name && !customerByName.has(name)) customerByName.set(name, customer);
  });

  const renewalByInvoiceId = new Map();
  normalizedStoredRecords.forEach((entry) => {
    const invoiceId = String(entry?.invoiceId || '').trim();
    if (!invoiceId) return;
    renewalByInvoiceId.set(invoiceId, entry);
  });

  const list = invoices.map((invoice) => {
    const invoiceId = String(invoice?._id || '').trim();
    const customer = customerById.get(String(invoice?.customerId || '').trim())
      || customerByName.get(String(invoice?.customerName || '').trim().toLowerCase())
      || null;
    const window = deriveInvoiceContractWindow(invoice);
    const endDate = parseDateOnly(window.contractEndDate);
    const daysToExpiry = endDate && today
      ? Math.round((endDate.getTime() - today.getTime()) / 86400000)
      : Number.POSITIVE_INFINITY;
    const expiryBucket = getExpiryBucket(daysToExpiry);
    const totalAmount = toNumber(invoice?.total ?? invoice?.amount, 0);
    const balanceDue = toNumber(invoice?.balanceDue, totalAmount);
    const paidFromPayments = payments.reduce((sum, payment) => {
      if (String(payment?.invoiceId || '') !== invoiceId) return sum;
      return sum + toNumber(payment?.amount, 0);
    }, 0);
    const paidAmount = Math.max(0, Math.max(totalAmount - balanceDue, paidFromPayments));
    const paymentStatus = balanceDue <= 0 || paidAmount >= totalAmount
      ? 'Paid'
      : paidAmount > 0
        ? 'Partial'
        : 'Pending';

    const assignedTechMap = new Map();
    jobs.forEach((job) => {
      const sameInvoice = String(job?.contractId || '') === invoiceId
        || String(job?.contractNumber || '').trim().toLowerCase() === String(invoice?.invoiceNumber || '').trim().toLowerCase();
      if (!sameInvoice) return;
      const techNames = Array.isArray(job?.technicianAssignments) && job.technicianAssignments.length > 0
        ? job.technicianAssignments
        : [job?.technicianName];
      techNames
        .map((techName) => String(techName || '').trim())
        .filter(Boolean)
        .forEach((techName) => {
          assignedTechMap.set(techName.toLowerCase(), techName);
        });
    });
    const assignedTechnicians = Array.from(assignedTechMap.values());

    const stored = renewalByInvoiceId.get(invoiceId);
    const normalizedStoredStatus = normalizeRenewalStatus(
      stored?.status,
      String(invoice?.status || '').trim().toLowerCase().includes('renew')
        ? 'Renewed'
        : 'Upcoming'
    );
    const followUpNotes = normalizeFollowUpNotes(stored?.followUpNotes);
    const reminderLogs = Array.isArray(stored?.reminderLogs) ? stored.reminderLogs : [];
    const reminderPlan = stored?.reminderPlan && typeof stored.reminderPlan === 'object'
      ? {
          autoEnabled: Boolean(stored.reminderPlan.autoEnabled),
          channels: normalizeReminderChannelList(stored.reminderPlan.channels),
          nextReminderDate: toDateInputSafe(stored.reminderPlan.nextReminderDate)
        }
      : { autoEnabled: false, channels: [], nextReminderDate: '' };

    return {
      _id: String(stored?._id || `REN-VIRTUAL-${invoiceId}`),
      invoiceId,
      invoiceNumber: String(invoice?.invoiceNumber || ''),
      customerId: String(invoice?.customerId || ''),
      customerName: String(invoice?.customerName || customer?.displayName || customer?.name || ''),
      mobileNumber: String(customer?.mobileNumber || customer?.workPhone || ''),
      email: String(customer?.emailId || customer?.email || ''),
      whatsappNumber: String(customer?.whatsappNumber || customer?.mobileNumber || customer?.workPhone || ''),
      contractStartDate: window.contractStartDate,
      contractEndDate: window.contractEndDate,
      expiryBucket,
      daysToExpiry,
      serviceType: String(stored?.serviceType || window.serviceType || 'General Pest Control'),
      status: normalizedStoredStatus,
      paymentStatus: normalizeRenewalPaymentStatus(stored?.paymentStatus, paymentStatus),
      totalAmount: Number(totalAmount.toFixed(2)),
      paidAmount: Number(paidAmount.toFixed(2)),
      balanceDue: Number(balanceDue.toFixed(2)),
      followUpNotes,
      lostReason: String(stored?.lostReason || '').trim(),
      reminderPlan,
      reminderLogs,
      quotation: stored?.quotation || null,
      convertedInvoiceId: String(stored?.convertedInvoiceId || ''),
      technicianAssignments: Array.isArray(stored?.technicianAssignments) && stored.technicianAssignments.length > 0
        ? stored.technicianAssignments
        : assignedTechnicians,
      lastReminderAt: String(stored?.lastReminderAt || ''),
      createdAt: String(stored?.createdAt || invoice?.createdAt || ''),
      updatedAt: String(stored?.updatedAt || invoice?.updatedAt || invoice?.createdAt || '')
    };
  });

  return { list, invoices, customers, jobs, payments, storedRecords };
};

const saveRenewalRecords = (records) => {
  fs.writeFileSync(renewalsFile, JSON.stringify(records, null, 2));
};

let renewalAddressCleanupPromise = null;
const cleanupStoredRenewalAddresses = async () => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  if (renewalAddressCleanupPromise) return renewalAddressCleanupPromise;
  renewalAddressCleanupPromise = (async () => {
    if (canUseMysql()) {
      await withMysqlConnection(async (conn) => {
        await ensureRenewalTables(conn);
        const [rows] = await conn.query('SELECT id, address, customer_name, payload FROM renewals');
        for (const row of Array.isArray(rows) ? rows : []) {
          const cleaned = cleanRenewalStoredAddressRecord({
            ...row,
            payload: parseMysqlPayloadObject(row.payload) || {}
          });
          if (!cleaned.changed) continue;
          await conn.query(
            'UPDATE renewals SET address = ?, payload = ? WHERE id = ?',
            [
              cleaned.record.address || null,
              JSON.stringify(cleaned.record.payload || {}),
              row.id
            ]
          );
        }
      });
      return;
    }

    const records = readJsonFile(renewalsFile, []);
    const cleanedRecords = [];
    let changed = false;
    records.forEach((record) => {
      const cleaned = cleanRenewalStoredAddressRecord(record);
      cleanedRecords.push(cleaned.record);
      if (cleaned.changed) changed = true;
    });
    if (changed) saveRenewalRecords(cleanedRecords);
  })().catch((error) => {
    renewalAddressCleanupPromise = null;
    console.error('Failed to clean renewal addresses:', error.message);
  });
  return renewalAddressCleanupPromise;
};

const appendFollowUpNote = (record, note, createdBy = 'System') => {
  const text = String(note || '').trim();
  if (!text) return record;
  const existing = normalizeFollowUpNotes(record?.followUpNotes);
  const next = [
    ...existing,
    {
      _id: `NOTE-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      note: text,
      createdAt: new Date().toISOString(),
      createdBy: String(createdBy || 'System')
    }
  ];
  return {
    ...record,
    followUpNotes: next
  };
};

const readUserMeta = (req) => String(req?.body?.updatedBy || req?.portalUser?.name || 'System');
const insertRenewalAuditLog = async (conn, { renewalId, action, previousValue = null, nextValue = null, req = null }) => {
  await conn.query(
    'INSERT INTO renewal_audit_logs (renewal_id, action, previous_value, next_value, created_by) VALUES (?, ?, ?, ?, ?)',
    [
      renewalId || null,
      String(action || '').trim() || 'renewal_update',
      previousValue == null ? null : JSON.stringify(previousValue),
      nextValue == null ? null : JSON.stringify(nextValue),
      readUserMeta(req)
    ]
  );
};

const syncInvoiceToMysqlOnConnection = async (conn, invoice, { ensureSchema = true } = {}) => {
  if (!conn || !invoice || !invoice._id) return;
  const renewalClass = classifyRenewalSource(invoice);
  if (ensureSchema) {
    await ensureCustomerPremisesInfrastructure(conn);
    await ensureInvoiceMysqlColumns(conn);
  }
    await conn.query(
      `INSERT INTO invoices (
        external_id, customer_external_id, customer_name, invoice_number, invoice_type, invoice_status,
        invoice_date, due_date, total_amount, balance_due, customer_type, lead_source, service_relationship_type, renewal_eligible, contract_duration_value, contract_duration_unit, billing_address_source, shipping_address_source,
        billing_address_text, shipping_address_text, custom_shipping_addresses,
        customer_premise_id, premise_label, premise_address, premise_area_name, premise_city, premise_state,
        premise_pincode, premise_google_map_url, service_schedule_default_time, service_schedules, discount, round_off, payload, source_created_at, source_updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        customer_external_id=VALUES(customer_external_id),
        customer_name=VALUES(customer_name),
        invoice_number=VALUES(invoice_number),
        invoice_type=VALUES(invoice_type),
        invoice_status=VALUES(invoice_status),
        invoice_date=VALUES(invoice_date),
        due_date=VALUES(due_date),
        total_amount=VALUES(total_amount),
        balance_due=VALUES(balance_due),
        customer_type=VALUES(customer_type),
        lead_source=VALUES(lead_source),
        service_relationship_type=VALUES(service_relationship_type),
        renewal_eligible=VALUES(renewal_eligible),
        contract_duration_value=VALUES(contract_duration_value),
        contract_duration_unit=VALUES(contract_duration_unit),
        billing_address_source=VALUES(billing_address_source),
        shipping_address_source=VALUES(shipping_address_source),
        billing_address_text=VALUES(billing_address_text),
        shipping_address_text=VALUES(shipping_address_text),
        custom_shipping_addresses=VALUES(custom_shipping_addresses),
        customer_premise_id=VALUES(customer_premise_id),
        premise_label=VALUES(premise_label),
        premise_address=VALUES(premise_address),
        premise_area_name=VALUES(premise_area_name),
        premise_city=VALUES(premise_city),
        premise_state=VALUES(premise_state),
        premise_pincode=VALUES(premise_pincode),
        premise_google_map_url=VALUES(premise_google_map_url),
        service_schedule_default_time=VALUES(service_schedule_default_time),
        service_schedules=VALUES(service_schedules),
        discount=VALUES(discount),
        round_off=VALUES(round_off),
        payload=VALUES(payload),
        source_created_at=VALUES(source_created_at),
        source_updated_at=VALUES(source_updated_at)`,
      [
        invoice._id,
        invoice.customerId || null,
        invoice.customerName || null,
        invoice.invoiceNumber || null,
        invoice.invoiceType || null,
        invoice.status || null,
        invoice.date || null,
        invoice.dueDate || null,
        toNumber(invoice.total ?? invoice.amount, 0),
        toNumber(invoice.balanceDue, 0),
        invoice.customerType || 'New',
        invoice.leadSource || null,
        renewalClass.relationshipType,
        renewalClass.renewalEligible ? 1 : 0,
        renewalClass.durationValue || null,
        renewalClass.durationUnit || null,
        invoice.billingAddressSource || null,
        invoice.shippingAddressSource || null,
        invoice.billingAddressText || null,
        invoice.shippingAddressText || null,
        JSON.stringify(Array.isArray(invoice.customShippingAddresses) ? invoice.customShippingAddresses : []),
        invoice.customerPremiseId || invoice.customer_premise_id || null,
        invoice.premiseLabel || invoice.premise_label || null,
        invoice.premiseAddress || invoice.premise_address || invoice.billingAddressText || null,
        invoice.premiseAreaName || invoice.premise_area_name || null,
        invoice.premiseCity || invoice.premise_city || null,
        invoice.premiseState || invoice.premise_state || null,
        invoice.premisePincode || invoice.premise_pincode || null,
        invoice.premiseGoogleMapUrl || invoice.premise_google_map_url || null,
        String(invoice.serviceScheduleDefaultTime || '10:00').trim() || '10:00',
        JSON.stringify(Array.isArray(invoice.serviceSchedules) ? invoice.serviceSchedules : []),
        toNumber(invoice.discount, 0),
        toNumber(invoice.roundOff, 0),
        JSON.stringify(invoice),
        invoice.createdAt ? new Date(invoice.createdAt).toISOString().slice(0, 19).replace('T', ' ') : null,
        new Date().toISOString().slice(0, 19).replace('T', ' ')
      ]
    );

    await conn.query('DELETE FROM invoice_items WHERE invoice_external_id = ?', [invoice._id]);
    const items = Array.isArray(invoice.items) ? invoice.items : [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] || {};
      await conn.query(
        `INSERT INTO invoice_items (
          invoice_external_id, line_index, item_id, item_name, description, quantity, rate, tax_rate, amount, payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          invoice._id,
          i,
          item.itemId || null,
          item.itemName || item.name || null,
          item.description || null,
          toNumber(item.quantity, 0),
          toNumber(item.rate, 0),
          toNumber(item.taxRate, 0),
          toNumber(item.amount, toNumber(item.quantity, 0) * toNumber(item.rate, 0)),
          JSON.stringify(item)
        ]
      );
    }
};

const syncInvoiceToMysql = async (invoice) => {
  if (!invoice || !invoice._id) return;
  await withMysqlConnection(async (conn) => {
    await syncInvoiceToMysqlOnConnection(conn, invoice, { ensureSchema: true });
  });
};

const syncJobToMysql = async (job) => {
  if (!job || !job._id) return;
  const toMysqlDateTimeOrNull = (value) => {
    if (!value) return null;
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.toISOString().slice(0, 19).replace('T', ' ');
  };
  await withMysqlConnection(async (conn) => {
    await ensureJobsGoogleColumns(conn);
    await ensureCustomerPremisesInfrastructure(conn);
    if (!guardedStartup) {
      try {
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS customer_external_id VARCHAR(80) NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS invoice_external_id VARCHAR(80) NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS job_number VARCHAR(120) NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS service_name VARCHAR(255) NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS service_type VARCHAR(120) NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS customer_representative_name VARCHAR(255) NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS customer_representative_mobile VARCHAR(50) NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS area_name VARCHAR(255) NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS scheduled_date DATE NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS scheduled_time VARCHAR(40) NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS source_created_at DATETIME NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS source_updated_at DATETIME NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS before_photo_url TEXT NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS after_photo_url TEXT NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS customer_signature_url LONGTEXT NULL');
        await conn.query('ALTER TABLE jobs ADD COLUMN IF NOT EXISTS technician_signature_url LONGTEXT NULL');
      } catch (_error) {
        const [cols] = await conn.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME='jobs'");
        const names = new Set((cols || []).map((c) => String(c.COLUMN_NAME || '')));
        if (!names.has('customer_external_id')) await conn.query('ALTER TABLE jobs ADD COLUMN customer_external_id VARCHAR(80) NULL');
        if (!names.has('invoice_external_id')) await conn.query('ALTER TABLE jobs ADD COLUMN invoice_external_id VARCHAR(80) NULL');
        if (!names.has('job_number')) await conn.query('ALTER TABLE jobs ADD COLUMN job_number VARCHAR(120) NULL');
        if (!names.has('service_name')) await conn.query('ALTER TABLE jobs ADD COLUMN service_name VARCHAR(255) NULL');
        if (!names.has('service_type')) await conn.query('ALTER TABLE jobs ADD COLUMN service_type VARCHAR(120) NULL');
        if (!names.has('customer_representative_name')) await conn.query('ALTER TABLE jobs ADD COLUMN customer_representative_name VARCHAR(255) NULL');
        if (!names.has('customer_representative_mobile')) await conn.query('ALTER TABLE jobs ADD COLUMN customer_representative_mobile VARCHAR(50) NULL');
        if (!names.has('area_name')) await conn.query('ALTER TABLE jobs ADD COLUMN area_name VARCHAR(255) NULL');
        if (!names.has('scheduled_date')) await conn.query('ALTER TABLE jobs ADD COLUMN scheduled_date DATE NULL');
        if (!names.has('scheduled_time')) await conn.query('ALTER TABLE jobs ADD COLUMN scheduled_time VARCHAR(40) NULL');
        if (!names.has('source_created_at')) await conn.query('ALTER TABLE jobs ADD COLUMN source_created_at DATETIME NULL');
        if (!names.has('source_updated_at')) await conn.query('ALTER TABLE jobs ADD COLUMN source_updated_at DATETIME NULL');
        if (!names.has('before_photo_url')) await conn.query('ALTER TABLE jobs ADD COLUMN before_photo_url TEXT NULL');
        if (!names.has('after_photo_url')) await conn.query('ALTER TABLE jobs ADD COLUMN after_photo_url TEXT NULL');
        if (!names.has('customer_signature_url')) await conn.query('ALTER TABLE jobs ADD COLUMN customer_signature_url LONGTEXT NULL');
        if (!names.has('technician_signature_url')) await conn.query('ALTER TABLE jobs ADD COLUMN technician_signature_url LONGTEXT NULL');
      }
    }
    const [existingCols] = await conn.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME='jobs'");
    const columnSet = new Set((existingCols || []).map((c) => String(c.COLUMN_NAME || '').trim()).filter(Boolean));
    const serviceDate = job.scheduledDate || job.serviceDate || null;
    const serviceTime = job.scheduledTime || job.serviceTime || null;
    const candidateValues = {
      external_id: job._id,
      customer_external_id: job.customerId || null,
      customer_id: job.customerId || null,
      invoice_external_id: job.invoiceId || job.contractId || null,
      invoice_id: job.invoiceId || job.contractId || null,
      customer_name: job.customerName || null,
      customer_representative_name: job.customerRepresentativeName || null,
      customer_representative_mobile: job.customerRepresentativeMobile || null,
      job_number: job.jobNumber || null,
      job_card_number: job.jobCardNumber || job.job_card_number || job.jobNumber || null,
      assigned_to: job.technicianName || null,
      technician_name: job.technicianName || null,
      service_name: job.serviceName || null,
      service_type: job.serviceType || job.serviceName || null,
      description: job.serviceInstructions || job.notes || null,
      address: job.address || null,
      area_name: job.areaName || null,
      city: job.city || null,
      state: job.state || null,
      pincode: job.pincode || null,
      scheduled_date: serviceDate,
      service_date: serviceDate,
      scheduled_time: serviceTime,
      service_time: serviceTime,
      service_start_time: toMysqlDateTimeOrNull(job.serviceStartTime || job.service_start_time || job.punchInTime),
      service_end_time: toMysqlDateTimeOrNull(job.serviceEndTime || job.service_end_time || job.punchOutTime),
      status: job.status || null,
      technician_remarks: job.technicianRemarks || job.reviewRemarks || job.remarks || null,
      customer_observation: job.customerObservation || job.customer_observation || null,
      infestation_level: job.infestationLevel || job.infestation_level || null,
      before_photo_url: job.beforePhoto || null,
      after_photo_url: job.afterPhoto || null,
      customer_signature: job.customerSignature || job.customer_signature || job.customer_signature_url || null,
      customer_signature_url: job.customerSignature || job.customer_signature_url || job.customer_signature || null,
      technician_signature: job.technicianSignature || job.technician_signature || job.technician_signature_url || null,
      technician_signature_url: job.technicianSignature || job.technician_signature_url || job.technician_signature || null,
      rat_count: Number.isFinite(Number(job.ratCount || job.rat_count)) ? Number(job.ratCount || job.rat_count) : null,
      rodent_box_count: Number.isFinite(Number(job.rodentBoxCount || job.rodent_box_count)) ? Number(job.rodentBoxCount || job.rodent_box_count) : null,
      rodent_box_location: job.rodentBoxLocation || job.rodent_box_location || null,
      bait_used: job.baitUsed || job.bait_used || null,
      recommendation: job.recommendation || job.technicianRecommendation || null,
      google_task_id: job.google_task_id || null,
      google_calendar_event_id: job.google_calendar_event_id || null,
      google_sync_status: job.google_sync_status || null,
      google_last_synced_at: toMysqlDateTimeOrNull(job.google_last_synced_at),
      customer_premise_id: job.customerPremiseId || job.customer_premise_id || null,
      premise_label: job.premiseLabel || job.premise_label || null,
      premise_address: job.premiseAddress || job.premise_address || job.address || null,
      premise_area_name: job.premiseAreaName || job.premise_area_name || job.areaName || null,
      premise_city: job.premiseCity || job.premise_city || job.city || null,
      premise_state: job.premiseState || job.premise_state || job.state || null,
      premise_pincode: job.premisePincode || job.premise_pincode || job.pincode || null,
      premise_google_map_url: job.premiseGoogleMapUrl || job.premise_google_map_url || null,
      payload: JSON.stringify(job),
      source_created_at: toMysqlDateTimeOrNull(job.createdAt),
      source_updated_at: toMysqlDateTimeOrNull(new Date())
    };

    const columns = Object.keys(candidateValues).filter((key) => columnSet.has(key));
    if (!columns.includes('external_id')) {
      throw new Error('jobs.external_id column is required for sync');
    }

    const values = columns.map((key) => candidateValues[key]);
    const updateColumns = columns.filter((key) => key !== 'external_id');
    const sql = `INSERT INTO jobs (${columns.join(', ')})
      VALUES (${columns.map(() => '?').join(', ')})
      ON DUPLICATE KEY UPDATE ${updateColumns.map((key) => `${key}=VALUES(${key})`).join(', ')}`;
    await conn.query(sql, values);
  });
};

const ensureAttendanceTable = async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  await conn.query(`
    CREATE TABLE IF NOT EXISTS attendance (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      external_id VARCHAR(120) NOT NULL,
      employee_external_id VARCHAR(120) NULL,
      employee_code VARCHAR(120) NULL,
      employee_name VARCHAR(255) NULL,
      attendance_date DATE NULL,
      status VARCHAR(80) NULL,
      leave_type VARCHAR(120) NULL,
      check_in TIME NULL,
      check_out TIME NULL,
      working_hours DECIMAL(8,2) NOT NULL DEFAULT 0,
      payload JSON NULL,
      source_created_at DATETIME NULL,
      source_updated_at DATETIME NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_attendance_external_id (external_id),
      KEY idx_attendance_employee_date (employee_external_id, attendance_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await ensureColumnsIfMissing(conn, 'attendance', [
    { name: 'employee_external_id', definition: 'VARCHAR(120) NULL' },
    { name: 'employee_code', definition: 'VARCHAR(120) NULL' },
    { name: 'employee_name', definition: 'VARCHAR(255) NULL' },
    { name: 'attendance_date', definition: 'DATE NULL' },
    { name: 'check_in', definition: 'TIME NULL' },
    { name: 'check_out', definition: 'TIME NULL' },
    { name: 'leave_type', definition: 'VARCHAR(120) NULL' },
    { name: 'working_hours', definition: 'DECIMAL(8,2) NOT NULL DEFAULT 0' },
    { name: 'source', definition: `VARCHAR(50) NULL DEFAULT 'admin'` },
    { name: 'punch_in_latitude', definition: 'DECIMAL(10,8) NULL' },
    { name: 'punch_in_longitude', definition: 'DECIMAL(11,8) NULL' },
    { name: 'punch_in_accuracy', definition: 'DECIMAL(10,2) NULL' },
    { name: 'punch_in_location_accuracy', definition: 'DECIMAL(10,2) NULL' },
    { name: 'punch_in_address', definition: 'TEXT NULL' },
    { name: 'punch_in_map_url', definition: 'TEXT NULL' },
    { name: 'punch_out_latitude', definition: 'DECIMAL(10,8) NULL' },
    { name: 'punch_out_longitude', definition: 'DECIMAL(11,8) NULL' },
    { name: 'punch_out_accuracy', definition: 'DECIMAL(10,2) NULL' },
    { name: 'punch_out_location_accuracy', definition: 'DECIMAL(10,2) NULL' },
    { name: 'punch_out_address', definition: 'TEXT NULL' },
    { name: 'punch_out_map_url', definition: 'TEXT NULL' },
    { name: 'edited_by', definition: 'VARCHAR(100) NULL' },
    { name: 'edited_at', definition: 'DATETIME NULL' },
    { name: 'edit_reason', definition: 'TEXT NULL' },
    { name: 'payload', definition: 'JSON NULL' },
    { name: 'source_created_at', definition: 'DATETIME NULL' },
    { name: 'source_updated_at', definition: 'DATETIME NULL' }
  ]);
};

const ensureAttendanceAuditTable = async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  await conn.query(`
    CREATE TABLE IF NOT EXISTS attendance_audit_logs (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      attendance_id BIGINT UNSIGNED NULL,
      employee_id VARCHAR(50) NULL,
      attendance_date DATE NULL,
      changed_by VARCHAR(100) NULL,
      changed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      old_status VARCHAR(30) NULL,
      new_status VARCHAR(30) NULL,
      old_check_in_time DATETIME NULL,
      new_check_in_time DATETIME NULL,
      old_check_out_time DATETIME NULL,
      new_check_out_time DATETIME NULL,
      reason TEXT NULL,
      source VARCHAR(50) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_attendance_audit_employee_date (employee_id, attendance_date),
      KEY idx_attendance_audit_attendance (attendance_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await ensureColumnsIfMissing(conn, 'attendance_audit_logs', [
    { name: 'attendance_id', definition: 'BIGINT UNSIGNED NULL' },
    { name: 'employee_id', definition: 'VARCHAR(50) NULL' },
    { name: 'attendance_date', definition: 'DATE NULL' },
    { name: 'changed_by', definition: 'VARCHAR(100) NULL' },
    { name: 'changed_at', definition: 'DATETIME DEFAULT CURRENT_TIMESTAMP' },
    { name: 'old_status', definition: 'VARCHAR(30) NULL' },
    { name: 'new_status', definition: 'VARCHAR(30) NULL' },
    { name: 'old_check_in_time', definition: 'DATETIME NULL' },
    { name: 'new_check_in_time', definition: 'DATETIME NULL' },
    { name: 'old_check_out_time', definition: 'DATETIME NULL' },
    { name: 'new_check_out_time', definition: 'DATETIME NULL' },
    { name: 'reason', definition: 'TEXT NULL' },
    { name: 'source', definition: 'VARCHAR(50) NULL' }
  ]);
};

const syncJobGoogleTaskSafely = async (job, options = {}) => {
  if (!job || !job._id || !canUseMysql()) return job;
  const markCompleted = Boolean(options.markCompleted);
  try {
    const result = await withMysqlConnection(async (conn) => {
      const syncData = await syncGoogleTaskForJob({ conn, job, markCompleted });
      if (syncData?.google_task_id) {
        return {
          google_task_id: syncData.google_task_id,
          google_sync_status: syncData.google_sync_status || 'synced',
          google_last_synced_at: syncData.google_last_synced_at || new Date().toISOString()
        };
      }
      return null;
    });
    if (result) {
      job.google_task_id = result.google_task_id;
      job.google_sync_status = result.google_sync_status;
      job.google_last_synced_at = result.google_last_synced_at;
    }
  } catch (error) {
    console.error('Google task sync failed:', error.message);
    job.google_sync_status = `error: ${String(error.message || 'sync_failed').slice(0, 120)}`;
    job.google_last_synced_at = new Date().toISOString();
  }
  return job;
};

const syncJobGoogleCalendarSafely = async (job) => {
  if (!job || !job._id || !canUseMysql()) return job;
  try {
    const result = await withMysqlConnection(async (conn) => {
      const syncData = await syncGoogleCalendarEventForJob({ conn, job });
      if (syncData?.google_calendar_event_id) {
        return {
          google_calendar_event_id: syncData.google_calendar_event_id,
          google_sync_status: 'synced',
          google_last_synced_at: new Date().toISOString()
        };
      }
      return null;
    });
    if (result) {
      job.google_calendar_event_id = result.google_calendar_event_id;
      job.google_sync_status = result.google_sync_status;
      job.google_last_synced_at = result.google_last_synced_at;
    }
  } catch (error) {
    console.error('Google calendar sync failed:', error.message);
    job.google_sync_status = `error: ${String(error.message || 'calendar_sync_failed').slice(0, 120)}`;
    job.google_last_synced_at = new Date().toISOString();
  }
  return job;
};

let lastGoogleTaskPullAtMs = 0;
const GOOGLE_TASK_PULL_MIN_INTERVAL_MS = 45 * 1000;
const parseGoogleTaskNotes = (notes = '') => {
  const lines = String(notes || '').split('\n');
  const mapped = {};
  lines.forEach((line) => {
    const idx = line.indexOf(':');
    if (idx <= 0) return;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (!value) return;
    mapped[key] = value;
  });
  return mapped;
};

const normalizeGoogleDueToDate = (dueValue = '') => {
  const raw = String(dueValue || '').trim();
  if (!raw) return '';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toISOString().slice(0, 10);
};

const pullGoogleTaskUpdatesToCrmSafely = async () => {
  if (!canUseMysql()) return;
  const now = Date.now();
  if (now - lastGoogleTaskPullAtMs < GOOGLE_TASK_PULL_MIN_INTERVAL_MS) return;
  lastGoogleTaskPullAtMs = now;
  try {
    await withMysqlConnection(async (conn) => {
      const client = await getTasksClient(conn);
      if (!client) return;
      const tasklistId = String(client.row?.tasklist_id || '').trim();
      if (!tasklistId) return;
      const [rows] = await conn.query('SELECT payload FROM jobs WHERE google_task_id IS NOT NULL AND google_task_id <> "" ORDER BY id DESC LIMIT 300');
      const jobs = (Array.isArray(rows) ? rows : [])
        .map((row) => {
          const raw = row?.payload;
          if (!raw) return null;
          if (typeof raw === 'string') {
            try { return JSON.parse(raw); } catch { return null; }
          }
          return raw;
        })
        .filter(Boolean);
      for (const job of jobs) {
        const taskId = String(job.google_task_id || '').trim();
        if (!taskId) continue;
        try {
          const taskRes = await client.tasks.tasks.get({ tasklist: tasklistId, task: taskId });
          const task = taskRes?.data || {};
          const taskTitle = String(task.title || '').trim();
          const taskNotes = String(task.notes || '').trim();
          const notesMapped = parseGoogleTaskNotes(taskNotes);
          const parsedTaskDate = normalizeGoogleDueToDate(task.due || '');
          const parsedTaskTime = String(notesMapped.time || '').trim();
          let jobChanged = false;

          if (taskTitle && taskTitle !== String(job.serviceName || '').trim()) {
            job.serviceName = taskTitle;
            jobChanged = true;
          }

          const parsedInstructions = String(notesMapped.description || '').trim();
          if (parsedInstructions && parsedInstructions !== String(job.serviceInstructions || '').trim()) {
            job.serviceInstructions = parsedInstructions;
            jobChanged = true;
          }

          if (parsedTaskDate && parsedTaskDate !== String(job.scheduledDate || '').trim()) {
            job.scheduledDate = parsedTaskDate;
            jobChanged = true;
          }

          if (parsedTaskTime && parsedTaskTime !== String(job.scheduledTime || '').trim()) {
            job.scheduledTime = parsedTaskTime;
            jobChanged = true;
          }

          const taskStatus = String(task.status || '').trim().toLowerCase();
          const crmStatus = String(job.status || '').trim().toLowerCase();
          if (taskStatus === 'completed' && crmStatus !== 'completed') {
            job.status = 'Completed';
            job.punchOutTime = job.punchOutTime || new Date().toISOString();
            jobChanged = true;
          } else if (taskStatus === 'needsaction' && crmStatus === 'completed') {
            // Optional reopen behavior when Google task is reopened.
            job.status = 'In Progress';
            jobChanged = true;
          }

          if (jobChanged) {
            job.google_sync_status = 'synced';
            job.google_last_synced_at = new Date().toISOString();
            await syncJobToMysql(job);
          }
        } catch (_error) {
          // Keep pull robust even if one task fetch fails.
        }
      }
    });
  } catch (error) {
    console.error('Google->CRM task pull failed:', error.message);
  }
};

app.get('/api/google/integration/status', async (req, res) => {
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured' });
  try {
    const data = await withMysqlConnection(async (conn) => {
      await ensureGoogleIntegrationTable(conn);
      const row = await getIntegrationRow(conn);
      return {
        connected: Boolean(row?.encrypted_refresh_token),
        syncEnabled: Number(row?.sync_enabled || 0) === 1,
        googleEmail: row?.google_email || '',
        tasklistId: row?.tasklist_id || ''
      };
    });
    return res.json(data || { connected: false, syncEnabled: false, googleEmail: '', tasklistId: '' });
  } catch (error) {
    console.error('Google integration status failed:', error.message);
    return res.status(500).json({ error: 'Failed to fetch Google integration status' });
  }
});

app.delete('/api/google/integration', async (req, res) => {
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured' });

  try {
    await withMysqlConnection(async (conn) => {
      const row = await getIntegrationRow(conn);
      if (!row) return;

      if (row.encrypted_refresh_token) {
        try {
          const key = normalizeKey(process.env.GOOGLE_TOKEN_ENCRYPTION_KEY);
          if (key) {
            const { decrypt } = require('./lib/googleTasks');
            const refreshToken = decrypt(row.encrypted_refresh_token, key);
            if (refreshToken) {
              await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(refreshToken)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
              }).catch(() => null);
            }
          }
        } catch (revokeError) {
          console.error('Google integration revoke failed:', revokeError.message);
        }
      }

      await conn.query('DELETE FROM google_integrations WHERE integration_key = ?', [INTEGRATION_KEY]);
    });

    return res.json({ success: true });
  } catch (error) {
    console.error('Google integration disconnect failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to remove Google integration' });
  }
});

app.get('/api/google/oauth/start', async (req, res) => {
  try {
    const oauth = buildOAuthClient();
    const state = crypto.randomBytes(16).toString('hex');
    googleOauthStateStore.set(state, Date.now());
    const redirectTo = '/settings';
    googleOauthStateStore.set(`${state}:redirect`, redirectTo);

    const authUrl = oauth.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: [
        'https://www.googleapis.com/auth/tasks',
        'https://www.googleapis.com/auth/calendar.events',
        'openid',
        'email',
        'profile'
      ],
      state
    });
    return res.redirect(authUrl);
  } catch (error) {
    console.error('Google OAuth start failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to start Google OAuth' });
  }
});

app.get('/api/google/oauth/callback', async (req, res) => {
  const state = String(req.query.state || '').trim();
  const code = String(req.query.code || '').trim();
  const stateCreatedAt = Number(googleOauthStateStore.get(state) || 0);
  const redirectTo = String(googleOauthStateStore.get(`${state}:redirect`) || '/settings').trim() || '/settings';
  googleOauthStateStore.delete(state);
  googleOauthStateStore.delete(`${state}:redirect`);

  if (!state || !stateCreatedAt || Date.now() - stateCreatedAt > 10 * 60 * 1000) {
    return res.status(400).send('Invalid or expired OAuth state. Please retry from Settings.');
  }
  if (!code) return res.status(400).send('Missing OAuth code.');
  if (!canUseMysql()) return res.status(500).send('MySQL is not configured.');

  try {
    const oauth = buildOAuthClient();
    const tokenResponse = await oauth.getToken(code);
    const tokens = tokenResponse?.tokens || {};
    const refreshToken = String(tokens.refresh_token || '').trim();
    if (!refreshToken) {
      return res.status(400).send('Google did not return a refresh token. Please disconnect app from Google and reconnect.');
    }

    const key = normalizeKey(process.env.GOOGLE_TOKEN_ENCRYPTION_KEY);
    if (!key) return res.status(500).send('GOOGLE_TOKEN_ENCRYPTION_KEY is missing or invalid.');
    const encryptedRefreshToken = encrypt(refreshToken, key);

    oauth.setCredentials(tokens);
    const google = getGoogleClient();
    const tasks = google.tasks({ version: 'v1', auth: oauth });
    const oauth2 = google.oauth2({ version: 'v2', auth: oauth });
    const profile = await oauth2.userinfo.get().catch(() => ({ data: {} }));
    const tasklistId = await ensureTaskList(tasks);

    await withMysqlConnection(async (conn) => {
      await ensureGoogleIntegrationTable(conn);
      await saveIntegrationRow(conn, {
        google_email: String(profile?.data?.email || '').trim(),
        encrypted_refresh_token: encryptedRefreshToken,
        tasklist_id: tasklistId,
        sync_enabled: 1
      });
    });

    return res.redirect(`${resolveServerOrigin(req)}${redirectTo.includes('?') ? `${redirectTo}&googleConnected=1` : `${redirectTo}?googleConnected=1`}`);
  } catch (error) {
    console.error('Google OAuth callback failed:', error.message);
    return res.status(500).send('Google OAuth failed. Please retry from Settings.');
  }
});

app.post('/api/google/tasks/sync-job/:jobId', async (req, res) => {
  const jobId = String(req.params.jobId || '').trim();
  if (!jobId) return res.status(400).json({ error: 'jobId is required' });
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured' });

  const mysqlJob = await loadJobByIdFromMysql(jobId);
  if (!mysqlJob) return res.status(404).json({ error: 'Job not found' });

  const job = { ...mysqlJob };
  const statusLower = String(job.status || '').trim().toLowerCase();
  const markCompleted = statusLower === 'completed';
  await syncJobGoogleTaskSafely(job, { markCompleted });
  await syncJobGoogleCalendarSafely(job);

  try {
    await syncJobToMysql(job);
  } catch (error) {
    console.error('MySQL job save failed after Google sync:', error.message);
  }

  return res.json({
    success: true,
    jobId,
    google_task_id: job.google_task_id || '',
    google_calendar_event_id: job.google_calendar_event_id || '',
    google_sync_status: job.google_sync_status || '',
    google_last_synced_at: job.google_last_synced_at || ''
  });
});

const syncAttendanceToMysql = async (record) => {
  if (!record || !record._id) return;
  const toAttendanceSqlTime = (value) => {
    const normalized = normalizeAttendanceTime(value);
    return normalized ? `${normalized}:00` : null;
  };
  return withMysqlConnection(async (conn) => {
    await ensureAttendanceTable(conn);
    await conn.query(
      `INSERT INTO attendance (
        external_id, employee_external_id, employee_code, employee_name, attendance_date, status,
        leave_type, check_in, check_out, working_hours, source,
        punch_in_latitude, punch_in_longitude, punch_in_accuracy, punch_in_location_accuracy, punch_in_address, punch_in_map_url,
        punch_out_latitude, punch_out_longitude, punch_out_accuracy, punch_out_location_accuracy, punch_out_address, punch_out_map_url,
        edited_by, edited_at, edit_reason,
        payload, source_created_at, source_updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        employee_external_id=VALUES(employee_external_id),
        employee_code=VALUES(employee_code),
        employee_name=VALUES(employee_name),
        attendance_date=VALUES(attendance_date),
        status=VALUES(status),
        leave_type=VALUES(leave_type),
        check_in=VALUES(check_in),
        check_out=VALUES(check_out),
        working_hours=VALUES(working_hours),
        source=VALUES(source),
        punch_in_latitude=VALUES(punch_in_latitude),
        punch_in_longitude=VALUES(punch_in_longitude),
        punch_in_accuracy=VALUES(punch_in_accuracy),
        punch_in_location_accuracy=VALUES(punch_in_location_accuracy),
        punch_in_address=VALUES(punch_in_address),
        punch_in_map_url=VALUES(punch_in_map_url),
        punch_out_latitude=VALUES(punch_out_latitude),
        punch_out_longitude=VALUES(punch_out_longitude),
        punch_out_accuracy=VALUES(punch_out_accuracy),
        punch_out_location_accuracy=VALUES(punch_out_location_accuracy),
        punch_out_address=VALUES(punch_out_address),
        punch_out_map_url=VALUES(punch_out_map_url),
        edited_by=VALUES(edited_by),
        edited_at=VALUES(edited_at),
        edit_reason=VALUES(edit_reason),
        payload=VALUES(payload),
        source_created_at=VALUES(source_created_at),
        source_updated_at=VALUES(source_updated_at)`,
      [
        record._id,
        record.employeeId || null,
        record.employeeCode || null,
        record.employeeName || null,
        record.date || null,
        record.status || null,
        record.leaveType || null,
        toAttendanceSqlTime(record.checkIn),
        toAttendanceSqlTime(record.checkOut),
        toNumber(record.workingHours, 0),
        record.source || 'manual_admin',
        record.punchInLatitude ?? null,
        record.punchInLongitude ?? null,
        record.punchInAccuracy ?? null,
        record.punchInAccuracy ?? null,
        record.punchInAddress || null,
        record.punchInMapUrl || null,
        record.punchOutLatitude ?? null,
        record.punchOutLongitude ?? null,
        record.punchOutAccuracy ?? null,
        record.punchOutAccuracy ?? null,
        record.punchOutAddress || null,
        record.punchOutMapUrl || null,
        record.editedBy || null,
        record.editedAt ? new Date(record.editedAt).toISOString().slice(0, 19).replace('T', ' ') : null,
        record.editReason || null,
        JSON.stringify(record),
        record.updatedAt ? new Date(record.updatedAt).toISOString().slice(0, 19).replace('T', ' ') : null,
        new Date().toISOString().slice(0, 19).replace('T', ' ')
      ]
    );
    const [rows] = await conn.query('SELECT id FROM attendance WHERE external_id = ? LIMIT 1', [record._id]);
    return Number(rows?.[0]?.id || 0) || null;
  });
};

app.get('/api/invoices/:id/pdf', async (req, res) => {
  try {
    const context = await resolveInvoiceContext(req.query.ref || req.params.id);
    if (!context) return res.status(404).json({ error: 'Invoice not found' });

    const pdfBuffer = await generateInvoicePdfBuffer(context);
    const fileName = buildInvoicePdfFileName(context.invoice);
    const asAttachment = String(req.query.download || '').trim() === '1';

    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${asAttachment ? 'attachment' : 'inline'}; filename=\"${fileName}\"`);
    res.send(pdfBuffer);
  } catch (error) {
    console.error('Failed to generate invoice PDF:', error.message);
    res.status(500).json({ error: 'Could not generate invoice PDF' });
  }
});

app.post('/api/invoices/:id/send-email', async (req, res) => {
  try {
    const context = await resolveInvoiceContext(req.query.ref || req.params.id);
    if (!context) return res.status(404).json({ error: 'Invoice not found' });

    const recipient = String(
      req.body?.to ||
      context.customer?.emailId ||
      context.customer?.email ||
      context.invoice?.customerEmail ||
      ''
    ).trim();

    if (!recipient) return res.status(400).json({ error: 'Recipient email is required' });
    const pdfBuffer = await generateInvoicePdfBuffer(context);
    const fileName = buildInvoicePdfFileName(context.invoice);
    const template = getInvoiceEmailTemplate(req.body?.templateType || 'invoice_send');
    const invoiceTotalAmount = resolveInvoiceTotalAmount(context.invoice);
    const contextData = {
      customer_name: String(context.customer?.displayName || context.customer?.name || context.invoice?.customerName || 'Customer').trim(),
      customer_email: recipient,
      customer_phone: String(context.customer?.whatsappNumber || context.customer?.mobileNumber || context.customer?.workPhone || '').trim(),
      invoice_no: String(context.invoice.invoiceNumber || context.invoice.invoice_no || context.invoice._id || '').trim(),
      invoice_amount: formatTemplateAmount(invoiceTotalAmount),
      total_amount: formatTemplateAmount(invoiceTotalAmount),
      invoice_amount_with_currency: formatINR(invoiceTotalAmount),
      total_amount_with_currency: formatINR(invoiceTotalAmount),
      due_date: formatDate(context.invoice.dueDate || ''),
      company_name: String(context.settings.companyName || 'Service Team').trim(),
      service_type: String(context.invoice.subject || context.invoice.serviceType || '').trim(),
      address: String(context.customer?.billingAddress || context.customer?.shippingAddress || context.invoice.billingAddressText || '').trim()
    };
    const defaultSubject = `Invoice ${context.invoice.invoiceNumber || ''}`.trim();
    const subjectTemplate = String(req.body?.subject || template?.emailSubject || defaultSubject || 'Invoice').trim();
    const messageTemplate = String(req.body?.message || template?.emailBody || buildDefaultShareMessage(context.invoice, context.settings)).trim();
    const subject = replaceTemplateVariables(subjectTemplate, contextData);
    const message = replaceTemplateVariables(messageTemplate, contextData);

    const sent = await sendEmailMessage({
      loadSettings: loadRuntimeEmailSettings,
      to: recipient,
      subject,
      htmlBody: message,
      textBody: message.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>\s*<p>/gi, '\n\n').replace(/<[^>]+>/g, ' ').replace(/\n{3,}/g, '\n\n').trim(),
      attachments: [
        {
          filename: fileName,
          content: pdfBuffer,
          contentType: 'application/pdf'
        }
      ]
    });

    res.json({
      message: 'Invoice email sent successfully',
      to: recipient,
      messageId: sent?.response?.messageId || ''
    });
  } catch (error) {
    console.error('Failed to send invoice email:', error.message);
    res.status(500).json({ error: error.message || 'Could not send invoice email' });
  }
});

app.post('/api/invoices/:id/send-whatsapp', async (req, res) => {
  let attachmentUrl;
  try {
    const context = await resolveInvoiceContext(req.query.ref || req.params.id);
    if (!context) return res.status(404).json({ error: 'Invoice not found' });

    const phoneRaw = String(
      req.body?.phoneNumber ||
      context.customer?.whatsappNumber ||
      context.customer?.mobileNumber ||
      context.customer?.workPhone ||
      ''
    ).trim();
    const phone = normalizeWhatsappPhone(phoneRaw);
    if (!phone) return res.status(400).json({ error: 'Valid WhatsApp phone number is required' });

    const waConfig = resolveWhatsappConfig(context.settings);
    const pdfBuffer = await generateInvoicePdfBuffer(context);
    const fileName = buildInvoicePdfFileName(context.invoice);
    const defaultMessage = buildDefaultShareMessage(context.invoice, context.settings);
    const message = String(req.body?.message || defaultMessage).trim();

    const useProviderApi = ['custom', 'deropo'].includes(waConfig.providerType) && Boolean(waConfig.baseUrl);

    if (useProviderApi) {
      if (waConfig.providerType === 'deropo') {
        if (!waConfig.baseUrl || !waConfig.accessToken) {
          return res.status(400).json({
            error: 'WhatsApp API settings are incomplete. Configure API Base URL and Access Token in WhatsApp Settings.'
          });
        }
      } else if (!waConfig.baseUrl || !waConfig.instanceId || !waConfig.accessToken) {
        return res.status(400).json({
          error: 'WhatsApp API settings are incomplete. Configure API Base URL, Instance ID, and Access Token in WhatsApp Settings.'
        });
      }

      attachmentUrl = privateDocuments.createProviderUrl({
        origin: resolveServerOrigin(req), purpose: 'invoice', bytes: pdfBuffer
      });

      const sent = await sendWhatsAppMessage({
        settings: context.settings,
        to: phone,
        message,
        attachmentUrl,
        attachmentName: fileName
      });

      return res.json({
        message: 'Invoice sent on WhatsApp successfully',
        phone,
        provider: sent.provider,
        whatsappResponse: redactProviderLinks(sent.response, [attachmentUrl])
      });
    }

    if (!waConfig.phoneNumberId || !waConfig.accessToken) {
      return res.status(400).json({
        error: 'WhatsApp API settings are incomplete. Configure Phone Number ID and Access Token in WhatsApp Settings.'
      });
    }

    const graphBase = `https://graph.facebook.com/${waConfig.apiVersion}`;
    const mediaForm = new FormData();
    mediaForm.append('messaging_product', 'whatsapp');
    mediaForm.append('type', 'application/pdf');
    mediaForm.append('file', new Blob([pdfBuffer], { type: 'application/pdf' }), fileName);

    const uploadResponse = await fetch(`${graphBase}/${waConfig.phoneNumberId}/media`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${waConfig.accessToken}`
      },
      body: mediaForm
    });

    if (!uploadResponse.ok) {
      const errorText = await uploadResponse.text();
      console.error('WhatsApp media upload failed:', errorText);
      return res.status(502).json({ error: 'Could not upload invoice PDF to WhatsApp API' });
    }

    const uploadJson = await uploadResponse.json();
    const mediaId = uploadJson?.id;
    if (!mediaId) return res.status(502).json({ error: 'WhatsApp media upload did not return media id' });

    const sendDocResponse = await fetch(`${graphBase}/${waConfig.phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${waConfig.accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: phone,
        type: 'document',
        document: {
          id: mediaId,
          filename: fileName,
          caption: message.slice(0, 1024)
        }
      })
    });

    if (!sendDocResponse.ok) {
      const errorText = await sendDocResponse.text();
      console.error('WhatsApp document send failed:', errorText);
      return res.status(502).json({ error: 'Could not send invoice document to WhatsApp' });
    }

    const sendDocJson = await sendDocResponse.json();
    res.json({
      message: 'Invoice sent on WhatsApp successfully',
      phone,
      whatsappResponse: sendDocJson
    });
  } catch (error) {
    const detail = redactProviderLinks(error.message, [attachmentUrl]);
    console.error('Failed to send invoice WhatsApp message:', detail);
    const statusCode = Number(error.statusCode) >= 400 && Number(error.statusCode) < 600
      ? Number(error.statusCode)
      : 502;
    res.status(statusCode).json({
      error: error.message || 'Could not send invoice on WhatsApp',
      response: redactProviderLinks(error.response || null, [attachmentUrl])
    });
  }
});

app.get('/api/invoices', async (req, res) => {
  if (canUseMysql()) {
    try {
      const mysqlRows = await withMysqlConnection(async (conn) => {
        await ensureInvoiceMysqlColumns(conn);
        const [rows] = await conn.query(`
          SELECT
            external_id, customer_external_id, customer_name, invoice_number, invoice_type, invoice_status,
            invoice_date, due_date, total_amount, balance_due, customer_type, lead_source, billing_address_source, shipping_address_source,
            billing_address_text, shipping_address_text, custom_shipping_addresses, customer_premise_id,
            premise_label, premise_address, premise_area_name, premise_city, premise_state, premise_pincode,
            premise_google_map_url, discount, round_off, payload
          FROM invoices
          ORDER BY id DESC
        `);
        return Array.isArray(rows) ? rows : [];
      });
      const parsed = mysqlRows
        .map((row) => hydrateInvoiceMysqlRow(row))
        .filter(Boolean);
      return res.json(parsed);
    } catch (error) {
      console.error('MySQL invoices read failed:', error.message);
      return res.status(500).json({ error: error.message || 'Failed to fetch invoices from MySQL' });
    }
  }
  res.json(readJsonFile(invoicesFile, []));
});

const ensureVendorFinanceTables = onceAsync(async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  await conn.query(`
    CREATE TABLE IF NOT EXISTS vendors (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      external_id VARCHAR(120) NOT NULL,
      vendor_name VARCHAR(255) NULL,
      company_name VARCHAR(255) NULL,
      contact_person_name VARCHAR(255) NULL,
      mobile VARCHAR(50) NULL,
      whatsapp_number VARCHAR(50) NULL,
      email_id VARCHAR(255) NULL,
      gst_number VARCHAR(80) NULL,
      address TEXT NULL,
      shipping_address TEXT NULL,
      area_name VARCHAR(255) NULL,
      city VARCHAR(120) NULL,
      state VARCHAR(120) NULL,
      pincode VARCHAR(40) NULL,
      google_place_id VARCHAR(255) NULL,
      google_place_name VARCHAR(255) NULL,
      google_phone VARCHAR(50) NULL,
      google_website VARCHAR(255) NULL,
      latitude DECIMAL(10,8) NULL,
      longitude DECIMAL(11,8) NULL,
      opening_balance DECIMAL(12,2) NOT NULL DEFAULT 0,
      status VARCHAR(80) NULL,
      payload JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_vendors_external_id (external_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await ensureColumnsIfMissing(conn, 'vendors', [
    { name: 'shipping_address', definition: 'TEXT NULL' },
    { name: 'google_place_id', definition: 'VARCHAR(255) NULL' },
    { name: 'google_place_name', definition: 'VARCHAR(255) NULL' },
    { name: 'google_phone', definition: 'VARCHAR(50) NULL' },
    { name: 'google_website', definition: 'VARCHAR(255) NULL' },
    { name: 'latitude', definition: 'DECIMAL(10,8) NULL' },
    { name: 'longitude', definition: 'DECIMAL(11,8) NULL' }
  ]);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS vendor_bills (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      external_id VARCHAR(120) NOT NULL,
      vendor_external_id VARCHAR(120) NULL,
      vendor_name VARCHAR(255) NULL,
      bill_number VARCHAR(255) NULL,
      bill_date DATE NULL,
      due_date DATE NULL,
      status VARCHAR(80) NULL,
      subtotal DECIMAL(12,2) NOT NULL DEFAULT 0,
      tax_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      total_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      balance_due DECIMAL(12,2) NOT NULL DEFAULT 0,
      notes TEXT NULL,
      payload JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_vendor_bills_external_id (external_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS vendor_bill_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      bill_external_id VARCHAR(120) NOT NULL,
      line_index INT NOT NULL DEFAULT 0,
      item_name VARCHAR(255) NULL,
      description TEXT NULL,
      quantity DECIMAL(12,2) NOT NULL DEFAULT 0,
      rate DECIMAL(12,2) NOT NULL DEFAULT 0,
      tax_rate DECIMAL(8,2) NOT NULL DEFAULT 0,
      amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      payload JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_vendor_bill_items_bill_external_id (bill_external_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS payment_received (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      external_id VARCHAR(120) NOT NULL,
      customer_external_id VARCHAR(120) NULL,
      customer_name VARCHAR(255) NULL,
      payment_date DATE NULL,
      payment_mode VARCHAR(120) NULL,
      deposit_to VARCHAR(120) NULL,
      reference_number VARCHAR(255) NULL,
      amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      notes TEXT NULL,
      linked_invoice_external_id VARCHAR(120) NULL,
      payload JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_payment_received_external_id (external_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await ensureColumnsIfMissing(conn, 'payment_received', [
    { name: 'deposit_to', definition: 'VARCHAR(120) NULL' }
  ]);
});

const readMysqlPayload = (rawPayload) => parseMysqlJsonPayload(rawPayload) || {};

const normalizeVendorRecord = (row = {}) => {
  const payload = readMysqlPayload(row.payload);
  const source = { ...payload, ...row };
  const externalId = String(source._id || source.external_id || row.id || '').trim();
  const latitudeValue = source.latitude ?? source.lat ?? '';
  const longitudeValue = source.longitude ?? source.lng ?? '';
  return {
    ...payload,
    ...row,
    _id: externalId,
    id: row.id ?? source.id ?? externalId,
    vendorName: String(source.vendorName || source.displayName || source.companyName || '').trim(),
    companyName: String(source.companyName || '').trim(),
    contactPersonName: String(source.contactPersonName || '').trim(),
    mobileNumber: String(source.mobileNumber || source.mobile || '').trim(),
    whatsappNumber: String(source.whatsappNumber || '').trim(),
    emailId: String(source.emailId || '').trim(),
    gstNumber: String(source.gstNumber || '').trim(),
    billingAddress: String(source.billingAddress || source.address || '').trim(),
    shippingAddress: String(source.shippingAddress || '').trim(),
    billingArea: String(source.billingArea || source.areaName || '').trim(),
    city: String(source.city || '').trim(),
    state: String(source.state || source.billingState || '').trim(),
    billingPincode: String(source.billingPincode || source.pincode || '').trim(),
    googlePlaceId: String(source.googlePlaceId || source.google_place_id || '').trim(),
    googlePlaceName: String(source.googlePlaceName || source.google_place_name || '').trim(),
    googlePhone: String(source.googlePhone || source.google_phone || '').trim(),
    googleWebsite: String(source.googleWebsite || source.google_website || '').trim(),
    latitude: latitudeValue !== undefined && latitudeValue !== null ? latitudeValue : '',
    longitude: longitudeValue !== undefined && longitudeValue !== null ? longitudeValue : '',
    openingBalance: toNumber(source.openingBalance ?? source.opening_balance, 0),
    status: String(source.status || 'active').trim()
  };
};

const loadVendorRecords = () => readJsonFile(vendorsFile, []).map((row) => normalizeVendorRecord(row));
const saveVendorRecords = (rows) => {
  writeJsonFile(vendorsFile, (Array.isArray(rows) ? rows : []).map((row) => normalizeVendorRecord(row)));
};

app.get('/api/vendors', async (req, res) => {
  if (!canUseMysql()) return res.json(loadVendorRecords());
  try {
    const result = await withMysqlConnection(async (conn) => {
      await ensureVendorFinanceTables(conn);
      const [rows] = await conn.query('SELECT * FROM vendors ORDER BY id DESC');
      return (Array.isArray(rows) ? rows : []).map((row) => normalizeVendorRecord({
        ...row,
        _id: String(row.external_id || row.id || '').trim(),
        vendorName: row.vendor_name,
        companyName: row.company_name,
        contactPersonName: row.contact_person_name,
        mobileNumber: row.mobile,
        whatsappNumber: row.whatsapp_number,
        emailId: row.email_id,
        gstNumber: row.gst_number,
        billingAddress: row.address,
        shippingAddress: row.shipping_address,
        billingArea: row.area_name,
        city: row.city,
        state: row.state,
        billingPincode: row.pincode,
        googlePlaceId: row.google_place_id,
        googlePlaceName: row.google_place_name,
        googlePhone: row.google_phone,
        googleWebsite: row.google_website,
        latitude: row.latitude,
        longitude: row.longitude,
        openingBalance: row.opening_balance,
        status: row.status
      }));
    });
    return res.json(result);
  } catch (error) {
    console.error('MySQL vendors read failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to fetch vendors from MySQL' });
  }
});

app.post('/api/vendors', async (req, res) => {
  if (!canUseMysql()) {
    try {
      const vendor = normalizePhoneFields(req.body && typeof req.body === 'object' ? req.body : {}, [
        'mobileNumber', 'mobile', 'whatsappNumber', 'googlePhone', 'google_phone'
      ]);
      const externalId = String(vendor._id || `VND-${Date.now()}`).trim();
      const payload = normalizeVendorRecord({ ...vendor, _id: externalId });
      const current = loadVendorRecords();
      saveVendorRecords([payload, ...current]);
      return res.status(201).json(payload);
    } catch (error) {
      console.error('JSON vendors write failed:', error.message);
      return res.status(500).json({ error: error.message || 'Failed to save vendor' });
    }
  }
  try {
    const vendor = normalizePhoneFields(req.body && typeof req.body === 'object' ? req.body : {}, [
      'mobileNumber', 'mobile', 'whatsappNumber', 'googlePhone', 'google_phone'
    ]);
    const externalId = String(vendor._id || `VND-${Date.now()}`).trim();
    const mapped = {
      external_id: externalId,
      vendor_name: String(vendor.vendorName || vendor.displayName || vendor.companyName || '').trim(),
      company_name: String(vendor.companyName || '').trim(),
      contact_person_name: String(vendor.contactPersonName || '').trim(),
      mobile: String(vendor.mobileNumber || vendor.mobile || '').trim(),
      whatsapp_number: String(vendor.whatsappNumber || '').trim(),
      email_id: String(vendor.emailId || '').trim(),
      gst_number: String(vendor.gstNumber || '').trim(),
      address: String(vendor.billingAddress || vendor.address || '').trim(),
      shipping_address: String(vendor.shippingAddress || '').trim(),
      area_name: String(vendor.billingArea || vendor.areaName || '').trim(),
      city: String(vendor.city || '').trim(),
      state: String(vendor.state || vendor.billingState || '').trim(),
      pincode: String(vendor.billingPincode || vendor.pincode || '').trim(),
      google_place_id: String(vendor.googlePlaceId || vendor.google_place_id || '').trim(),
      google_place_name: String(vendor.googlePlaceName || vendor.google_place_name || '').trim(),
      google_phone: String(vendor.googlePhone || vendor.google_phone || '').trim(),
      google_website: String(vendor.googleWebsite || vendor.google_website || '').trim(),
      latitude: vendor.latitude !== undefined && vendor.latitude !== '' ? Number(vendor.latitude) : null,
      longitude: vendor.longitude !== undefined && vendor.longitude !== '' ? Number(vendor.longitude) : null,
      opening_balance: toNumber(vendor.openingBalance, 0),
      status: String(vendor.status || 'active').trim()
    };
    const payload = { ...vendor, _id: externalId };
    await withMysqlConnection(async (conn) => {
      await ensureVendorFinanceTables(conn);
      await conn.query(
        `INSERT INTO vendors (
          external_id, vendor_name, company_name, contact_person_name, mobile, whatsapp_number, email_id, gst_number,
          address, shipping_address, area_name, city, state, pincode,
          google_place_id, google_place_name, google_phone, google_website, latitude, longitude,
          opening_balance, status, payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          vendor_name=VALUES(vendor_name),
          company_name=VALUES(company_name),
          contact_person_name=VALUES(contact_person_name),
          mobile=VALUES(mobile),
          whatsapp_number=VALUES(whatsapp_number),
          email_id=VALUES(email_id),
          gst_number=VALUES(gst_number),
          address=VALUES(address),
          shipping_address=VALUES(shipping_address),
          area_name=VALUES(area_name),
          city=VALUES(city),
          state=VALUES(state),
          pincode=VALUES(pincode),
          google_place_id=VALUES(google_place_id),
          google_place_name=VALUES(google_place_name),
          google_phone=VALUES(google_phone),
          google_website=VALUES(google_website),
          latitude=VALUES(latitude),
          longitude=VALUES(longitude),
          opening_balance=VALUES(opening_balance),
          status=VALUES(status),
          payload=VALUES(payload)`,
        [
          mapped.external_id, mapped.vendor_name, mapped.company_name, mapped.contact_person_name, mapped.mobile,
          mapped.whatsapp_number, mapped.email_id, mapped.gst_number, mapped.address, mapped.shipping_address, mapped.area_name, mapped.city,
          mapped.state, mapped.pincode, mapped.google_place_id, mapped.google_place_name, mapped.google_phone, mapped.google_website, mapped.latitude, mapped.longitude, mapped.opening_balance, mapped.status, JSON.stringify(payload)
        ]
      );
    });
    invalidateDashboardSummaryCache();
    return res.status(201).json(payload);
  } catch (error) {
    console.error('MySQL vendors write failed:', error.message);
    return res.status(error.statusCode || 500).json({ error: error.message || 'Failed to save vendor in MySQL' });
  }
});

app.put('/api/vendors/:id', async (req, res) => {
  if (!canUseMysql()) {
    try {
      const vendorId = String(req.params.id || '').trim();
      const vendor = normalizePhoneFields(req.body && typeof req.body === 'object' ? req.body : {}, [
        'mobileNumber', 'mobile', 'whatsappNumber', 'googlePhone', 'google_phone'
      ]);
      const current = loadVendorRecords();
      const index = current.findIndex((entry) => String(entry?._id || entry?.id || '').trim() === vendorId);
      if (index < 0) return res.status(404).json({ error: 'Vendor not found' });
      const updated = normalizeVendorRecord({ ...current[index], ...vendor, _id: String(vendor._id || vendorId).trim(), id: current[index].id ?? current[index]._id ?? vendorId });
      current[index] = updated;
      saveVendorRecords(current);
      return res.json(updated);
    } catch (error) {
      console.error('JSON vendors update failed:', error.message);
      return res.status(500).json({ error: error.message || 'Failed to update vendor' });
    }
  }
  try {
    const vendorId = String(req.params.id || '').trim();
    const vendor = normalizePhoneFields(req.body && typeof req.body === 'object' ? req.body : {}, [
      'mobileNumber', 'mobile', 'whatsappNumber', 'googlePhone', 'google_phone'
    ]);
    const payload = { ...vendor, _id: String(vendor._id || vendorId).trim() };
    const numericId = Number(vendorId);
    const safeNumericId = Number.isFinite(numericId) ? numericId : -1;
    const [result] = await withMysqlConnection(async (conn) => {
      await ensureVendorFinanceTables(conn);
      return conn.query(
        `UPDATE vendors SET
          external_id=?, vendor_name=?, company_name=?, contact_person_name=?, mobile=?, whatsapp_number=?, email_id=?, gst_number=?,
          address=?, shipping_address=?, area_name=?, city=?, state=?, pincode=?, google_place_id=?, google_place_name=?, google_phone=?, google_website=?, latitude=?, longitude=?, opening_balance=?, status=?, payload=?
         WHERE external_id = ? OR id = ?`,
        [
          payload._id,
          String(payload.vendorName || payload.displayName || payload.companyName || '').trim(),
          String(payload.companyName || '').trim(),
          String(payload.contactPersonName || '').trim(),
          String(payload.mobileNumber || payload.mobile || '').trim(),
          String(payload.whatsappNumber || '').trim(),
          String(payload.emailId || '').trim(),
          String(payload.gstNumber || '').trim(),
          String(payload.billingAddress || payload.address || '').trim(),
          String(payload.shippingAddress || '').trim(),
          String(payload.billingArea || payload.areaName || '').trim(),
          String(payload.city || '').trim(),
          String(payload.state || payload.billingState || '').trim(),
          String(payload.billingPincode || payload.pincode || '').trim(),
          String(payload.googlePlaceId || payload.google_place_id || '').trim(),
          String(payload.googlePlaceName || payload.google_place_name || '').trim(),
          String(payload.googlePhone || payload.google_phone || '').trim(),
          String(payload.googleWebsite || payload.google_website || '').trim(),
          payload.latitude !== undefined && payload.latitude !== '' ? Number(payload.latitude) : null,
          payload.longitude !== undefined && payload.longitude !== '' ? Number(payload.longitude) : null,
          toNumber(payload.openingBalance, 0),
          String(payload.status || 'active').trim(),
          JSON.stringify(payload),
          vendorId,
          safeNumericId
        ]
      );
    });
    if (!Number(result?.affectedRows || 0)) return res.status(404).json({ error: 'Vendor not found' });
    return res.json(payload);
  } catch (error) {
    console.error('MySQL vendors update failed:', error.message);
    return res.status(error.statusCode || 500).json({ error: error.message || 'Failed to update vendor in MySQL' });
  }
});

app.delete('/api/vendors/:id', async (req, res) => {
  if (!canUseMysql()) {
    try {
      const vendorId = String(req.params.id || '').trim();
      const current = loadVendorRecords();
      const nextRows = current.filter((entry) => String(entry?._id || entry?.id || '').trim() !== vendorId);
      if (nextRows.length === current.length) return res.status(404).json({ error: 'Vendor not found' });
      saveVendorRecords(nextRows);
      return res.json({ success: true });
    } catch (error) {
      console.error('JSON vendors delete failed:', error.message);
      return res.status(500).json({ error: error.message || 'Failed to delete vendor' });
    }
  }
  try {
    const vendorId = String(req.params.id || '').trim();
    const numericId = Number(vendorId);
    const safeNumericId = Number.isFinite(numericId) ? numericId : -1;
    const deletedRows = await withMysqlConnection(async (conn) => {
      await ensureVendorFinanceTables(conn);
      const [result] = await conn.query('DELETE FROM vendors WHERE external_id = ? OR id = ?', [vendorId, safeNumericId]);
      return Number(result?.affectedRows || 0);
    });
    if (!deletedRows) return res.status(404).json({ error: 'Vendor not found' });
    return res.json({ success: true });
  } catch (error) {
    console.error('MySQL vendors delete failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to delete vendor from MySQL' });
  }
});

app.get('/api/vendor-bills', async (req, res) => {
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured for vendor bills module' });
  try {
    const bills = await withMysqlConnection(async (conn) => {
      await ensureVendorFinanceTables(conn);
      const [rows] = await conn.query('SELECT * FROM vendor_bills ORDER BY id DESC');
      const [itemRows] = await conn.query('SELECT * FROM vendor_bill_items ORDER BY line_index ASC, id ASC');
      const [catalogRows] = await conn.query('SELECT external_id, name, description, rate, payload FROM items');
      const itemCatalogById = new Map();
      const itemCatalogByName = new Map();
      (Array.isArray(catalogRows) ? catalogRows : []).forEach((catalogRow) => {
        const catalogPayload = readMysqlPayload(catalogRow.payload);
        const externalId = String(catalogRow.external_id || catalogPayload._id || '').trim();
        const name = String(catalogRow.name || catalogPayload.name || '').trim();
        const normalized = {
          _id: externalId,
          name,
          description: String(catalogRow.description || catalogPayload.description || '').trim(),
          rate: toNumber(catalogRow.rate ?? catalogPayload.rate, 0)
        };
        if (externalId) itemCatalogById.set(externalId, normalized);
        if (name) itemCatalogByName.set(name.toLowerCase(), normalized);
      });
      const itemsByBill = (Array.isArray(itemRows) ? itemRows : []).reduce((acc, itemRow) => {
        const key = String(itemRow.bill_external_id || '').trim();
        if (!acc[key]) acc[key] = [];
        const itemPayload = readMysqlPayload(itemRow.payload);
        const itemId = String(itemPayload.itemId || itemPayload._id || '').trim();
        const itemName = String(itemRow.item_name ?? itemPayload.itemName ?? '').trim();
        const catalogMatch = itemCatalogById.get(itemId) || itemCatalogByName.get(itemName.toLowerCase()) || null;
        acc[key].push({
          ...itemPayload,
          itemId: itemId || String(catalogMatch?._id || '').trim(),
          itemName: itemName || String(catalogMatch?.name || '').trim(),
          description: String(itemRow.description ?? itemPayload.description ?? catalogMatch?.description ?? '').trim(),
          quantity: toNumber(itemRow.quantity ?? itemPayload.quantity, 0),
          rate: toNumber(itemRow.rate ?? itemPayload.rate ?? catalogMatch?.rate, 0),
          taxRate: toNumber(itemRow.tax_rate ?? itemPayload.taxRate, 0),
          amount: toNumber(itemRow.amount ?? itemPayload.amount, 0)
        });
        return acc;
      }, {});
      return (Array.isArray(rows) ? rows : []).map((row) => {
        const payload = readMysqlPayload(row.payload);
        const externalId = String(row.external_id || payload._id || row.id || '').trim();
        return {
          ...payload,
          _id: externalId,
          id: row.id,
          vendorId: String(row.vendor_external_id ?? payload.vendorId ?? '').trim(),
          vendorName: String(row.vendor_name ?? payload.vendorName ?? '').trim(),
          billNumber: String(row.bill_number ?? payload.billNumber ?? '').trim(),
          date: String(row.bill_date ?? payload.date ?? '').trim(),
          dueDate: String(row.due_date ?? payload.dueDate ?? '').trim(),
          status: String(row.status ?? payload.status ?? '').trim(),
          subtotal: toNumber(row.subtotal ?? payload.subtotal, 0),
          totalTax: toNumber(row.tax_amount ?? payload.totalTax ?? payload.taxAmount, 0),
          amount: toNumber(row.total_amount ?? payload.amount ?? payload.total, 0),
          total: toNumber(row.total_amount ?? payload.total ?? payload.amount, 0),
          balanceDue: toNumber(row.balance_due ?? payload.balanceDue, 0),
          notes: String(row.notes ?? payload.notes ?? '').trim(),
          items: itemsByBill[externalId] || (Array.isArray(payload.items) ? payload.items : [])
        };
      });
    });
    return res.json(bills);
  } catch (error) {
    console.error('MySQL vendor bills read failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to fetch vendor bills from MySQL' });
  }
});

app.post('/api/vendor-bills', async (req, res) => {
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured for vendor bills module' });
  try {
    const bill = req.body && typeof req.body === 'object' ? { ...req.body } : {};
    const externalId = String(bill._id || `VBL-${Date.now()}`).trim();
    const items = Array.isArray(bill.items) ? bill.items : [];
    const payload = { ...bill, _id: externalId, items };
    await withMysqlConnection(async (conn) => {
      await ensureVendorFinanceTables(conn);
      await conn.query(
        `INSERT INTO vendor_bills (
          external_id, vendor_external_id, vendor_name, bill_number, bill_date, due_date, status, subtotal, tax_amount, total_amount, balance_due, notes, payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          vendor_external_id=VALUES(vendor_external_id),
          vendor_name=VALUES(vendor_name),
          bill_number=VALUES(bill_number),
          bill_date=VALUES(bill_date),
          due_date=VALUES(due_date),
          status=VALUES(status),
          subtotal=VALUES(subtotal),
          tax_amount=VALUES(tax_amount),
          total_amount=VALUES(total_amount),
          balance_due=VALUES(balance_due),
          notes=VALUES(notes),
          payload=VALUES(payload)`,
        [
          externalId,
          String(payload.vendorId || '').trim(),
          String(payload.vendorName || '').trim(),
          String(payload.billNumber || '').trim(),
          String(payload.date || '').trim() || null,
          String(payload.dueDate || '').trim() || null,
          String(payload.status || '').trim(),
          toNumber(payload.subtotal, 0),
          toNumber(payload.totalTax ?? payload.taxAmount, 0),
          toNumber(payload.amount ?? payload.total, 0),
          toNumber(payload.balanceDue, 0),
          String(payload.notes || '').trim(),
          JSON.stringify(payload)
        ]
      );
      await conn.query('DELETE FROM vendor_bill_items WHERE bill_external_id = ?', [externalId]);
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index] && typeof items[index] === 'object' ? items[index] : {};
        await conn.query(
          `INSERT INTO vendor_bill_items (
            bill_external_id, line_index, item_name, description, quantity, rate, tax_rate, amount, payload
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            externalId,
            index,
            String(item.itemName || '').trim(),
            String(item.description || '').trim(),
            toNumber(item.quantity, 0),
            toNumber(item.rate, 0),
            toNumber(item.taxRate, 0),
            toNumber(item.amount, 0),
            JSON.stringify(item)
          ]
        );
      }
    });
    return res.status(201).json(payload);
  } catch (error) {
    console.error('MySQL vendor bills write failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to save vendor bill in MySQL' });
  }
});

app.put('/api/vendor-bills/:id', async (req, res) => {
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured for vendor bills module' });
  try {
    const billId = String(req.params.id || '').trim();
    const bill = req.body && typeof req.body === 'object' ? { ...req.body } : {};
    const externalId = String(bill._id || billId).trim();
    const items = Array.isArray(bill.items) ? bill.items : [];
    const payload = { ...bill, _id: externalId, items };
    const numericId = Number(billId);
    const safeNumericId = Number.isFinite(numericId) ? numericId : -1;
    const affectedRows = await withMysqlConnection(async (conn) => {
      await ensureVendorFinanceTables(conn);
      const [result] = await conn.query(
        `UPDATE vendor_bills SET
          external_id=?, vendor_external_id=?, vendor_name=?, bill_number=?, bill_date=?, due_date=?, status=?, subtotal=?, tax_amount=?, total_amount=?, balance_due=?, notes=?, payload=?
         WHERE external_id = ? OR id = ?`,
        [
          externalId,
          String(payload.vendorId || '').trim(),
          String(payload.vendorName || '').trim(),
          String(payload.billNumber || '').trim(),
          String(payload.date || '').trim() || null,
          String(payload.dueDate || '').trim() || null,
          String(payload.status || '').trim(),
          toNumber(payload.subtotal, 0),
          toNumber(payload.totalTax ?? payload.taxAmount, 0),
          toNumber(payload.amount ?? payload.total, 0),
          toNumber(payload.balanceDue, 0),
          String(payload.notes || '').trim(),
          JSON.stringify(payload),
          billId,
          safeNumericId
        ]
      );
      if (!Number(result?.affectedRows || 0)) return 0;
      await conn.query('DELETE FROM vendor_bill_items WHERE bill_external_id = ?', [externalId]);
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index] && typeof items[index] === 'object' ? items[index] : {};
        await conn.query(
          `INSERT INTO vendor_bill_items (
            bill_external_id, line_index, item_name, description, quantity, rate, tax_rate, amount, payload
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            externalId,
            index,
            String(item.itemName || '').trim(),
            String(item.description || '').trim(),
            toNumber(item.quantity, 0),
            toNumber(item.rate, 0),
            toNumber(item.taxRate, 0),
            toNumber(item.amount, 0),
            JSON.stringify(item)
          ]
        );
      }
      return Number(result?.affectedRows || 0);
    });
    if (!affectedRows) return res.status(404).json({ error: 'Vendor bill not found' });
    invalidateDashboardSummaryCache();
    return res.json(payload);
  } catch (error) {
    console.error('MySQL vendor bills update failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to update vendor bill in MySQL' });
  }
});

app.delete('/api/vendor-bills/:id', async (req, res) => {
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured for vendor bills module' });
  try {
    const billId = String(req.params.id || '').trim();
    const numericId = Number(billId);
    const safeNumericId = Number.isFinite(numericId) ? numericId : -1;
    const deletedRows = await withMysqlConnection(async (conn) => {
      await ensureVendorFinanceTables(conn);
      const [rows] = await conn.query('SELECT external_id FROM vendor_bills WHERE external_id = ? OR id = ? LIMIT 1', [billId, safeNumericId]);
      const externalId = Array.isArray(rows) && rows[0] ? String(rows[0].external_id || '').trim() : '';
      const [result] = await conn.query('DELETE FROM vendor_bills WHERE external_id = ? OR id = ?', [billId, safeNumericId]);
      if (externalId) {
        await conn.query('DELETE FROM vendor_bill_items WHERE bill_external_id = ?', [externalId]);
      }
      return Number(result?.affectedRows || 0);
    });
    if (!deletedRows) return res.status(404).json({ error: 'Vendor bill not found' });
    invalidateDashboardSummaryCache();
    return res.json({ success: true });
  } catch (error) {
    console.error('MySQL vendor bills delete failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to delete vendor bill from MySQL' });
  }
});

app.get('/api/payment-received', async (req, res) => {
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured for payment received module' });
  try {
    const payments = await withMysqlConnection(async (conn) => {
      await ensureVendorFinanceTables(conn);
      const [rows] = await conn.query('SELECT * FROM payment_received ORDER BY id DESC');
      return (Array.isArray(rows) ? rows : []).map((row) => {
        const payload = readMysqlPayload(row.payload);
        return {
          ...payload,
          _id: String(row.external_id || payload._id || row.id || '').trim(),
          id: row.id,
          customerId: String(row.customer_external_id ?? payload.customerId ?? payload.customerExternalId ?? '').trim(),
          customerName: String(row.customer_name ?? payload.customerName ?? '').trim(),
          paymentDate: String(row.payment_date ?? payload.paymentDate ?? '').trim(),
          mode: String(row.payment_mode ?? payload.mode ?? payload.paymentMode ?? '').trim(),
          depositTo: String(row.deposit_to ?? payload.depositTo ?? payload.deposit_to ?? '').trim(),
          reference: String(row.reference_number ?? payload.reference ?? payload.referenceNumber ?? '').trim(),
          amount: toNumber(row.amount ?? payload.amount, 0),
          notes: String(row.notes ?? payload.notes ?? '').trim(),
          linkedInvoiceId: String(row.linked_invoice_external_id ?? payload.linkedInvoiceId ?? payload.linkedInvoiceExternalId ?? '').trim()
        };
      });
    });
    return res.json(payments);
  } catch (error) {
    console.error('MySQL payment received read failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to fetch payment received from MySQL' });
  }
});

app.post('/api/payment-received', async (req, res) => {
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured for payment received module' });
  try {
    const payment = req.body && typeof req.body === 'object' ? { ...req.body } : {};
    const externalId = String(payment._id || `PR-${Date.now()}`).trim();
    const payload = { ...payment, _id: externalId };
    const depositTo = await resolvePaymentDepositTo(payload);
    payload.depositTo = depositTo;
    await withMysqlConnection(async (conn) => {
      await ensureVendorFinanceTables(conn);
      await conn.query(
        `INSERT INTO payment_received (
          external_id, customer_external_id, customer_name, payment_date, payment_mode, deposit_to, reference_number, amount, notes, linked_invoice_external_id, payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          customer_external_id=VALUES(customer_external_id),
          customer_name=VALUES(customer_name),
          payment_date=VALUES(payment_date),
          payment_mode=VALUES(payment_mode),
          deposit_to=VALUES(deposit_to),
          reference_number=VALUES(reference_number),
          amount=VALUES(amount),
          notes=VALUES(notes),
          linked_invoice_external_id=VALUES(linked_invoice_external_id),
          payload=VALUES(payload)`,
        [
          externalId,
          String(payload.customerId || payload.customerExternalId || '').trim(),
          String(payload.customerName || '').trim(),
          String(payload.paymentDate || '').trim() || null,
          String(payload.mode || payload.paymentMode || '').trim(),
          String(depositTo || '').trim(),
          String(payload.reference || payload.referenceNumber || '').trim(),
          toNumber(payload.amount, 0),
          String(payload.notes || '').trim(),
          String(payload.linkedInvoiceId || payload.linkedInvoiceExternalId || '').trim(),
          JSON.stringify(payload)
        ]
      );
    });
    return res.status(201).json(payload);
  } catch (error) {
    console.error('MySQL payment received write failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to save payment received in MySQL' });
  }
});

app.put('/api/payment-received/:id', async (req, res) => {
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured for payment received module' });
  try {
    const paymentId = String(req.params.id || '').trim();
    const payment = req.body && typeof req.body === 'object' ? { ...req.body } : {};
    const payload = { ...payment, _id: String(payment._id || paymentId).trim() };
    const depositTo = await resolvePaymentDepositTo(payload);
    payload.depositTo = depositTo;
    const numericId = Number(paymentId);
    const safeNumericId = Number.isFinite(numericId) ? numericId : -1;
    const affectedRows = await withMysqlConnection(async (conn) => {
      await ensureVendorFinanceTables(conn);
      const [result] = await conn.query(
        `UPDATE payment_received SET
          external_id=?, customer_external_id=?, customer_name=?, payment_date=?, payment_mode=?, deposit_to=?, reference_number=?, amount=?, notes=?, linked_invoice_external_id=?, payload=?
         WHERE external_id = ? OR id = ?`,
        [
          payload._id,
          String(payload.customerId || payload.customerExternalId || '').trim(),
          String(payload.customerName || '').trim(),
          String(payload.paymentDate || '').trim() || null,
          String(payload.mode || payload.paymentMode || '').trim(),
          String(depositTo || '').trim(),
          String(payload.reference || payload.referenceNumber || '').trim(),
          toNumber(payload.amount, 0),
          String(payload.notes || '').trim(),
          String(payload.linkedInvoiceId || payload.linkedInvoiceExternalId || '').trim(),
          JSON.stringify(payload),
          paymentId,
          safeNumericId
        ]
      );
      return Number(result?.affectedRows || 0);
    });
    if (!affectedRows) return res.status(404).json({ error: 'Payment not found' });
    return res.json(payload);
  } catch (error) {
    console.error('MySQL payment received update failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to update payment received in MySQL' });
  }
});

app.delete('/api/payment-received/:id', async (req, res) => {
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured for payment received module' });
  try {
    const paymentId = String(req.params.id || '').trim();
    const numericId = Number(paymentId);
    const safeNumericId = Number.isFinite(numericId) ? numericId : -1;
    const deletedRows = await withMysqlConnection(async (conn) => {
      await ensureVendorFinanceTables(conn);
      const [result] = await conn.query('DELETE FROM payment_received WHERE external_id = ? OR id = ?', [paymentId, safeNumericId]);
      return Number(result?.affectedRows || 0);
    });
    if (!deletedRows) return res.status(404).json({ error: 'Payment not found' });
    return res.json({ success: true });
  } catch (error) {
    console.error('MySQL payment received delete failed:', error.message);
    return res.status(500).json({ error: error.message || 'Failed to delete payment received from MySQL' });
  }
});

app.post('/api/invoices', async (req, res) => {
  const invoices = canUseMysql() ? await loadInvoicesForContext() : readJsonFile(invoicesFile, []);
  const settings = await loadCurrentSettingsForNumbering();
  const amount = toNumber(req.body.amount, 0);
  const paymentReceivedEnabled = Boolean(req.body.paymentReceivedEnabled);
  const invoiceType = String(req.body.invoiceType || (toNumber(req.body.totalTax, 0) > 0 ? 'GST' : 'NON GST')).trim().toUpperCase() === 'NON GST' ? 'NON GST' : 'GST';
  const paymentSplits = paymentReceivedEnabled ? normalizePaymentSplits(req.body.paymentSplits, invoiceType) : [];
  const fallbackPaymentReceivedTotal = paymentSplits.reduce((sum, split) => sum + toNumber(split.amount, 0), 0);
  const paymentReceivedTotal = paymentReceivedEnabled
    ? Number(toNumber(req.body.paymentReceivedTotal, fallbackPaymentReceivedTotal).toFixed(2))
    : 0;

  if (paymentReceivedEnabled && paymentReceivedTotal > amount + 0.0001) {
    return res.status(400).json({ error: 'Amount received cannot be more than invoice total amount.' });
  }

  const savedStatus = String(req.body.status || '').trim().toUpperCase();
  const baseStatus = !savedStatus || savedStatus === 'DRAFT' ? 'SENT' : savedStatus;
  const status = paymentReceivedEnabled
    ? paymentReceivedTotal >= amount && amount > 0
      ? 'PAID'
      : paymentReceivedTotal > 0 || baseStatus === 'PAID'
        ? 'SENT'
        : baseStatus
    : baseStatus;
  const balanceDue = paymentReceivedEnabled
    ? Number(Math.max(amount - paymentReceivedTotal, 0).toFixed(2))
    : status === 'PAID'
      ? 0
      : amount;
  const invoiceDate = req.body.date || new Date().toISOString().slice(0, 10);
  const dueDate = req.body.dueDate || invoiceDate;
  const serviceScheduleDefaultTime = normalizeServiceScheduleTime(req.body.serviceScheduleDefaultTime, '10:00');
  const manualServiceSchedules = normalizeServiceSchedules(req.body.serviceSchedules, serviceScheduleDefaultTime);
  const serviceSchedules = manualServiceSchedules.length > 0
    ? manualServiceSchedules
    : buildServiceScheduleEntries({ ...req.body, serviceScheduleDefaultTime });
  const showPaymentDetailsInPdf = req.body.showPaymentDetailsInPdf == null
    ? true
    : Boolean(req.body.showPaymentDetailsInPdf);
  const showGstNumberInPdf = req.body.showGstNumberInPdf == null
    ? true
    : Boolean(req.body.showGstNumberInPdf);

  const newInvoice = {
    _id: `INV-${Date.now()}`,
    customerId: req.body.customerId || '',
    date: invoiceDate,
    invoiceNumber: req.body.invoiceNumber || createNextInvoiceNumber(invoices, settings, invoiceType),
    orderNumber: req.body.orderNumber || '',
    customerName: req.body.customerName || '',
    invoiceType,
    customerType: String(req.body.customerType || req.body.customer_type || 'New').trim() || 'New',
    serviceRelationshipType: normalizeRenewalRelationshipType(req.body.serviceRelationshipType || req.body.service_relationship_type || 'ONE_TIME'),
    renewalEligible: normalizeRenewalEligibleFlag(req.body.renewalEligible ?? req.body.renewal_eligible, false),
    contractDurationValue: toNumber(req.body.contractDurationValue ?? req.body.contract_duration_value, 0),
    contractDurationUnit: normalizeRenewalDurationUnit(req.body.contractDurationUnit || req.body.contract_duration_unit || 'MONTH'),
    billingAddressSource: req.body.billingAddressSource || 'billing',
    shippingAddressSource: req.body.shippingAddressSource || 'shipping',
    customShippingAddresses: Array.isArray(req.body.customShippingAddresses) ? req.body.customShippingAddresses : [],
    placeOfSupply: req.body.placeOfSupply || '',
    leadSource: String(req.body.leadSource || req.body.lead_source || '').trim(),
    billingAddressText: req.body.billingAddressText || '',
    shippingAddressText: req.body.shippingAddressText || '',
    customerPremiseId: req.body.customerPremiseId || req.body.customer_premise_id || '',
    premiseLabel: req.body.premiseLabel || req.body.premise_label || '',
    premiseAddress: req.body.premiseAddress || req.body.premise_address || req.body.billingAddressText || '',
    premiseAreaName: req.body.premiseAreaName || req.body.premise_area_name || '',
    premiseCity: req.body.premiseCity || req.body.premise_city || '',
    premiseState: req.body.premiseState || req.body.premise_state || '',
    premisePincode: req.body.premisePincode || req.body.premise_pincode || '',
    premiseGoogleMapUrl: req.body.premiseGoogleMapUrl || req.body.premise_google_map_url || '',
    terms: req.body.terms || 'Paid',
    salesperson: req.body.salesperson || '',
    servicePeriod: req.body.servicePeriod || '',
    servicePeriodStart: req.body.servicePeriodStart || '',
    servicePeriodEnd: req.body.servicePeriodEnd || '',
    subject: req.body.subject || '',
    items: Array.isArray(req.body.items) ? req.body.items : [],
    subtotal: toNumber(req.body.subtotal, amount),
    totalTax: toNumber(req.body.totalTax, 0),
    withholdingType: req.body.withholdingType || 'TDS',
    withholdingRate: toNumber(req.body.withholdingRate, 0),
    withholdingAmount: toNumber(req.body.withholdingAmount, 0),
    discount: toNumber(req.body.discount, 0),
    roundOff: toNumber(req.body.roundOff, 0),
    total: toNumber(req.body.total, amount),
    customerNotes: req.body.customerNotes || '',
    termsAndConditions: req.body.termsAndConditions || '',
    termsAndConditionsEdited: req.body.termsAndConditionsEdited === true,
    serviceScheduleDefaultTime,
    serviceSchedules,
    showPaymentDetailsInPdf,
    showGstNumberInPdf,
    paymentReceivedEnabled,
    paymentSplits,
    paymentReceivedTotal,
    attachments: Array.isArray(req.body.attachments) ? req.body.attachments : [],
    status,
    dueDate,
    amount,
    balanceDue,
    notes: req.body.notes || '',
    createdAt: new Date().toISOString()
  };

  if (findDuplicateInvoiceNumber(invoices, newInvoice.invoiceNumber)) {
    return res.status(400).json({ error: 'Invoice number already exists. Please use a unique invoice number.' });
  }

  if (canUseMysql()) {
    try {
      await syncInvoiceToMysql(newInvoice);
      await updateSettingsNextInvoiceNumber(newInvoice.invoiceNumber, settings, invoiceType);
    } catch (error) {
      console.error('MySQL invoice write failed:', error.message);
      return res.status(500).json({ error: error.message || 'Failed to create invoice in MySQL' });
    }
    try {
      const shadowInvoices = readJsonFile(invoicesFile, []);
      shadowInvoices.push(newInvoice);
      fs.writeFileSync(invoicesFile, JSON.stringify(shadowInvoices, null, 2));
    } catch (error) {
      console.error('JSON invoice shadow write failed:', error.message);
    }
  } else {
    invoices.push(newInvoice);
    fs.writeFileSync(invoicesFile, JSON.stringify(invoices, null, 2));
    await updateSettingsNextInvoiceNumber(newInvoice.invoiceNumber, settings, invoiceType);
  }

  try {
    newInvoice.renewalSync = await markMatchingRenewalCompleteForInvoice(newInvoice, req);
  } catch (error) {
    console.error('Failed to mark renewal complete after invoice create:', error.message);
  }

  try {
    await updateSettingsCurrentBalancesFromInvoicePayments({ nextInvoice: newInvoice });
  } catch (error) {
    console.error('Failed to update bank balances after invoice create:', error.message);
  }

  invalidateDashboardSummaryCache();
  res.json(newInvoice);
});

app.put('/api/invoices/:id', async (req, res) => {
  const invoices = canUseMysql() ? await loadInvoicesForContext() : readJsonFile(invoicesFile, []);
  const settings = await loadCurrentSettingsForNumbering();
  const invoiceIndex = invoices.findIndex((invoice) => invoice._id === req.params.id);

  if (invoiceIndex === -1) {
    return res.status(404).json({ error: 'Invoice not found' });
  }

  const current = invoices[invoiceIndex];
  const amount = toNumber(req.body.amount ?? current.amount, 0);
  const paymentReceivedEnabled = req.body.paymentReceivedEnabled == null
    ? Boolean(current.paymentReceivedEnabled)
    : Boolean(req.body.paymentReceivedEnabled);
  const showPaymentDetailsInPdf = req.body.showPaymentDetailsInPdf == null
    ? (current.showPaymentDetailsInPdf == null ? true : Boolean(current.showPaymentDetailsInPdf))
    : Boolean(req.body.showPaymentDetailsInPdf);
  const paymentSplitsSource = req.body.paymentSplits == null ? current.paymentSplits : req.body.paymentSplits;
  const nextInvoiceType = String(req.body.invoiceType ?? current.invoiceType ?? ((toNumber(req.body.totalTax ?? current.totalTax, 0) > 0) ? 'GST' : 'NON GST')).trim().toUpperCase() === 'NON GST' ? 'NON GST' : 'GST';
  const paymentSplits = paymentReceivedEnabled ? normalizePaymentSplits(paymentSplitsSource, nextInvoiceType) : [];
  const fallbackPaymentReceivedTotal = paymentSplits.reduce((sum, split) => sum + toNumber(split.amount, 0), 0);
  const paymentReceivedTotal = paymentReceivedEnabled
    ? Number(toNumber(req.body.paymentReceivedTotal, fallbackPaymentReceivedTotal).toFixed(2))
    : 0;

  if (paymentReceivedEnabled && paymentReceivedTotal > amount + 0.0001) {
    return res.status(400).json({ error: 'Amount received cannot be more than invoice total amount.' });
  }

  const savedStatus = String(req.body.status || current.status || '').trim().toUpperCase();
  const baseStatus = !savedStatus || savedStatus === 'DRAFT' ? 'SENT' : savedStatus;
  const status = paymentReceivedEnabled
    ? paymentReceivedTotal >= amount && amount > 0
      ? 'PAID'
      : paymentReceivedTotal > 0 || baseStatus === 'PAID'
        ? 'SENT'
        : baseStatus
    : baseStatus;
  const nextBalanceDue = paymentReceivedEnabled
    ? Number(Math.max(amount - paymentReceivedTotal, 0).toFixed(2))
    : status === 'PAID'
      ? 0
      : amount;
  const serviceScheduleDefaultTime = normalizeServiceScheduleTime(
    req.body.serviceScheduleDefaultTime ?? current.serviceScheduleDefaultTime,
    '10:00'
  );
  const manualServiceSchedules = req.body.serviceSchedules == null
    ? normalizeServiceSchedules(current.serviceSchedules, serviceScheduleDefaultTime)
    : normalizeServiceSchedules(req.body.serviceSchedules, serviceScheduleDefaultTime);
  const serviceSchedules = manualServiceSchedules.length > 0
    ? manualServiceSchedules
    : buildServiceScheduleEntries({ ...current, ...req.body, serviceScheduleDefaultTime });
  const showGstNumberInPdf = req.body.showGstNumberInPdf == null
    ? (current.showGstNumberInPdf == null ? true : Boolean(current.showGstNumberInPdf))
    : Boolean(req.body.showGstNumberInPdf);

  const updatedInvoice = {
    ...current,
    ...req.body,
    _id: current._id,
    date: req.body.date ?? current.date ?? new Date().toISOString().slice(0, 10),
    invoiceNumber: req.body.invoiceNumber ?? current.invoiceNumber ?? createNextInvoiceNumber(invoices, settings, invoiceType),
    orderNumber: req.body.orderNumber ?? current.orderNumber ?? '',
    customerName: req.body.customerName ?? current.customerName ?? '',
    invoiceType: String(req.body.invoiceType ?? current.invoiceType ?? ((toNumber(req.body.totalTax ?? current.totalTax, 0) > 0) ? 'GST' : 'NON GST')).trim().toUpperCase() === 'NON GST' ? 'NON GST' : 'GST',
    customerType: String(req.body.customerType ?? req.body.customer_type ?? current.customerType ?? current.customer_type ?? 'New').trim() || 'New',
    serviceRelationshipType: normalizeRenewalRelationshipType(req.body.serviceRelationshipType ?? req.body.service_relationship_type ?? current.serviceRelationshipType ?? current.service_relationship_type ?? 'ONE_TIME'),
    renewalEligible: normalizeRenewalEligibleFlag(req.body.renewalEligible ?? req.body.renewal_eligible ?? current.renewalEligible ?? current.renewal_eligible, false),
    contractDurationValue: toNumber(req.body.contractDurationValue ?? req.body.contract_duration_value ?? current.contractDurationValue ?? current.contract_duration_value, 0),
    contractDurationUnit: normalizeRenewalDurationUnit(req.body.contractDurationUnit ?? req.body.contract_duration_unit ?? current.contractDurationUnit ?? current.contract_duration_unit ?? 'MONTH'),
    leadSource: String(req.body.leadSource ?? req.body.lead_source ?? current.leadSource ?? current.lead_source ?? '').trim(),
    discount: toNumber(req.body.discount ?? current.discount, 0),
    roundOff: toNumber(req.body.roundOff ?? req.body.round_off ?? current.roundOff ?? current.round_off, 0),
    servicePeriodStart: req.body.servicePeriodStart ?? current.servicePeriodStart ?? '',
    servicePeriodEnd: req.body.servicePeriodEnd ?? current.servicePeriodEnd ?? '',
    serviceScheduleDefaultTime,
    serviceSchedules,
    showPaymentDetailsInPdf,
    showGstNumberInPdf,
    status,
    dueDate: req.body.dueDate ?? current.dueDate ?? current.date,
    amount,
    balanceDue: nextBalanceDue,
    paymentReceivedEnabled,
    paymentSplits,
    paymentReceivedTotal,
    customerPremiseId: req.body.customerPremiseId ?? req.body.customer_premise_id ?? current.customerPremiseId ?? current.customer_premise_id ?? '',
    premiseLabel: req.body.premiseLabel ?? req.body.premise_label ?? current.premiseLabel ?? current.premise_label ?? '',
    premiseAddress: req.body.premiseAddress ?? req.body.premise_address ?? current.premiseAddress ?? current.premise_address ?? '',
    premiseAreaName: req.body.premiseAreaName ?? req.body.premise_area_name ?? current.premiseAreaName ?? current.premise_area_name ?? '',
    premiseCity: req.body.premiseCity ?? req.body.premise_city ?? current.premiseCity ?? current.premise_city ?? '',
    premiseState: req.body.premiseState ?? req.body.premise_state ?? current.premiseState ?? current.premise_state ?? '',
    premisePincode: req.body.premisePincode ?? req.body.premise_pincode ?? current.premisePincode ?? current.premise_pincode ?? '',
    premiseGoogleMapUrl: req.body.premiseGoogleMapUrl ?? req.body.premise_google_map_url ?? current.premiseGoogleMapUrl ?? current.premise_google_map_url ?? '',
    termsAndConditionsEdited: req.body.termsAndConditionsEdited == null
      ? Boolean(current.termsAndConditionsEdited)
      : req.body.termsAndConditionsEdited === true,
    notes: req.body.notes ?? current.notes ?? ''
  };

  if (findDuplicateInvoiceNumber(invoices, updatedInvoice.invoiceNumber, current._id)) {
    return res.status(400).json({ error: 'Invoice number already exists. Please use a unique invoice number.' });
  }

  if (canUseMysql()) {
    try {
      await syncInvoiceToMysql(updatedInvoice);
      await updateSettingsNextInvoiceNumber(updatedInvoice.invoiceNumber, settings, updatedInvoice.invoiceType);
    } catch (error) {
      console.error('MySQL invoice update failed:', error.message);
      return res.status(500).json({ error: error.message || 'Failed to update invoice in MySQL' });
    }
    try {
      const jsonInvoices = readJsonFile(invoicesFile, []);
      const jsonIndex = jsonInvoices.findIndex((invoice) => String(invoice?._id || '') === String(updatedInvoice._id || ''));
      if (jsonIndex === -1) jsonInvoices.push(updatedInvoice);
      else jsonInvoices[jsonIndex] = updatedInvoice;
      fs.writeFileSync(invoicesFile, JSON.stringify(jsonInvoices, null, 2));
    } catch (error) {
      console.error('JSON invoice shadow update failed:', error.message);
    }
  } else {
    invoices[invoiceIndex] = updatedInvoice;
    fs.writeFileSync(invoicesFile, JSON.stringify(invoices, null, 2));
    await updateSettingsNextInvoiceNumber(updatedInvoice.invoiceNumber, settings, updatedInvoice.invoiceType);
  }

  try {
    updatedInvoice.renewalSync = await markMatchingRenewalCompleteForInvoice(updatedInvoice, req);
  } catch (error) {
    console.error('Failed to mark renewal complete after invoice update:', error.message);
  }

  try {
    if (canUseMysql()) {
      const existingRenewal = await findRenewalRow(renewalIdFromContract(updatedInvoice._id, updatedInvoice.customerName || ''));
      updatedInvoice.renewalSourceSync = await syncRenewalToMysql({ invoice: updatedInvoice, existing: existingRenewal });
    }
  } catch (error) {
    console.error('Failed to refresh renewal source after invoice update:', error.message);
  }

  try {
    await updateSettingsCurrentBalancesFromInvoicePayments({ previousInvoice: current, nextInvoice: updatedInvoice });
  } catch (error) {
    console.error('Failed to update bank balances after invoice update:', error.message);
  }

  invalidateDashboardSummaryCache();
  res.json(updatedInvoice);
});

app.delete('/api/invoices/:id', async (req, res) => {
  const invoicesForDelete = canUseMysql() ? await loadInvoicesForContext() : readJsonFile(invoicesFile, []);
  const invoiceToDelete = invoicesForDelete.find((invoice) => invoice._id === req.params.id) || null;
  if (!invoiceToDelete) {
    return res.status(404).json({ error: 'Invoice not found' });
  }

  if (canUseMysql()) {
    try {
      const deletedRows = await withMysqlConnection(async (conn) => {
        await conn.query('DELETE FROM invoice_items WHERE invoice_external_id = ?', [req.params.id]);
        const [result] = await conn.query('DELETE FROM invoices WHERE external_id = ?', [req.params.id]);
        return Number(result?.affectedRows || 0);
      });
      if (!deletedRows) return res.status(404).json({ error: 'Invoice not found' });
    } catch (error) {
      console.error('MySQL invoice delete failed:', error.message);
      return res.status(500).json({ error: error.message || 'Failed to delete invoice from MySQL' });
    }
    try {
      const invoices = readJsonFile(invoicesFile, []);
      const updatedInvoices = invoices.filter((invoice) => invoice._id !== req.params.id);
      fs.writeFileSync(invoicesFile, JSON.stringify(updatedInvoices, null, 2));
    } catch (error) {
      console.error('JSON invoice shadow delete failed:', error.message);
    }
  } else {
    const updatedInvoices = invoicesForDelete.filter((invoice) => invoice._id !== req.params.id);
    fs.writeFileSync(invoicesFile, JSON.stringify(updatedInvoices, null, 2));
  }

  try {
    await updateSettingsCurrentBalancesFromInvoicePayments({ previousInvoice: invoiceToDelete, nextInvoice: null });
  } catch (error) {
    console.error('Failed to update bank balances after invoice delete:', error.message);
  }

  try {
    await cleanupRenewalsForDeletedInvoice(req.params.id);
  } catch (error) {
    console.error('Renewal cleanup failed after invoice delete:', error.message);
  }

  try {
    await pruneOrphanAssignedJobs({ source: 'invoice-delete' });
  } catch (error) {
    console.error('Orphan job cleanup failed after invoice delete:', error.message);
  }

  invalidateDashboardSummaryCache();
  res.json({ message: 'Invoice deleted' });
});

app.get('/api/service-schedules', async (req, res) => {
  const invoices = canUseMysql() ? await loadInvoicesForContext() : readJsonFile(invoicesFile, []);
  const schedules = invoices
    .flatMap((invoice) => {
      const defaultTime = normalizeServiceScheduleTime(invoice.serviceScheduleDefaultTime, '10:00');
      const savedSchedules = normalizeServiceSchedules(invoice.serviceSchedules, defaultTime);
      const sourceSchedules = savedSchedules.length > 0 ? savedSchedules : buildServiceScheduleEntries(invoice);

      return sourceSchedules.map((schedule, index) => ({
        _id: `${invoice._id}-${schedule.serviceDate}-${schedule.serviceNumber}-${index}`,
        invoiceId: invoice._id,
        invoiceNumber: invoice.invoiceNumber || '',
        customerId: invoice.customerId || '',
        customerName: invoice.customerName || '',
        serviceNumber: Number(schedule.serviceNumber || index + 1),
        serviceDate: schedule.serviceDate,
        serviceTime: normalizeServiceScheduleTime(schedule.serviceTime, defaultTime),
        itemId: schedule.itemId || '',
        itemName: schedule.itemName || '',
        itemDescription: schedule.itemDescription || '',
        status: schedule.status || 'Scheduled'
      }));
    })
    .filter((schedule) => parseDateOnly(schedule.serviceDate))
    .sort((a, b) => {
      const aStamp = `${a.serviceDate || ''}T${a.serviceTime || '00:00'}`;
      const bStamp = `${b.serviceDate || ''}T${b.serviceTime || '00:00'}`;
      if (aStamp === bStamp) {
        return String(a.customerName || '').localeCompare(String(b.customerName || ''));
      }
      return aStamp.localeCompare(bStamp);
    });

  res.json(schedules);
});

app.get('/api/customers/:id/profit-loss', async (req, res) => {
  try {
    const snapshot = await buildProfitSnapshot({ customerId: req.params.id, includeAllCustomerContracts: true });
    return res.json(snapshot);
  } catch (error) {
    console.error('Failed to load customer profit-loss summary:', error.message);
    return res.status(500).json({ error: 'Failed to fetch customer profit summary' });
  }
});

app.get('/api/contracts/:id/profit-loss', async (req, res) => {
  try {
    const snapshot = await buildProfitSnapshot({ contractId: req.params.id });
    if (!snapshot?.selectedContract && !snapshot?.contractRows?.length) {
      return res.status(404).json({ error: 'Contract not found' });
    }
    return res.json(snapshot);
  } catch (error) {
    console.error('Failed to load contract profit-loss summary:', error.message);
    return res.status(500).json({ error: 'Failed to fetch contract profit summary' });
  }
});

app.get('/api/service-visits/:id/job-cost', async (req, res) => {
  try {
    const snapshot = await buildProfitSnapshot({ serviceVisitId: req.params.id });
    const visit = snapshot?.visitRows?.find((row) => String(row.id || '') === String(req.params.id || '')) || null;
    const items = visit?.costItems || [];
    if (!visit) return res.status(404).json({ error: 'Service visit not found' });
    return res.json({
      visit,
      items,
      summary: {
        totalCost: Number(visit.totalCost || 0),
        revenue: Number(visit.revenue || 0),
        profit: Number(visit.profit || 0),
        marginPercent: Number(visit.marginPercent || 0),
        breakdown: groupProfitCostItems(items)
      },
      contract: snapshot?.selectedContract || null,
      customer: snapshot?.customer || null,
      settings: snapshot?.settings || null
    });
  } catch (error) {
    console.error('Failed to load service visit job cost:', error.message);
    return res.status(500).json({ error: 'Failed to fetch job cost summary' });
  }
});

app.post('/api/service-visits/:id/job-cost-items', async (req, res) => {
  const targetVisitId = String(req.params.id || '').trim();
  if (!targetVisitId) return res.status(400).json({ error: 'Service visit id is required' });
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured for job costing' });

  try {
    const incomingItems = Array.isArray(req.body?.items)
      ? req.body.items
      : [req.body];
    const job = await loadJobByIdFromMysql(targetVisitId);
    if (!job) return res.status(404).json({ error: 'Service visit not found' });
    if (incomingItems.some((item) => !String(item?.description || '').trim())) {
      return res.status(400).json({ error: 'Job cost item description is required' });
    }

    await withMysqlConnection(async (conn) => {
      await ensureJobCostInfrastructure(conn);
      for (const rawItem of incomingItems) {
        const normalized = normalizeProfitItem({
          ...rawItem,
          customerId: String(rawItem?.customerId || job.customerId || job.customer_external_id || '').trim(),
          contractId: String(rawItem?.contractId || job.contractId || job.invoiceId || job.invoice_external_id || '').trim(),
          serviceVisitId: targetVisitId,
          itemType: normalizeProfitCostType(rawItem?.itemType || rawItem?.item_type || 'other'),
          stockItemId: String(rawItem?.stockItemId || rawItem?.stock_item_id || '').trim(),
          description: String(rawItem?.description || '').trim(),
          quantity: Math.max(0, toNumber(rawItem?.quantity, 0)),
          unit: String(rawItem?.unit || '').trim(),
          unitCost: Math.max(0, toNumber(rawItem?.unitCost ?? rawItem?.unit_cost, 0)),
          totalCost: Math.max(0, toNumber(rawItem?.totalCost ?? rawItem?.total_cost, 0)),
          source: normalizeProfitCostSource(rawItem?.source || 'manual'),
          notes: String(rawItem?.notes || '').trim(),
          payload: rawItem && typeof rawItem === 'object' ? rawItem : {}
        }, rawItem?._id || rawItem?.external_id || `JCI-${targetVisitId}-${Date.now()}-${Math.floor(Math.random() * 1000)}`);
        normalized.totalCost = Number((normalized.totalCost || (normalized.quantity * normalized.unitCost)).toFixed(2));
        if (normalized.totalCost <= 0 && normalized.unitCost > 0 && normalized.quantity > 0) {
          normalized.totalCost = Number((normalized.quantity * normalized.unitCost).toFixed(2));
        }
        await conn.query(
          `INSERT INTO job_cost_items (
            external_id, customer_external_id, contract_id, service_visit_id, item_type, stock_item_id, description,
            quantity, unit, unit_cost, total_cost, source, notes, payload
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            customer_external_id=VALUES(customer_external_id),
            contract_id=VALUES(contract_id),
            service_visit_id=VALUES(service_visit_id),
            item_type=VALUES(item_type),
            stock_item_id=VALUES(stock_item_id),
            description=VALUES(description),
            quantity=VALUES(quantity),
            unit=VALUES(unit),
            unit_cost=VALUES(unit_cost),
            total_cost=VALUES(total_cost),
            source=VALUES(source),
            notes=VALUES(notes),
            payload=VALUES(payload)`,
          [
            normalized._id,
            normalized.customerId || null,
            normalized.contractId || null,
            normalized.serviceVisitId || null,
            normalized.itemType,
            normalized.stockItemId || null,
            normalized.description || null,
            normalized.quantity,
            normalized.unit || null,
            normalized.unitCost,
            normalized.totalCost,
            normalized.source,
            normalized.notes || null,
            JSON.stringify(normalized.payload || {})
          ]
        );
      }
    });

    const snapshot = await buildProfitSnapshot({ serviceVisitId: targetVisitId });
    const visit = snapshot?.visitRows?.find((row) => String(row.id || '') === targetVisitId) || null;
    return res.status(201).json({
      visit,
      items: visit?.costItems || [],
      summary: visit ? {
        totalCost: Number(visit.totalCost || 0),
        revenue: Number(visit.revenue || 0),
        profit: Number(visit.profit || 0),
        marginPercent: Number(visit.marginPercent || 0),
        breakdown: groupProfitCostItems(visit.costItems || [])
      } : null
    });
  } catch (error) {
    console.error('Failed to save job cost item:', error.message);
    return res.status(500).json({ error: 'Failed to save job cost item' });
  }
});

app.put('/api/job-cost-items/:id', async (req, res) => {
  const targetId = String(req.params.id || '').trim();
  if (!targetId) return res.status(400).json({ error: 'Job cost item id is required' });
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured for job costing' });

  try {
    const existing = await withMysqlConnection(async (conn) => {
      await ensureJobCostInfrastructure(conn);
      const [rows] = await conn.query('SELECT * FROM job_cost_items WHERE external_id = ? OR id = ? LIMIT 1', [targetId, /^\d+$/.test(targetId) ? Number(targetId) : -1]);
      return Array.isArray(rows) && rows[0] ? mapProfitItemRow(rows[0]) : null;
    });
    if (!existing) return res.status(404).json({ error: 'Job cost item not found' });

    const next = normalizeProfitItem({
      ...existing,
      ...req.body,
      _id: existing._id,
      customerId: String(req.body?.customerId ?? existing.customerId ?? '').trim(),
      contractId: String(req.body?.contractId ?? existing.contractId ?? '').trim(),
      serviceVisitId: String(req.body?.serviceVisitId ?? existing.serviceVisitId ?? '').trim(),
      itemType: normalizeProfitCostType(req.body?.itemType ?? req.body?.item_type ?? existing.itemType),
      stockItemId: String(req.body?.stockItemId ?? existing.stockItemId ?? '').trim(),
      description: String(req.body?.description ?? existing.description ?? '').trim(),
      quantity: Math.max(0, toNumber(req.body?.quantity ?? existing.quantity, 0)),
      unit: String(req.body?.unit ?? existing.unit ?? '').trim(),
      unitCost: Math.max(0, toNumber(req.body?.unitCost ?? req.body?.unit_cost ?? existing.unitCost, 0)),
      totalCost: Math.max(0, toNumber(req.body?.totalCost ?? req.body?.total_cost ?? existing.totalCost, 0)),
      source: normalizeProfitCostSource(req.body?.source ?? existing.source),
      notes: String(req.body?.notes ?? existing.notes ?? '').trim(),
      payload: req.body && typeof req.body === 'object' ? { ...existing.payload, ...req.body } : existing.payload
    }, existing._id);

    await withMysqlConnection(async (conn) => {
      await ensureJobCostInfrastructure(conn);
      await conn.query(
        `UPDATE job_cost_items SET
          customer_external_id = ?,
          contract_id = ?,
          service_visit_id = ?,
          item_type = ?,
          stock_item_id = ?,
          description = ?,
          quantity = ?,
          unit = ?,
          unit_cost = ?,
          total_cost = ?,
          source = ?,
          notes = ?,
          payload = ?,
          updated_at = CURRENT_TIMESTAMP
         WHERE external_id = ? OR id = ?`,
        [
          next.customerId || null,
          next.contractId || null,
          next.serviceVisitId || null,
          next.itemType,
          next.stockItemId || null,
          next.description || null,
          next.quantity,
          next.unit || null,
          next.unitCost,
          next.totalCost,
          next.source,
          next.notes || null,
          JSON.stringify(next.payload || {}),
          targetId,
          /^\d+$/.test(targetId) ? Number(targetId) : -1
        ]
      );
    });

    return res.json(next);
  } catch (error) {
    console.error('Failed to update job cost item:', error.message);
    return res.status(500).json({ error: 'Failed to update job cost item' });
  }
});

app.delete('/api/job-cost-items/:id', async (req, res) => {
  const targetId = String(req.params.id || '').trim();
  if (!targetId) return res.status(400).json({ error: 'Job cost item id is required' });
  if (!canUseMysql()) return res.status(500).json({ error: 'MySQL is not configured for job costing' });

  try {
    const deletedRows = await withMysqlConnection(async (conn) => {
      await ensureJobCostInfrastructure(conn);
      const [result] = await conn.query('DELETE FROM job_cost_items WHERE external_id = ? OR id = ?', [targetId, /^\d+$/.test(targetId) ? Number(targetId) : -1]);
      return Number(result?.affectedRows || 0);
    });
    if (!deletedRows) return res.status(404).json({ error: 'Job cost item not found' });
    return res.json({ message: 'Job cost item deleted' });
  } catch (error) {
    console.error('Failed to delete job cost item:', error.message);
    return res.status(500).json({ error: 'Failed to delete job cost item' });
  }
});

app.get('/api/payments', (req, res) => {
  res.json(readJsonFile(paymentsFile, []));
});

const recalculateInvoiceFromPayments = (invoice, payments) => {
  const invoiceAmount = toNumber(invoice?.amount, 0);
  const totalPaid = payments.reduce((sum, payment) => {
    if (payment?.invoiceId !== invoice?._id) return sum;
    return sum + toNumber(payment?.amount, 0);
  }, 0);
  const balanceDue = Number(Math.max(invoiceAmount - totalPaid, 0).toFixed(2));
  return {
    ...invoice,
    balanceDue,
    status: balanceDue === 0 ? 'PAID' : 'SENT'
  };
};

app.post('/api/payments', (req, res) => {
  const payments = readJsonFile(paymentsFile, []);
  const invoices = readJsonFile(invoicesFile, []);

  const invoice = invoices.find((entry) =>
    (req.body.invoiceId && entry._id === req.body.invoiceId) ||
    (req.body.invoiceNumber && entry.invoiceNumber === req.body.invoiceNumber)
  );

  if (!invoice) {
    return res.status(404).json({ error: 'Invoice not found for payment' });
  }

  const paymentAmount = toNumber(req.body.amount, 0);
  const invoiceAmount = toNumber(invoice.amount, 0);
  const currentBalance = toNumber(invoice.balanceDue, invoiceAmount);

  if (paymentAmount <= 0) {
    return res.status(400).json({ error: 'Payment amount must be greater than zero' });
  }

  if (paymentAmount > currentBalance) {
    return res.status(400).json({ error: 'Payment amount cannot exceed invoice balance due' });
  }

  const nextBalance = Number((currentBalance - paymentAmount).toFixed(2));
  invoice.balanceDue = nextBalance;
  invoice.status = nextBalance === 0 ? 'PAID' : 'SENT';
  fs.writeFileSync(invoicesFile, JSON.stringify(invoices, null, 2));

  const payment = {
    _id: `PAY-${Date.now()}`,
    paymentNumber: `RCPT-${Date.now().toString().slice(-6)}`,
    paymentDate: req.body.paymentDate || new Date().toISOString().slice(0, 10),
    invoiceId: invoice._id,
    invoiceNumber: invoice.invoiceNumber || '',
    customerName: invoice.customerName || req.body.customerName || '',
    amount: paymentAmount,
    previousBalance: currentBalance,
    balanceAfterPayment: nextBalance,
    mode: req.body.mode || 'Bank Transfer',
    reference: req.body.reference || '',
    notes: req.body.notes || '',
    createdAt: new Date().toISOString()
  };

  payments.push(payment);
  fs.writeFileSync(paymentsFile, JSON.stringify(payments, null, 2));
  res.json({ payment, invoice });
});

app.delete('/api/payments/:id', (req, res) => {
  const payments = readJsonFile(paymentsFile, []);
  const invoices = readJsonFile(invoicesFile, []);
  const paymentIndex = payments.findIndex((entry) => entry._id === req.params.id);

  if (paymentIndex < 0) {
    return res.status(404).json({ error: 'Payment not found' });
  }

  const [deletedPayment] = payments.splice(paymentIndex, 1);
  const invoiceIndex = invoices.findIndex((entry) => entry._id === deletedPayment.invoiceId);
  let updatedInvoice = null;

  if (invoiceIndex >= 0) {
    updatedInvoice = recalculateInvoiceFromPayments(invoices[invoiceIndex], payments);
    invoices[invoiceIndex] = updatedInvoice;
    fs.writeFileSync(invoicesFile, JSON.stringify(invoices, null, 2));
  }

  fs.writeFileSync(paymentsFile, JSON.stringify(payments, null, 2));
  return res.json({ message: 'Payment deleted', payment: deletedPayment, invoice: updatedInvoice });
});

const renewalStatusesNew = new Set(['Pending', 'Follow-up', 'Done', 'Declined', 'Overdue', 'NOT_DUE', 'UPCOMING', 'DUE', 'FOLLOW_UP', 'OVERDUE', 'RENEWED', 'DECLINED', 'EXPIRED', 'WON', 'LOST']);
const renewalFinalStatuses = new Set(['Done', 'Declined', 'RENEWED', 'DECLINED', 'WON', 'LOST']);
const renewalLegacyEditableStatuses = new Set(['NOT_DUE', 'UPCOMING', 'DUE', 'FOLLOW_UP', 'OVERDUE', 'EXPIRED']);
const renewalOutcomes = new Set(['PENDING', 'WON', 'LOST']);
const renewalTimingStatuses = new Set(['ON_TIME', 'LATE', 'OVERDUE_PENDING', 'UPCOMING']);
const renewalRelationshipTypes = new Set(['CONTRACT', 'ONE_TIME', 'RECURRING', 'NEEDS_REVIEW']);
const renewalDurationUnits = new Set(['DAY', 'MONTH', 'YEAR']);
const renewalSqlDate = (value) => {
  const parsed = parseDateOnly(value);
  return parsed ? formatDateInput(parsed) : null;
};
const renewalSqlDateTime = (value = new Date()) => {
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 19).replace('T', ' ');
};
const normalizeRenewalRelationshipType = (value, fallback = 'ONE_TIME') => {
  const raw = String(value || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (['CONTRACT', 'ONE_TIME', 'RECURRING', 'NEEDS_REVIEW'].includes(raw)) return raw;
  if (['ONE_TIME_TREATMENT', 'SINGLE', 'SINGLE_TIME', 'SINGLE_TREATMENT'].includes(raw)) return 'ONE_TIME';
  return renewalRelationshipTypes.has(fallback) ? fallback : 'ONE_TIME';
};
const normalizeRenewalDurationUnit = (value, fallback = 'MONTH') => {
  const raw = String(value || '').trim().toUpperCase().replace(/S$/, '');
  if (renewalDurationUnits.has(raw)) return raw;
  return renewalDurationUnits.has(fallback) ? fallback : 'MONTH';
};
const normalizeRenewalEligibleFlag = (value, fallback = false) => {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  const raw = String(value || '').trim().toLowerCase();
  if (['true', 'yes', '1', 'eligible'].includes(raw)) return true;
  if (['false', 'no', '0', 'not eligible', 'not_eligible'].includes(raw)) return false;
  return Boolean(fallback);
};
const renewalCleanStatus = (status) => {
  const raw = String(status || '').trim();
  if (!raw) return 'DUE';
  const normalized = raw.toUpperCase().replace(/[\s-]+/g, '_');
  if (normalized === 'DONE' || normalized === 'RENEWED') return 'RENEWED';
  if (normalized === 'DECLINED' || normalized === 'LOST') return 'DECLINED';
  if (normalized === 'FOLLOW_UP' || normalized === 'FOLLOWUP') return 'FOLLOW_UP';
  if (normalized === 'PENDING') return 'DUE';
  if (renewalStatusesNew.has(normalized)) return normalized;
  if (renewalStatusesNew.has(raw)) return raw;
  return 'DUE';
};
const renewalLegacyStatusForEdit = (status, stored) => {
  const requested = String(status ?? '').trim();
  const current = renewalCleanStatus(stored.renewal_status || stored.status);
  const legacyStatus = renewalCleanStatus(stored.status);
  const closed = renewalFinalStatuses.has(current) || renewalFinalStatuses.has(legacyStatus)
    || ['WON', 'LOST'].includes(deriveRenewalOutcome(stored));
  const next = renewalCleanStatus(requested);

  // Accept a closed status echoed by an older editor, preserving the two stored fields verbatim.
  if (!requested || (closed && (next === current || next === legacyStatus))) {
    return { status: stored.status, renewalStatus: stored.renewal_status };
  }
  if (closed || renewalFinalStatuses.has(next)) return null;
  const editable = renewalLegacyEditableStatuses.has(next) ? next : 'DUE';
  return { status: renewalUiStatus(editable), renewalStatus: editable };
};
const renewalMoney = (value, fallback = null) => {
  if (value === null || value === undefined || value === '') return fallback;
  const amount = toNumber(value, Number.NaN);
  return Number.isFinite(amount) ? Number(amount.toFixed(2)) : fallback;
};
const normalizeRenewalOutcome = (value, fallback = 'PENDING') => {
  const raw = String(value || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (renewalOutcomes.has(raw)) return raw;
  if (['DONE', 'RENEWED', 'CONFIRMED'].includes(raw)) return 'WON';
  if (['DECLINED', 'LOST'].includes(raw)) return 'LOST';
  return renewalOutcomes.has(fallback) ? fallback : 'PENDING';
};
const normalizeRenewalTiming = (value, fallback = '') => {
  const raw = String(value || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (renewalTimingStatuses.has(raw)) return raw;
  return renewalTimingStatuses.has(fallback) ? fallback : '';
};
// Legacy terminal status is historical evidence, not an explicit V3 decision.
const deriveRenewalOutcome = (row = {}) => normalizeRenewalOutcome(row.renewal_outcome || row.renewalOutcome);
const deriveRenewalTiming = (row = {}) => {
  const explicit = normalizeRenewalTiming(row.renewal_timing || row.renewalTiming, '');
  if (explicit) return explicit;
  const outcome = deriveRenewalOutcome(row);
  const expiry = parseDateOnly(row.previous_contract_end || row.previousContractEnd || row.renewal_due_date || row.renewalDueDate || row.contractEndDate);
  const decision = parseDateOnly(row.outcome_decision_date || row.outcomeDecisionDate || row.agreement_date || row.agreementDate || row.renewed_at || row.renewedAt);
  if (outcome === 'WON') {
    if (expiry && decision) return decision.getTime() <= expiry.getTime() ? 'ON_TIME' : 'LATE';
    return '';
  }
  if (outcome === 'LOST') return '';
  const today = parseDateOnly(new Date());
  if (expiry && today && expiry.getTime() < today.getTime()) return 'OVERDUE_PENDING';
  return 'UPCOMING';
};
const renewalOutcomeLabel = (outcome) => ({
  PENDING: 'Pending',
  WON: 'Won',
  LOST: 'Lost'
})[normalizeRenewalOutcome(outcome)] || 'Pending';
const renewalTimingLabel = (timing) => ({
  ON_TIME: 'On Time',
  LATE: 'Late',
  OVERDUE_PENDING: 'Overdue Pending',
  UPCOMING: 'Upcoming'
})[normalizeRenewalTiming(timing)] || '';
const validRenewalAmount = (value) => {
  const amount = renewalMoney(value, null);
  return amount !== null && amount >= 0 ? amount : null;
};
const renewalPriceDelta = (previousAmount, agreedAmount) => {
  const previous = Math.max(0, renewalMoney(previousAmount, 0));
  const agreed = Math.max(0, renewalMoney(agreedAmount, 0));
  const difference = Number((agreed - previous).toFixed(2));
  const percentage = previous > 0 ? Number(((difference / previous) * 100).toFixed(2)) : null;
  return { previous, agreed, difference, percentage };
};
const renewalCents = (value) => Math.round(toNumber(value, 0) * 100);
const renewalAmountsMatch = (first, second) => Math.abs(renewalCents(first) - renewalCents(second)) <= 1;
const renewalInvoiceLineBase = (item = {}) => {
  const quantity = Math.max(0, toNumber(item.quantity, 0));
  const rate = Math.max(0, toNumber(item.rate, 0));
  const explicitAmount = renewalMoney(item.amount, null);
  if (explicitAmount !== null) return explicitAmount;
  return Number((quantity * rate).toFixed(2));
};
const renewalInvoiceTypeKey = (value) => String(value || '').trim().toUpperCase() === 'NON GST' ? 'NON GST' : 'GST';
const renewalInvoiceTotalsFromItems = (items = [], invoiceType = 'GST', discountValue = 0, roundOffValue = 0) => {
  const type = renewalInvoiceTypeKey(invoiceType);
  const discount = Math.max(0, renewalMoney(discountValue, 0));
  const roundOff = renewalMoney(roundOffValue, 0);
  const subtotal = Number(items.reduce((sum, item) => sum + renewalInvoiceLineBase(item), 0).toFixed(2));
  const totalTax = type === 'NON GST'
    ? 0
    : Number(items.reduce((sum, item) => {
      const taxRate = Math.max(0, toNumber(item.taxRate ?? item.gstPercentage ?? item.gst, 0));
      return sum + (renewalInvoiceLineBase(item) * taxRate / 100);
    }, 0).toFixed(2));
  const total = Number((subtotal + totalTax - discount + roundOff).toFixed(2));
  return { invoiceType: type, subtotal, totalTax, discount, roundOff, total };
};
const renewalContractItemPatch = (durationValue, durationUnit, nextStart, nextEnd) => ({
  serviceRelationshipType: 'CONTRACT',
  renewalEligible: true,
  contractDurationValue: durationValue,
  contractDurationUnit: durationUnit,
  contractStartDate: nextStart,
  contractEndDate: nextEnd,
  serviceStartDate: nextStart,
  serviceEndDate: nextEnd,
  renewalDate: nextEnd
});
const buildRenewalInvoiceFinancials = ({
  sourceInvoice = {},
  lockedRenewal = {},
  amount,
  invoiceType = 'GST',
  durationValue,
  durationUnit,
  nextStart,
  nextEnd
}) => {
  const targetTotal = renewalMoney(amount, null);
  if (targetTotal === null || targetTotal < 0) {
    return { error: 'Amount must be numeric.' };
  }
  const type = renewalInvoiceTypeKey(invoiceType);
  const sourceItems = Array.isArray(sourceInvoice.items) ? sourceInvoice.items : [];
  const discount = Math.max(0, renewalMoney(sourceInvoice.discount ?? sourceInvoice.discountAmount ?? sourceInvoice.discount_amount, 0));
  const roundOff = renewalMoney(sourceInvoice.roundOff ?? sourceInvoice.round_off, 0);
  const contractPatch = renewalContractItemPatch(durationValue, durationUnit, nextStart, nextEnd);

  if (sourceItems.length > 1) {
    const preservedItems = sourceItems.map((item) => ({ ...item, ...contractPatch }));
    const totals = renewalInvoiceTotalsFromItems(preservedItems, type, discount, roundOff);
    if (!renewalAmountsMatch(totals.total, targetTotal)) {
      return {
        error: 'Revised pricing for multi-item renewals is not supported here because it would require changing item-level amounts. Please use the same price or create the new contract manually.'
      };
    }
    return { items: preservedItems, ...totals };
  }

  const sourceItem = sourceItems[0] || {};
  const sourceTaxRate = Math.max(0, toNumber(sourceItem.taxRate ?? sourceItem.gstPercentage ?? sourceItem.gst, 0));
  const taxRate = type === 'NON GST' ? 0 : sourceTaxRate;
  const taxableTarget = Number((targetTotal + discount - roundOff).toFixed(2));
  const divisor = type === 'NON GST' ? 1 : (1 + (taxRate / 100));
  const lineBase = Number((taxableTarget / divisor).toFixed(2));
  if (!Number.isFinite(lineBase) || lineBase < 0) {
    return { error: 'Unable to reconcile the revised renewal amount with invoice totals.' };
  }
  const item = {
    ...sourceItem,
    itemName: sourceItem.itemName || sourceItem.name || lockedRenewal.serviceType || 'Renewed Service Contract',
    description: sourceItem.description || `Renewal for ${lockedRenewal.customerName || 'customer'}`,
    quantity: 1,
    rate: lineBase,
    amount: lineBase,
    taxRate,
    ...contractPatch
  };
  const totals = renewalInvoiceTotalsFromItems([item], type, discount, roundOff);
  if (!renewalAmountsMatch(totals.total, targetTotal)) {
    return { error: 'Unable to reconcile the revised renewal amount with invoice totals.' };
  }
  return { items: [item], ...totals };
};
const renewalSourceInvoiceFrom = (merged = {}, payload = {}) => {
  const source = payload.sourceInvoice || merged.sourceInvoice || {};
  return source && typeof source === 'object' ? source : {};
};
const renewalScheduleDate = (schedule = {}) => renewalSqlDate(
  schedule.finalServiceDate
  || schedule.serviceDate
  || schedule.scheduledDate
  || schedule.visitDate
  || schedule.date
);
const deriveRenewalServiceProgress = ({ merged = {}, payload = {} } = {}) => {
  const sourceInvoice = renewalSourceInvoiceFrom(merged, payload);
  const schedules = Array.isArray(sourceInvoice.serviceSchedules)
    ? sourceInvoice.serviceSchedules
    : (Array.isArray(merged.serviceSchedules) ? merged.serviceSchedules : []);
  const scheduleDates = schedules.map(renewalScheduleDate).filter(Boolean).sort();
  const today = renewalSqlDate(new Date());
  const nextServiceDate = scheduleDates.find((date) => !today || date >= today) || '';
  const totalVisits = scheduleDates.length || toNumber(merged.total_service_visits ?? merged.totalServiceVisits, 0);
  const explicitCompletedVisits = merged.completed_service_visits ?? merged.completedServiceVisits;
  const completedVisits = explicitCompletedVisits === null || explicitCompletedVisits === undefined || explicitCompletedVisits === ''
    ? null
    : toNumber(explicitCompletedVisits, 0);
  return {
    totalServiceVisits: totalVisits || null,
    completedServiceVisits: completedVisits == null ? null : (totalVisits ? Math.min(completedVisits, totalVisits) : completedVisits),
    nextServiceDate
  };
};
const deriveRenewalFinance = ({ merged = {}, payload = {} } = {}) => {
  const sourceInvoice = renewalSourceInvoiceFrom(merged, payload);
  const contractAmount = renewalMoney(
    sourceInvoice.total
    ?? sourceInvoice.amount
    ?? sourceInvoice.totalAmount
    ?? merged.contract_amount
    ?? merged.contractAmount
    ?? merged.previous_amount
    ?? merged.previousAmount,
    null
  );
  const outstandingAmount = renewalMoney(
    merged.outstanding_amount
    ?? merged.outstandingAmount
    ?? sourceInvoice.balanceDue
    ?? sourceInvoice.balance_due,
    null
  );
  const paidAmount = renewalMoney(
    merged.paid_amount
    ?? merged.paidAmount
    ?? sourceInvoice.paymentReceivedTotal
    ?? sourceInvoice.payment_received_total,
    outstandingAmount == null || contractAmount == null ? null : Math.max(contractAmount - outstandingAmount, 0)
  );
  return {
    contractAmount,
    paidAmount,
    outstandingAmount,
    invoiceNumber: String(merged.invoice_number || merged.invoiceNumber || sourceInvoice.invoiceNumber || '').trim()
  };
};
const computeRenewalStatus = (row = {}) => {
  const stored = renewalCleanStatus(row.renewal_status || row.renewalStatus || row.status);
  if (['RENEWED', 'DECLINED'].includes(stored)) return stored;
  if (stored === 'FOLLOW_UP' || row.followup_date || row.followupDate) return 'FOLLOW_UP';
  const due = parseDateOnly(row.renewal_due_date || row.renewalDueDate || row.previous_contract_end || row.contractEndDate);
  const today = parseDateOnly(new Date());
  if (due && today) {
    const days = Math.round((due.getTime() - today.getTime()) / 86400000);
    if (days < 0) return 'OVERDUE';
    if (days <= 30) return 'DUE';
    if (days <= 60) return 'UPCOMING';
    return 'NOT_DUE';
  }
  return stored || 'DUE';
};
const renewalUiStatus = (status) => ({
  NOT_DUE: 'Not Due',
  UPCOMING: 'Upcoming',
  DUE: 'Due',
  FOLLOW_UP: 'Follow-up',
  OVERDUE: 'Overdue',
  RENEWED: 'Renewed',
  WON: 'Won',
  DECLINED: 'Declined',
  LOST: 'Lost',
  EXPIRED: 'Expired',
  Done: 'Renewed',
  Declined: 'Declined',
  'Follow-up': 'Follow-up',
  Pending: 'Due',
  Overdue: 'Overdue'
})[status] || status || 'Due';
const deriveRenewalDuration = (startValue, endValue, periodValue = '') => {
  const period = String(periodValue || '').trim();
  const cfg = contractPeriodConfig[period];
  if (cfg?.unit === 'months') {
    const months = Math.max(1, Number(cfg.value || 0));
    if (months % 12 === 0) return { value: months / 12, unit: 'YEAR' };
    return { value: months, unit: 'MONTH' };
  }
  if (cfg?.unit === 'days') return { value: Math.max(1, Number(cfg.value || 1)), unit: 'DAY' };
  const start = parseDateOnly(startValue);
  const end = parseDateOnly(endValue);
  const days = inclusiveDaysBetween(start, end);
  if (!days) return { value: 0, unit: 'MONTH' };
  const months = Math.max(1, Math.round(days / 30.4375));
  if (months >= 12 && months % 12 === 0) return { value: months / 12, unit: 'YEAR' };
  if (months > 1) return { value: months, unit: 'MONTH' };
  return { value: days, unit: 'DAY' };
};
const calculateRenewalContractEndDate = (startValue, durationValue = 12, durationUnit = 'MONTH') => {
  const start = parseDateOnly(startValue);
  if (!start) return null;
  const value = Math.max(1, Number(durationValue || 1) || 1);
  const unit = normalizeRenewalDurationUnit(durationUnit || 'MONTH');
  if (unit === 'DAY') return addDays(start, value - 1);
  const months = unit === 'YEAR' ? value * 12 : value;
  return addDays(addMonthsClamped(start, months), -1);
};
const renewalLetterDates = (renewal) => {
  const previousStart = parseDateOnly(renewal.previousContractStart);
  const previousEnd = parseDateOnly(renewal.previousContractEnd || renewal.renewalDueDate);
  if (!previousStart || !previousEnd || previousEnd < previousStart) {
    throw new Error('Valid previous contract dates are required to generate a renewal letter.');
  }
  const inferred = deriveRenewalDuration(renewal.previousContractStart, renewal.previousContractEnd || renewal.renewalDueDate);
  const value = Number(renewal.contractDurationValue) > 0 ? Number(renewal.contractDurationValue) : inferred.value;
  const unit = Number(renewal.contractDurationValue) > 0 ? renewal.contractDurationUnit : inferred.unit;
  const start = parseDateOnly(renewal.newContractStartDate) || addDays(previousEnd, 1);
  const end = parseDateOnly(renewal.newContractEndDate) || calculateRenewalContractEndDate(start, value, unit);
  if (!end || end < start) throw new Error('Valid renewal contract dates are required to generate a renewal letter.');
  return { previousStart, previousEnd, start, end, duration: contractDurationLabel(start, end) };
};
const classifyRenewalSource = (invoice = {}) => {
  const lines = Array.isArray(invoice?.items) ? invoice.items : [];
  const firstLine = lines[0] || {};
  const explicitType = invoice.serviceRelationshipType || invoice.service_relationship_type || firstLine.serviceRelationshipType || firstLine.service_relationship_type;
  const relationshipType = explicitType ? normalizeRenewalRelationshipType(explicitType, 'ONE_TIME') : (() => {
    const periods = lines.map((line) => String(line?.contractPeriod || '').trim()).filter(Boolean);
    const frequencies = lines.map((line) => String(line?.serviceFrequency || '').trim()).filter(Boolean);
    if (periods.some((period) => ['single_time', 'single_time_plus_7', 'single_time_plus_10'].includes(period))) return 'ONE_TIME';
    if (periods.some((period) => ['half_yearly', 'annual', 'two_years', 'three_years', 'five_years', 'ten_years'].includes(period))) return 'CONTRACT';
    if (periods.some((period) => ['monthly', 'quarterly', 'bi_monthly', 'three_months'].includes(period))) return 'CONTRACT';
    if (frequencies.some((frequency) => ['monthly', 'bi_monthly', 'quarterly_visits', 'weekly', 'fortnightly'].includes(frequency))) return 'RECURRING';
    return 'NEEDS_REVIEW';
  })();
  const explicitEligible = invoice.renewalEligible ?? invoice.renewal_eligible ?? firstLine.renewalEligible ?? firstLine.renewal_eligible;
  const renewalEligible = relationshipType === 'NEEDS_REVIEW'
    ? false
    : explicitEligible == null
      ? relationshipType === 'CONTRACT'
      : normalizeRenewalEligibleFlag(explicitEligible, relationshipType === 'CONTRACT');
  const window = deriveInvoiceContractWindow(invoice);
  const duration = deriveRenewalDuration(window.contractStartDate, window.contractEndDate, firstLine.contractPeriod || '');
  const evidence = [
    explicitType ? `explicit relationship ${normalizeRenewalRelationshipType(explicitType)}` : '',
    firstLine.contractPeriod ? `period ${firstLine.contractPeriod}` : '',
    firstLine.serviceFrequency ? `frequency ${firstLine.serviceFrequency}` : '',
    lines.length > 1 ? `${lines.length} invoice lines` : '',
    window.contractStartDate && window.contractEndDate ? `window ${window.contractStartDate} to ${window.contractEndDate}` : ''
  ].filter(Boolean);
  return {
    relationshipType,
    renewalEligible,
    durationValue: duration.value,
    durationUnit: duration.unit,
    contractStartDate: window.contractStartDate,
    contractEndDate: window.contractEndDate,
    serviceType: window.serviceType,
    auditSuggestion: relationshipType === 'CONTRACT' && renewalEligible ? 'Likely Contract' : relationshipType === 'ONE_TIME' ? 'Likely One-Time' : 'Needs Review',
    auditEvidence: evidence
  };
};
const renewalPublicRow = (row = {}) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') {
    row = cleanRenewalStoredAddressRecord({ ...row, payload: parseMysqlPayloadObject(row.payload) || {} }).record;
  }
  const payload = parseMysqlPayloadObject(row.payload) || {};
  const merged = { ...payload, ...row };
  const serviceProgress = deriveRenewalServiceProgress({ merged, payload });
  const finance = deriveRenewalFinance({ merged, payload });
  const renewalId = String(merged.renewal_id || merged.renewalId || merged.external_id || merged._id || '').trim();
  const renewalDisplayId = String(merged.renewal_display_id || merged.renewalDisplayId || '').trim();
  const outcome = deriveRenewalOutcome(merged);
  const timing = deriveRenewalTiming(merged);
  const agreedAmount = renewalMoney(merged.agreed_contract_amount ?? merged.agreedContractAmount ?? merged.final_renewal_amount ?? merged.finalRenewalAmount, null);
  const previousContractAmount = renewalMoney(merged.previous_contract_amount ?? merged.previousContractAmount ?? merged.previous_amount ?? merged.previousAmount ?? finance.contractAmount, null);
  const priceDelta = renewalPriceDelta(previousContractAmount, agreedAmount ?? merged.proposed_amount ?? merged.proposedAmount ?? 0);
  return {
    id: merged.id,
    _id: renewalId,
    renewalId,
    renewal_id: renewalId,
    renewalDisplayId,
    renewal_display_id: renewalDisplayId,
    customerId: merged.customer_id ?? merged.customerId ?? null,
    customerExternalId: merged.customer_external_id || merged.customerExternalId || payload.sourceInvoice?.customerId || payload.sourceInvoice?.customer_external_id || '',
    customerName: merged.customer_name || merged.customerName || '',
    mobile: merged.mobile || merged.mobileNumber || '',
    mobileNumber: merged.mobile || merged.mobileNumber || '',
    email: merged.email || merged.emailId || '',
    address: sanitizePdfAddress(
      merged.address || merged.billingAddressText || merged.shippingAddressText || '',
      [merged.customerName, merged.contactPersonName, merged.attentionName]
    ),
    areaName: merged.area_name || merged.areaName || merged.billingArea || '',
    serviceType: merged.service_type || merged.serviceType || '',
    contractId: merged.contract_id || merged.contractId || merged.invoiceId || '',
    invoiceNumber: finance.invoiceNumber,
    serviceRelationshipType: normalizeRenewalRelationshipType(merged.service_relationship_type || merged.serviceRelationshipType, 'NEEDS_REVIEW'),
    renewalEligible: normalizeRenewalEligibleFlag(merged.renewal_eligible ?? merged.renewalEligible, false),
    contractDurationValue: toNumber(merged.contract_duration_value ?? merged.contractDurationValue, 0),
    contractDurationUnit: normalizeRenewalDurationUnit(merged.contract_duration_unit || merged.contractDurationUnit || 'MONTH'),
    renewalStatus: computeRenewalStatus(merged),
    renewalExcluded: Boolean(merged.renewal_excluded ?? merged.renewalExcluded),
    auditSuggestion: merged.audit_suggestion || merged.auditSuggestion || '',
    auditEvidence: parseMysqlPayloadArray(merged.audit_evidence ?? merged.auditEvidence, []),
    previousContractStart: renewalSqlDate(merged.previous_contract_start || merged.previousContractStart || merged.contractStartDate),
    previousContractEnd: renewalSqlDate(merged.previous_contract_end || merged.previousContractEnd || merged.contractEndDate),
    renewalDueDate: renewalSqlDate(merged.renewal_due_date || merged.renewalDueDate || merged.previous_contract_end || merged.contractEndDate),
    previousAmount: toNumber(merged.previous_amount ?? merged.previousAmount ?? merged.totalAmount, 0),
    proposedAmount: toNumber(merged.proposed_amount ?? merged.proposedAmount ?? merged.previous_amount, 0),
    finalRenewalAmount: toNumber(merged.final_renewal_amount ?? merged.finalRenewalAmount, 0),
    contractAmount: finance.contractAmount,
    paidAmount: finance.paidAmount,
    outstandingAmount: finance.outstandingAmount,
    totalServiceVisits: serviceProgress.totalServiceVisits,
    completedServiceVisits: serviceProgress.completedServiceVisits,
    nextServiceDate: serviceProgress.nextServiceDate,
    assignedSalesPersonId: merged.assigned_sales_person_id || merged.assignedSalesPersonId || '',
    assignedSalesPersonName: merged.assigned_sales_person_name || merged.assignedSalesPersonName || '',
    renewedBySalesPersonId: merged.renewed_by_sales_person_id || merged.renewedBySalesPersonId || '',
    renewedBySalesPersonName: merged.renewed_by_sales_person_name || merged.renewedBySalesPersonName || '',
    status: outcome === 'WON' ? 'Renewed' : outcome === 'LOST' ? 'Declined' : renewalUiStatus(computeRenewalStatus(merged)),
    storedStatus: renewalCleanStatus(merged.status),
    legacyStatus: merged.legacyStatus || merged.legacy_status || '',
    renewalOutcome: outcome,
    renewal_outcome: outcome,
    outcomeLabel: renewalOutcomeLabel(outcome),
    renewalTiming: timing,
    renewal_timing: timing,
    timingLabel: renewalTimingLabel(timing),
    outcomeDecisionDate: renewalSqlDate(merged.outcome_decision_date || merged.outcomeDecisionDate || merged.agreement_date || merged.agreementDate || merged.renewed_at || merged.renewedAt),
    outcomeRecordedAt: merged.outcome_recorded_at || merged.outcomeRecordedAt || '',
    outcomeUpdatedBy: merged.outcome_updated_by || merged.outcomeUpdatedBy || '',
    agreementDate: renewalSqlDate(merged.agreement_date || merged.agreementDate),
    newContractStartDate: renewalSqlDate(merged.new_contract_start_date || merged.newContractStartDate),
    newContractEndDate: renewalSqlDate(merged.new_contract_end_date || merged.newContractEndDate),
    previousContractId: merged.previous_contract_id || merged.previousContractId || merged.contract_id || merged.contractId || '',
    newContractId: merged.new_contract_id || merged.newContractId || merged.converted_contract_id || merged.convertedContractId || '',
    previousContractAmount: previousContractAmount ?? 0,
    agreedContractAmount: agreedAmount ?? 0,
    priceDifference: priceDelta.difference,
    priceChangePercent: priceDelta.percentage,
    lostNotes: merged.lost_notes || merged.lostNotes || '',
    paymentStatus: merged.paymentStatus || merged.payment_status || 'Pending',
    followupDate: renewalSqlDate(merged.followup_date || merged.followupDate),
    lastFollowupNote: merged.last_followup_note || merged.lastFollowupNote || '',
    declineReason: merged.decline_reason || merged.declineReason || '',
    lostReason: merged.lostReason || merged.lost_reason || merged.decline_reason || merged.declineReason || '',
    renewedAt: merged.renewed_at || merged.renewedAt || null,
    convertedContractId: merged.converted_contract_id || merged.convertedContractId || '',
    existingRenewalLink: payload.existingRenewalLink || null,
    renewalLetterUrl: merged.renewal_letter_url || merged.renewalLetterUrl || '',
    payload,
    sourceInvoice: payload.sourceInvoice || null,
    quotation: merged.quotation ?? null,
    technicianAssignments: Array.isArray(merged.technicianAssignments) ? merged.technicianAssignments : [],
    followUpNotes: normalizeFollowUpNotes(merged.followUpNotes),
    reminderPlan: merged.reminderPlan && typeof merged.reminderPlan === 'object'
      ? {
          autoEnabled: Boolean(merged.reminderPlan.autoEnabled),
          channels: normalizeReminderChannelList(merged.reminderPlan.channels),
          nextReminderDate: toDateInputSafe(merged.reminderPlan.nextReminderDate)
        }
      : { autoEnabled: false, channels: [], nextReminderDate: '' },
    reminderLogs: Array.isArray(merged.reminderLogs) ? merged.reminderLogs : [],
    lastReminderAt: merged.lastReminderAt || merged.last_reminder_at || '',
    sourceInvoiceItems: Array.isArray(payload.sourceInvoice?.items) ? payload.sourceInvoice.items : (Array.isArray(merged.sourceInvoiceItems) ? merged.sourceInvoiceItems : []),
    createdAt: merged.created_at || merged.createdAt || '',
    updatedAt: merged.updated_at || merged.updatedAt || ''
  };
};
const renewalIdFromContract = (contractId, customerName = '') => {
  const source = String(contractId || customerName || Date.now()).trim();
  const safe = source.replace(/[^A-Za-z0-9]/g, '').slice(-34) || crypto.createHash('sha1').update(source).digest('hex').slice(0, 18);
  return `REN-${safe}`;
};
const createNextRenewalNumber = (existingRows = [], settings = {}) => {
  const prefix = String(settings?.renewalPrefix || 'SPC/REN/');
  const padding = Math.max(1, Number(settings?.renewalPadding || settings?.renewalNumberPadding || 3) || 3);
  const configuredNext = Math.max(1, Number(settings?.renewalNextNumber || 1) || 1);
  let max = 0;
  existingRows.forEach((row) => {
    const raw = String(row?.renewalDisplayId || row?.renewal_display_id || row?.renewalId || row?.renewal_id || '').trim();
    if (!raw || (prefix && !raw.startsWith(prefix))) return;
    const match = raw.slice(prefix.length).match(/(\d+)$/);
    if (match) max = Math.max(max, Number(match[1]) || 0);
  });
  const next = Math.max(configuredNext, max + 1);
  return {
    renewalId: `${prefix}${String(next).padStart(padding, '0')}`,
    nextNumber: next + 1
  };
};
const updateSettingsNextRenewalNumber = async (nextNumber, settings = {}) => {
  if (!canUseMysql()) return;
  const current = await readSettingsFromMysql().catch(() => settings);
  await saveSettingsToMysql({
    ...(current || settings || {}),
    renewalPrefix: String(settings?.renewalPrefix || current?.renewalPrefix || 'SPC/REN/'),
    renewalPadding: Math.max(1, Number(settings?.renewalPadding || settings?.renewalNumberPadding || current?.renewalPadding || current?.renewalNumberPadding || 3) || 3),
    renewalNumberPadding: Math.max(1, Number(settings?.renewalNumberPadding || settings?.renewalPadding || current?.renewalNumberPadding || current?.renewalPadding || 3) || 3),
    renewalNextNumber: Math.max(1, Number(nextNumber || 1) || 1)
  });
};
const loadRenewalRowsReadOnly = async () => {
  if (!canUseMysql()) {
    const { list } = buildRenewalDataset();
    return list.map((row) => {
      const classification = classifyRenewalSource(row.sourceInvoice || row);
      return renewalPublicRow({
        renewal_id: row._id,
        customer_name: row.customerName,
        mobile: row.mobileNumber,
        email: row.email,
        address: row.address,
        area_name: row.areaName,
        service_type: row.serviceType,
        contract_id: row.invoiceId,
        service_relationship_type: classification.relationshipType,
        renewal_eligible: classification.renewalEligible ? 1 : 0,
        contract_duration_value: classification.durationValue,
        contract_duration_unit: classification.durationUnit,
        contract_start_date: row.contractStartDate,
        contract_end_date: row.contractEndDate,
        renewal_status: computeRenewalStatus({ renewal_due_date: row.contractEndDate, status: row.status }),
        audit_suggestion: classification.auditSuggestion,
        audit_evidence: classification.auditEvidence,
        previous_contract_start: row.contractStartDate,
        previous_contract_end: row.contractEndDate,
        renewal_due_date: row.contractEndDate,
        previous_amount: row.totalAmount,
        proposed_amount: row.quotation?.amount || row.totalAmount,
        status: row.status === 'Renewed' ? 'Done' : row.status === 'Lost' ? 'Declined' : 'Pending',
        payload: row
      });
    });
  }
  return withMysqlConnection(async (conn) => {
    const [rows] = await conn.query('SELECT * FROM renewals WHERE COALESCE(renewal_excluded, 0) = 0 ORDER BY renewal_due_date ASC, customer_name ASC');
    return (Array.isArray(rows) ? rows : []).map(renewalPublicRow);
  });
};
const enrichRenewalsWithConvertedContractPeriods = (renewals = [], invoices = []) => {
  const invoiceById = new Map((Array.isArray(invoices) ? invoices : [])
    .map((invoice) => [String(invoice?._id || invoice?.external_id || '').trim(), invoice])
    .filter(([id]) => id));
  return (Array.isArray(renewals) ? renewals : []).map((row) => {
    const contractId = String(row?.newContractId || row?.convertedContractId || '').trim();
    const invoice = contractId ? invoiceById.get(contractId) : null;
    if (!invoice) return row;
    // A shared invoice may contain services with different contract periods.
    const serviceKey = (value) => String(value || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const wantedService = serviceKey(row.existingRenewalLink?.serviceType || row.serviceType);
    const matchingLines = (Array.isArray(invoice.items) ? invoice.items : [])
      .filter((line) => wantedService && serviceKey(line.itemName || line.name) === wantedService);
    const window = deriveInvoiceContractWindow(matchingLines.length ? { ...invoice, items: matchingLines } : invoice);
    const start = window.contractStartDate || invoice.servicePeriodStart || invoice.contractStartDate || row.newContractStartDate || '';
    const end = window.contractEndDate || invoice.servicePeriodEnd || invoice.contractEndDate || row.newContractEndDate || '';
    return {
      ...row,
      newContractStartDate: start,
      newContractEndDate: end
    };
  });
};
const enrichRenewalsWithCurrentContractWindows = (renewals = [], invoices = []) => {
  const invoiceById = new Map((Array.isArray(invoices) ? invoices : [])
    .map((invoice) => [String(invoice?._id || invoice?.external_id || '').trim(), invoice])
    .filter(([id]) => id));
  return (Array.isArray(renewals) ? renewals : []).map((row) => {
    const contractId = String(row?.previousContractId || row?.contractId || '').trim();
    const invoice = contractId ? invoiceById.get(contractId) : null;
    if (!invoice) return row;
    const window = deriveInvoiceContractWindow(invoice);
    const start = window.contractStartDate || row.previousContractStart || row.contractStartDate || '';
    const end = window.contractEndDate || row.previousContractEnd || row.contractEndDate || row.renewalDueDate || '';
    if (!start && !end) return row;
    const currentStatus = renewalCleanStatus(row.renewalStatus || row.status);
    const renewalStatus = ['RENEWED', 'DECLINED'].includes(currentStatus)
      ? currentStatus
      : computeRenewalStatus({ ...row, renewalDueDate: end, previousContractEnd: end });
    return {
      ...row,
      previousContractStart: start,
      previousContractEnd: end,
      renewalDueDate: end,
      renewalStatus,
      status: row.renewalOutcome === 'WON'
        ? 'Renewed'
        : row.renewalOutcome === 'LOST'
          ? 'Declined'
          : renewalUiStatus(renewalStatus)
    };
  });
};
const ensureRenewalTables = onceAsync(async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  await conn.query(`
    CREATE TABLE IF NOT EXISTS renewals (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      external_id VARCHAR(120) NULL,
      renewal_id VARCHAR(100) NULL,
      renewal_display_id VARCHAR(100) NULL,
      customer_id INT NULL,
      customer_name VARCHAR(255) NULL,
      mobile VARCHAR(50) NULL,
      email VARCHAR(255) NULL,
      address TEXT NULL,
      area_name VARCHAR(255) NULL,
      service_type VARCHAR(255) NULL,
      contract_id VARCHAR(100) NULL,
      service_relationship_type VARCHAR(30) NOT NULL DEFAULT 'ONE_TIME',
      renewal_eligible TINYINT(1) NOT NULL DEFAULT 0,
      contract_duration_value INT NULL,
      contract_duration_unit VARCHAR(20) NULL,
      contract_start_date DATE NULL,
      contract_end_date DATE NULL,
      renewal_status VARCHAR(40) NULL,
      renewal_excluded TINYINT(1) NOT NULL DEFAULT 0,
      audit_suggestion VARCHAR(80) NULL,
      audit_evidence JSON NULL,
      previous_contract_start DATE NULL,
      previous_contract_end DATE NULL,
      renewal_due_date DATE NULL,
      previous_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      proposed_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      final_renewal_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      assigned_sales_person_id VARCHAR(100) NULL,
      assigned_sales_person_name VARCHAR(255) NULL,
      renewed_by_sales_person_id VARCHAR(100) NULL,
      renewed_by_sales_person_name VARCHAR(255) NULL,
      renewal_outcome VARCHAR(20) NULL,
      outcome_decision_date DATE NULL,
      outcome_recorded_at DATETIME NULL,
      renewal_timing VARCHAR(30) NULL,
      previous_contract_id VARCHAR(100) NULL,
      new_contract_id VARCHAR(100) NULL,
      previous_contract_amount DECIMAL(12,2) NULL,
      agreed_contract_amount DECIMAL(12,2) NULL,
      price_difference DECIMAL(12,2) NULL,
      price_change_percent DECIMAL(8,2) NULL,
      agreement_date DATE NULL,
      new_contract_start_date DATE NULL,
      new_contract_end_date DATE NULL,
      lost_reason VARCHAR(120) NULL,
      lost_notes TEXT NULL,
      outcome_updated_by VARCHAR(255) NULL,
      status VARCHAR(80) NULL,
      followup_date DATE NULL,
      last_followup_note TEXT NULL,
      decline_reason TEXT NULL,
      renewed_at DATETIME NULL,
      converted_contract_id VARCHAR(100) NULL,
      renewal_letter_url TEXT NULL,
      payload JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uk_renewals_external_id (external_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await ensureColumnsIfMissing(conn, 'renewals', [
    { name: 'renewal_id', definition: 'VARCHAR(100) NULL' },
    { name: 'renewal_display_id', definition: 'VARCHAR(100) NULL' },
    { name: 'customer_id', definition: 'INT NULL' },
    { name: 'mobile', definition: 'VARCHAR(50) NULL' },
    { name: 'email', definition: 'VARCHAR(255) NULL' },
    { name: 'address', definition: 'TEXT NULL' },
    { name: 'area_name', definition: 'VARCHAR(255) NULL' },
    { name: 'service_type', definition: 'VARCHAR(255) NULL' },
    { name: 'contract_id', definition: 'VARCHAR(100) NULL' },
    { name: 'service_relationship_type', definition: 'VARCHAR(30) NOT NULL DEFAULT \'ONE_TIME\'' },
    { name: 'renewal_eligible', definition: 'TINYINT(1) NOT NULL DEFAULT 0' },
    { name: 'contract_duration_value', definition: 'INT NULL' },
    { name: 'contract_duration_unit', definition: 'VARCHAR(20) NULL' },
    { name: 'contract_start_date', definition: 'DATE NULL' },
    { name: 'contract_end_date', definition: 'DATE NULL' },
    { name: 'renewal_status', definition: 'VARCHAR(40) NULL' },
    { name: 'renewal_excluded', definition: 'TINYINT(1) NOT NULL DEFAULT 0' },
    { name: 'audit_suggestion', definition: 'VARCHAR(80) NULL' },
    { name: 'audit_evidence', definition: 'JSON NULL' },
    { name: 'previous_contract_start', definition: 'DATE NULL' },
    { name: 'previous_contract_end', definition: 'DATE NULL' },
    { name: 'renewal_due_date', definition: 'DATE NULL' },
    { name: 'previous_amount', definition: 'DECIMAL(12,2) NOT NULL DEFAULT 0' },
    { name: 'proposed_amount', definition: 'DECIMAL(12,2) NOT NULL DEFAULT 0' },
    { name: 'final_renewal_amount', definition: 'DECIMAL(12,2) NOT NULL DEFAULT 0' },
    { name: 'assigned_sales_person_id', definition: 'VARCHAR(100) NULL' },
    { name: 'assigned_sales_person_name', definition: 'VARCHAR(255) NULL' },
    { name: 'renewed_by_sales_person_id', definition: 'VARCHAR(100) NULL' },
    { name: 'renewed_by_sales_person_name', definition: 'VARCHAR(255) NULL' },
    { name: 'renewal_outcome', definition: 'VARCHAR(20) NULL' },
    { name: 'outcome_decision_date', definition: 'DATE NULL' },
    { name: 'outcome_recorded_at', definition: 'DATETIME NULL' },
    { name: 'renewal_timing', definition: 'VARCHAR(30) NULL' },
    { name: 'previous_contract_id', definition: 'VARCHAR(100) NULL' },
    { name: 'new_contract_id', definition: 'VARCHAR(100) NULL' },
    { name: 'previous_contract_amount', definition: 'DECIMAL(12,2) NULL' },
    { name: 'agreed_contract_amount', definition: 'DECIMAL(12,2) NULL' },
    { name: 'price_difference', definition: 'DECIMAL(12,2) NULL' },
    { name: 'price_change_percent', definition: 'DECIMAL(8,2) NULL' },
    { name: 'agreement_date', definition: 'DATE NULL' },
    { name: 'new_contract_start_date', definition: 'DATE NULL' },
    { name: 'new_contract_end_date', definition: 'DATE NULL' },
    { name: 'lost_reason', definition: 'VARCHAR(120) NULL' },
    { name: 'lost_notes', definition: 'TEXT NULL' },
    { name: 'outcome_updated_by', definition: 'VARCHAR(255) NULL' },
    { name: 'followup_date', definition: 'DATE NULL' },
    { name: 'last_followup_note', definition: 'TEXT NULL' },
    { name: 'decline_reason', definition: 'TEXT NULL' },
    { name: 'renewed_at', definition: 'DATETIME NULL' },
    { name: 'converted_contract_id', definition: 'VARCHAR(100) NULL' },
    { name: 'renewal_letter_url', definition: 'TEXT NULL' }
  ]);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS renewal_followups (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      external_id VARCHAR(120) NULL,
      renewal_id VARCHAR(100) NULL,
      followup_date DATE NULL,
      note TEXT NULL,
      status VARCHAR(50) NULL,
      created_by VARCHAR(255) NULL,
      payload JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS renewal_letters (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      external_id VARCHAR(120) NULL,
      renewal_id VARCHAR(100) NULL,
      pdf_url TEXT NULL,
      customer_name VARCHAR(255) NULL,
      generated_by VARCHAR(255) NULL,
      generated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
      payload JSON NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS renewal_audit_logs (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      renewal_id VARCHAR(100) NULL,
      action VARCHAR(80) NOT NULL,
      previous_value JSON NULL,
      next_value JSON NULL,
      created_by VARCHAR(255) NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_renewal_audit_logs_renewal_id (renewal_id),
      KEY idx_renewal_audit_logs_action (action)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  const ensureIndex = async (table, indexName, sql) => {
    const [rows] = await conn.query(
      `SELECT COUNT(*) AS count FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
      [table, indexName]
    );
    if (Number(rows?.[0]?.count || 0) === 0) {
      try { await conn.query(sql); } catch (error) { if (!/duplicate|already exists/i.test(error.message || '')) throw error; }
    }
  };
  await ensureIndex('renewals', 'uk_renewals_renewal_id', 'CREATE UNIQUE INDEX uk_renewals_renewal_id ON renewals (renewal_id)');
  await ensureIndex('renewals', 'idx_renewals_due_date', 'CREATE INDEX idx_renewals_due_date ON renewals (renewal_due_date)');
  await ensureIndex('renewals', 'idx_renewals_status', 'CREATE INDEX idx_renewals_status ON renewals (status)');
  await ensureIndex('renewals', 'idx_renewals_assigned_sales', 'CREATE INDEX idx_renewals_assigned_sales ON renewals (assigned_sales_person_id)');
  await ensureIndex('renewals', 'idx_renewals_customer_id', 'CREATE INDEX idx_renewals_customer_id ON renewals (customer_id)');
  await ensureIndex('renewals', 'idx_renewals_contract_id', 'CREATE INDEX idx_renewals_contract_id ON renewals (contract_id)');
  await ensureIndex('renewals', 'idx_renewals_relationship_type', 'CREATE INDEX idx_renewals_relationship_type ON renewals (service_relationship_type)');
  await ensureIndex('renewals', 'idx_renewals_renewal_status', 'CREATE INDEX idx_renewals_renewal_status ON renewals (renewal_status)');
  await ensureIndex('renewals', 'idx_renewals_eligible', 'CREATE INDEX idx_renewals_eligible ON renewals (renewal_eligible)');
  await ensureIndex('renewals', 'idx_renewals_outcome', 'CREATE INDEX idx_renewals_outcome ON renewals (renewal_outcome)');
  await ensureIndex('renewals', 'idx_renewals_timing', 'CREATE INDEX idx_renewals_timing ON renewals (renewal_timing)');
  await ensureIndex('renewal_followups', 'idx_renewal_followups_renewal_id', 'CREATE INDEX idx_renewal_followups_renewal_id ON renewal_followups (renewal_id)');
  await ensureIndex('renewal_letters', 'idx_renewal_letters_renewal_id', 'CREATE INDEX idx_renewal_letters_renewal_id ON renewal_letters (renewal_id)');
});

const loadRenewalRows = async ({ autoSync = false } = {}) => {
  await cleanupStoredRenewalAddresses();
  if (!canUseMysql()) {
    const { list } = buildRenewalDataset();
    return list.map((row) => {
      const classification = classifyRenewalSource(row.sourceInvoice || row);
      return renewalPublicRow({
      renewal_id: row._id,
      customer_name: row.customerName,
      mobile: row.mobileNumber,
      email: row.email,
      address: row.address,
      area_name: row.areaName,
      service_type: row.serviceType,
      contract_id: row.invoiceId,
      service_relationship_type: classification.relationshipType,
      renewal_eligible: classification.renewalEligible ? 1 : 0,
      contract_duration_value: classification.durationValue,
      contract_duration_unit: classification.durationUnit,
      contract_start_date: row.contractStartDate,
      contract_end_date: row.contractEndDate,
      renewal_status: computeRenewalStatus({ renewal_due_date: row.contractEndDate, status: row.status }),
      audit_suggestion: classification.auditSuggestion,
      audit_evidence: classification.auditEvidence,
      previous_contract_start: row.contractStartDate,
      previous_contract_end: row.contractEndDate,
      renewal_due_date: row.contractEndDate,
      previous_amount: row.totalAmount,
      proposed_amount: row.quotation?.amount || row.totalAmount,
      status: row.status === 'Renewed' ? 'Done' : row.status === 'Lost' ? 'Declined' : 'Pending',
      payload: row
      });
    });
  }
  if (autoSync && !guardedStartup) {
    try {
      await syncRenewalsFromContracts();
    } catch (error) {
      console.error('Auto renewal sync skipped:', error.message);
    }
  }
  const rows = await withMysqlConnection(async (conn) => {
    await ensureRenewalTables(conn);
    const [records] = await conn.query('SELECT * FROM renewals WHERE COALESCE(renewal_excluded, 0) = 0 ORDER BY renewal_due_date ASC, customer_name ASC');
    return records;
  });
  // Release the renewal connection before invoice enrichment needs the pool.
  const renewals = (Array.isArray(rows) ? rows : []).map(renewalPublicRow);
  const invoices = await loadInvoicesForContext().catch(() => []);
  return enrichRenewalsWithConvertedContractPeriods(enrichRenewalsWithCurrentContractWindows(renewals, invoices), invoices);
};
const markMatchingRenewalCompleteForInvoice = async (invoice = {}, req = null) => {
  // Never guess a historical renewal by customer name or newest expiry.
  // Automatic linking requires an explicit predecessor and an unambiguous match.
  if (!canUseMysql() || !invoice.previousContractId || !invoice._id || !req?.portalUser) return null;
  const rows = (await loadRenewalRows()).filter((row) =>
    String(row.contractId || '') === String(invoice.previousContractId)
    && !row.convertedContractId && !['WON', 'LOST'].includes(row.renewalOutcome)
    && (isRenewalManager(req.portalUser) || (isRenewalSalesRole(req.portalUser) && isRenewalAssignedToUser(row, req.portalUser)))
  );
  if (rows.length !== 1) return null;
  const service = existingRenewalLinkService();
  const authorize = existingLinkAuthorize(req);
  const candidates = (await service.list({ renewalId: rows[0].renewalId, authorize })).filter((item) => item.eligible !== false && item.invoiceId === String(invoice._id));
  if (candidates.length !== 1 || !candidates[0].agreementDate) return null;
  await service.link({ renewalId: rows[0].renewalId,
    body: { invoiceId: candidates[0].invoiceId, candidateKey: candidates[0].key, invoiceVersion: candidates[0].invoiceVersion, agreementDate: candidates[0].agreementDate },
    actor: String(req.portalUser.name || 'Invoice sync'), authorize, req: { ...req, body: { updatedBy: String(req.portalUser.name || 'Invoice sync') } }
  });
  return findRenewalRow(rows[0].renewalId);
};

const findRenewalRow = async (id) => {
  const lookup = String(id || '').trim();
  if (!lookup) return null;
  await cleanupStoredRenewalAddresses();
  if (!canUseMysql()) return (await loadRenewalRows()).find((row) => row.renewalId === lookup || String(row.id) === lookup) || null;
  return withMysqlConnection(async (conn) => {
    await ensureRenewalTables(conn);
    const [rows] = await conn.query('SELECT * FROM renewals WHERE renewal_id = ? OR renewal_display_id = ? OR external_id = ? OR id = ? LIMIT 1', [lookup, lookup, lookup, lookup]);
    return rows?.[0] ? renewalPublicRow(rows[0]) : null;
  });
};
const renewalUserRole = (user) => security.role(user);
const isRenewalAdmin = (user) => security.isAdmin(user) || ['super admin', 'superadmin'].includes(renewalUserRole(user));
const isRenewalManager = (user) => {
  const role = renewalUserRole(user);
  return isRenewalAdmin(user) || role.includes('manager') || ['operations', 'sales lead', 'team lead'].includes(role);
};
const isRenewalSalesRole = (user) => renewalUserRole(user).includes('sales');
const renewalUserIdentifiers = (user) => new Set([
  ...security.identities(user),
  user?.userId,
  user?.sub,
  user?.name,
  user?.userName,
  user?.employeeName
].filter(Boolean).map((value) => String(value).trim().toLowerCase()).filter(Boolean));
const isRenewalAssignedToUser = (renewal = {}, user = null) => {
  if (!user) return false;
  const ids = renewalUserIdentifiers(user);
  const candidates = [
    renewal.assignedSalesPersonId,
    renewal.assigned_sales_person_id,
    renewal.renewedBySalesPersonId,
    renewal.renewed_by_sales_person_id,
    renewal.assignedSalesPersonName,
    renewal.assigned_sales_person_name,
    renewal.renewedBySalesPersonName,
    renewal.renewed_by_sales_person_name
  ].filter(Boolean).map((value) => String(value).trim().toLowerCase()).filter(Boolean);
  return candidates.some((value) => ids.has(value));
};
const denyRenewalAccess = (req, res, message = 'Forbidden') => {
  if (!req.portalUser) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  res.status(403).json({ error: message });
  return false;
};
const requireRenewalAdminAccess = (req, res) => {
  if (isRenewalAdmin(req.portalUser)) return true;
  return denyRenewalAccess(req, res, 'Administrator access required');
};
const requireRenewalManagerAccess = (req, res) => {
  if (isRenewalManager(req.portalUser)) return true;
  return denyRenewalAccess(req, res, 'Renewal manager access required');
};
const requireRenewalRecordAccess = (req, res, renewal = {}, { allowAssignedSales = true, managerOnly = false } = {}) => {
  if (isRenewalManager(req.portalUser)) return true;
  if (!managerOnly && allowAssignedSales && isRenewalSalesRole(req.portalUser) && isRenewalAssignedToUser(renewal, req.portalUser)) return true;
  return denyRenewalAccess(req, res, 'Not authorized for this renewal');
};
const mapLegacyRenewalStatusToMysql = (status) => {
  const normalized = normalizeRenewalStatus(status, 'Upcoming');
  if (normalized === 'Follow-up') return 'Follow-up';
  if (normalized === 'Renewed') return 'Done';
  if (normalized === 'Lost') return 'Declined';
  return 'Pending';
};
const syncRenewalToMysql = async ({ invoice, existing = null, body = {}, req = null }) => {
  if (!invoice?._id) throw new Error('Invoice is required for renewal sync');
  if (!canUseMysql()) throw new Error('MySQL is required for renewal sync');

  const customers = await loadCustomersForContext();
  const customer = resolveCustomerForInvoice(invoice, customers) || {};
  const window = deriveInvoiceContractWindow(invoice);
  const classification = classifyRenewalSource(invoice);
  const base = existing || {};
  const nowIso = new Date().toISOString();
  const nextLegacyStatus = normalizeRenewalStatus(body.status, base.legacyStatus || 'Upcoming');
  const nextLostReason = String(body.lostReason ?? base.lostReason ?? '').trim();
  if (nextLegacyStatus === 'Lost' && !nextLostReason) {
    const error = new Error('Lost reason is required when status is Lost');
    error.statusCode = 400;
    throw error;
  }

  const nextFollowUpNotes = body.followUpNote
    ? appendFollowUpNote({ followUpNotes: normalizeFollowUpNotes(body.followUpNotes ?? base.followUpNotes) }, body.followUpNote, readUserMeta(req)).followUpNotes
    : normalizeFollowUpNotes(body.followUpNotes ?? base.followUpNotes);
  const nextReminderPlan = {
    autoEnabled: Boolean(body.reminderPlan?.autoEnabled ?? base.reminderPlan?.autoEnabled),
    channels: normalizeReminderChannelList(body.reminderPlan?.channels ?? base.reminderPlan?.channels),
    nextReminderDate: toDateInputSafe(body.reminderPlan?.nextReminderDate ?? base.reminderPlan?.nextReminderDate)
  };
    const nextRecord = {
    _id: String(base._id || renewalIdFromContract(invoice._id, invoice.customerName || '')).trim(),
    renewalDisplayId: String(base.renewalDisplayId || base.renewal_display_id || '').trim(),
    invoiceId: String(invoice._id || '').trim(),
    invoiceNumber: String(invoice.invoiceNumber || '').trim(),
    customerId: String(invoice.customerId || '').trim(),
    customerName: String(invoice.customerName || customer.displayName || customer.name || '').trim(),
    mobileNumber: String(customer.mobileNumber || customer.workPhone || '').trim(),
    email: String(customer.emailId || customer.email || '').trim(),
    address: sanitizePdfAddress(
      String(
      invoice.shippingAddressText
      || invoice.shippingAddress
      || customer.shippingAddressText
      || customer.shippingAddress
      || customer.shippingStreet1
      || [customer.shippingStreet1, customer.shippingStreet2].filter(Boolean).join(', ')
      || invoice.billingAddressText
      || invoice.billingAddress
      || customer.billingAddressText
      || customer.billingAddress
      || customer.address
      || [customer.billingStreet1, customer.billingStreet2].filter(Boolean).join(', ')
      || ''
    ),
      [invoice.customerName, customer.displayName, customer.name, customer.contactPersonName, customer.attentionName]
    ),
    areaName: String(customer.billingArea || customer.areaName || customer.area || '').trim(),
    serviceType: String(body.serviceType || base.serviceType || window.serviceType || 'General Pest Control').trim(),
    serviceRelationshipType: normalizeRenewalRelationshipType(body.serviceRelationshipType || body.service_relationship_type || base.serviceRelationshipType || base.service_relationship_type || classification.relationshipType, classification.relationshipType),
    renewalEligible: normalizeRenewalEligibleFlag(body.renewalEligible ?? body.renewal_eligible ?? base.renewalEligible ?? base.renewal_eligible, classification.renewalEligible),
    contractDurationValue: toNumber(body.contractDurationValue ?? body.contract_duration_value ?? base.contractDurationValue ?? classification.durationValue, classification.durationValue),
    contractDurationUnit: normalizeRenewalDurationUnit(body.contractDurationUnit || body.contract_duration_unit || base.contractDurationUnit || classification.durationUnit),
    renewalStatus: renewalFinalStatuses.has(renewalCleanStatus(base.renewalStatus || base.renewal_status || base.status))
      ? renewalCleanStatus(base.renewalStatus || base.renewal_status || base.status)
      : computeRenewalStatus({ renewal_due_date: body.renewalDueDate || window.contractEndDate || base.renewalDueDate, status: body.status || base.status }),
    status: mapLegacyRenewalStatusToMysql(nextLegacyStatus),
    legacyStatus: nextLegacyStatus,
    paymentStatus: normalizeRenewalPaymentStatus(body.paymentStatus ?? base.paymentStatus, base.paymentStatus || 'Pending'),
    previousContractStart: toDateInputSafe(window.contractStartDate || base.previousContractStart),
    previousContractEnd: toDateInputSafe(window.contractEndDate || base.previousContractEnd),
    renewalDueDate: toDateInputSafe(body.renewalDueDate || window.contractEndDate || base.renewalDueDate),
    previousAmount: toNumber(base.previousAmount || invoice.total || invoice.amount, 0),
    proposedAmount: toNumber(body.proposedAmount ?? base.proposedAmount ?? invoice.total ?? invoice.amount, 0),
    finalRenewalAmount: toNumber(base.finalRenewalAmount, 0),
    assignedSalesPersonId: String(body.assignedSalesPersonId || body.salesPersonId || base.assignedSalesPersonId || invoice.salespersonId || customer.assignedToId || customer.assignedSalesPersonId || '').trim(),
    assignedSalesPersonName: String(body.assignedSalesPersonName || body.salesPersonName || base.assignedSalesPersonName || invoice.salesperson || invoice.salesPerson || customer.assignedTo || customer.assignedSalesPersonName || '').trim(),
    followupDate: toDateInputSafe(body.followupDate || body.followup_date || base.followupDate || nextReminderPlan.nextReminderDate),
    lastFollowupNote: String(body.lastFollowupNote || body.note || nextFollowUpNotes[nextFollowUpNotes.length - 1]?.note || base.lastFollowupNote || '').trim(),
    declineReason: nextLegacyStatus === 'Lost' ? nextLostReason : '',
    quotation: body.quotation ?? base.quotation ?? null,
    technicianAssignments: Array.isArray(body.technicianAssignments) ? body.technicianAssignments : (Array.isArray(base.technicianAssignments) ? base.technicianAssignments : []),
    followUpNotes: nextFollowUpNotes,
    reminderPlan: nextReminderPlan,
    reminderLogs: Array.isArray(base.reminderLogs) ? base.reminderLogs : [],
    lastReminderAt: String(body.lastReminderAt ?? base.lastReminderAt ?? '').trim(),
    convertedInvoiceId: String(base.convertedInvoiceId || '').trim(),
    createdAt: String(base.createdAt || nowIso).trim(),
    updatedAt: nowIso
  };

  await withMysqlConnection(async (conn) => {
    await ensureRenewalTables(conn);
    let nextDisplayId = nextRecord.renewalDisplayId;
    let nextRenewalNumber = null;
    if (!nextDisplayId) {
      const settings = await readSettingsFromMysql().catch(() => readSettings());
      const [existingRows] = await conn.query('SELECT renewal_id, renewal_display_id FROM renewals ORDER BY id ASC');
      const parsed = createNextRenewalNumber(existingRows, settings);
      nextDisplayId = parsed.renewalId;
      nextRenewalNumber = parsed.nextNumber;
    }
    nextRecord.renewalDisplayId = nextDisplayId;
    await conn.query(
      `INSERT INTO renewals (
        external_id, renewal_id, renewal_display_id, customer_id, customer_name, mobile, email, address, area_name,
        service_type, contract_id, service_relationship_type, renewal_eligible, contract_duration_value, contract_duration_unit,
        contract_start_date, contract_end_date, renewal_status, audit_suggestion, audit_evidence,
        previous_contract_start, previous_contract_end, renewal_due_date, previous_amount,
        proposed_amount, final_renewal_amount, assigned_sales_person_id, assigned_sales_person_name, status,
        followup_date, last_followup_note, decline_reason, converted_contract_id, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        renewal_display_id=VALUES(renewal_display_id),
        customer_id=VALUES(customer_id),
        customer_name=VALUES(customer_name),
        mobile=VALUES(mobile),
        email=VALUES(email),
        address=VALUES(address),
        area_name=VALUES(area_name),
        service_type=VALUES(service_type),
        contract_id=VALUES(contract_id),
        service_relationship_type=VALUES(service_relationship_type),
        renewal_eligible=VALUES(renewal_eligible),
        contract_duration_value=VALUES(contract_duration_value),
        contract_duration_unit=VALUES(contract_duration_unit),
        contract_start_date=VALUES(contract_start_date),
        contract_end_date=VALUES(contract_end_date),
        renewal_status=IF(renewal_status IN ('RENEWED','DECLINED') OR status IN ('Renewed','Done','Declined'), renewal_status, VALUES(renewal_status)),
        audit_suggestion=VALUES(audit_suggestion),
        audit_evidence=VALUES(audit_evidence),
        previous_contract_start=VALUES(previous_contract_start),
        previous_contract_end=VALUES(previous_contract_end),
        renewal_due_date=VALUES(renewal_due_date),
        previous_amount=VALUES(previous_amount),
        proposed_amount=VALUES(proposed_amount),
        final_renewal_amount=IF(JSON_EXTRACT(payload, '$.existingRenewalLink') IS NOT NULL, final_renewal_amount, VALUES(final_renewal_amount)),
        assigned_sales_person_id=VALUES(assigned_sales_person_id),
        assigned_sales_person_name=VALUES(assigned_sales_person_name),
        status=IF(JSON_EXTRACT(payload, '$.existingRenewalLink') IS NOT NULL, status, VALUES(status)),
        followup_date=IF(JSON_EXTRACT(payload, '$.existingRenewalLink') IS NOT NULL, NULL, VALUES(followup_date)),
        last_followup_note=VALUES(last_followup_note),
        decline_reason=VALUES(decline_reason),
        converted_contract_id=COALESCE(NULLIF(converted_contract_id, ''), VALUES(converted_contract_id)),
        payload=IF(JSON_EXTRACT(payload, '$.existingRenewalLink') IS NOT NULL,
          JSON_SET(VALUES(payload), '$.existingRenewalLink', JSON_EXTRACT(payload, '$.existingRenewalLink'),
            '$.reminderPlan', JSON_EXTRACT(payload, '$.reminderPlan')), VALUES(payload))`,
      [
        nextRecord.invoiceId,
        nextRecord._id,
        nextRecord.renewalDisplayId || null,
        toIntId(nextRecord.customerId),
        nextRecord.customerName || null,
        nextRecord.mobileNumber || null,
        nextRecord.email || null,
        nextRecord.address || null,
        nextRecord.areaName || null,
        nextRecord.serviceType || null,
        nextRecord.invoiceId || null,
        nextRecord.serviceRelationshipType,
        nextRecord.renewalEligible ? 1 : 0,
        nextRecord.contractDurationValue || null,
        nextRecord.contractDurationUnit || null,
        renewalSqlDate(nextRecord.previousContractStart),
        renewalSqlDate(nextRecord.previousContractEnd),
        nextRecord.renewalStatus,
        classification.auditSuggestion,
        JSON.stringify(classification.auditEvidence || []),
        renewalSqlDate(nextRecord.previousContractStart),
        renewalSqlDate(nextRecord.previousContractEnd),
        renewalSqlDate(nextRecord.renewalDueDate),
        toNumber(nextRecord.previousAmount, 0),
        toNumber(nextRecord.proposedAmount, 0),
        toNumber(nextRecord.finalRenewalAmount, 0),
        nextRecord.assignedSalesPersonId || null,
        nextRecord.assignedSalesPersonName || null,
        nextRecord.status || 'Pending',
        renewalSqlDate(nextRecord.followupDate),
        nextRecord.lastFollowupNote || null,
        nextRecord.declineReason || null,
        nextRecord.convertedInvoiceId || null,
        JSON.stringify(nextRecord)
      ]
    );
    if (nextRenewalNumber) {
      const settings = await readSettingsFromMysql().catch(() => readSettings());
      await updateSettingsNextRenewalNumber(nextRenewalNumber, settings);
    }
  });
  return findRenewalRow(nextRecord._id);
};
const assignRenewalDisplayIdIfMissing = async (conn, renewal = {}, settings = {}) => {
  const existingDisplayId = String(renewal.renewalDisplayId || renewal.renewal_display_id || '').trim();
  if (existingDisplayId) return { displayId: existingDisplayId, nextNumber: null };
  const renewalId = String(renewal.renewalId || renewal.renewal_id || '').trim();
  if (!renewalId) return { displayId: '', nextNumber: null };
  const [existingRows] = await conn.query('SELECT renewal_id, renewal_display_id FROM renewals ORDER BY id ASC');
  const parsed = createNextRenewalNumber(existingRows, settings);
  await conn.query('UPDATE renewals SET renewal_display_id = ? WHERE renewal_id = ? AND (renewal_display_id IS NULL OR renewal_display_id = \'\')', [parsed.renewalId, renewalId]);
  return { displayId: parsed.renewalId, nextNumber: parsed.nextNumber };
};
const findEmployeeForRenewalSalesPerson = async (renewal = {}) => {
  const salesId = String(renewal.assignedSalesPersonId || renewal.assigned_sales_person_id || '').trim();
  const salesName = String(renewal.assignedSalesPersonName || renewal.assigned_sales_person_name || '').trim();
  if (salesId) {
    const byId = await fetchEmployeeByAnyId(salesId);
    if (byId) return byId;
  }
  if (!canUseMysql() || !salesName) return null;
  try {
    return await withMysqlConnection(async (conn) => {
      const [rows] = await conn.query(
        `SELECT id, external_id, emp_code, first_name, last_name, role, role_name, mobile, email, payload
         FROM employees
         WHERE TRIM(CONCAT(COALESCE(first_name, ''), ' ', COALESCE(last_name, ''))) = ?
            OR role_name = ?
            OR emp_code = ?
            OR external_id = ?
         LIMIT 1`,
        [salesName, salesName, salesName, salesName]
      );
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) return null;
      let payload = {};
      if (row.payload && typeof row.payload === 'object') payload = row.payload;
      if (typeof row.payload === 'string') {
        try { payload = JSON.parse(row.payload); } catch { payload = {}; }
      }
      return {
        ...payload,
        _id: String(payload._id ?? row.external_id ?? row.id ?? '').trim(),
        empCode: String(payload.empCode ?? row.emp_code ?? '').trim(),
        firstName: String(payload.firstName ?? row.first_name ?? '').trim(),
        lastName: String(payload.lastName ?? row.last_name ?? '').trim(),
        role: String(payload.role ?? row.role ?? '').trim(),
        roleName: String(payload.roleName ?? row.role_name ?? '').trim(),
        mobile: String(payload.mobile ?? row.mobile ?? '').trim(),
        email: String(payload.email ?? row.email ?? '').trim()
      };
    });
  } catch (error) {
    console.error('Renewal salesperson lookup failed:', error.message);
    return null;
  }
};
const applyRenewalFilters = (rows, query = {}) => {
  const now = parseDateOnly(new Date());
  const year = Number(query.year || now.getFullYear());
  const rawMonth = String(query.month || '').trim().toLowerCase();
  const month = rawMonth === 'all' || rawMonth === ''
    ? null
    : Number(query.month || now.getMonth() + 1);
  let from = query.fromDate ? parseDateOnly(query.fromDate) : null;
  let to = query.toDate ? parseDateOnly(query.toDate) : null;
  if (!from && !to) {
    // Relative presets own their dates; a stale month must not override Range.
    if (query.range === 'thisMonth') {
      from = new Date(now.getFullYear(), now.getMonth(), 1);
      to = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    } else if (query.range === 'nextMonth') {
      from = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      to = new Date(now.getFullYear(), now.getMonth() + 2, 0);
    } else if (query.range === 'threeMonths') {
      from = now;
      to = addMonthsClamped(now, 3);
    } else if (query.range === 'year' || (query.range === 'custom' && month === null)) {
      from = new Date(year, 0, 1);
      to = new Date(year, 11, 31);
    } else if (month !== null) {
      from = new Date(year, month - 1, 1);
      to = new Date(year, month, 0);
    }
  }
  const search = String(query.search || '').trim().toLowerCase();
  const searchScope = String(query.searchScope || 'all').trim().toLowerCase();
  const normalizedSearchScope = ({
    salesperson: 'salesperson',
    sales_person: 'salesperson',
    salespersonname: 'salesperson',
    renewalid: 'renewalid',
    renewal_id: 'renewalid'
  })[searchScope] || searchScope;
  const status = String(query.status || '').trim();
  const assigned = String(query.assignedSalesPersonId || '').trim();
  const normalizeSalesName = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const assignedIds = new Set(assigned ? [assigned] : []);
  try {
    const aliases = JSON.parse(query.assignedSalesPersonIds || '[]');
    if (Array.isArray(aliases)) aliases.filter((value) => typeof value === 'string' || typeof value === 'number').forEach((value) => assignedIds.add(String(value).trim()));
  } catch { /* Older clients send only the selected ID or name. */ }
  const assignedNames = new Set([assigned, query.assignedSalesPersonName].map(normalizeSalesName).filter(Boolean));
  const normalizeFilterStatus = (value) => ({ won: 'won', renewed: 'won', done: 'won', lost: 'lost', declined: 'lost' })[String(value || '').trim().toLowerCase()] || String(value || '').trim().toLowerCase();
  const relationshipType = String(query.relationshipType || '').trim().toUpperCase();
  const serviceType = String(query.serviceType || '').trim().toLowerCase();
  const durationFilter = String(query.duration || '').trim().toLowerCase();
  return rows.filter((row) => {
    const due = parseDateOnly(row.renewalDueDate || row.previousContractEnd);
    if ((from || to) && !due) return false;
    if (from && due && due < from) return false;
    if (to && due && due > to) return false;
    if (status && status.toLowerCase() !== 'all' && normalizeFilterStatus(row.status) !== normalizeFilterStatus(status)) return false;
    if (assigned) {
      const rowId = String(row.assignedSalesPersonId || '').trim();
      const rowName = normalizeSalesName(row.assignedSalesPersonName);
      const idMatch = rowId && assignedIds.has(rowId);
      const nameOnly = !rowId || normalizeSalesName(rowId) === rowName;
      if (!idMatch && !(nameOnly && assignedNames.has(rowName))) return false;
    }
    if (relationshipType && relationshipType !== 'ALL' && normalizeRenewalRelationshipType(row.serviceRelationshipType) !== relationshipType) return false;
    if (durationFilter) {
      const value = toNumber(row.contractDurationValue, 0);
      const unit = normalizeRenewalDurationUnit(row.contractDurationUnit || 'MONTH');
      const months = unit === 'YEAR' ? value * 12 : unit === 'MONTH' ? value : value / 30.4375;
      if (durationFilter === '1_year' && Math.round(months) !== 12) return false;
      if (durationFilter === '2_years' && Math.round(months) !== 24) return false;
      if (durationFilter === 'over_2_years' && months <= 24) return false;
    }
    if (serviceType && String(row.serviceType || '').trim().toLowerCase() !== serviceType) return false;
    if (search) {
      const haystacks = {
        all: [
          row.customerName,
          row.mobile,
          row.areaName,
          row.address,
          row.serviceType,
          row.assignedSalesPersonName,
          row.status,
          normalizeFilterStatus(row.status),
          row.renewalId,
          row.renewalDisplayId,
          row.contractId,
          row.invoiceNumber,
          row.lastFollowupNote,
          row.followupDate
        ],
        customer: [row.customerName],
        mobile: [row.mobile],
        area: [row.areaName, row.address],
        service: [row.serviceType],
        salesperson: [row.assignedSalesPersonName],
        status: [row.status, normalizeFilterStatus(row.status)],
        renewalid: [row.renewalId, row.renewalDisplayId, row.contractId, row.invoiceNumber],
        followup: [row.lastFollowupNote, row.followupDate]
      };
      const hay = String((haystacks[normalizedSearchScope] || haystacks.all).filter(Boolean).join(' ')).toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
};
const summarizeRenewals = (rows = []) => {
  const contractRows = rows.filter((row) => row.serviceRelationshipType === 'CONTRACT' && row.renewalEligible && !row.renewalExcluded);
  const oneTimeRows = rows.filter((row) => row.serviceRelationshipType === 'ONE_TIME' && !row.renewalExcluded);
  const customers = new Set(contractRows.map((row) => String(row.customerId || row.customerName || '').trim()).filter(Boolean));
  const bySales = new Map();
  const byMonth = new Map();
  const byYear = new Map();
  const byService = new Map();
  const byDuration = new Map();
  const today = parseDateOnly(new Date());
  const outcomeOf = (row) => normalizeRenewalOutcome(row.renewalOutcome || row.renewal_outcome || (row.status === 'Won' ? 'WON' : row.status === 'Lost' ? 'LOST' : ''), 'PENDING');
  const timingOf = (row) => normalizeRenewalTiming(row.renewalTiming || row.renewal_timing || deriveRenewalTiming(row), '');
  const reportDateOf = (row) => {
    const outcome = outcomeOf(row);
    if (outcome === 'WON') return parseDateOnly(row.outcomeDecisionDate || row.agreementDate || row.renewedAt);
    if (outcome === 'LOST') return parseDateOnly(row.outcomeDecisionDate || row.updatedAt);
    return parseDateOnly(row.renewalDueDate || row.previousContractEnd);
  };
  const addBucket = (map, key, patch) => {
    const normalizedKey = String(key || 'Unspecified').trim() || 'Unspecified';
    const current = map.get(normalizedKey) || { key: normalizedKey, name: normalizedKey, total: 0, won: 0, lost: 0, pending: 0, onTime: 0, late: 0, amount: 0, wonRevenue: 0, lostValue: 0, pendingValue: 0 };
    Object.entries(patch).forEach(([field, value]) => {
      current[field] = (current[field] || 0) + Number(value || 0);
    });
    map.set(normalizedKey, current);
  };
  contractRows.forEach((row) => {
    const outcome = outcomeOf(row);
    const timing = timingOf(row);
    const opportunityValue = toNumber(row.proposedAmount || row.previousAmount || row.contractAmount, 0);
    const wonValue = toNumber(row.agreedContractAmount || row.finalRenewalAmount || row.proposedAmount, 0);
    const salesKey = String(row.assignedSalesPersonId || row.assignedSalesPersonName || 'Unassigned').trim() || 'Unassigned';
    const sales = bySales.get(salesKey) || {
      id: String(row.assignedSalesPersonId || '').trim(),
      name: String(row.assignedSalesPersonName || 'Unassigned').trim() || 'Unassigned',
      total: 0,
      done: 0,
      pending: 0,
      amount: 0
    };
    if (!sales.id && row.assignedSalesPersonId) sales.id = String(row.assignedSalesPersonId || '').trim();
    if (!sales.name || sales.name === 'Unassigned') sales.name = String(row.assignedSalesPersonName || salesKey || 'Unassigned').trim() || 'Unassigned';
    sales.total += 1;
    if (outcome === 'WON') sales.done += 1;
    if (outcome === 'PENDING') sales.pending += 1;
    sales.amount += opportunityValue;
    bySales.set(salesKey, sales);
    const reportDate = reportDateOf(row);
    const monthKey = reportDate ? `${reportDate.getFullYear()}-${String(reportDate.getMonth() + 1).padStart(2, '0')}` : 'No date';
    const yearKey = reportDate ? String(reportDate.getFullYear()) : 'No date';
    const patch = {
      total: 1,
      won: outcome === 'WON' ? 1 : 0,
      lost: outcome === 'LOST' ? 1 : 0,
      pending: outcome === 'PENDING' ? 1 : 0,
      onTime: outcome === 'WON' && timing === 'ON_TIME' ? 1 : 0,
      late: outcome === 'WON' && timing === 'LATE' ? 1 : 0,
      amount: opportunityValue,
      wonRevenue: outcome === 'WON' ? wonValue : 0,
      lostValue: outcome === 'LOST' ? opportunityValue : 0,
      pendingValue: outcome === 'PENDING' ? opportunityValue : 0
    };
    addBucket(byMonth, monthKey, patch);
    addBucket(byYear, yearKey, patch);
    addBucket(byService, row.serviceType || 'Unspecified', patch);
    addBucket(byDuration, contractDurationLabel(parseDateOnly(row.previousContractStart), parseDateOnly(row.previousContractEnd)) || `${row.contractDurationValue || '-'} ${row.contractDurationUnit || ''}`.trim(), patch);
  });
  const wonRows = contractRows.filter((row) => outcomeOf(row) === 'WON');
  const lostRows = contractRows.filter((row) => outcomeOf(row) === 'LOST');
  const pendingRows = contractRows.filter((row) => outcomeOf(row) === 'PENDING');
  const decidedCount = wonRows.length + lostRows.length;
  const sortedValues = (map, labelField = 'name') => Array.from(map.values())
    .map((entry) => ({
      ...entry,
      [labelField]: entry[labelField] || entry.name || entry.key,
      conversionRate: (entry.won + entry.lost) > 0 ? Number(((entry.won / (entry.won + entry.lost)) * 100).toFixed(2)) : null
    }))
    .sort((a, b) => String(a.key || a.name).localeCompare(String(b.key || b.name)));
  return {
    totalRenewals: contractRows.length,
    totalEligibleRenewalOpportunities: contractRows.length,
    activeContractCount: pendingRows.filter((row) => ['Not Due', 'Upcoming', 'Due', 'Follow-up'].includes(row.status)).length,
    dueCount: contractRows.filter((row) => row.status === 'Due').length,
    dueIn30Count: contractRows.filter((row) => {
      const due = parseDateOnly(row.renewalDueDate);
      const now = today;
      if (!due || !now) return false;
      const days = Math.round((due.getTime() - now.getTime()) / 86400000);
      return days >= 1 && days <= 30;
    }).length,
    oneTimeTreatmentCount: oneTimeRows.length,
    totalRenewalAmount: contractRows.reduce((sum, row) => sum + toNumber(row.proposedAmount || row.finalRenewalAmount, 0), 0),
    wonRenewalRevenue: wonRows.reduce((sum, row) => sum + toNumber(row.agreedContractAmount || row.finalRenewalAmount || row.proposedAmount, 0), 0),
    lostOpportunityValue: lostRows.reduce((sum, row) => sum + toNumber(row.proposedAmount || row.previousAmount || row.contractAmount, 0), 0),
    pendingOpportunityValue: pendingRows.reduce((sum, row) => sum + toNumber(row.proposedAmount || row.previousAmount || row.contractAmount, 0), 0),
    customerCount: customers.size,
    doneCount: wonRows.length,
    wonCount: wonRows.length,
    pendingCount: pendingRows.length,
    declinedCount: lostRows.length,
    lostCount: lostRows.length,
    followupCount: pendingRows.filter((row) => row.status === 'Follow-up').length,
    overdueCount: pendingRows.filter((row) => row.status === 'Overdue' || timingOf(row) === 'OVERDUE_PENDING').length,
    overduePendingCount: pendingRows.filter((row) => row.status === 'Overdue' || timingOf(row) === 'OVERDUE_PENDING').length,
    onTimeWonCount: wonRows.filter((row) => timingOf(row) === 'ON_TIME').length,
    lateWonCount: wonRows.filter((row) => timingOf(row) === 'LATE').length,
    winRate: decidedCount > 0 ? Number(((wonRows.length / decidedCount) * 100).toFixed(2)) : null,
    previousContractValue: contractRows.reduce((sum, row) => sum + toNumber(row.previousContractAmount || row.previousAmount || row.contractAmount, 0), 0),
    newWonContractValue: wonRows.reduce((sum, row) => sum + toNumber(row.agreedContractAmount || row.finalRenewalAmount || row.proposedAmount, 0), 0),
    priceDifferenceTotal: wonRows.reduce((sum, row) => sum + toNumber(row.priceDifference, 0), 0),
    assignedSalesPersonCount: new Set(contractRows.map((row) => row.assignedSalesPersonId || row.assignedSalesPersonName).filter(Boolean)).size,
    salespersonWiseSummary: Array.from(bySales.values()),
    monthWiseSummary: sortedValues(byMonth, 'period').map((entry) => ({ ...entry, period: entry.key })),
    yearWiseSummary: sortedValues(byYear, 'year').map((entry) => ({ ...entry, year: entry.key })),
    serviceWiseSummary: sortedValues(byService),
    durationWiseSummary: sortedValues(byDuration)
  };
};
const sourceRenewalCandidates = async () => {
  const invoices = await loadInvoicesForContext();
  const customers = await loadCustomersForContext();
  const jobs = canUseMysql() ? await loadJobsFromMysql() : readJsonFile(jobsFile, []);
  const jobsByInvoiceId = new Map();
  (Array.isArray(jobs) ? jobs : []).forEach((job) => {
    const invoiceId = String(job?.invoiceId || job?.invoice_external_id || job?.contractId || '').trim();
    if (!invoiceId) return;
    const list = jobsByInvoiceId.get(invoiceId) || [];
    list.push(job);
    jobsByInvoiceId.set(invoiceId, list);
  });
  return (Array.isArray(invoices) ? invoices : [])
    .map((invoice) => {
      const window = deriveInvoiceContractWindow(invoice);
      const end = parseDateOnly(window.contractEndDate || invoice.servicePeriodEnd || invoice.dueDate);
      if (!end) return null;
      const customer = resolveCustomerForInvoice(invoice, customers) || {};
      const firstItem = Array.isArray(invoice.items) ? invoice.items[0] || {} : {};
      const customerName = invoice.customerName || customer.displayName || customer.name || customer.customerName || '';
      const mobile = customer.mobileNumber || customer.workPhone || invoice.mobileNumber || '';
      if (!customerName || !mobile) return null;
      const amount = toNumber(invoice.total ?? invoice.amount, 0);
      const classification = classifyRenewalSource(invoice);
      const scheduleDates = (Array.isArray(invoice.serviceSchedules) ? invoice.serviceSchedules : [])
        .map(renewalScheduleDate)
        .filter(Boolean)
        .sort();
      const relatedJobs = jobsByInvoiceId.get(String(invoice._id || '').trim()) || [];
      const completedJobs = relatedJobs.filter((job) => /completed|done/i.test(String(job?.status || '')));
      const today = renewalSqlDate(new Date());
      const nextServiceDate = scheduleDates.find((date) => !today || date >= today) || '';
      const balanceDue = renewalMoney(invoice.balanceDue ?? invoice.balance_due, null);
      const paidAmount = renewalMoney(
        invoice.paymentReceivedTotal ?? invoice.payment_received_total,
        balanceDue == null ? null : Math.max(amount - balanceDue, 0)
      );
      return {
        sourceRenewalKey: renewalIdFromContract(invoice._id, customerName),
        customerId: Number(customer.id || customer.customerId) || null,
        customerName,
        mobile,
        email: customer.emailId || customer.email || invoice.email || '',
        address: sanitizePdfAddress(
          (
          invoice.shippingAddressText
          || invoice.shippingAddress
          || customer.shippingAddressText
          || customer.shippingAddress
          || customer.shippingStreet1
          || [customer.shippingStreet1, customer.shippingStreet2].filter(Boolean).join(', ')
          || invoice.billingAddressText
          || invoice.billingAddress
          || customer.billingAddressText
          || customer.billingAddress
          || customer.address
          || [customer.billingStreet1, customer.billingStreet2].filter(Boolean).join(', ')
          || ''
          ),
          [customerName, customer.displayName, customer.name, customer.contactPersonName, customer.attentionName, invoice.customerName]
        ),
        areaName: customer.billingArea || customer.areaName || customer.area || '',
        serviceType: firstItem.itemName || invoice.subject || invoice.serviceType || classification.serviceType || 'Pest Control Service',
        contractId: invoice._id,
        serviceRelationshipType: classification.relationshipType,
        renewalEligible: classification.renewalEligible,
        contractDurationValue: classification.durationValue,
        contractDurationUnit: classification.durationUnit,
        renewalStatus: computeRenewalStatus({
          renewal_due_date: renewalSqlDate(window.contractEndDate || invoice.servicePeriodEnd || invoice.dueDate),
          status: classification.relationshipType === 'ONE_TIME' || classification.relationshipType === 'NEEDS_REVIEW' || !classification.renewalEligible ? 'NOT_DUE' : 'DUE'
        }),
        auditSuggestion: classification.auditSuggestion,
        auditEvidence: classification.auditEvidence,
        previousContractStart: renewalSqlDate(window.contractStartDate || invoice.servicePeriodStart),
        previousContractEnd: renewalSqlDate(window.contractEndDate || invoice.servicePeriodEnd || invoice.dueDate),
        renewalDueDate: renewalSqlDate(window.contractEndDate || invoice.servicePeriodEnd || invoice.dueDate),
        previousAmount: amount,
        proposedAmount: amount,
        contractAmount: amount,
        paidAmount,
        outstandingAmount: balanceDue,
        totalServiceVisits: scheduleDates.length || null,
        completedServiceVisits: relatedJobs.length > 0
          ? (scheduleDates.length ? Math.min(completedJobs.length, scheduleDates.length) : completedJobs.length)
          : null,
        nextServiceDate,
        assignedSalesPersonId: invoice.salespersonId || customer.assignedToId || customer.assignedSalesPersonId || '',
        assignedSalesPersonName: invoice.salesperson || invoice.salesPerson || customer.assignedTo || customer.assignedSalesPersonName || '',
        sourceInvoice: invoice
      };
    })
    .filter(Boolean);
};

const collectRenewalSourceKeys = (invoices = []) => {
  const activeContractIds = new Set();
  const activeRenewalIds = new Set();
  (Array.isArray(invoices) ? invoices : []).forEach((invoice) => {
    const contractId = String(invoice?._id || '').trim();
    if (!contractId) return;
    activeContractIds.add(contractId);
    activeRenewalIds.add(renewalIdFromContract(contractId, invoice?.customerName || ''));
  });
  return { activeContractIds, activeRenewalIds };
};

const markRenewalRowsOrphanedByIdentifiers = async (conn, identifiers = []) => {
  const ids = Array.from(new Set((Array.isArray(identifiers) ? identifiers : []).map((value) => String(value || '').trim()).filter(Boolean)));
  if (!ids.length) return 0;
  await ensureRenewalTables(conn);
  const placeholders = ids.map(() => '?').join(',');
  const [renewalRows] = await conn.query(
    `SELECT renewal_id, external_id, contract_id, status, renewal_status, renewal_excluded
     FROM renewals
     WHERE renewal_id IN (${placeholders})
        OR external_id IN (${placeholders})
        OR contract_id IN (${placeholders})`,
    [...ids, ...ids, ...ids]
  );
  const rows = Array.isArray(renewalRows) ? renewalRows : [];
  if (!rows.length) return 0;
  const [result] = await conn.query(
    `UPDATE renewals
     SET renewal_excluded = 1,
         audit_suggestion = 'Source invoice deleted - review required',
         payload = JSON_SET(COALESCE(payload, JSON_OBJECT()), '$.sourceInvoiceDeletedAt', ?, '$.sourceInvoiceDeleted', true)
     WHERE renewal_id IN (${placeholders})
        OR external_id IN (${placeholders})
        OR contract_id IN (${placeholders})`,
    [new Date().toISOString(), ...ids, ...ids, ...ids]
  );
  for (const row of rows) {
    await insertRenewalAuditLog(conn, {
      renewalId: row.renewal_id || row.external_id || row.contract_id,
      action: 'source_invoice_deleted_preserve_renewal',
      previousValue: row,
      nextValue: { renewal_excluded: 1, audit_suggestion: 'Source invoice deleted - review required' }
    });
  }
  return Number(result?.affectedRows || 0);
};

const cleanupRenewalsForDeletedInvoice = async (invoiceId) => {
  const targetInvoiceId = String(invoiceId || '').trim();
  if (!targetInvoiceId) return;
  if (canUseMysql()) {
    await withMysqlConnection(async (conn) => {
      await markRenewalRowsOrphanedByIdentifiers(conn, [targetInvoiceId, renewalIdFromContract(targetInvoiceId)]);
    });
    return;
  }
  const records = readJsonFile(renewalsFile, []);
  const updatedRecords = (Array.isArray(records) ? records : []).filter((record) => String(record?.invoiceId || '').trim() !== targetInvoiceId);
  if (updatedRecords.length !== records.length) saveRenewalRecords(updatedRecords);
};

const performRenewalsSyncFromContracts = async () => {
  if (!canUseMysql()) return { inserted: 0, totalCandidates: 0, nextRenewalNumber: null };
  const candidates = await sourceRenewalCandidates();
  let inserted = 0;
  let nextRenewalNumber = null;
  await withMysqlConnection(async (conn) => {
    await ensureRenewalTables(conn);
    const settings = await loadCurrentSettingsForNumbering();
    const [existingRows] = await conn.query('SELECT renewal_id, renewal_display_id, external_id FROM renewals ORDER BY id ASC');
    const existingByContract = new Map((existingRows || []).map((entry) => [String(entry.external_id || '').trim(), String(entry.renewal_id || entry.external_id || '').trim()]));
    const existingDisplayByContract = new Map((existingRows || []).map((entry) => [String(entry.external_id || '').trim(), String(entry.renewal_display_id || '').trim()]));
    for (const row of candidates) {
      const existingRenewalId = existingByContract.get(row.sourceRenewalKey) || '';
      const existingDisplayId = existingDisplayByContract.get(row.sourceRenewalKey) || '';
      const renewalId = existingRenewalId || row.sourceRenewalKey;
      let renewalDisplayId = existingDisplayId;
      if (!renewalDisplayId) {
        const parsed = createNextRenewalNumber(existingRows, settings);
        renewalDisplayId = parsed.renewalId;
        existingRows.push({ renewal_id: renewalId, renewal_display_id: renewalDisplayId, external_id: row.sourceRenewalKey });
        nextRenewalNumber = parsed.nextNumber;
      }
      const payload = {
        source: 'invoice-sync',
        syncedAt: new Date().toISOString(),
        sourceInvoice: row.sourceInvoice,
        invoiceNumber: row.sourceInvoice?.invoiceNumber || '',
        contractAmount: row.contractAmount,
        paidAmount: row.paidAmount,
        outstandingAmount: row.outstandingAmount,
        totalServiceVisits: row.totalServiceVisits,
        completedServiceVisits: row.completedServiceVisits,
        nextServiceDate: row.nextServiceDate,
        classification: {
          serviceRelationshipType: row.serviceRelationshipType,
          renewalEligible: row.renewalEligible,
          auditSuggestion: row.auditSuggestion,
          auditEvidence: row.auditEvidence
        }
      };
      const [result] = await conn.query(
        `INSERT INTO renewals (
          external_id, renewal_id, renewal_display_id, customer_id, customer_name, mobile, email, address, area_name, service_type,
          contract_id, service_relationship_type, renewal_eligible, contract_duration_value, contract_duration_unit,
          contract_start_date, contract_end_date, renewal_status, audit_suggestion, audit_evidence,
          previous_contract_start, previous_contract_end, renewal_due_date, previous_amount,
          proposed_amount, assigned_sales_person_id, assigned_sales_person_name, status, payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          customer_name=VALUES(customer_name),
          renewal_id=IF(renewal_id IS NULL OR renewal_id = '', VALUES(renewal_id), renewal_id),
          renewal_display_id=IF(renewal_display_id IS NULL OR renewal_display_id = '', VALUES(renewal_display_id), renewal_display_id),
          mobile=VALUES(mobile),
          email=VALUES(email),
          address=VALUES(address),
          area_name=VALUES(area_name),
          service_type=VALUES(service_type),
          service_relationship_type=IF(renewal_excluded = 1 OR EXISTS (SELECT 1 FROM renewal_audit_logs ral WHERE ral.renewal_id = renewals.renewal_id AND ral.action LIKE 'audit_%'), service_relationship_type, VALUES(service_relationship_type)),
          renewal_eligible=IF(renewal_excluded = 1 OR EXISTS (SELECT 1 FROM renewal_audit_logs ral WHERE ral.renewal_id = renewals.renewal_id AND ral.action LIKE 'audit_%'), renewal_eligible, VALUES(renewal_eligible)),
          contract_duration_value=VALUES(contract_duration_value),
          contract_duration_unit=VALUES(contract_duration_unit),
          contract_start_date=VALUES(contract_start_date),
          contract_end_date=VALUES(contract_end_date),
          renewal_status=IF(renewal_status IN ('RENEWED','DECLINED') OR status IN ('Renewed','Done','Declined'), renewal_status, VALUES(renewal_status)),
          audit_suggestion=IF(EXISTS (SELECT 1 FROM renewal_audit_logs ral WHERE ral.renewal_id = renewals.renewal_id AND ral.action LIKE 'audit_%'), audit_suggestion, VALUES(audit_suggestion)),
          audit_evidence=IF(EXISTS (SELECT 1 FROM renewal_audit_logs ral WHERE ral.renewal_id = renewals.renewal_id AND ral.action LIKE 'audit_%'), audit_evidence, VALUES(audit_evidence)),
          previous_contract_start=VALUES(previous_contract_start),
          previous_contract_end=VALUES(previous_contract_end),
          renewal_due_date=VALUES(renewal_due_date),
          previous_amount=VALUES(previous_amount),
          proposed_amount=IF(proposed_amount IS NULL OR proposed_amount = 0, VALUES(proposed_amount), proposed_amount),
          assigned_sales_person_id=IF(assigned_sales_person_id IS NULL OR assigned_sales_person_id = '', VALUES(assigned_sales_person_id), assigned_sales_person_id),
          assigned_sales_person_name=IF(assigned_sales_person_name IS NULL OR assigned_sales_person_name = '', VALUES(assigned_sales_person_name), assigned_sales_person_name),
          payload=IF(JSON_EXTRACT(payload, '$.existingRenewalLink') IS NOT NULL,
          JSON_SET(VALUES(payload), '$.existingRenewalLink', JSON_EXTRACT(payload, '$.existingRenewalLink'),
            '$.reminderPlan', JSON_EXTRACT(payload, '$.reminderPlan')), VALUES(payload))`,
        [
          row.sourceRenewalKey, renewalId, renewalDisplayId, row.customerId, row.customerName, row.mobile, row.email, row.address, row.areaName,
          row.serviceType, row.contractId, row.serviceRelationshipType, row.renewalEligible ? 1 : 0,
          row.contractDurationValue || null, row.contractDurationUnit || null, row.previousContractStart, row.previousContractEnd,
          row.renewalStatus, row.auditSuggestion, JSON.stringify(row.auditEvidence || []),
          row.previousContractStart, row.previousContractEnd, row.renewalDueDate,
          row.previousAmount, row.proposedAmount, row.assignedSalesPersonId, row.assignedSalesPersonName,
          renewalUiStatus(row.renewalStatus),
          JSON.stringify(payload)
        ]
      );
      if (result?.affectedRows === 1) inserted += 1;
    }
  });
  if (nextRenewalNumber) await updateSettingsNextRenewalNumber(nextRenewalNumber);
  return { inserted, totalCandidates: candidates.length, nextRenewalNumber };
};
let renewalContractSyncPromise = null;
const syncRenewalsFromContracts = async () => {
  if (renewalContractSyncPromise) return renewalContractSyncPromise;
  renewalContractSyncPromise = performRenewalsSyncFromContracts();
  try {
    return await renewalContractSyncPromise;
  } finally {
    renewalContractSyncPromise = null;
  }
};

app.get('/api/renewals', async (req, res) => {
  try {
    const rows = applyRenewalFilters(await loadRenewalRows(), req.query);
    return res.json(rows);
  } catch (error) {
    console.error('Renewals list failed:', error.message);
    return res.status(500).json({ error: 'Unable to load renewals right now.' });
  }
});

app.get('/api/renewals/summary', async (req, res) => {
  try {
    const allRows = await loadRenewalRows();
    const filteredRows = applyRenewalFilters(allRows, req.query);
    const filtered = summarizeRenewals(filteredRows);
    const global = summarizeRenewals(allRows);
    return res.json({
      ...filtered,
      filtered,
      global,
      summaryScope: 'filtered'
    });
  } catch (error) {
    console.error('Renewals summary failed:', error.message);
    return res.status(500).json({ error: 'Unable to load renewal summary right now.' });
  }
});

app.get('/api/renewals/audit', async (req, res) => {
  if (!requireRenewalAdminAccess(req, res)) return;
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required for renewal data audit.' });
  try {
    const rows = await loadRenewalRows();
    const scanned = rows.filter((row) => !row.renewalExcluded);
    const likelyContracts = scanned.filter((row) => row.serviceRelationshipType === 'CONTRACT' && row.renewalEligible);
    const likelyOneTime = scanned.filter((row) => row.serviceRelationshipType === 'ONE_TIME');
    const needsReview = scanned.filter((row) => row.serviceRelationshipType === 'RECURRING' || !row.auditSuggestion || row.auditSuggestion === 'Needs Review');
    return res.json({
      totalRecordsScanned: scanned.length,
      likelyContracts: likelyContracts.length,
      likelyOneTimeTreatments: likelyOneTime.length,
      needsReview: needsReview.length,
      rows: scanned.map((row) => ({
        renewalId: row.renewalId,
        renewalDisplayId: row.renewalDisplayId,
        customerName: row.customerName,
        mobile: row.mobile,
        serviceType: row.serviceType,
        contractId: row.contractId,
        serviceRelationshipType: row.serviceRelationshipType,
        renewalEligible: row.renewalEligible,
        renewalStatus: row.renewalStatus,
        status: row.status,
        auditSuggestion: row.auditSuggestion || (row.serviceRelationshipType === 'ONE_TIME' ? 'Likely One-Time' : 'Needs Review'),
        auditEvidence: row.auditEvidence || []
      }))
    });
  } catch (error) {
    console.error('Renewal audit failed:', error.message);
    return res.status(500).json({ error: 'Unable to load renewal audit right now.' });
  }
});

app.post('/api/renewals/audit/classify', async (req, res) => {
  if (!requireRenewalAdminAccess(req, res)) return;
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required for renewal data cleanup.' });
  const ids = Array.isArray(req.body?.renewalIds) ? req.body.renewalIds.map((id) => String(id || '').trim()).filter(Boolean) : [];
  const action = String(req.body?.action || '').trim();
  if (!ids.length) return res.status(400).json({ error: 'Select at least one renewal record.' });
  const actionMap = {
    mark_contract: { service_relationship_type: 'CONTRACT', renewal_eligible: 1, renewal_excluded: 0 },
    mark_one_time: { service_relationship_type: 'ONE_TIME', renewal_eligible: 0, renewal_excluded: 0, renewal_status: 'NOT_DUE' },
    exclude_from_renewal: { renewal_eligible: 0, renewal_excluded: 1, renewal_status: 'EXPIRED' },
    keep_as_renewal: { service_relationship_type: 'CONTRACT', renewal_eligible: 1, renewal_excluded: 0 }
  };
  const patch = actionMap[action];
  if (!patch) return res.status(400).json({ error: 'Unsupported renewal audit action.' });
  try {
    const updated = await withMysqlConnection(async (conn) => {
      await ensureRenewalTables(conn);
      await conn.beginTransaction();
      try {
        let count = 0;
        for (const renewalId of ids) {
          const [beforeRows] = await conn.query('SELECT renewal_id, service_relationship_type, renewal_eligible, renewal_status, renewal_excluded FROM renewals WHERE renewal_id = ? OR external_id = ? OR id = ? LIMIT 1', [renewalId, renewalId, /^\d+$/.test(renewalId) ? Number(renewalId) : -1]);
          const before = Array.isArray(beforeRows) ? beforeRows[0] : null;
          if (!before) continue;
          const nextType = patch.service_relationship_type ?? before.service_relationship_type;
          const nextEligible = patch.renewal_eligible ?? before.renewal_eligible;
          const nextExcluded = patch.renewal_excluded ?? before.renewal_excluded;
          const nextStatus = patch.renewal_status || computeRenewalStatus({ ...before, service_relationship_type: nextType, renewal_eligible: nextEligible });
          const [result] = await conn.query(
            `UPDATE renewals
             SET service_relationship_type = ?, renewal_eligible = ?, renewal_excluded = ?, renewal_status = ?, status = ?, audit_suggestion = ?
             WHERE renewal_id = ?`,
            [
              nextType,
              nextEligible,
              nextExcluded,
              nextStatus,
              renewalUiStatus(nextStatus),
              nextType === 'CONTRACT' && nextEligible ? 'Likely Contract' : nextType === 'ONE_TIME' ? 'Likely One-Time' : 'Needs Review',
              before.renewal_id
            ]
          );
          count += Number(result?.affectedRows || 0);
          await insertRenewalAuditLog(conn, {
            renewalId: before.renewal_id,
            action: `audit_${action}`,
            previousValue: before,
            nextValue: { service_relationship_type: nextType, renewal_eligible: nextEligible, renewal_excluded: nextExcluded, renewal_status: nextStatus },
            req
          });
        }
        await conn.commit();
        return count;
      } catch (error) {
        await conn.rollback();
        throw error;
      }
    });
    return res.json({ success: true, message: 'Renewal audit classification updated', updated });
  } catch (error) {
    console.error('Renewal audit classification failed:', error.message);
    return res.status(500).json({ error: 'Unable to update renewal classifications right now.' });
  }
});

app.post('/api/renewals/sync', async (req, res) => {
  if (!requireRenewalAdminAccess(req, res)) return;
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required to sync renewal records.' });
  try {
    const { inserted, totalCandidates } = await syncRenewalsFromContracts();
    return res.json({ success: true, message: 'Renewal synced successfully', inserted, totalCandidates });
  } catch (error) {
    console.error('Renewal sync failed:', error.message);
    return res.status(500).json({ error: 'Unable to sync renewals right now.' });
  }
});

app.post('/api/renewals/:id/assign', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required to assign renewal sales person.' });
  const renewal = await findRenewalRow(req.params.id);
  if (!renewal) return res.status(404).json({ error: 'Renewal not found' });
  if (!requireRenewalManagerAccess(req, res)) return;
  const salesId = String(req.body.salesPersonId || req.body.assignedSalesPersonId || '').trim();
  const salesName = String(req.body.salesPersonName || req.body.assignedSalesPersonName || '').trim();
  if (!salesId && !salesName) return res.status(400).json({ error: 'Sales person is required.' });
  try {
    await withMysqlConnection(async (conn) => {
      await ensureRenewalTables(conn);
      await conn.query(
        'UPDATE renewals SET assigned_sales_person_id = ?, assigned_sales_person_name = ? WHERE renewal_id = ?',
        [salesId, salesName, renewal.renewalId]
      );
      await insertRenewalAuditLog(conn, {
        renewalId: renewal.renewalId,
        action: 'assign_salesperson',
        previousValue: { assignedSalesPersonId: renewal.assignedSalesPersonId, assignedSalesPersonName: renewal.assignedSalesPersonName },
        nextValue: { assignedSalesPersonId: salesId, assignedSalesPersonName: salesName },
        req
      });
    });
    return res.json({ success: true, message: 'Sales person assigned', renewal: await findRenewalRow(renewal.renewalId) });
  } catch (error) {
    console.error('Renewal assign failed:', error.message);
    return res.status(500).json({ error: 'Unable to assign sales person right now.' });
  }
});

app.post('/api/renewals/:id/edit', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required to edit renewal records.' });
  try {
    const renewal = await findRenewalRow(req.params.id);
    if (!renewal) return res.status(404).json({ error: 'Renewal not found' });
    if (!requireRenewalRecordAccess(req, res, renewal)) return;

    const saved = await withMysqlConnection(async (conn) => {
      await conn.beginTransaction();
      try {
        const [rows] = await conn.query('SELECT * FROM renewals WHERE renewal_id = ? FOR UPDATE', [renewal.renewalId]);
        if (!rows?.[0]) {
          await conn.rollback();
          return res.status(404).json({ error: 'Renewal not found' });
        }
        const stored = rows[0];
        const current = renewalPublicRow(stored);
        if (!requireRenewalRecordAccess(req, res, current)) {
          await conn.rollback();
          return res;
        }
        const proposedAmount = toNumber(req.body.proposedAmount, current.proposedAmount);
        if (proposedAmount < 0) {
          await conn.rollback();
          return res.status(400).json({ error: 'Amount must be numeric.' });
        }
        const editableStatus = renewalLegacyStatusForEdit(req.body.status, stored);
        if (!editableStatus) {
          await conn.rollback();
          return res.status(400).json({ error: 'Use Mark as Won/Lost actions for renewal outcome changes.' });
        }
        await conn.query(
          `UPDATE renewals
           SET service_type = ?, renewal_due_date = ?, proposed_amount = ?, status = ?, last_followup_note = ?, renewal_letter_url = NULL
               , renewal_status = ?
           WHERE renewal_id = ?`,
          [
            String(req.body.serviceType || current.serviceType || '').trim(),
            renewalSqlDate(req.body.renewalDueDate || current.renewalDueDate),
            proposedAmount,
            editableStatus.status,
            String(req.body.note || current.lastFollowupNote || '').trim(),
            editableStatus.renewalStatus,
            current.renewalId
          ]
        );
        await conn.commit();
        return null;
      } catch (error) {
        await conn.rollback();
        throw error;
      }
    });
    if (saved) return saved;
    return res.json({ success: true, message: 'Renewal updated', renewal: await findRenewalRow(renewal.renewalId) });
  } catch (error) {
    console.error('Renewal edit failed:', error.message);
    return res.status(500).json({ error: 'Unable to update renewal right now.' });
  }
});

app.delete('/api/renewals/:id', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required to delete renewal records.' });
  const renewal = await findRenewalRow(req.params.id);
  if (!renewal) return res.status(404).json({ error: 'Renewal not found' });
  if (!requireRenewalAdminAccess(req, res)) return;
  try {
    await withMysqlConnection(async (conn) => {
      await ensureRenewalTables(conn);
      const letterUrls = new Set();
      if (renewal.renewalLetterUrl) letterUrls.add(renewal.renewalLetterUrl);
      const [letterRows] = await conn.query('SELECT pdf_url FROM renewal_letters WHERE renewal_id = ?', [renewal.renewalId]);
      (Array.isArray(letterRows) ? letterRows : []).forEach((letter) => {
        if (letter?.pdf_url) letterUrls.add(letter.pdf_url);
      });
      letterUrls.forEach((url) => deleteUploadFile(url));
      await conn.query('DELETE FROM renewal_followups WHERE renewal_id = ?', [renewal.renewalId]);
      await conn.query('DELETE FROM renewal_letters WHERE renewal_id = ?', [renewal.renewalId]);
      await conn.query('DELETE FROM renewals WHERE renewal_id = ?', [renewal.renewalId]);
    });
    return res.json({ success: true, message: 'Renewal deleted' });
  } catch (error) {
    console.error('Renewal delete failed:', error.message);
    return res.status(500).json({ error: 'Unable to delete renewal right now.' });
  }
});

app.post('/api/renewals/:id/followup', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required to save renewal follow-up.' });
  const renewal = await findRenewalRow(req.params.id);
  if (!renewal) return res.status(404).json({ error: 'Renewal not found' });
  if (!requireRenewalRecordAccess(req, res, renewal)) return;
  const note = String(req.body.note || req.body.lastFollowupNote || '').trim();
  const followupDate = renewalSqlDate(req.body.followupDate || req.body.followup_date);
  if (!followupDate && !note) return res.status(400).json({ error: 'Follow-up date or note is required.' });
  try {
    await withMysqlConnection(async (conn) => {
      await ensureRenewalTables(conn);
      await conn.query('UPDATE renewals SET status = ?, renewal_status = ?, followup_date = ?, last_followup_note = ? WHERE renewal_id = ?', ['Follow-up', 'FOLLOW_UP', followupDate, note, renewal.renewalId]);
      await conn.query(
        'INSERT INTO renewal_followups (external_id, renewal_id, followup_date, note, status, created_by, payload) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [`RFU-${Date.now()}`, renewal.renewalId, followupDate, note, 'Follow-up', readUserMeta(req), JSON.stringify(req.body || {})]
      );
    });
    return res.json({ success: true, message: 'Follow-up saved', renewal: await findRenewalRow(renewal.renewalId) });
  } catch (error) {
    console.error('Renewal follow-up failed:', error.message);
    return res.status(500).json({ error: 'Unable to save follow-up right now.' });
  }
});

app.post('/api/renewals/:id/generate-letter', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required to generate renewal letters.' });
  let renewal = await findRenewalRow(req.params.id);
  if (!renewal) return res.status(404).json({ error: 'Renewal not found' });
  if (!requireRenewalRecordAccess(req, res, renewal)) return;
  try {
    const letterDate = renewalLetterIssueDate(req.body?.letterMonth, req.body?.letterYear);
    // Match the dashboard's invoice-backed dates; do not rewrite historical records.
    const invoices = await loadInvoicesForContext();
    renewal = enrichRenewalsWithConvertedContractPeriods(enrichRenewalsWithCurrentContractWindows([renewal], invoices), invoices)[0];
    const letterDates = renewalLetterDates(renewal);
    const settings = await loadCurrentSettingsForNumbering();
    let renewalDisplayId = String(renewal.renewalDisplayId || '').trim();
    if (!renewalDisplayId) {
      const assigned = await withMysqlConnection(async (conn) => {
        await ensureRenewalTables(conn);
        return assignRenewalDisplayIdIfMissing(conn, renewal, settings);
      });
      renewalDisplayId = assigned.displayId || renewalDisplayId;
      if (assigned.nextNumber) await updateSettingsNextRenewalNumber(assigned.nextNumber, settings);
    }
    const salespersonEmployee = await findEmployeeForRenewalSalesPerson(renewal);
    const lettersDir = path.join(uploadsDir, 'renewal-letters');
    fs.mkdirSync(lettersDir, { recursive: true });
    const fileSlug = String(renewalDisplayId || renewal.customerName || renewal.renewalId || 'Renewal')
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, ' ')
      .trim();
    const fileStamp = `${Date.now()}`;
    const fileName = `REN-${fileSlug}-${fileStamp}.pdf`;
    const relativePath = `renewal-letters/${fileName}`;
    const fullPath = path.join(lettersDir, fileName);
    const doc = new PDFDocument({ size: 'A4', margins: { top: 45, bottom: 45, left: 55, right: 55 } });
    const stream = fs.createWriteStream(fullPath);
    doc.pipe(stream);
    const fontPathCandidates = (fileNames) => [
      ...fileNames.map((fileName) => path.join(__dirname, 'assets', 'fonts', fileName)),
      ...fileNames.map((fileName) => path.join(__dirname, 'fonts', fileName)),
      ...fileNames.map((fileName) => path.join(process.cwd(), 'assets', 'fonts', fileName)),
      ...fileNames.map((fileName) => path.join(process.cwd(), 'fonts', fileName)),
      ...fileNames.map((fileName) => path.join('/usr/share/fonts/truetype/msttcorefonts', fileName)),
      ...fileNames.map((fileName) => path.join('/usr/share/fonts/truetype/microsoft', fileName)),
      ...fileNames.map((fileName) => path.join('/Library/Fonts', fileName)),
      ...fileNames.map((fileName) => path.join('/System/Library/Fonts/Supplemental', fileName))
    ];
    const findExistingFont = (fileNames) => fontPathCandidates(fileNames).find((candidate) => {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    });
    const calibriRegularPath = String(process.env.CALIBRI_FONT_PATH || '').trim() || findExistingFont(['calibri.ttf', 'Calibri.ttf', 'calibri-regular.ttf', 'Calibri-Regular.ttf']);
    const calibriBoldPath = String(process.env.CALIBRI_BOLD_FONT_PATH || '').trim() || findExistingFont(['calibrib.ttf', 'Calibri-Bold.ttf', 'calibri-bold.ttf', 'Calibri Bold.ttf']);
    const pdfFont = { regular: 'Helvetica', bold: 'Helvetica-Bold' };
    try {
      if (calibriRegularPath && fs.existsSync(calibriRegularPath)) {
        doc.registerFont('Calibri', calibriRegularPath);
        pdfFont.regular = 'Calibri';
      }
      if (calibriBoldPath && fs.existsSync(calibriBoldPath)) {
        doc.registerFont('Calibri-Bold', calibriBoldPath);
        pdfFont.bold = 'Calibri-Bold';
      } else if (pdfFont.regular === 'Calibri') {
        pdfFont.bold = 'Calibri';
      }
    } catch (error) {
      console.error('Renewal letter Calibri font registration failed:', error.message);
      pdfFont.regular = 'Helvetica';
      pdfFont.bold = 'Helvetica-Bold';
    }

    const companyName = String(settings?.gstCompanyName || 'Skuas Pest Control Private Limited').trim();
    const companyAddress = String(settings?.gstBillingAddress || '22 Ground Floor,Sarai Jullena,Okhla Road').trim();
    const companyCityLine = [
      String(settings?.gstCity || 'New Delhi').trim(),
      String(settings?.gstState || 'Delhi').trim()
    ].filter(Boolean).join(',');
    const companyPin = String(settings?.gstPincode || '110025').trim();
    const companyEmail = String(settings?.gstEmail || 'skuaspestcontrol@gmail.com').trim();
    const companyPhone = String(settings?.gstPhone || '9316666656').trim();
    const companyAlternatePhone = String(settings?.gstAlternatePhone || '9316315315').trim();
    const companyWebsite = String(settings?.companyWebsite || 'www.skuaspestcontrol.com').trim();
    const companyGst = String(settings?.companyGstNumber || '07ABMCS7628G1ZW').trim();
    const primaryColor = String(settings?.brandingAccentColor || '#9F174D').trim() || '#9F174D';
    const pageLeft = doc.page.margins.left;
    const pageRight = doc.page.width - doc.page.margins.right;
    const contentWidth = pageRight - pageLeft;
    const logoAsset = resolveGstCompanyLogoPath(settings);
    const logoPath = logoAsset.path;
    const logoWidth = logoPath ? 400 : 0;
    const logoHeight = logoPath ? 160 : 0;
    const headerTopY = 45;
    const companyDetailLines = [
      companyAddress,
      `${companyCityLine}${companyPin ? ` - ${companyPin}` : ''}, India`,
      `Email: ${companyEmail || '-'}`,
      `Mobile: ${formatCompanyPhoneLine(companyPhone, companyAlternatePhone) || '-'}`,
      `Web: ${companyWebsite || '-'}`,
      `GST Details: ${companyGst || '-'}`
    ].filter(Boolean);
    doc.font(pdfFont.bold).fontSize(10.2);
    const companyNameWidth = doc.widthOfString(companyName);
    const headerX = Math.max(pageLeft, pageRight - companyNameWidth);
    const headerWidth = pageRight - headerX;
    const detailLineHeight = 8.1 + 1;
    const headerBoxHeight = 10.2 + 1 + (companyDetailLines.length * detailLineHeight);
    const logoY = headerTopY + ((headerBoxHeight - logoHeight) / 2);
    if (logoPath) {
      try {
        doc.image(logoPath, pageLeft, logoY, { fit: [logoWidth, logoHeight] });
      } catch (error) {
        console.error('Renewal letter logo failed:', error.message);
      }
    }
    doc.font(pdfFont.bold).fontSize(10.2).fillColor('#111827').text(companyName, headerX, headerTopY, { width: contentWidth, align: 'left', lineBreak: false });
    doc.font(pdfFont.regular).fontSize(8.1).fillColor('#475569');
    companyDetailLines.forEach((line) => {
      doc.text(line, headerX, doc.y + 1, { width: headerWidth, align: 'left', lineGap: 0 });
    });

    const dividerY = Math.max(doc.y + 8, 118);
    doc.y = dividerY + 26;
    doc.font(pdfFont.bold).fontSize(16).fillColor(primaryColor).text('Renewal Letter', pageLeft, doc.y, { width: contentWidth, align: 'center' });
    doc.y += 6;
    const metaY = doc.y;
    doc.font(pdfFont.regular).fontSize(9).fillColor('#111827').text(`Date: ${formatDate(parseDateOnly(letterDate))}`, pageLeft, metaY, { width: contentWidth / 2, align: 'left' });
    doc.text(`Renewal ID: ${renewalDisplayId || renewal.renewalId || '-'}`, pageLeft + contentWidth / 2, metaY, { width: contentWidth / 2, align: 'right' });
    doc.y = metaY + 18;
    const formatRenewalLetterDate = (value) => {
      const date = parseDateOnly(value);
      if (!date) return formatDate(value);
      const day = String(date.getDate()).padStart(2, '0');
      const month = date.toLocaleString('en-GB', { month: 'short' });
      return `${day}/${month}/${date.getFullYear()}`;
    };
    const contractEndText = formatRenewalLetterDate(letterDates.previousEnd);
    const contractStartText = formatRenewalLetterDate(letterDates.start);
    const contractRangeEndText = formatRenewalLetterDate(letterDates.end);
    const durationText = letterDates.duration;
    const sourceInvoiceItems = Array.isArray(renewal.sourceInvoiceItems) ? renewal.sourceInvoiceItems.filter((item) => item && typeof item === 'object') : [];
    const sourceServiceNames = sourceInvoiceItems
      .map((item) => String(item.itemName || item.name || item.serviceName || '').trim())
      .filter(Boolean);
    const serviceName = Array.from(new Set(sourceServiceNames)).join(', ') || String(renewal.serviceType || 'Pest Management Services').trim();
    const salesFullName = salespersonEmployee
      ? [salespersonEmployee.firstName, salespersonEmployee.lastName].filter(Boolean).join(' ').trim()
      : '';
    const salesPersonName = salesFullName || String(renewal.assignedSalesPersonName || '').trim();
    const salesDesignation = String(
      salespersonEmployee?.designation ||
      salespersonEmployee?.roleName ||
      salespersonEmployee?.role ||
      'Area Sales Manager'
    ).trim() || 'Area Sales Manager';
    const salesMobile = String(salespersonEmployee?.mobile || companyPhone || '').trim();
    const resolveRenewalAddress = async (row = {}) => {
      const directAddress = String(
        row.address ||
        row.billingAddressText ||
        row.shippingAddressText ||
        row.shippingAddress ||
        row.billingAddress ||
        row.shippingStreet1 ||
        row.shippingStreet2 ||
        row.billingStreet1 ||
        row.billingStreet2 ||
        row.premiseAddress ||
        row.premise_address ||
        ''
      ).trim();
      if (directAddress) {
        return {
          address: sanitizePdfAddress(directAddress, [row.customerName, row.contactPersonName, row.attentionName]),
          source: 'renewal.row'
        };
      }

      const sourceInvoice = row.sourceInvoice || row.payload?.sourceInvoice || {};
      const invoiceAddress = String(
        sourceInvoice.shippingAddressText ||
        sourceInvoice.shippingAddress ||
        sourceInvoice.shippingStreet1 ||
        sourceInvoice.shippingStreet2 ||
        sourceInvoice.billingAddressText ||
        sourceInvoice.billingAddress ||
        sourceInvoice.billingStreet1 ||
        sourceInvoice.billingStreet2 ||
        sourceInvoice.premiseAddress ||
        sourceInvoice.premise_address ||
        ''
      ).trim();
      if (invoiceAddress) {
        return {
          address: sanitizePdfAddress(invoiceAddress, [row.customerName, sourceInvoice.customerName, sourceInvoice.contactPersonName, sourceInvoice.attentionName]),
          source: 'source.invoice'
        };
      }

      const customers = await loadCustomersForContext();
      const customer = (Array.isArray(customers) ? customers : []).find((entry) => {
        const idMatch = row.customerId && String(entry?._id || entry?.id || entry?.customerId || '').trim() === String(row.customerId).trim();
        const nameMatch = String(entry?.displayName || entry?.name || entry?.customerName || '').trim().toLowerCase() === String(row.customerName || '').trim().toLowerCase();
        return idMatch || nameMatch;
      }) || null;

      const customerAddress = sanitizePdfAddress(
        String(
        customer?.shippingAddress ||
        customer?.shippingAddressText ||
        customer?.shippingStreet1 ||
        [customer?.shippingStreet1, customer?.shippingStreet2, customer?.shippingArea, customer?.shippingCity, customer?.shippingState, customer?.shippingPincode].filter(Boolean).join(', ') ||
        customer?.billingAddress ||
        customer?.billingAddressText ||
        customer?.address ||
        [customer?.billingStreet1, customer?.billingStreet2, customer?.billingArea, customer?.billingCity, customer?.billingState, customer?.billingPincode].filter(Boolean).join(', ') ||
        ''
        ),
        [row.customerName, customer?.displayName, customer?.name, customer?.contactPersonName, customer?.attentionName]
      );
      if (customerAddress) {
        return { address: customerAddress, source: 'customer.shipping' };
      }

      return { address: '', source: 'missing' };
    };
    const { address: customerAddress, source: customerAddressSource } = await resolveRenewalAddress(renewal);
    const renewalAddressText = String(customerAddress || '(Mention Customer Shipping Address)')
      .replace(/\s+/g, ' ')
      .trim();
    console.info('[renewal-letter] address source', {
      renewalId: renewalDisplayId || renewal.renewalId || renewal.renewal_id || renewal._id || '',
      customerName: renewal.customerName || '',
      source: customerAddressSource,
      hasAddress: Boolean(customerAddress),
      preview: customerAddress ? customerAddress.slice(0, 120) : ''
    });

    const drawParagraph = (text) => {
      doc.font(pdfFont.regular).fontSize(9.6).fillColor('#111827').text(text, pageLeft, doc.y, {
        width: contentWidth,
        align: 'left',
        wordSpacing: 0,
        characterSpacing: 0,
        lineGap: 1
      });
      doc.y += 5;
    };
    const drawInlineParagraph = (segments) => {
      segments.forEach((segment, index) => {
        const textOptions = {
          width: contentWidth,
          align: 'left',
          wordSpacing: 0,
          characterSpacing: 0,
          lineGap: 1,
          continued: index < segments.length - 1
        };
        doc.font(segment.bold ? pdfFont.bold : pdfFont.regular).fontSize(segment.fontSize || 9.6).fillColor('#111827');
        // Let PDFKit retain the continued-text cursor, spaces and page position.
        if (index === 0) doc.text(String(segment.text || ''), pageLeft, doc.y, textOptions);
        else doc.text(String(segment.text || ''), textOptions);
      });
      doc.y += 5;
    };
    const renewalAddressFontSize = renewalAddressText.length > 95
      ? 8.4
      : renewalAddressText.length > 72
        ? 8.7
        : 9.0;
    const renewalAddressLine = renewalAddressText.endsWith('.') ? renewalAddressText : `${renewalAddressText}.`;
    const renewalGreetingName = String(renewal.customerName || '').trim() || 'Customer';
    doc.font(pdfFont.bold).fontSize(9.6).fillColor('#111827').text('Dear Sir/Mam,', pageLeft, doc.y, { width: contentWidth });
    doc.y += 2;
    doc.font(pdfFont.regular).fontSize(9.6).fillColor('#111827').text(`(${renewalGreetingName})`, pageLeft, doc.y, { width: contentWidth });
    doc.y += 8;
    drawInlineParagraph([
      { text: 'It is our privilege to have been of service to you at ', bold: false },
      { text: renewalAddressLine, bold: true, fontSize: renewalAddressFontSize },
      { text: ' We value our association and trust you have found our services exemplary and to your complete satisfaction.', bold: false }
    ]);
    drawParagraph(`Your current contract for ${serviceName} concludes on ${contractEndText}. In order to enjoy uninterrupted service for a pest-free environment, we recommend you to renew the contract at the earliest. Our renewal charges mentioned below at terms and conditions for a ${durationText} contract (${contractStartText} to ${contractRangeEndText}).`);
    const sourceInvoiceForLetter = renewal.sourceInvoice || renewal.payload?.sourceInvoice || {};
    const sourceInvoiceType = String(sourceInvoiceForLetter.invoiceType || sourceInvoiceForLetter.invoice_type || '').trim().toUpperCase().replace(/[-_]+/g, ' ');
    const sourceInvoiceTax = toNumber(sourceInvoiceForLetter.totalTax ?? sourceInvoiceForLetter.total_tax ?? sourceInvoiceForLetter.taxAmount ?? sourceInvoiceForLetter.tax_amount, Number.NaN);
    const isNonGstRenewalLetter = sourceInvoiceType.includes('NON GST') || (!sourceInvoiceType && Number.isFinite(sourceInvoiceTax) && sourceInvoiceTax <= 0);
    const renewalAmountWithGst = Math.max(0, toNumber(renewal.proposedAmount, 0));
    const buildServiceLine = (item, index) => {
      const quantity = Math.max(0, toNumber(item?.quantity, 0));
      const rate = Math.max(0, toNumber(item?.rate, 0));
      const taxRate = Math.max(0, toNumber(item?.taxRate, 18));
      const baseAmount = Math.max(0, toNumber(item?.amount, 0) || (quantity > 0 ? quantity * rate : rate));
      const withGstAmount = baseAmount + ((baseAmount * taxRate) / 100);
      return {
        serial: index + 1,
        name: String(item?.itemName || item?.name || item?.serviceName || `Service ${index + 1}`).trim(),
        amountWithoutGst: baseAmount,
        amountWithGst: withGstAmount
      };
    };
    const serviceLinesFromInvoice = sourceInvoiceItems
      .map(buildServiceLine)
      .filter((line) => line.name && (line.amountWithoutGst > 0 || line.amountWithGst > 0));
    const fallbackAmountWithoutGst = renewalAmountWithGst > 0
      ? (isNonGstRenewalLetter ? renewalAmountWithGst : renewalAmountWithGst / 1.18)
      : 0;
    const serviceLines = renewalAmountWithGst > 0
      ? [{
          serial: 1,
          name: serviceName,
          amountWithoutGst: fallbackAmountWithoutGst,
          amountWithGst: isNonGstRenewalLetter ? fallbackAmountWithoutGst : renewalAmountWithGst
        }]
      : (serviceLinesFromInvoice.length > 0
        ? serviceLinesFromInvoice
        : [{ serial: 1, name: serviceName, amountWithoutGst: fallbackAmountWithoutGst, amountWithGst: renewalAmountWithGst }]);
    const amountWithGst = renewalAmountWithGst > 0
      ? renewalAmountWithGst
      : (serviceLines.reduce((sum, line) => sum + toNumber(line.amountWithGst, 0), 0) || renewalAmountWithGst);
    const amountWithoutGst = serviceLines.reduce((sum, line) => sum + toNumber(line.amountWithoutGst, 0), 0);
    const renewalTotalAmount = isNonGstRenewalLetter ? amountWithoutGst : amountWithGst;
    const formatTableAmount = (value) => `${Math.round(toNumber(value, 0)).toLocaleString('en-IN')}/-`;
    const formatTableAmountWords = (value) => {
      const words = amountToWords(Math.round(toNumber(value, 0)));
      const match = words.match(/^(.*) Rupees Only$/i);
      return match ? `Rupees ${match[1]} Only/-` : `${words}/-`;
    };
    const tableX = pageLeft;
    const colWidths = [30, 190, 136, pageRight - tableX - 30 - 190 - 136];
    const headerHeight = 22;
    const ensureLetterSpace = (height) => {
      if (doc.y + height > doc.page.height - doc.page.margins.bottom) doc.addPage();
    };
    const drawTableCell = (x, y, w, h, text, options = {}) => {
      doc.rect(x, y, w, h).lineWidth(0.8).strokeColor('#111827').stroke();
      doc
        .font(options.bold ? pdfFont.bold : pdfFont.regular)
        .fontSize(options.fontSize || 8.8)
        .fillColor(options.color || '#111827')
        .text(text, x + 4, y + 7, {
          width: w - 8,
          align: options.align || 'center',
          lineGap: 0,
          ellipsis: false
        });
    };
    const drawWrappedTableCell = (x, y, w, h, text, options = {}) => {
      const fontSize = options.fontSize || 8.4;
      const align = options.align || 'left';
      const lineGap = options.lineGap ?? 1;
      const paddingY = options.paddingY ?? 4;
      const textWidth = Math.max(0, w - 10);
      doc.rect(x, y, w, h).lineWidth(0.8).strokeColor('#111827').stroke();
      doc
        .font(options.bold ? pdfFont.bold : pdfFont.regular)
        .fontSize(fontSize)
        .fillColor(options.color || '#111827');
      const textHeight = doc.heightOfString(String(text), {
        width: textWidth,
        align,
        lineGap
      });
      const textY = y + Math.max(paddingY, (h - textHeight) / 2);
      doc.text(String(text), x + 5, textY, {
        width: textWidth,
        align,
        lineGap,
        ellipsis: false
      });
    };
    const tableHeadings = isNonGstRenewalLetter
      ? ['Sn', 'Service Name', 'Amount without GST', 'Amount without GST']
      : ['Sn', 'Service Name', 'Amount without GST', 'Amount with GST'];
    const drawTableHeader = () => {
      const headerY = doc.y;
      let cursorX = tableX;
      tableHeadings.forEach((heading, index) => {
        doc.rect(cursorX, headerY, colWidths[index], headerHeight).lineWidth(0.8).strokeColor('#111827').fillOpacity(1).fillAndStroke('#808080', '#111827');
        doc.font(pdfFont.bold).fontSize(8.8).fillColor('#ffffff').text(heading, cursorX + 4, headerY + 7, { width: colWidths[index] - 8, align: 'center' });
        cursorX += colWidths[index];
      });
      doc.y = headerY + headerHeight;
    };
    const nextTablePage = () => {
      doc.addPage();
      drawTableHeader();
    };
    const measureCell = (text, index) => doc.font(pdfFont.regular).fontSize(8.8)
      .heightOfString(text, { width: colWidths[index] - 8, lineGap: 0 });
    // Split exceptionally tall cells at a word boundary, retaining every word.
    const fitCell = (text, index, availableHeight) => {
      if (!text || measureCell(text, index) <= availableHeight) return [text, ''];
      const characters = Array.from(text);
      let low = 0, high = characters.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (measureCell(characters.slice(0, middle).join(''), index) <= availableHeight) low = middle;
        else high = middle - 1;
      }
      const prefix = characters.slice(0, Math.max(1, low)).join('');
      const boundary = prefix.search(/\s+\S*$/);
      const split = boundary > 0 ? Array.from(prefix.slice(0, boundary)).length : Math.max(1, low);
      return [characters.slice(0, split).join('').trimEnd(), characters.slice(split).join('').trimStart()];
    };
    const tableGap = 6;
    ensureLetterSpace(tableGap + headerHeight + 24);
    doc.y += tableGap;
    drawTableHeader();
    serviceLines.forEach((line) => {
      let remaining = (isNonGstRenewalLetter
        ? [line.serial, line.name, formatTableAmount(line.amountWithoutGst), formatTableAmount(line.amountWithoutGst)]
        : [line.serial, line.name, formatTableAmount(line.amountWithoutGst), formatTableAmount(line.amountWithGst)])
        .map(String);
      const fullHeight = Math.max(24, ...remaining.map((text, index) => measureCell(text, index) + 14));
      const pageRowHeight = doc.page.height - doc.page.margins.top - doc.page.margins.bottom - headerHeight;
      if (fullHeight <= pageRowHeight && doc.y + fullHeight > doc.page.height - doc.page.margins.bottom) nextTablePage();
      while (remaining.some(Boolean)) {
        let availableHeight = doc.page.height - doc.page.margins.bottom - doc.y;
        if (availableHeight < 26) {
          nextTablePage();
          availableHeight = doc.page.height - doc.page.margins.bottom - doc.y;
        }
        const pieces = remaining.map((text, index) => fitCell(text, index, availableHeight - 14));
        const rowHeight = Math.max(24, ...pieces.map(([text], index) => measureCell(text, index) + 14));
        const rowY = doc.y;
        let cursorX = tableX;
        pieces.forEach(([text], index) => {
          drawTableCell(cursorX, rowY, colWidths[index], rowHeight, text, {
            bold: false,
            fontSize: 8.8,
            align: index === 1 ? 'left' : 'center'
          });
          cursorX += colWidths[index];
        });
        doc.y = rowY + rowHeight;
        remaining = pieces.map(([, rest]) => rest);
        if (remaining.some(Boolean)) nextTablePage();
      }
    });
    const leftTotalWidth = colWidths[0] + colWidths[1];
    const rightTotalWidth = colWidths[2] + colWidths[3];
    const leftTotalText = `${isNonGstRenewalLetter ? 'Total Price without GST' : 'Total Price with GST'} (In Words) = ${formatTableAmount(renewalTotalAmount)}`;
    const rightTotalText = formatTableAmountWords(renewalTotalAmount);
    const totalTextFontSize = 8.4;
    doc.font(pdfFont.bold).fontSize(totalTextFontSize);
    const leftTotalTextHeight = doc.heightOfString(leftTotalText, { width: Math.max(0, leftTotalWidth - 10), align: 'left', lineGap: 1 });
    const rightTotalTextHeight = doc.heightOfString(rightTotalText, { width: Math.max(0, rightTotalWidth - 10), align: 'center', lineGap: 1 });
    const mergedTotalRowHeight = Math.max(28, Math.ceil(Math.max(leftTotalTextHeight, rightTotalTextHeight) + 10));
    if (doc.y + mergedTotalRowHeight > doc.page.height - doc.page.margins.bottom) nextTablePage();
    const totalY = doc.y;
    drawWrappedTableCell(tableX, totalY, leftTotalWidth, mergedTotalRowHeight, leftTotalText, { bold: true, fontSize: totalTextFontSize, align: 'left', lineGap: 1.2, paddingY: 4 });
    drawWrappedTableCell(tableX + leftTotalWidth, totalY, rightTotalWidth, mergedTotalRowHeight, rightTotalText, { bold: true, fontSize: totalTextFontSize, align: 'center', lineGap: 1.2, paddingY: 4 });
    doc.y = totalY + mergedTotalRowHeight + 12;
    const terms = [
      '100% Advance along with your confirmation order.',
      'All payments should be payable to Skuas Pest Control Private Limited.',
      'The validity of the Renewal Letter is 30 days. Please note that these charges are valid only for said premises.',
      'Complaints will be handled without any additional charges.',
      'Skuas Pest Control Private Limited is in no way responsible for any direct/indirect losses and/or damages by pests and of the consequences.'
    ];
    ensureLetterSpace(36);
    doc.font(pdfFont.bold).fontSize(9.8).fillColor('#111827').text('Payment Terms and Other Conditions:', pageLeft, doc.y, { width: contentWidth, align: 'left' });
    doc.y += 4;
    terms.forEach((term) => {
      doc.font(pdfFont.regular).fontSize(9.4).fillColor('#111827').text(term, pageLeft, doc.y, { width: contentWidth, align: 'left', lineGap: 1 });
      doc.y += 3;
    });
    const closingParagraphs = [
      'We look forward to working with you and hope this is the beginning of a long and prosperous relationship.',
      'For any clarification, please feel free to contact me.'
    ];
    const signatureLines = ['Thanking you,', '', 'Yours Truly,', 'For Skuas Pest Control Pvt Ltd', salesPersonName || String(renewal.assignedSalesPersonName || '').trim() || '-', salesDesignation, salesMobile ? `Mob: ${salesMobile}` : ''];
    const closingOptions = { width: contentWidth, align: 'left', wordSpacing: 0, characterSpacing: 0, lineGap: 1 };
    const signatureOptions = { width: contentWidth, align: 'left', lineGap: 0 };
    const signatureBold = (line) => line === 'Yours Truly,' || line === 'For Skuas Pest Control Pvt Ltd';
    doc.font(pdfFont.regular).fontSize(9.6);
    const closingHeight = closingParagraphs.reduce((height, text, index) =>
      height + doc.heightOfString(text, closingOptions) + (index === 0 ? 5 : 36), 12);
    const signatureHeight = signatureLines.reduce((height, line) => {
      doc.font(signatureBold(line) ? pdfFont.bold : pdfFont.regular).fontSize(9.6);
      return height + (line ? doc.heightOfString(line, signatureOptions) + 2 : 4);
    }, 0);
    // Keep the closing copy and sign-off together using their actual wrapped heights.
    ensureLetterSpace(closingHeight + signatureHeight);
    doc.y += 12;
    closingParagraphs.forEach((text, index) => {
      doc.font(pdfFont.regular).fontSize(9.6).fillColor('#111827').text(text, pageLeft, doc.y, closingOptions);
      doc.y += index === 0 ? 5 : 36;
    });
    signatureLines.forEach((line) => {
      doc.font(signatureBold(line) ? pdfFont.bold : pdfFont.regular)
        .fontSize(9.6)
        .fillColor('#111827')
        .text(line, pageLeft, doc.y, signatureOptions);
      doc.y += line ? 2 : 4;
    });
    doc.end();
    await new Promise((resolve, reject) => {
      stream.on('finish', resolve);
      stream.on('error', reject);
    });
    syncUploadToMirror(relativePath);
    const pdfUrl = `/uploads/${relativePath}`;
    await withMysqlConnection(async (conn) => {
      await ensureRenewalTables(conn);
      await conn.query('UPDATE renewals SET renewal_letter_url = ?, renewal_display_id = COALESCE(NULLIF(renewal_display_id, \'\'), ?) WHERE renewal_id = ?', [pdfUrl, renewalDisplayId || null, renewal.renewalId]);
      await conn.query(
        'INSERT INTO renewal_letters (external_id, renewal_id, pdf_url, customer_name, generated_by, payload) VALUES (?, ?, ?, ?, ?, ?)',
        [`RLT-${Date.now()}`, renewal.renewalId, pdfUrl, renewal.customerName, readUserMeta(req), JSON.stringify({ renewal, letterDate, request: req.body || {} })]
      );
    });
    return res.json({ success: true, message: 'Renewal letter generated', pdfUrl, letterDate, renewal: await findRenewalRow(renewal.renewalId) });
  } catch (error) {
    console.error('Renewal letter failed:', error.message);
    return res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Unable to generate renewal letter right now.' });
  }
});

app.post('/api/renewals/:id/mark-done', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required to mark renewal done.' });
  const renewal = await findRenewalRow(req.params.id);
  if (!renewal) return res.status(404).json({ error: 'Renewal not found' });
  if (!requireRenewalRecordAccess(req, res, renewal)) return;
  const finalAmount = toNumber(req.body.finalAmount || req.body.finalRenewalAmount, renewal.proposedAmount);
  if (finalAmount < 0) return res.status(400).json({ error: 'Final amount must be numeric.' });
  try {
    await withMysqlConnection(async (conn) => {
      await ensureRenewalTables(conn);
      await conn.query(
        `UPDATE renewals
         SET status = 'Done', renewal_status = 'RENEWED', renewal_outcome = 'WON', final_renewal_amount = ?, renewed_by_sales_person_id = ?, renewed_by_sales_person_name = ?, renewed_at = ?, last_followup_note = ?
         WHERE renewal_id = ?`,
        [
          finalAmount,
          String(req.body.renewedBySalesPersonId || renewal.assignedSalesPersonId || '').trim(),
          String(req.body.renewedBySalesPersonName || renewal.assignedSalesPersonName || '').trim(),
          renewalSqlDateTime(req.body.renewedAt || new Date()),
          String(req.body.notes || renewal.lastFollowupNote || '').trim(),
          renewal.renewalId
        ]
      );
    });
    return res.json({ success: true, message: 'Renewal marked done', renewal: await findRenewalRow(renewal.renewalId) });
  } catch (error) {
    console.error('Renewal mark done failed:', error.message);
    return res.status(500).json({ error: 'Unable to mark renewal done right now.' });
  }
});

const existingRenewalLinkService = () => createExistingLinkService({
  getConnection, toRenewal: renewalPublicRow, toInvoice: hydrateInvoiceMysqlRow,
  deriveWindow: deriveInvoiceContractWindow, classifySource: classifyRenewalSource,
  itemTotals: renewalInvoiceTotalsFromItems, deriveTiming: deriveRenewalTiming,
  priceDelta: renewalPriceDelta, audit: insertRenewalAuditLog
});
const existingLinkAuthorize = (req) => (renewal) => {
  if (isRenewalManager(req.portalUser) || (isRenewalSalesRole(req.portalUser) && isRenewalAssignedToUser(renewal, req.portalUser))) return;
  const error = new Error('Not authorized for this renewal'); error.statusCode = 403; throw error;
};
app.get('/api/renewals/:id/existing-contracts', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required to link existing records.' });
  try {
    const candidates = await existingRenewalLinkService().list({ renewalId: req.params.id, authorize: existingLinkAuthorize(req), canReview: isRenewalManager(req.portalUser) });
    return res.json({ candidates });
  } catch (error) { return res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Unable to load existing contracts. Please try again.' }); }
});
app.post('/api/renewals/:id/link-existing', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required to link existing records.' });
  try {
    const actor = String(req.portalUser?.name || req.portalUser?.id || 'Portal user');
    const result = await existingRenewalLinkService().link({
      renewalId: req.params.id, body: req.body, actor, authorize: existingLinkAuthorize(req),
      canCorrect: isRenewalManager(req.portalUser), req: { ...req, body: { ...req.body, updatedBy: actor } }
    });
    return res.json({ success: true, alreadyLinked: result.alreadyLinked,
      message: result.alreadyLinked ? 'This renewal is already linked.' : 'Renewal marked Won and linked. No contract or invoice was created.',
      renewal: result.renewal });
  } catch (error) {
    console.error('Existing renewal link failed:', error.message);
    return res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : 'Unable to link existing records. Please refresh and try again.' });
  }
});

app.post('/api/renewals/:id/decline', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required to decline renewal.' });
  const renewal = await findRenewalRow(req.params.id);
  if (!renewal) return res.status(404).json({ error: 'Renewal not found' });
  if (!requireRenewalRecordAccess(req, res, renewal)) return;
  if (renewal.convertedContractId || renewal.newContractId) return res.status(409).json({ error: 'Converted renewals cannot be marked lost without a controlled correction.' });
  const reason = String(req.body.reason || req.body.declineReason || req.body.lostReason || '').trim();
  const notes = String(req.body.notes || req.body.note || req.body.lostNotes || '').trim();
  const decisionDate = renewalSqlDate(req.body.outcomeDecisionDate || req.body.decisionDate || new Date());
  const previousAmount = toNumber(renewal.previousContractAmount || renewal.previousAmount || renewal.contractAmount || renewal.proposedAmount, 0);
  if (!reason) return res.status(400).json({ error: 'Decline reason is required.' });
  try {
    await withMysqlConnection(async (conn) => {
      await ensureRenewalTables(conn);
      await conn.query(
        `UPDATE renewals
         SET status = ?,
             renewal_status = ?,
             renewal_outcome = ?,
             renewal_timing = NULL,
             outcome_decision_date = ?,
             outcome_recorded_at = ?,
             previous_contract_id = ?,
             previous_contract_amount = ?,
             lost_reason = ?,
             lost_notes = ?,
             decline_reason = ?,
             last_followup_note = ?,
             outcome_updated_by = ?
         WHERE renewal_id = ?`,
        [
          'Declined',
          'DECLINED',
          'LOST',
          decisionDate,
          renewalSqlDateTime(new Date()),
          renewal.previousContractId || renewal.contractId || '',
          previousAmount,
          reason,
          notes,
          reason,
          notes || reason,
          readUserMeta(req),
          renewal.renewalId
        ]
      );
      await insertRenewalAuditLog(conn, {
        renewalId: renewal.renewalId,
        action: 'decline_renewal',
        previousValue: { status: renewal.status, renewalStatus: renewal.renewalStatus, renewalOutcome: renewal.renewalOutcome },
        nextValue: { status: 'Declined', renewalStatus: 'DECLINED', renewalOutcome: 'LOST', reason, notes, outcomeDecisionDate: decisionDate },
        req
      });
    });
    return res.json({ success: true, message: 'Renewal declined', renewal: await findRenewalRow(renewal.renewalId) });
  } catch (error) {
    console.error('Renewal decline failed:', error.message);
    return res.status(500).json({ error: 'Unable to decline renewal right now.' });
  }
});

app.post('/api/renewals/:id/convert-contract', async (req, res) => {
  if (!canUseMysql()) return res.status(503).json({ error: 'MySQL is required to convert renewal to contract.' });
  const renewal = await findRenewalRow(req.params.id);
  if (!renewal) return res.status(404).json({ error: 'Renewal not found' });
  if (!requireRenewalRecordAccess(req, res, renewal)) return;
  if (renewal.convertedContractId) return res.status(409).json({ error: 'Renewal is already converted to a contract.' });
  if (renewal.status === 'Declined') return res.status(400).json({ error: 'Declined renewals cannot be converted without reopening.' });

  let newInvoice = null;
  let committed = false;
  const conn = await getConnection();
  try {
    await ensureCustomerPremisesInfrastructure(conn);
    await ensureInvoiceMysqlColumns(conn);
    await ensureRenewalTables(conn);
    await ensureAppSettingsTable(conn);

    const [sourceRows] = await conn.query('SELECT * FROM invoices WHERE external_id = ? LIMIT 1', [renewal.contractId || renewal.previousContractId || '']);
    const sourceInvoice = sourceRows?.[0] ? hydrateInvoiceMysqlRow(sourceRows[0]) : {};
    const invoiceType = String(req.body.invoiceType || sourceInvoice.invoiceType || 'GST').trim() || 'GST';
    const durationValue = Math.max(1, toNumber(req.body.contractDurationValue || req.body.durationValue, 12));
    const durationUnit = normalizeRenewalDurationUnit(req.body.contractDurationUnit || req.body.durationUnit || 'MONTH');
    const agreementDate = renewalSqlDate(req.body.agreementDate || req.body.outcomeDecisionDate || new Date());
    const nextStart = renewalSqlDate(req.body.contractStartDate || agreementDate || new Date());
    const durationEnd = calculateRenewalContractEndDate(nextStart, durationValue, durationUnit);
    const nextEnd = renewalSqlDate(req.body.contractEndDate || durationEnd);
    if (!nextStart || !nextEnd) return res.status(400).json({ error: 'New contract start and end dates are required.' });
    const requestedAmount = req.body.amount ?? req.body.agreedContractAmount ?? req.body.finalAmount ?? null;
    if (validRenewalAmount(requestedAmount) === null && requestedAmount != null && requestedAmount !== '') return res.status(400).json({ error: 'Amount must be numeric.' });

    await conn.beginTransaction();
    // Use the same customer-before-renewal lock order as existing-record linking.
    const [lockedCustomerInvoices] = sourceInvoice.customerId
      ? await conn.query('SELECT * FROM invoices WHERE customer_external_id = ? ORDER BY external_id FOR UPDATE', [sourceInvoice.customerId])
      : [[]];
    const [lockedRows] = await conn.query(
      'SELECT * FROM renewals WHERE renewal_id = ? OR renewal_display_id = ? OR external_id = ? OR id = ? LIMIT 1 FOR UPDATE',
      [req.params.id, req.params.id, req.params.id, /^\d+$/.test(String(req.params.id || '')) ? Number(req.params.id) : -1]
    );
    const lockedRow = Array.isArray(lockedRows) ? lockedRows[0] : null;
    if (!lockedRow) {
      await conn.rollback();
      return res.status(404).json({ error: 'Renewal not found' });
    }
    const lockedRenewal = renewalPublicRow(lockedRow);
    if (lockedRenewal.convertedContractId) {
      await conn.rollback();
      return res.status(409).json({ error: 'Renewal is already converted to a contract.' });
    }
    if (lockedRenewal.status === 'Declined') {
      await conn.rollback();
      return res.status(400).json({ error: 'Declined renewals cannot be converted without reopening.' });
    }
    const sourceCanConvert = lockedRenewal.serviceRelationshipType === 'ONE_TIME'
      || (lockedRenewal.serviceRelationshipType === 'CONTRACT' && lockedRenewal.renewalEligible);
    if (!sourceCanConvert) {
      await conn.rollback();
      return res.status(400).json({ error: 'Renewal must be a one-time treatment or eligible contract before conversion.' });
    }
    const previousContractAmount = toNumber(lockedRenewal.previousContractAmount || lockedRenewal.previousAmount || lockedRenewal.contractAmount || lockedRenewal.proposedAmount, 0);
    const priceOption = String(req.body.priceOption || '').trim().toLowerCase();
    const amount = priceOption === 'same' || requestedAmount == null || requestedAmount === ''
      ? previousContractAmount
      : toNumber(requestedAmount, previousContractAmount);
    if (validRenewalAmount(amount) === null) {
      await conn.rollback();
      return res.status(400).json({ error: 'Amount must be numeric.' });
    }
    const priceDelta = renewalPriceDelta(previousContractAmount, amount);
    const timing = deriveRenewalTiming({
      renewal_outcome: 'WON',
      outcome_decision_date: agreementDate,
      agreement_date: agreementDate,
      renewal_due_date: lockedRenewal.renewalDueDate,
      previous_contract_end: lockedRenewal.previousContractEnd
    });

    // Refuse to re-invoice an already existing matching service/contract period.
    if (sourceInvoice.customerId && lockedRenewal.previousContractEnd) {
      const candidates = buildExistingCandidates({ renewal: lockedRenewal, sourceInvoice,
        invoices: lockedCustomerInvoices.map(hydrateInvoiceMysqlRow), deriveWindow: deriveInvoiceContractWindow,
        classifySource: classifyRenewalSource, itemTotals: renewalInvoiceTotalsFromItems });
      if (candidates.some((candidate) => candidate.start === nextStart && candidate.end === nextEnd)) {
        await conn.rollback();
        return res.status(409).json({ error: 'A matching contract/invoice already exists for this service and period. Use Already renewed — Link existing records.' });
      }
    }
    const lockedSettings = await readLockedSettingsForNumbering(conn);
    const requestedInvoiceNumber = String(req.body.invoiceNumber || '').trim();
    const invoiceNumber = requestedInvoiceNumber || await createNextInvoiceNumberFromLockedMysql(conn, lockedSettings, invoiceType);
    const [duplicateRows] = await conn.query(
      'SELECT external_id FROM invoices WHERE LOWER(TRIM(invoice_number)) = LOWER(TRIM(?)) LIMIT 1',
      [invoiceNumber]
    );
    if (Array.isArray(duplicateRows) && duplicateRows.length > 0) {
      await conn.rollback();
      return res.status(409).json({ error: 'Invoice number already exists. Please retry conversion.' });
    }

    const invoiceFinancials = buildRenewalInvoiceFinancials({
      sourceInvoice,
      lockedRenewal,
      amount,
      invoiceType,
      durationValue,
      durationUnit,
      nextStart,
      nextEnd
    });
    if (invoiceFinancials.error) {
      await conn.rollback();
      return res.status(400).json({ error: invoiceFinancials.error });
    }

    newInvoice = {
      ...sourceInvoice,
      _id: `INV-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      customerId: sourceInvoice.customerId || lockedRenewal.customerId || '',
      customerName: lockedRenewal.customerName,
      customerType: String(req.body.customerType || (lockedRenewal.serviceRelationshipType === 'ONE_TIME' ? 'New' : 'Renewal')).trim() || 'Renewal',
      serviceRelationshipType: 'CONTRACT',
      renewalEligible: true,
      contractDurationValue: durationValue,
      contractDurationUnit: durationUnit,
      invoiceType,
      invoiceNumber,
      date: renewalSqlDate(req.body.date || new Date()),
      dueDate: renewalSqlDate(req.body.dueDate || new Date()),
      salesperson: req.body.salesPersonName || lockedRenewal.renewedBySalesPersonName || lockedRenewal.assignedSalesPersonName || sourceInvoice.salesperson || '',
      servicePeriodStart: nextStart,
      servicePeriodEnd: nextEnd,
      previousContractId: lockedRenewal.previousContractId || lockedRenewal.contractId || '',
      previousContractAmount,
      renewalOutcome: 'WON',
      renewalTiming: timing,
      agreementDate,
      newContractStartDate: nextStart,
      newContractEndDate: nextEnd,
      agreedContractAmount: amount,
      priceDifference: priceDelta.difference,
      priceChangePercent: priceDelta.percentage,
      items: invoiceFinancials.items,
      subtotal: invoiceFinancials.subtotal,
      totalTax: invoiceFinancials.totalTax,
      discount: invoiceFinancials.discount,
      roundOff: invoiceFinancials.roundOff,
      total: invoiceFinancials.total,
      amount: invoiceFinancials.total,
      balanceDue: invoiceFinancials.total,
      status: 'SENT',
      notes: String(req.body.notes || `Converted from renewal ${lockedRenewal.renewalId}`),
      createdAt: new Date().toISOString()
    };

    await syncInvoiceToMysqlOnConnection(conn, newInvoice, { ensureSchema: false });
    await persistLockedSettingsForNumbering(conn, lockedSettings, newInvoice.invoiceNumber, newInvoice.invoiceType);
    const isRenewableContract = lockedRenewal.serviceRelationshipType === 'CONTRACT' && lockedRenewal.renewalEligible;
    const [updateResult] = await conn.query(
      `UPDATE renewals
       SET converted_contract_id = ?,
           status = CASE WHEN ? THEN 'Done' ELSE status END,
           renewal_status = CASE WHEN ? THEN 'RENEWED' ELSE renewal_status END,
           renewal_outcome = CASE WHEN ? THEN 'WON' ELSE renewal_outcome END,
           renewal_timing = CASE WHEN ? THEN ? ELSE renewal_timing END,
           outcome_decision_date = CASE WHEN ? THEN ? ELSE outcome_decision_date END,
           outcome_recorded_at = CASE WHEN ? THEN ? ELSE outcome_recorded_at END,
           agreement_date = CASE WHEN ? THEN ? ELSE agreement_date END,
           new_contract_start_date = ?,
           new_contract_end_date = ?,
           previous_contract_id = ?,
           new_contract_id = ?,
           previous_contract_amount = ?,
           agreed_contract_amount = ?,
           price_difference = ?,
           price_change_percent = ?,
           outcome_updated_by = ?,
           renewed_at = CASE WHEN ? THEN ? ELSE renewed_at END,
           final_renewal_amount = CASE WHEN ? THEN ? ELSE final_renewal_amount END
       WHERE renewal_id = ? AND (converted_contract_id IS NULL OR converted_contract_id = '')`,
      [
        newInvoice._id,
        isRenewableContract,
        isRenewableContract,
        isRenewableContract,
        isRenewableContract,
        timing,
        isRenewableContract,
        agreementDate,
        isRenewableContract,
        renewalSqlDateTime(new Date()),
        isRenewableContract,
        agreementDate,
        nextStart,
        nextEnd,
        lockedRenewal.previousContractId || lockedRenewal.contractId || '',
        newInvoice._id,
        previousContractAmount,
        amount,
        priceDelta.difference,
        priceDelta.percentage,
        readUserMeta(req),
        isRenewableContract,
        renewalSqlDateTime(new Date()),
        isRenewableContract,
        amount,
        lockedRenewal.renewalId
      ]
    );
    if (Number(updateResult?.affectedRows || 0) !== 1) {
      await conn.rollback();
      return res.status(409).json({ error: 'Renewal is already converted to a contract.' });
    }
    await insertRenewalAuditLog(conn, {
      renewalId: lockedRenewal.renewalId,
      action: lockedRenewal.serviceRelationshipType === 'ONE_TIME' ? 'one_time_convert_to_contract' : 'renewal_convert_to_contract',
      previousValue: { status: lockedRenewal.status, renewalStatus: lockedRenewal.renewalStatus, renewalOutcome: lockedRenewal.renewalOutcome, convertedContractId: lockedRenewal.convertedContractId },
      nextValue: { convertedContractId: newInvoice._id, renewalOutcome: isRenewableContract ? 'WON' : lockedRenewal.renewalOutcome, renewalTiming: isRenewableContract ? timing : lockedRenewal.renewalTiming, agreementDate, contractStartDate: nextStart, contractEndDate: nextEnd, previousContractAmount, amount, priceDifference: priceDelta.difference, invoiceNumber: newInvoice.invoiceNumber },
      req
    });

    await conn.commit();
    committed = true;
    clearSettingsCache();
  } catch (error) {
    if (!committed) {
      try { await conn.rollback(); } catch (rollbackError) { console.error('Renewal convert rollback failed:', rollbackError.message); }
    }
    console.error('Renewal convert failed:', error.message);
    return res.status(500).json({ error: 'Unable to convert renewal to contract right now.' });
  } finally {
    conn.release();
  }

  try {
    const shadowInvoices = readJsonFile(invoicesFile, []);
    if (!shadowInvoices.some((entry) => String(entry?._id || '') === String(newInvoice._id || ''))) {
      shadowInvoices.push(newInvoice);
      fs.writeFileSync(invoicesFile, JSON.stringify(shadowInvoices, null, 2));
    }
  } catch (error) {
    console.error('Renewal converted invoice JSON shadow failed after commit:', error.message);
  }

  return res.json({ success: true, message: 'Converted to contract', renewal: await findRenewalRow(renewal.renewalId), contract: newInvoice });
});

app.get('/api/renewals/letters', async (req, res) => {
  if (!canUseMysql()) return res.json([]);
  try {
    const currentRenewals = await loadRenewalRows();
    const currentRenewalById = new Map(currentRenewals.map((renewal) => [String(renewal.renewalId || '').trim(), renewal]));
    const letters = await withMysqlConnection(async (conn) => {
      await ensureRenewalTables(conn);
      const [rows] = await conn.query(`
        SELECT
          rl.id,
          rl.external_id,
          rl.renewal_id,
          rl.pdf_url,
          rl.customer_name,
          rl.generated_at,
          rl.payload AS letter_payload,
          r.previous_contract_start AS contract_start_date,
          r.previous_contract_end AS contract_end_date,
          r.proposed_amount AS renewal_proposed_amount,
          r.previous_amount AS renewal_previous_amount,
          r.previous_contract_amount AS renewal_previous_contract_amount,
          r.agreed_contract_amount AS renewal_agreed_contract_amount,
          r.final_renewal_amount AS renewal_final_renewal_amount,
          COALESCE(r.previous_contract_end, r.renewal_due_date) AS conclude_date,
          r.customer_name AS renewal_customer_name,
          r.mobile AS renewal_mobile,
          r.area_name AS renewal_area_name,
          r.service_type AS renewal_service_type,
          r.status AS renewal_status,
          r.assigned_sales_person_id AS renewal_assigned_sales_person_id,
          r.assigned_sales_person_name AS renewal_assigned_sales_person_name
        FROM renewal_letters rl
        LEFT JOIN renewals r ON r.renewal_id = rl.renewal_id
        INNER JOIN (
          SELECT renewal_id, MAX(id) AS latest_id
          FROM renewal_letters
          GROUP BY renewal_id
        ) latest ON latest.latest_id = rl.id
        ORDER BY conclude_date ASC, rl.generated_at ASC, rl.id ASC
      `);
      const normalized = (Array.isArray(rows) ? rows : []).map((row) => {
        const { letter_payload: letterPayload, ...letterRow } = row;
        const renewalId = String(row.renewal_id || '').trim();
        const current = currentRenewalById.get(renewalId);
        const contractStart = current?.previousContractStart || row.contract_start_date || '';
        const contractEnd = current?.previousContractEnd || current?.renewalDueDate || row.contract_end_date || row.conclude_date || '';
        const proposedAmount = current?.proposedAmount ?? row.renewal_proposed_amount ?? row.renewal_previous_amount ?? row.renewal_previous_contract_amount;
        const previousAmount = current?.previousAmount ?? row.renewal_previous_amount ?? row.renewal_previous_contract_amount;
        const previousContractAmount = current?.previousContractAmount ?? row.renewal_previous_contract_amount ?? row.renewal_previous_amount;
        const agreedContractAmount = current?.agreedContractAmount ?? row.renewal_agreed_contract_amount ?? row.renewal_final_renewal_amount;
        const finalRenewalAmount = current?.finalRenewalAmount ?? row.renewal_final_renewal_amount;
        return {
          ...current,
          ...letterRow,
          letterDate: parseMysqlPayloadObject(letterPayload)?.letterDate || '',
          renewalId,
          customerName: current?.customerName || row.renewal_customer_name || row.customer_name || '',
          mobile: current?.mobile || row.renewal_mobile || '',
          areaName: current?.areaName || row.renewal_area_name || '',
          serviceType: current?.serviceType || row.renewal_service_type || '',
          serviceRelationshipType: current?.serviceRelationshipType || 'CONTRACT',
          renewalEligible: current?.renewalEligible ?? true,
          status: current?.status || renewalUiStatus(renewalCleanStatus(row.renewal_status || 'Pending')),
          assignedSalesPersonId: current?.assignedSalesPersonId || row.renewal_assigned_sales_person_id || '',
          assignedSalesPersonName: current?.assignedSalesPersonName || row.renewal_assigned_sales_person_name || '',
          previousContractStart: contractStart,
          previousContractEnd: contractEnd,
          proposedAmount: toNumber(proposedAmount, 0),
          previousAmount: toNumber(previousAmount, 0),
          previousContractAmount: toNumber(previousContractAmount, 0),
          agreedContractAmount: toNumber(agreedContractAmount, 0),
          finalRenewalAmount: toNumber(finalRenewalAmount, 0),
          contractAmount: toNumber(proposedAmount, 0),
          renewalDueDate: contractEnd,
          concludeDate: contractEnd,
          conclude_date: contractEnd
        };
      });
      return applyRenewalFilters(normalized, req.query);
    });
    return res.json(letters);
  } catch (error) {
    console.error('Renewal letters failed:', error.message);
    return res.status(500).json({ error: 'Unable to load renewal letters right now.' });
  }
});

app.get('/api/renewals/legacy-json', (req, res) => {
  const { list } = buildRenewalDataset();
  const fromDate = parseDateOnly(req.query.from);
  const toDate = parseDateOnly(req.query.to);
  const customerQuery = String(req.query.customer || '').trim().toLowerCase();
  const serviceTypeQuery = String(req.query.serviceType || '').trim().toLowerCase();
  const technicianQuery = String(req.query.technician || '').trim().toLowerCase();
  const statusQuery = String(req.query.status || '').trim().toLowerCase();
  const paymentStatusQuery = String(req.query.paymentStatus || '').trim().toLowerCase();
  const bucketQuery = String(req.query.bucket || '').trim().toLowerCase();

  const filtered = list.filter((entry) => {
    const endDate = parseDateOnly(entry.contractEndDate);
    if (fromDate && endDate && endDate < fromDate) return false;
    if (toDate && endDate && endDate > toDate) return false;
    if (customerQuery) {
      const hay = `${entry.customerName || ''} ${entry.mobileNumber || ''}`.toLowerCase();
      if (!hay.includes(customerQuery)) return false;
    }
    if (serviceTypeQuery && !String(entry.serviceType || '').toLowerCase().includes(serviceTypeQuery)) return false;
    if (technicianQuery) {
      const joined = Array.isArray(entry.technicianAssignments) ? entry.technicianAssignments.join(' ').toLowerCase() : '';
      if (!joined.includes(technicianQuery)) return false;
    }
    if (statusQuery && statusQuery !== 'all' && String(entry.status || '').toLowerCase() !== statusQuery) return false;
    if (paymentStatusQuery && paymentStatusQuery !== 'all' && String(entry.paymentStatus || '').toLowerCase() !== paymentStatusQuery) return false;
    if (bucketQuery && bucketQuery !== 'all' && String(entry.expiryBucket || '').toLowerCase() !== bucketQuery) return false;
    return true;
  });

  res.json(filtered.sort((a, b) => {
    const aDate = String(a.contractEndDate || '');
    const bDate = String(b.contractEndDate || '');
    if (aDate === bDate) return String(a.customerName || '').localeCompare(String(b.customerName || ''));
    return aDate.localeCompare(bDate);
  }));
});

app.post('/api/renewals', async (req, res) => {
  if (!requireRenewalManagerAccess(req, res)) return;
  const invoiceId = String(req.body.invoiceId || '').trim();
  if (!invoiceId) return res.status(400).json({ error: 'invoiceId is required' });

  try {
    const invoices = await loadInvoicesForContext();
    const invoice = invoices.find((entry) => String(entry?._id || '').trim() === invoiceId);
    if (!invoice) return res.status(404).json({ error: 'Invoice not found for renewal' });

    if (canUseMysql()) {
      const existing = await findRenewalRow(renewalIdFromContract(invoiceId, invoice.customerName || ''));
      const saved = await syncRenewalToMysql({ invoice, existing, body: req.body, req });
      return res.json(saved);
    }

    const records = readJsonFile(renewalsFile, []);
    const existingIndex = records.findIndex((entry) => String(entry?.invoiceId || '') === invoiceId);
    const nowIso = new Date().toISOString();
    const base = existingIndex >= 0 ? records[existingIndex] : createRenewalRecordBase(invoice);
    const nextStatus = normalizeRenewalStatus(req.body.status, base.status || 'Upcoming');
    const nextLostReason = String(req.body.lostReason || base.lostReason || '').trim();
    if (nextStatus === 'Lost' && !nextLostReason) {
      return res.status(400).json({ error: 'Lost reason is required when status is Lost' });
    }

    let nextRecord = {
      ...base,
      invoiceId,
      invoiceNumber: String(invoice.invoiceNumber || ''),
      customerId: String(invoice.customerId || ''),
      customerName: String(invoice.customerName || ''),
      serviceType: String(req.body.serviceType || base.serviceType || '').trim(),
      status: nextStatus,
      paymentStatus: normalizeRenewalPaymentStatus(req.body.paymentStatus, base.paymentStatus || 'Pending'),
      lostReason: nextStatus === 'Lost' ? nextLostReason : '',
      reminderPlan: {
        autoEnabled: Boolean(req.body.reminderPlan?.autoEnabled ?? base.reminderPlan?.autoEnabled),
        channels: normalizeReminderChannelList(req.body.reminderPlan?.channels ?? base.reminderPlan?.channels),
        nextReminderDate: toDateInputSafe(req.body.reminderPlan?.nextReminderDate ?? base.reminderPlan?.nextReminderDate)
      },
      quotation: req.body.quotation ?? base.quotation ?? null,
      technicianAssignments: Array.isArray(req.body.technicianAssignments) ? req.body.technicianAssignments : (base.technicianAssignments || []),
      updatedAt: nowIso
    };

    if (!base.createdAt) nextRecord.createdAt = nowIso;
    if (req.body.followUpNote) {
      nextRecord = appendFollowUpNote(nextRecord, req.body.followUpNote, readUserMeta(req));
    } else {
      nextRecord.followUpNotes = normalizeFollowUpNotes(nextRecord.followUpNotes);
    }

    if (!Array.isArray(nextRecord.reminderLogs)) nextRecord.reminderLogs = [];

    if (existingIndex >= 0) records[existingIndex] = nextRecord;
    else records.push(nextRecord);

    saveRenewalRecords(records);
    return res.json(nextRecord);
  } catch (error) {
    console.error('Renewal create failed:', error.message);
    return res.status(error.statusCode || 500).json({ error: error.message || 'Unable to save renewal right now.' });
  }
});

app.put('/api/renewals/:id', async (req, res) => {
  try {
    if (canUseMysql()) {
      const renewal = await findRenewalRow(req.params.id);
      if (!renewal) return res.status(404).json({ error: 'Renewal not found' });
      if (!requireRenewalRecordAccess(req, res, renewal)) return;
      const invoices = await loadInvoicesForContext();
      const invoice = invoices.find((entry) => String(entry?._id || '').trim() === String(renewal.contractId || '').trim());
      if (!invoice) return res.status(404).json({ error: 'Invoice not found for renewal' });
      const saved = await syncRenewalToMysql({
        invoice,
        existing: {
          ...renewal,
          followUpNotes: Array.isArray(req.body.followUpNotes) ? req.body.followUpNotes : (Array.isArray(renewal.followUpNotes) ? renewal.followUpNotes : []),
          reminderPlan: renewal.reminderPlan || {},
          quotation: renewal.quotation ?? null,
          technicianAssignments: renewal.technicianAssignments || [],
          createdAt: renewal.createdAt || new Date().toISOString()
        },
        body: req.body,
        req
      });
      return res.json(saved);
    }

    const records = readJsonFile(renewalsFile, []);
    const recordIndex = records.findIndex((entry) => String(entry?._id || '') === String(req.params.id || ''));
    if (recordIndex < 0) return res.status(404).json({ error: 'Renewal not found' });

    const current = records[recordIndex];
    const nextStatus = normalizeRenewalStatus(req.body.status, current.status || 'Upcoming');
    const nextLostReason = String(req.body.lostReason ?? current.lostReason ?? '').trim();
    if (nextStatus === 'Lost' && !nextLostReason) {
      return res.status(400).json({ error: 'Lost reason is required when status is Lost' });
    }

    let updated = {
      ...current,
      ...req.body,
      _id: current._id,
      status: nextStatus,
      paymentStatus: normalizeRenewalPaymentStatus(req.body.paymentStatus ?? current.paymentStatus, current.paymentStatus || 'Pending'),
      lostReason: nextStatus === 'Lost' ? nextLostReason : '',
      reminderPlan: {
        autoEnabled: Boolean(req.body.reminderPlan?.autoEnabled ?? current.reminderPlan?.autoEnabled),
        channels: normalizeReminderChannelList(req.body.reminderPlan?.channels ?? current.reminderPlan?.channels),
        nextReminderDate: toDateInputSafe(req.body.reminderPlan?.nextReminderDate ?? current.reminderPlan?.nextReminderDate)
      },
      followUpNotes: normalizeFollowUpNotes(req.body.followUpNotes ?? current.followUpNotes),
      updatedAt: new Date().toISOString()
    };

    if (req.body.followUpNote) {
      updated = appendFollowUpNote(updated, req.body.followUpNote, readUserMeta(req));
    }

    records[recordIndex] = updated;
    saveRenewalRecords(records);
    return res.json(updated);
  } catch (error) {
    console.error('Renewal update failed:', error.message);
    return res.status(error.statusCode || 500).json({ error: error.message || 'Unable to update renewal right now.' });
  }
});

app.get('/api/renewals/:id/history', async (req, res) => {
  try {
    const renewal = canUseMysql() ? await findRenewalRow(req.params.id) : null;
    if (!renewal && canUseMysql()) return res.status(404).json({ error: 'Renewal not found' });

    const fallbackRenewal = !canUseMysql()
      ? buildRenewalDataset().list.find((entry) => String(entry._id) === String(req.params.id || '')) || null
      : null;
    const selectedRenewal = renewal || fallbackRenewal;
    if (!selectedRenewal) return res.status(404).json({ error: 'Renewal not found' });

    const invoices = await loadInvoicesForContext();
    const customerName = String(selectedRenewal.customerName || '').trim().toLowerCase();
    const customerId = String(selectedRenewal.customerId || '').trim();
    const history = invoices
      .filter((invoice) => {
        const sameById = customerId && String(invoice?.customerId || '') === customerId;
        const sameByName = String(invoice?.customerName || '').trim().toLowerCase() === customerName;
        return sameById || sameByName;
      })
      .map((invoice) => {
        const window = deriveInvoiceContractWindow(invoice);
        return {
          invoiceId: invoice._id,
          invoiceNumber: invoice.invoiceNumber || '',
          contractStartDate: window.contractStartDate,
          contractEndDate: window.contractEndDate,
          totalAmount: toNumber(invoice.total ?? invoice.amount, 0),
          balanceDue: toNumber(invoice.balanceDue, toNumber(invoice.total ?? invoice.amount, 0)),
          status: invoice.status || 'SENT',
          createdAt: invoice.createdAt || ''
        };
      })
      .sort((a, b) => String(b.contractEndDate || '').localeCompare(String(a.contractEndDate || '')));

    return res.json({
      renewal: selectedRenewal,
      history
    });
  } catch (error) {
    console.error('Renewal history failed:', error.message);
    return res.status(500).json({ error: 'Unable to load renewal history right now.' });
  }
});

app.post('/api/renewals/:id/send-reminder', async (req, res) => {
  const record = canUseMysql()
    ? await findRenewalRow(req.params.id)
    : (readJsonFile(renewalsFile, []).find((entry) => String(entry?._id || '') === String(req.params.id || '')) || null);
  if (!record) return res.status(404).json({ error: 'Renewal not found' });
  if (!requireRenewalRecordAccess(req, res, record)) return;

  const channel = String(req.body.channel || '').trim().toLowerCase();
  if (!renewalReminderChannels.has(channel)) {
    return res.status(400).json({ error: 'channel must be one of whatsapp, email, sms' });
  }

  const customers = await loadCustomersForContext();
  const customer = customers.find((entry) =>
    String(entry?._id || '') === String(record.customerId || '')
    || String(entry?.displayName || entry?.name || '').trim().toLowerCase() === String(record.customerName || '').trim().toLowerCase()
  ) || null;
  const settings = await loadCurrentSettingsForNumbering();
  const defaultMessage = String(req.body.message || `Dear ${record.customerName || 'Customer'}, your pest-control contract is expiring on ${formatDate(record.contractEndDate)}. Please confirm renewal.`).trim();

  let recipient = '';
  if (channel === 'whatsapp') {
    recipient = normalizeWhatsappPhone(req.body.recipient || customer?.whatsappNumber || customer?.mobileNumber || customer?.workPhone || '');
    if (!recipient) return res.status(400).json({ error: 'Valid WhatsApp recipient is required' });
  } else if (channel === 'email') {
    recipient = String(req.body.recipient || customer?.emailId || customer?.email || '').trim();
    if (!recipient) return res.status(400).json({ error: 'Recipient email is required' });
  } else {
    recipient = String(req.body.recipient || customer?.mobileNumber || customer?.workPhone || '').replace(/\D/g, '');
    if (!recipient) return res.status(400).json({ error: 'SMS recipient mobile number is required' });
  }

  let deliveryStatus = 'queued';
  let deliveryError = '';

  try {
    if (channel === 'email') {
      const sent = await sendEmailMessage({
        loadSettings: loadRuntimeEmailSettings,
        to: recipient,
        subject: String(req.body.subject || `Renewal Reminder - ${record.invoiceNumber || 'Contract'}`),
        textBody: defaultMessage
      });
      deliveryStatus = sent?.success ? 'sent' : 'queued';
    } else if (channel === 'whatsapp') {
      const waConfig = resolveWhatsappConfig(settings);
      const useCustomProvider = ['custom', 'deropo'].includes(String(waConfig.providerType || '').trim().toLowerCase()) && Boolean(waConfig.baseUrl);
      if (useCustomProvider) {
        const sent = await sendWhatsAppMessage({
          settings,
          to: recipient,
          message: defaultMessage
        });
        deliveryStatus = sent?.success ? 'sent' : 'queued';
        deliveryError = '';
      } else if (waConfig.phoneNumberId && waConfig.accessToken) {
        const response = await fetch(`https://graph.facebook.com/${waConfig.apiVersion}/${waConfig.phoneNumberId}/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${waConfig.accessToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to: recipient,
            type: 'text',
            text: { body: defaultMessage.slice(0, 4000) }
          })
        });
        deliveryStatus = response.ok ? 'sent' : 'queued';
      }
    }
  } catch (error) {
    deliveryStatus = 'failed';
    deliveryError = error?.message || 'delivery_error';
  }

  const log = {
    _id: `REM-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    channel,
    recipient,
    message: defaultMessage,
    status: deliveryStatus,
    error: deliveryError,
    triggeredBy: readUserMeta(req),
    createdAt: new Date().toISOString()
  };

  try {
    const existingLogs = Array.isArray(record.reminderLogs) ? record.reminderLogs : [];
    const updatedRenewal = {
      ...record,
      reminderLogs: [...existingLogs, log],
      lastReminderAt: log.createdAt,
      updatedAt: log.createdAt
    };
    if (canUseMysql()) {
      const invoices = await loadInvoicesForContext();
      const invoice = invoices.find((entry) => String(entry?._id || '').trim() === String(record.contractId || '').trim());
      if (!invoice) return res.status(404).json({ error: 'Invoice not found for renewal reminder' });
      await syncRenewalToMysql({ invoice, existing: updatedRenewal, body: { lastReminderAt: log.createdAt }, req });
    } else {
      const records = readJsonFile(renewalsFile, []);
      const recordIndex = records.findIndex((entry) => String(entry?._id || '') === String(req.params.id || ''));
      if (recordIndex >= 0) {
        records[recordIndex] = updatedRenewal;
        saveRenewalRecords(records);
      }
    }
    return res.json(log);
  } catch (error) {
    console.error('Renewal reminder log failed:', error.message);
    return res.status(500).json({ error: 'Unable to save reminder right now.' });
  }
});

app.post('/api/renewals/:id/send-whatsapp', async (req, res) => {
  try {
    const record = canUseMysql()
      ? await findRenewalRow(req.params.id)
      : (readJsonFile(renewalsFile, []).find((entry) => String(entry?._id || '') === String(req.params.id || '')) || null);
    if (!record) return res.status(404).json({ error: 'Renewal not found' });
    if (!requireRenewalRecordAccess(req, res, record)) return;

    const settings = await loadCurrentSettingsForNumbering();
    const recipientRaw = String(
      req.body?.phoneNumber
      || req.body?.recipientPhone
      || record.mobile
      || record.mobileNumber
      || record.whatsappNumber
      || ''
    ).trim();
    const recipient = normalizeWhatsappPhone(recipientRaw);
    if (!recipient) return res.status(400).json({ error: 'Valid WhatsApp recipient is required' });

    const pdfSource = String(record.renewalLetterUrl || record.pdf_url || '').trim();
    if (!pdfSource) {
      return res.status(400).json({ error: 'Renewal letter PDF is not ready. Generate the letter first.' });
    }

    const attachmentUrl = /^https?:\/\//i.test(pdfSource)
      ? pdfSource
      : `${resolveServerOrigin(req)}${pdfSource.startsWith('/') ? '' : '/'}${pdfSource}`;
    const renewalDisplayId = String(record.renewalDisplayId || record.renewal_display_id || record.renewalId || record._id || '').trim();
    const attachmentName = `REN-${String(record.customerName || renewalDisplayId || 'Renewal').trim() || 'Renewal'}.pdf`;
    const defaultMessage = String(
      req.body?.message
      || `Dear ${String(record.customerName || 'Customer').trim() || 'Customer'},\n\nPlease find attached your renewal letter for ${renewalDisplayId || 'Renewal'}.\n\nRegards,\n${String(settings.companyName || settings.gstCompanyName || 'SKUAS Pest Control').trim() || 'SKUAS Pest Control'}`
    ).trim();

    const sent = await sendWhatsAppMessage({
      settings,
      to: recipient,
      message: defaultMessage,
      attachmentUrl,
      attachmentName
    });

    return res.json({
      success: true,
      message: 'Renewal WhatsApp sent successfully',
      phone: recipient,
      attachmentUrl,
      provider: sent.provider,
      whatsappResponse: sent.response
    });
  } catch (error) {
    console.error('Failed to send renewal WhatsApp message:', error.message);
    return res.status(500).json({ error: error.message || 'Could not send renewal on WhatsApp' });
  }
});

app.post('/api/renewals/:id/quotation', async (req, res) => {
  const record = canUseMysql()
    ? await findRenewalRow(req.params.id)
    : (readJsonFile(renewalsFile, []).find((entry) => String(entry?._id || '') === String(req.params.id || '')) || null);
  if (!record) return res.status(404).json({ error: 'Renewal not found' });
  if (!requireRenewalRecordAccess(req, res, record)) return;

  const amount = toNumber(req.body.amount, toNumber(record.totalAmount, 0));
  if (amount <= 0) return res.status(400).json({ error: 'Quotation amount must be greater than zero' });

  const quotation = {
    quoteNumber: String(req.body.quoteNumber || record?.quotation?.quoteNumber || `RQT-${Date.now().toString().slice(-6)}`),
    amount: Number(amount.toFixed(2)),
    validTill: toDateInputSafe(req.body.validTill || record?.quotation?.validTill || ''),
    terms: String(req.body.terms || record?.quotation?.terms || '').trim(),
    notes: String(req.body.notes || record?.quotation?.notes || '').trim(),
    generatedAt: new Date().toISOString()
  };

  try {
    const updatedRenewal = {
      ...record,
      quotation,
      legacyStatus: normalizeRenewalStatus(req.body.status, record.legacyStatus || record.status || 'Contacted'),
      updatedAt: new Date().toISOString()
    };
    if (canUseMysql()) {
      const invoices = await loadInvoicesForContext();
      const invoice = invoices.find((entry) => String(entry?._id || '').trim() === String(record.contractId || '').trim());
      if (!invoice) return res.status(404).json({ error: 'Invoice not found for renewal quotation' });
      const saved = await syncRenewalToMysql({
        invoice,
        existing: updatedRenewal,
        body: {
          quotation,
          status: updatedRenewal.legacyStatus
        },
        req
      });
      return res.json(saved);
    }

    const records = readJsonFile(renewalsFile, []);
    const recordIndex = records.findIndex((entry) => String(entry?._id || '') === String(req.params.id || ''));
    records[recordIndex] = {
      ...record,
      quotation,
      status: normalizeRenewalStatus(req.body.status, record.status || 'Contacted'),
      updatedAt: new Date().toISOString()
    };
    saveRenewalRecords(records);
    return res.json(records[recordIndex]);
  } catch (error) {
    console.error('Renewal quotation failed:', error.message);
    return res.status(500).json({ error: 'Unable to save quotation right now.' });
  }
});

app.post('/api/renewals/:id/convert-invoice', async (req, res) => {
  const renewal = canUseMysql()
    ? await findRenewalRow(req.params.id)
    : (readJsonFile(renewalsFile, []).find((entry) => String(entry?._id || '') === String(req.params.id || '')) || null);
  if (!renewal) return res.status(404).json({ error: 'Renewal not found' });
  if (!requireRenewalRecordAccess(req, res, renewal)) return;

  const invoices = await loadInvoicesForContext();
  const sourceInvoice = invoices.find((entry) => String(entry?._id || '') === String((renewal.invoiceId || renewal.contractId) || ''));
  if (!sourceInvoice) return res.status(404).json({ error: 'Source invoice not found for renewal' });

  const settings = await loadCurrentSettingsForNumbering();
  const nextDate = toDateInputSafe(req.body.date || new Date());
  const dueDate = toDateInputSafe(req.body.dueDate || nextDate);
  const nextStart = toDateInputSafe(req.body.servicePeriodStart || nextDate);
  const sourceEnd = parseDateOnly(renewal.contractEndDate || sourceInvoice.servicePeriodEnd || sourceInvoice.dueDate || nextDate);
  const defaultEnd = sourceEnd ? addMonthsClamped(sourceEnd, 12) : addMonthsClamped(parseDateOnly(nextStart) || new Date(), 12);
  const nextEnd = toDateInputSafe(req.body.servicePeriodEnd || defaultEnd);

  const sourceItems = Array.isArray(sourceInvoice.items) ? sourceInvoice.items : [];
  const items = sourceItems.map((line) => ({
    ...line,
    contractStartDate: nextStart,
    serviceStartDate: nextStart,
    contractEndDate: nextEnd,
    serviceEndDate: nextEnd,
    renewalDate: nextEnd
  }));

  const amount = toNumber(req.body.amount, toNumber(sourceInvoice.total ?? sourceInvoice.amount, 0));
  const paymentReceivedEnabled = Boolean(req.body.paymentReceivedEnabled);
  const invoiceType = String(req.body.invoiceType || (toNumber(req.body.totalTax, 0) > 0 ? 'GST' : 'NON GST')).trim().toUpperCase() === 'NON GST' ? 'NON GST' : 'GST';
  const paymentSplits = paymentReceivedEnabled ? normalizePaymentSplits(req.body.paymentSplits, invoiceType) : [];
  const paymentReceivedTotal = paymentReceivedEnabled
    ? Number(paymentSplits.reduce((sum, split) => sum + toNumber(split.amount, 0), 0).toFixed(2))
    : 0;
  const balanceDue = paymentReceivedEnabled ? Number(Math.max(amount - paymentReceivedTotal, 0).toFixed(2)) : amount;
  const status = balanceDue <= 0 ? 'PAID' : 'SENT';
  const serviceScheduleDefaultTime = normalizeServiceScheduleTime(req.body.serviceScheduleDefaultTime || sourceInvoice.serviceScheduleDefaultTime, '10:00');
  const serviceSchedules = buildServiceScheduleEntries({
    ...sourceInvoice,
    items,
    serviceScheduleDefaultTime
  });
  const showPaymentDetailsInPdf = req.body.showPaymentDetailsInPdf == null
    ? (sourceInvoice.showPaymentDetailsInPdf == null ? true : Boolean(sourceInvoice.showPaymentDetailsInPdf))
    : Boolean(req.body.showPaymentDetailsInPdf);

  const newInvoice = {
    ...sourceInvoice,
    ...req.body,
    _id: `INV-${Date.now()}`,
    invoiceNumber: req.body.invoiceNumber || createNextInvoiceNumber(invoices, settings, invoiceType),
    date: nextDate,
    invoiceType,
    dueDate,
    servicePeriodStart: nextStart,
    servicePeriodEnd: nextEnd,
    items,
    amount,
    total: amount,
    balanceDue,
    status,
    showPaymentDetailsInPdf,
    paymentReceivedEnabled,
    paymentSplits,
    paymentReceivedTotal,
    serviceScheduleDefaultTime,
    serviceSchedules,
    createdAt: new Date().toISOString(),
    notes: String(req.body.notes || sourceInvoice.notes || '').trim()
  };

  await syncInvoiceToMysql(newInvoice);
  await updateSettingsNextInvoiceNumber(newInvoice.invoiceNumber, settings, invoiceType);
  try {
    const shadowInvoices = readJsonFile(invoicesFile, []);
    shadowInvoices.push(newInvoice);
    fs.writeFileSync(invoicesFile, JSON.stringify(shadowInvoices, null, 2));
  } catch (error) {
    console.error('Renewal legacy converted invoice JSON shadow failed:', error.message);
  }

  try {
    await updateSettingsCurrentBalancesFromInvoicePayments({ nextInvoice: newInvoice });
  } catch (error) {
    console.error('Failed to update bank balances after renewal invoice conversion:', error.message);
  }

  if (canUseMysql()) {
    const updatedRenewal = await syncRenewalToMysql({
      invoice: sourceInvoice,
      existing: {
        ...renewal,
        convertedInvoiceId: newInvoice._id,
        updatedAt: new Date().toISOString()
      },
      body: {
        status: renewal.legacyStatus || renewal.status || 'Renewed'
      },
      req
    });
    return res.json({ renewal: updatedRenewal, invoice: newInvoice });
  }

  const records = readJsonFile(renewalsFile, []);
  const recordIndex = records.findIndex((entry) => String(entry?._id || '') === String(req.params.id || ''));
  records[recordIndex] = {
    ...renewal,
    status: 'Renewed',
    convertedInvoiceId: newInvoice._id,
    updatedAt: new Date().toISOString()
  };
  saveRenewalRecords(records);
  return res.json({ renewal: records[recordIndex], invoice: newInvoice });
});

app.post('/api/renewals/:id/assign-technician', async (req, res) => {
  const renewal = canUseMysql()
    ? await findRenewalRow(req.params.id)
    : (readJsonFile(renewalsFile, []).find((entry) => String(entry?._id || '') === String(req.params.id || '')) || null);
  if (!renewal) return res.status(404).json({ error: 'Renewal not found' });
  if (!requireRenewalManagerAccess(req, res)) return;

  const invoices = await loadInvoicesForContext();
  const targetInvoiceId = renewal.convertedInvoiceId || renewal.invoiceId || renewal.contractId;
  const invoice = invoices.find((entry) => String(entry?._id || '') === String(targetInvoiceId || ''));
  if (!invoice) return res.status(404).json({ error: 'Renewal invoice not found for technician assignment' });

  const technicianIds = Array.isArray(req.body.technicianIds) ? req.body.technicianIds.map((entry) => String(entry || '').trim()).filter(Boolean) : [];
  if (technicianIds.length === 0) return res.status(400).json({ error: 'technicianIds is required' });

  const technicians = (await Promise.all(technicianIds.map((id) => fetchEmployeeByAnyId(id))))
    .filter((entry) => entry && String(entry.role || '').trim().toLowerCase() === 'technician');

  if (technicians.length === 0) {
    return res.status(400).json({ error: 'No valid technicians found for assignment' });
  }

  const customers = await loadCustomersForContext();
  const customer = customers.find((entry) =>
    String(entry?._id || '') === String(invoice.customerId || '')
    || String(entry?.displayName || entry?.name || '').trim().toLowerCase() === String(invoice.customerName || '').trim().toLowerCase()
  ) || null;

  const defaultTime = normalizeServiceScheduleTime(invoice.serviceScheduleDefaultTime, '10:00');
  const schedules = normalizeServiceSchedules(invoice.serviceSchedules, defaultTime);
  const sourceSchedules = schedules.length > 0 ? schedules : buildServiceScheduleEntries(invoice);
  const selectedScheduleKeys = Array.isArray(req.body.scheduleKeys) ? req.body.scheduleKeys.map((entry) => String(entry || '')) : [];
  const selectedRows = sourceSchedules
    .map((schedule, index) => ({
      key: `${invoice._id}-${index}-${schedule.serviceNumber || index + 1}`,
      schedule,
      visit: `#${schedule.serviceNumber || index + 1}`
    }))
    .filter((row) => selectedScheduleKeys.length === 0 || selectedScheduleKeys.includes(row.key));

  if (selectedRows.length === 0) {
    return res.status(400).json({ error: 'No service schedules found for assignment' });
  }

  const settings = await loadCurrentSettingsForNumbering();
  const jobs = canUseMysql() ? await loadJobsFromMysql() : readJsonFile(jobsFile, []);
  const createdJobs = [];
  let lastGeneratedJobNumber = '';
  const assignedTechnicianNames = technicians
    .map((tech) => [tech.firstName, tech.lastName].filter(Boolean).join(' ').trim() || tech.empCode || 'Technician')
    .filter(Boolean);
  const assignedTechnicianIds = technicians
    .map((tech) => String(tech._id || '').trim())
    .filter(Boolean);
  const assignedTechnicianEmpCodes = technicians
    .map((tech) => String(tech.empCode || '').trim())
    .filter(Boolean);
  const assignedTechnicianMobiles = technicians
    .map((tech) => String(tech.mobile || '').trim())
    .filter(Boolean);
  selectedRows.forEach((row) => {
    const customerRepresentativeName = String(
      customer?.contactPersonName
      || customer?.attentionName
      || customer?.displayName
      || customer?.name
      || invoice.customerName
      || ''
    ).trim();
    const customerRepresentativeMobile = String(
      customer?.mobileNumber
      || customer?.workPhone
      || customer?.whatsappNumber
      || invoice.mobileNumber
      || invoice.workPhone
      || ''
    ).trim();
    const generatedJobNumber = createNextJobNumber([...jobs, ...createdJobs], settings);
    lastGeneratedJobNumber = generatedJobNumber;
    const newJob = {
      _id: createJobId(),
      jobNumber: generatedJobNumber,
      customerId: customer?._id || invoice.customerId || '',
      customerName: customer?.displayName || customer?.name || invoice.customerName || '',
      mobileNumber: customer?.mobileNumber || customer?.workPhone || '',
      customerRepresentativeName,
      customerRepresentativeMobile,
      address: customer?.billingAddress || customer?.shippingAddress || '',
      areaName: customer?.billingArea || customer?.area || '',
      city: customer?.city || customer?.billingState || customer?.state || '',
      state: customer?.billingState || customer?.state || '',
      pincode: customer?.billingPincode || customer?.pincode || '',
      contractId: invoice._id,
      contractNumber: invoice.invoiceNumber || '',
      priority: String(req.body.priority || 'Normal'),
      accessInstructions: String(req.body.accessInstructions || ''),
      latitude: String(req.body.latitude || ''),
      longitude: String(req.body.longitude || ''),
      notes: String(req.body.notes || ''),
      scheduleKey: row.key,
      scheduleVisit: row.visit,
      serviceName: row.schedule.itemName || 'Service',
      sourceScheduleStatus: row.schedule.status || 'Scheduled',
      scheduledDate: String(req.body.workStartDate || row.schedule.serviceDate || ''),
      scheduledTime: String(req.body.workStartTime || row.schedule.serviceTime || defaultTime),
      serviceInstructions: String(req.body.notes || row.schedule.itemDescription || row.schedule.itemName || ''),
      technicianId: assignedTechnicianIds[0] || '',
      technicianName: assignedTechnicianNames.join(', '),
      technicianEmpCode: assignedTechnicianEmpCodes[0] || '',
      technicianMobile: assignedTechnicianMobiles[0] || '',
      technicianAssignments: assignedTechnicianNames,
      technicianIds: assignedTechnicianIds,
      technicianEmpCodes: assignedTechnicianEmpCodes,
      technicianMobiles: assignedTechnicianMobiles,
      status: 'Scheduled',
      createdAt: new Date().toISOString()
    };
    createdJobs.push(newJob);
  });
  await updateSettingsNextJobNumber(lastGeneratedJobNumber, settings);

  if (canUseMysql()) {
    await Promise.all(createdJobs.map((job) => syncJobToMysql(job)));
  } else {
    fs.writeFileSync(jobsFile, JSON.stringify([...jobs, ...createdJobs], null, 2));
  }
  if (canUseMysql()) {
    const updatedRenewal = await syncRenewalToMysql({
      invoice,
      existing: {
        ...renewal,
        technicianAssignments: assignedTechnicianNames,
        technicianIds: assignedTechnicianIds,
        technicianName: assignedTechnicianNames.join(', '),
        technicianEmpCodes: assignedTechnicianEmpCodes,
        technicianMobiles: assignedTechnicianMobiles,
        updatedAt: new Date().toISOString()
      },
      body: {
        technicianAssignments: assignedTechnicianNames
      },
      req
    });
    return res.json({ message: 'Technician assignment created', jobs: createdJobs, renewal: updatedRenewal });
  }

  const records = readJsonFile(renewalsFile, []);
  const recordIndex = records.findIndex((entry) => String(entry?._id || '') === String(req.params.id || ''));
  records[recordIndex] = {
    ...renewal,
    technicianAssignments: assignedTechnicianNames,
    technicianIds: assignedTechnicianIds,
    technicianName: assignedTechnicianNames.join(', '),
    technicianEmpCodes: assignedTechnicianEmpCodes,
    technicianMobiles: assignedTechnicianMobiles,
    updatedAt: new Date().toISOString()
  };
  saveRenewalRecords(records);
  return res.json({ message: 'Technician assignment created', jobs: createdJobs, renewal: records[recordIndex] });
});

app.use(['/api/payroll/debug', '/api/payroll/seed-sample'], requireAdminDebugAccess);

registerPayrollModule({
  guardedStartup,
  app,
  readJsonFile,
  files: {
    employeesFile,
    attendanceFile,
    salaryStructuresFile,
    holidaysFile: payrollHolidaysFile,
    advancesFile: payrollAdvancesFile,
    payrollRunsFile,
    payrollItemsFile,
    salaryPaymentsFile,
    payrollAuditFile
  },
  readSettings,
  loadEmailSettings: loadRuntimeEmailSettings,
  serverOrigin: SERVER_ORIGIN,
  privateDocuments,
  withMysqlConnection
});

registerHrModule({
  guardedStartup,
  dataProviders: createHrPortalReaders({ canUseMysql, withMysqlConnection, readJsonFile, files: { employeesFile, payrollItemsFile, attendanceFile }, mapEmployee: (row) => sanitizeEmployeeForClient(parseMysqlEmployeeRow(row)) }),
  app,
  readJsonFile,
  withMysqlConnection,
  syncPortalSnapshots: schedulePortalJsonSnapshotSync,
  files: {
    employeesFile,
    attendanceFile,
    jobsFile,
    invoicesFile,
    payrollItemsFile,
    salaryStructuresFile,
    advancesFile: payrollAdvancesFile,
    leavesFile: hrLeavesFile,
    notificationsFile: hrNotificationsFile,
    workflowFile: hrWorkflowFile,
    performanceFile: hrPerformanceFile
  }
});

if (!guardedStartup && canUseMysql()) {
  syncEmployeesJsonFromMysql().catch((error) => {
    console.error('Initial employee mirror sync failed:', error.message);
  });
}

registerCustomerDedupModule({
  guardedStartup,
  app,
  readJsonFile,
  uploadMiddleware: customerImportUpload,
  syncPortalSnapshots: schedulePortalJsonSnapshotSync,
  mysql: {
    canUseMysql,
    withMysqlConnection,
    ensureCustomerPlaceColumns,
    ensureCustomerPremisesInfrastructure,
    insertOrUpdatePremise
  },
  files: {
    customersFile,
    invoicesFile,
    paymentsFile,
    jobsFile,
    renewalsFile,
    addressesFile: customerAddressesFile,
    contactsFile: customerContactsFile,
    importBatchesFile: customerImportBatchesFile,
    importRowsFile: customerImportRowsFile,
    duplicateMatchesFile: customerDuplicateMatchesFile,
    mergeHistoryFile: customerMergeHistoryFile,
    dedupAuditFile: customerDedupAuditFile
  }
});

app.use('/api', createWhatsAppRouter({
  guardedStartup,
  dataDir,
  uploadsDir,
  settingsFile,
  readJsonFile,
  withMysqlConnection,
  loadRuntimeSettings: readSettingsFromMysql,
  saveRuntimeSettings: saveSettingsToMysql,
  syncPortalSnapshots: schedulePortalJsonSnapshotSync,
  resolveServerOrigin
}));

let startGuardedMarketingScheduler;
const resumeGuardedScheduledMarketing = guardedStartup && process.env.CRM_GUARDED_WHATSAPP_SCHEDULER === '1';
app.use('/api', createWhatsAppMarketingRouter({
  guardedStartup,
  deferScheduler: resumeGuardedScheduledMarketing ? (start) => { startGuardedMarketingScheduler = start; } : undefined,
  dataDir,
  readJsonFile,
  settingsFile,
  customersFile,
  renewalsFile,
  jobsFile,
  invoicesFile,
  paymentsFile,
  employeesFile,
  syncPortalSnapshots: schedulePortalJsonSnapshotSync,
  mysql: {
    canUseMysql,
    withMysqlConnection
  }
}));

app.use('/api', createEmailRouter({
  guardedStartup,
  dataDir,
  uploadsDir,
  settingsFile,
  readJsonFile,
  withMysqlConnection,
  loadEmailSettings: loadRuntimeEmailSettings,
  saveRuntimeSettings: saveSettingsToMysql,
  syncPortalSnapshots: schedulePortalJsonSnapshotSync,
  resolveServerOrigin
}));

const isValidTechnicianCoordinate = (latitude, longitude) => (
  Number.isFinite(latitude)
  && Number.isFinite(longitude)
  && Math.abs(latitude) <= 90
  && Math.abs(longitude) <= 180
  && !(latitude === 0 && longitude === 0)
);

const parseTechnicianTrackerTimestampMs = (value) => {
  if (!value) return NaN;
  if (value instanceof Date) return value.getTime();
  const text = String(value || '').trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)
    ? `${text.replace(' ', 'T')}Z`
    : text;
  return new Date(normalized).getTime();
};

const isRecentTechnicianLocation = (value, windowMinutes = 10) => {
  const timestamp = parseTechnicianTrackerTimestampMs(value);
  if (!Number.isFinite(timestamp)) return false;
  return Date.now() - timestamp <= windowMinutes * 60 * 1000;
};

const formatMysqlDateTime = (value) => {
  const date = value ? new Date(value) : new Date();
  const now = new Date();
  const safeDate = Number.isNaN(date.getTime()) ? now : date;
  const boundedDate = safeDate.getTime() > now.getTime() + 5 * 60 * 1000 ? now : safeDate;
  const pad = (number) => String(number).padStart(2, '0');
  return `${boundedDate.getUTCFullYear()}-${pad(boundedDate.getUTCMonth() + 1)}-${pad(boundedDate.getUTCDate())} ${pad(boundedDate.getUTCHours())}:${pad(boundedDate.getUTCMinutes())}:${pad(boundedDate.getUTCSeconds())}`;
};

const technicianLocationKey = ({ technicianId, employeeCode }) => {
  if (technicianId) return `id:${technicianId}`;
  if (employeeCode) return `code:${employeeCode}`;
  return '';
};

const INDIA_TODAY_RECORDED_SQL = 'DATE(DATE_ADD(recorded_at, INTERVAL 330 MINUTE)) = DATE(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE))';
const INDIA_TODAY_ATTENDANCE_SQL = 'DATE(DATE_ADD(COALESCE(attendance_date, date, created_at), INTERVAL 330 MINUTE)) = DATE(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 330 MINUTE))';

const technicianTrackerNumber = (value) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
};

const technicianTrackerText = (...values) => {
  for (const value of values) {
    const text = String(value ?? '').trim();
    if (text) return text;
  }
  return '';
};

const technicianTrackerTimestampValue = (point = {}) => (
  point.recordedAtIso
  || point.recorded_at_iso
  || point.timestampIso
  || point.timestamp_iso
  || point.recordedAt
  || point.recorded_at
  || point.timestamp
  || null
);

const technicianTrackerCoordinate = (source = {}, keys = []) => {
  for (const key of keys) {
    const value = technicianTrackerNumber(source?.[key]);
    if (value !== null) return value;
  }
  return null;
};

const technicianTrackerJobCoords = (job = {}) => {
  const latitude = technicianTrackerCoordinate(job, [
    'latitude', 'lat', 'customerLatitude', 'customer_latitude', 'serviceLatitude', 'service_latitude',
    'siteLatitude', 'site_latitude', 'addressLatitude', 'address_latitude'
  ]);
  const longitude = technicianTrackerCoordinate(job, [
    'longitude', 'lng', 'lon', 'customerLongitude', 'customer_longitude', 'serviceLongitude', 'service_longitude',
    'siteLongitude', 'site_longitude', 'addressLongitude', 'address_longitude'
  ]);
  return isValidTechnicianCoordinate(latitude, longitude) ? { latitude, longitude } : null;
};

const technicianTrackerJobDate = (job = {}) => formatIsoDate(job.scheduledDate || job.serviceDate || job.visitDate || job.date || job.createdAt);

const technicianTrackerJobStatus = (job = {}) => String(job.status || '').trim().toLowerCase();

const technicianTrackerJobTechnicianValues = (job = {}) => [
  job.technicianId,
  job.employeeId,
  job.assignedToId,
  job.employeeCode,
  job.technicianEmpCode,
  job.empCode,
  ...(Array.isArray(job.technicianIds) ? job.technicianIds : []),
  ...(Array.isArray(job.employeeCodes) ? job.employeeCodes : []),
].map((value) => String(value || '').trim()).filter(Boolean);

const technicianTrackerJobTechnicianNames = (job = {}) => [
  job.technicianName,
  job.assignedTo,
  job.employeeName,
  ...(Array.isArray(job.technicianNames) ? job.technicianNames : []),
  ...(Array.isArray(job.technicians) ? job.technicians : []),
].map((value) => String(value || '').trim()).filter(Boolean);

const technicianTrackerJobMatches = (job = {}, technician = {}) => {
  const identities = new Set([
    technician.technician_id,
    technician.employee_code,
    technician.technician_name,
  ].map((value) => String(value || '').trim().toLowerCase()).filter(Boolean));
  if (!identities.size) return false;
  return [...technicianTrackerJobTechnicianValues(job), ...technicianTrackerJobTechnicianNames(job)]
    .some((value) => identities.has(String(value || '').trim().toLowerCase()));
};

const technicianTrackerJobContext = (job = null) => {
  if (!job) return null;
  const coords = technicianTrackerJobCoords(job);
  return {
    id: technicianTrackerText(job._id, job.id, job.external_id),
    jobNumber: technicianTrackerText(job.jobNumber, job.job_number, job.jobCardNumber, job.job_card_number),
    customerName: technicianTrackerText(job.customerName, job.customer_name, job.companyName),
    serviceName: technicianTrackerText(job.serviceName, job.service_name, job.serviceType, job.service_type),
    address: technicianTrackerText(job.full_address, job.fullAddress, job.address, job.location, job.areaName, job.city),
    scheduledDate: technicianTrackerJobDate(job),
    scheduledTime: technicianTrackerText(job.scheduledTime, job.serviceTime, job.time),
    status: technicianTrackerText(job.status),
    serviceStartTime: technicianTrackerText(job.serviceStartTime, job.service_start_time, job.punchInTime),
    serviceEndTime: technicianTrackerText(job.serviceEndTime, job.service_end_time, job.punchOutTime),
    latitude: coords?.latitude ?? null,
    longitude: coords?.longitude ?? null,
  };
};

const technicianTrackerOperationalState = ({ latest = null, routeSummary = {}, job = null }) => {
  if (job) {
    const status = technicianTrackerJobStatus(job);
    if (['completed', 'closed'].includes(status) || job.serviceEndTime || job.service_end_time || job.punchOutTime) return 'Completed';
    if (['in progress', 'started', 'job started'].includes(status) || job.serviceStartTime || job.service_start_time || job.punchInTime) return 'Job Started';
    const jobCoords = technicianTrackerJobCoords(job);
    if (latest && jobCoords) {
      const distance = technicianTrackerDistanceKm(latest.latitude, latest.longitude, jobCoords.latitude, jobCoords.longitude);
      if (distance !== null && distance <= 0.2) return 'Arrived';
    }
    if ((routeSummary.distanceKm || 0) > 0.05) return 'Travelling';
  }
  if ((routeSummary.distanceKm || 0) > 0.05) return 'Travelling';
  return latest ? 'Idle' : 'Offline';
};

const technicianTrackerDistanceKm = (lat1, lng1, lat2, lng2) => {
  if (!isValidTechnicianCoordinate(lat1, lng1) || !isValidTechnicianCoordinate(lat2, lng2)) return null;
  const earthRadiusKm = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return earthRadiusKm * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
};

const TECHNICIAN_TRACKER_MAX_ACCURACY_METERS = 100;
const TECHNICIAN_TRACKER_DEFAULT_ACCURACY_METERS = 25;
const TECHNICIAN_TRACKER_MIN_MOVEMENT_METERS = 30;
const TECHNICIAN_TRACKER_MAX_NOISE_METERS = 150;

const technicianTrackerAccuracyMeters = (value) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
};

const technicianTrackerMovementFixUsable = (point = {}) => {
  const accuracy = technicianTrackerAccuracyMeters(point.accuracy);
  return accuracy === null || accuracy <= TECHNICIAN_TRACKER_MAX_ACCURACY_METERS;
};

const technicianTrackerMovementThresholdKm = (previous = {}, point = {}) => {
  const previousAccuracy = technicianTrackerAccuracyMeters(previous.accuracy);
  const nextAccuracy = technicianTrackerAccuracyMeters(point.accuracy);
  const combinedAccuracy = (previousAccuracy ?? TECHNICIAN_TRACKER_DEFAULT_ACCURACY_METERS) + (nextAccuracy ?? TECHNICIAN_TRACKER_DEFAULT_ACCURACY_METERS);
  return Math.min(
    TECHNICIAN_TRACKER_MAX_NOISE_METERS,
    Math.max(TECHNICIAN_TRACKER_MIN_MOVEMENT_METERS, combinedAccuracy)
  ) / 1000;
};

const technicianTrackerUnrealisticJump = (previous = {}, next = {}, maxSpeedKmh = 180) => {
  const previousLat = Number(previous.latitude);
  const previousLng = Number(previous.longitude);
  const nextLat = Number(next.latitude);
  const nextLng = Number(next.longitude);
  if (!isValidTechnicianCoordinate(previousLat, previousLng) || !isValidTechnicianCoordinate(nextLat, nextLng)) return false;
  const previousMs = parseTechnicianTrackerTimestampMs(previous.recordedAt || previous.recorded_at || previous.timestamp);
  const nextMs = parseTechnicianTrackerTimestampMs(next.recordedAt || next.recorded_at || next.timestamp);
  if (!Number.isFinite(previousMs) || !Number.isFinite(nextMs) || nextMs <= previousMs) return false;
  const distanceKm = technicianTrackerDistanceKm(previousLat, previousLng, nextLat, nextLng);
  const hours = (nextMs - previousMs) / 3600000;
  return distanceKm !== null && distanceKm > 5 && hours > 0 && (distanceKm / hours) > maxSpeedKmh;
};

const technicianTrackerSummarizeRoute = (points = []) => {
  const ordered = (Array.isArray(points) ? points : [])
    .map((point) => ({
      ...point,
      latitude: Number(point.latitude),
      longitude: Number(point.longitude),
      accuracy: technicianTrackerAccuracyMeters(point.accuracy),
      timestamp: technicianTrackerTimestampValue(point),
    }))
    .filter((point) => isValidTechnicianCoordinate(point.latitude, point.longitude))
    .sort((a, b) => {
      const left = parseTechnicianTrackerTimestampMs(a.timestamp);
      const right = parseTechnicianTrackerTimestampMs(b.timestamp);
      return (Number.isFinite(left) ? left : 0) - (Number.isFinite(right) ? right : 0);
    });
  let anchor = null;
  let distanceKm = 0;
  let movementPoints = 0;
  let stationaryPoints = 0;
  let poorAccuracyPoints = 0;
  let ignoredJumps = 0;
  const movementSegments = [];
  ordered.forEach((point) => {
    if (!technicianTrackerMovementFixUsable(point)) {
      poorAccuracyPoints += 1;
      return;
    }
    if (!anchor) {
      anchor = point;
      return;
    }
    const distance = technicianTrackerDistanceKm(anchor.latitude, anchor.longitude, point.latitude, point.longitude);
    if (technicianTrackerUnrealisticJump(anchor, point)) {
      ignoredJumps += 1;
      anchor = point;
      return;
    }
    const thresholdKm = technicianTrackerMovementThresholdKm(anchor, point);
    if (distance === null || distance <= thresholdKm) {
      stationaryPoints += 1;
      if ((point.accuracy ?? TECHNICIAN_TRACKER_DEFAULT_ACCURACY_METERS) <= (anchor.accuracy ?? TECHNICIAN_TRACKER_DEFAULT_ACCURACY_METERS)) {
        anchor = point;
      }
      return;
    }

    distanceKm += distance;
    movementPoints += 1;
    movementSegments.push({
      from: anchor.timestamp,
      to: point.timestamp,
      distanceKm: Number(distance.toFixed(3))
    });
    anchor = point;
  });
  return {
    distanceKm: Number(distanceKm.toFixed(3)),
    pointCount: ordered.length,
    usablePointCount: ordered.length - poorAccuracyPoints,
    movementPoints,
    stationaryPoints,
    poorAccuracyPoints,
    ignoredJumps,
    movementSegments,
    firstUpdate: technicianTrackerTimestampValue(ordered[0]),
    lastUpdate: technicianTrackerTimestampValue(ordered[ordered.length - 1]),
  };
};

const technicianTrackerBuildGeofenceAlert = ({ technician = {}, latest = null, job = null }) => {
  if (!latest || !job) return null;
  const jobCoords = technicianTrackerJobCoords(job);
  if (!jobCoords) return null;
  const distanceKm = technicianTrackerDistanceKm(Number(latest.latitude), Number(latest.longitude), jobCoords.latitude, jobCoords.longitude);
  if (distanceKm === null) return null;
  const inside = distanceKm <= 0.2;
  return {
    technicianId: technician.technician_id || '',
    employeeCode: technician.employee_code || '',
    technicianName: technician.technician_name || '',
    jobId: technicianTrackerText(job._id, job.id, job.external_id),
    jobNumber: technicianTrackerText(job.jobNumber, job.job_number, job.jobCardNumber, job.job_card_number),
    customerName: technicianTrackerText(job.customerName, job.customer_name, job.companyName),
    event: inside ? 'Arrived' : 'Outside geofence',
    status: inside ? 'inside' : 'outside',
    eventTime: technicianTrackerTimestampValue(latest),
    distanceKm: Number(distanceKm.toFixed(3)),
  };
};

const getTableColumns = async (conn, tableName) => {
  const [rows] = await conn.query(
    `
      SELECT COLUMN_NAME
      FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
    `,
    [tableName]
  );
  return new Set(rows.map((row) => row.COLUMN_NAME));
};

const ensureTableColumns = async (conn, tableName, columns) => {
  const existingColumns = await getTableColumns(conn, tableName);
  for (const column of columns) {
    if (!existingColumns.has(column.name)) {
      await conn.query(`ALTER TABLE ${tableName} ADD COLUMN \`${column.name}\` ${column.definition}`);
    }
  }
};

const ensureIndex = async (conn, tableName, indexName, sql) => {
  const [rows] = await conn.query(
    `
      SELECT COUNT(*) AS count
      FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = ?
        AND INDEX_NAME = ?
    `,
    [tableName, indexName]
  );
  if (!Number(rows[0]?.count || 0)) {
    await conn.query(sql);
  }
};

const liveLocationColumns = [
  { name: 'location_key', definition: 'VARCHAR(128) NULL' },
  { name: 'technician_id', definition: 'VARCHAR(64) NULL' },
  { name: 'employee_code', definition: 'VARCHAR(64) NULL' },
  { name: 'technician_name', definition: 'VARCHAR(191) NULL' },
  { name: 'latitude', definition: 'DECIMAL(10,7) NULL' },
  { name: 'longitude', definition: 'DECIMAL(10,7) NULL' },
  { name: 'accuracy', definition: 'DECIMAL(10,2) NULL' },
  { name: 'address', definition: 'TEXT NULL' },
  { name: 'recorded_at', definition: 'DATETIME NULL' },
  { name: 'source', definition: "VARCHAR(32) NOT NULL DEFAULT 'live'" },
  { name: 'created_at', definition: 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' },
  { name: 'updated_at', definition: 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP' },
];

const historyLocationColumns = liveLocationColumns
  .filter((column) => !['location_key', 'technician_name', 'updated_at'].includes(column.name));

const ensureTechnicianLocationTables = async (conn) => {
  if (process.env.CRM_STARTUP_MODE === 'guarded') return;
  await conn.query(`
    CREATE TABLE IF NOT EXISTS technician_live_locations (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      location_key VARCHAR(128) NOT NULL,
      technician_id VARCHAR(64) NULL,
      employee_code VARCHAR(64) NULL,
      technician_name VARCHAR(191) NULL,
      latitude DECIMAL(10,7) NOT NULL,
      longitude DECIMAL(10,7) NOT NULL,
      accuracy DECIMAL(10,2) NULL,
      address TEXT NULL,
      recorded_at DATETIME NOT NULL,
      source VARCHAR(32) NOT NULL DEFAULT 'live',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uniq_technician_location_key (location_key),
      KEY idx_tech_live_technician_id (technician_id),
      KEY idx_tech_live_employee_code (employee_code),
      KEY idx_tech_live_recorded_at (recorded_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await conn.query(`
    CREATE TABLE IF NOT EXISTS technician_location_history (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      technician_id VARCHAR(64) NULL,
      employee_code VARCHAR(64) NULL,
      latitude DECIMAL(10,7) NOT NULL,
      longitude DECIMAL(10,7) NOT NULL,
      accuracy DECIMAL(10,2) NULL,
      address TEXT NULL,
      recorded_at DATETIME NOT NULL,
      source VARCHAR(32) NOT NULL DEFAULT 'live',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      KEY idx_tech_history_technician_id (technician_id),
      KEY idx_tech_history_employee_code (employee_code),
      KEY idx_tech_history_recorded_at (recorded_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  await ensureTableColumns(conn, 'technician_live_locations', liveLocationColumns);
  await ensureTableColumns(conn, 'technician_location_history', historyLocationColumns);
  await ensureIndex(conn, 'technician_live_locations', 'uniq_technician_location_key', 'ALTER TABLE technician_live_locations ADD UNIQUE KEY uniq_technician_location_key (location_key)');
  await ensureIndex(conn, 'technician_live_locations', 'idx_tech_live_technician_id', 'ALTER TABLE technician_live_locations ADD KEY idx_tech_live_technician_id (technician_id)');
  await ensureIndex(conn, 'technician_live_locations', 'idx_tech_live_employee_code', 'ALTER TABLE technician_live_locations ADD KEY idx_tech_live_employee_code (employee_code)');
  await ensureIndex(conn, 'technician_live_locations', 'idx_tech_live_recorded_at', 'ALTER TABLE technician_live_locations ADD KEY idx_tech_live_recorded_at (recorded_at)');
  await ensureIndex(conn, 'technician_location_history', 'idx_tech_history_technician_id', 'ALTER TABLE technician_location_history ADD KEY idx_tech_history_technician_id (technician_id)');
  await ensureIndex(conn, 'technician_location_history', 'idx_tech_history_employee_code', 'ALTER TABLE technician_location_history ADD KEY idx_tech_history_employee_code (employee_code)');
  await ensureIndex(conn, 'technician_location_history', 'idx_tech_history_recorded_at', 'ALTER TABLE technician_location_history ADD KEY idx_tech_history_recorded_at (recorded_at)');
};

app.post('/api/technicians/location', async (req, res) => {
  if (!security.isAdmin(req.portalUser)) {
    req.body.technicianId = req.portalUser.employeeId;
    req.body.employeeCode = req.portalUser.employeeCode;
    req.body.technicianName = req.portalUser.name;
  }
  const latitude = Number(req.body?.latitude);
  const longitude = Number(req.body?.longitude);
  const hasAccuracy = req.body?.accuracy !== undefined && req.body?.accuracy !== null && String(req.body.accuracy).trim() !== '';
  const numericAccuracy = hasAccuracy ? Number(req.body.accuracy) : null;
  const technicianId = String(req.body?.technicianId || '').trim();
  const employeeCode = String(req.body?.employeeCode || '').trim();
  const technicianName = String(req.body?.technicianName || '').trim();
  const address = String(req.body?.address || '').trim();
  const recordedAt = formatMysqlDateTime(req.body?.recordedAt);
  const locationKey = technicianLocationKey({ technicianId, employeeCode });

  if (!isValidTechnicianCoordinate(latitude, longitude) || !locationKey || (hasAccuracy && (!Number.isFinite(numericAccuracy) || numericAccuracy < 0))) {
    return res.status(400).json({ success: false, error: 'latitude and longitude are required' });
  }

  if (!withMysqlConnection) {
    return res.status(500).json({ success: false, error: 'MySQL is not configured' });
  }

  try {
    await withMysqlConnection(async (conn) => {
      await ensureTechnicianLocationTables(conn);
      const [previousRows] = await conn.query(
        `
          SELECT latitude, longitude, recorded_at
          FROM technician_location_history
          WHERE (technician_id = ? OR employee_code = ?)
          ORDER BY recorded_at DESC, id DESC
          LIMIT 1
        `,
        [technicianId || null, employeeCode || '']
      );
      if (previousRows.length && technicianTrackerUnrealisticJump(previousRows[0], {
        latitude,
        longitude,
        recordedAt,
      })) {
        console.warn('[technician-location] rejected unrealistic GPS jump', {
          technicianId: technicianId || null,
          employeeCode: employeeCode || null,
          recordedAt,
        });
        const error = new Error('GPS_JUMP_REJECTED');
        error.statusCode = 400;
        throw error;
      }
      await conn.query(
        `
          INSERT INTO technician_live_locations
            (location_key, technician_id, employee_code, technician_name, latitude, longitude, accuracy, address, recorded_at, source, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'live', NOW(), NOW())
          ON DUPLICATE KEY UPDATE
            technician_id = VALUES(technician_id),
            employee_code = VALUES(employee_code),
            technician_name = VALUES(technician_name),
            latitude = VALUES(latitude),
            longitude = VALUES(longitude),
            accuracy = VALUES(accuracy),
            address = VALUES(address),
            recorded_at = VALUES(recorded_at),
            source = VALUES(source),
            updated_at = NOW()
        `,
        [
          locationKey,
          technicianId || null,
          employeeCode || null,
          technicianName || null,
          latitude,
          longitude,
          numericAccuracy,
          address || null,
          recordedAt,
        ]
      );
      const [recentDuplicateRows] = await conn.query(
        `
          SELECT id
          FROM technician_location_history
          WHERE (technician_id = ? OR employee_code = ?)
            AND ABS(latitude - ?) < 0.000001
            AND ABS(longitude - ?) < 0.000001
            AND ABS(TIMESTAMPDIFF(SECOND, recorded_at, ?)) <= 120
          ORDER BY recorded_at DESC, id DESC
          LIMIT 1
        `,
        [technicianId || null, employeeCode || '', latitude, longitude, recordedAt]
      );
      if (!recentDuplicateRows.length) {
        await conn.query(
          `
            INSERT INTO technician_location_history
              (technician_id, employee_code, latitude, longitude, accuracy, address, recorded_at, source, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'live', NOW())
          `,
          [
            technicianId || null,
            employeeCode || null,
            latitude,
            longitude,
            numericAccuracy,
            address || null,
            recordedAt,
          ]
        );
      }
    });
    return res.json({ success: true, message: 'Location saved' });
  } catch (error) {
    if (error?.statusCode === 400 && error.message === 'GPS_JUMP_REJECTED') {
      return res.status(400).json({ success: false, error: 'Location rejected', code: 'GPS_JUMP_REJECTED' });
    }
    console.warn('[technician-location] failed to save GPS point:', error.message || error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to save location' });
  }
});

app.get('/api/technicians/live', async (req, res) => {
  if (!withMysqlConnection) return res.json({ success: true, items: [] });

  try {
    const todayIndia = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const jobsForTracker = (canUseMysql() ? await loadJobsFromMysql() : readJsonFile(jobsFile, []))
      .filter((job) => {
        const status = technicianTrackerJobStatus(job);
        if (['deleted', 'cancelled', 'canceled', 'archived'].includes(status)) return false;
        const jobDate = technicianTrackerJobDate(job);
        return !jobDate || jobDate === todayIndia;
      });
    const items = await withMysqlConnection(async (conn) => {
      await ensureTechnicianLocationTables(conn);
      const [rows] = await conn.query(
        `
          SELECT
            e.id AS technician_id,
            e.emp_code AS employee_code,
            e.full_name AS technician_name,
            COALESCE(l.latitude, CASE WHEN a.punch_out_latitude IS NOT NULL THEN a.punch_out_latitude ELSE a.punch_in_latitude END) AS latitude,
            COALESCE(l.longitude, CASE WHEN a.punch_out_longitude IS NOT NULL THEN a.punch_out_longitude ELSE a.punch_in_longitude END) AS longitude,
            COALESCE(l.accuracy, CASE WHEN a.punch_out_location_accuracy IS NOT NULL THEN a.punch_out_location_accuracy ELSE a.punch_in_location_accuracy END) AS accuracy,
            COALESCE(l.address, CASE WHEN a.punch_out_address IS NOT NULL AND a.punch_out_address <> '' THEN a.punch_out_address ELSE a.punch_in_address END) AS address,
            COALESCE(l.recorded_at, a.attendance_time) AS recorded_at,
            DATE_FORMAT(COALESCE(l.recorded_at, a.attendance_time), '%Y-%m-%dT%H:%i:%sZ') AS recorded_at_iso,
            CASE WHEN l.id IS NOT NULL THEN l.source ELSE 'attendance' END AS source,
            a.attendance_status,
            a.check_in_value,
            a.check_out_value,
            a.attendance_date_value,
            a.punch_in_address,
            a.punch_out_address
          FROM employees e
          LEFT JOIN technician_live_locations l
            ON l.technician_id = e.id OR l.employee_code = e.emp_code
          LEFT JOIN (
            SELECT a1.employee_code, a1.punch_in_latitude, a1.punch_in_longitude, a1.punch_in_location_accuracy,
                   a1.punch_in_address, a1.punch_out_latitude, a1.punch_out_longitude,
                   a1.punch_out_location_accuracy, a1.punch_out_address,
                   a1.status AS attendance_status,
                   TIME_FORMAT(a1.check_in, '%H:%i') AS check_in_value,
                   TIME_FORMAT(a1.check_out, '%H:%i') AS check_out_value,
                   DATE_FORMAT(COALESCE(a1.attendance_date, a1.date), '%Y-%m-%d') AS attendance_date_value,
                   COALESCE(a1.updated_at, a1.source_updated_at, a1.created_at, a1.attendance_date, a1.date) AS attendance_time
            FROM attendance a1
            INNER JOIN (
              SELECT employee_code, MAX(id) AS max_id
              FROM attendance
              WHERE ${INDIA_TODAY_ATTENDANCE_SQL}
                AND (
                  (punch_in_latitude IS NOT NULL AND punch_in_longitude IS NOT NULL)
                  OR (punch_out_latitude IS NOT NULL AND punch_out_longitude IS NOT NULL)
                )
              GROUP BY employee_code
            ) latest_attendance ON latest_attendance.max_id = a1.id
          ) a ON a.employee_code = e.emp_code
          WHERE LOWER(COALESCE(e.role, e.role_name, '')) LIKE '%technician%'
             OR LOWER(COALESCE(e.role_name, e.role, '')) LIKE '%technician%'
          ORDER BY recorded_at DESC, e.full_name ASC
          LIMIT 200
        `
      );
      const [routeRows] = await conn.query(
        `
          SELECT id, technician_id, employee_code, latitude, longitude, accuracy, address, recorded_at,
                 DATE_FORMAT(recorded_at, '%Y-%m-%dT%H:%i:%sZ') AS recorded_at_iso,
                 source
          FROM technician_location_history
          WHERE ${INDIA_TODAY_RECORDED_SQL}
          ORDER BY recorded_at ASC, id ASC
          LIMIT 2000
        `
      );
      const routeHistoryByKey = new Map();
      routeRows.forEach((point) => {
        const latitude = Number(point.latitude);
        const longitude = Number(point.longitude);
        if (!isValidTechnicianCoordinate(latitude, longitude)) return;
        const normalizedPoint = {
          id: point.id,
          latitude,
          longitude,
          accuracy: point.accuracy == null ? null : Number(point.accuracy),
          address: point.address || '',
          recordedAt: point.recorded_at,
          recordedAtIso: point.recorded_at_iso || null,
          timestamp: point.recorded_at_iso || point.recorded_at,
          timestampIso: point.recorded_at_iso || null,
          source: point.source || 'live',
        };
        [point.technician_id, point.employee_code].map((value) => String(value || '').trim()).filter(Boolean).forEach((key) => {
          if (!routeHistoryByKey.has(key)) routeHistoryByKey.set(key, []);
          routeHistoryByKey.get(key).push(normalizedPoint);
        });
      });
      return rows.map((row) => {
        const latitude = Number(row.latitude);
        const longitude = Number(row.longitude);
        const hasGps = isValidTechnicianCoordinate(latitude, longitude);
        const routeHistory = routeHistoryByKey.get(String(row.technician_id || '').trim())
          || routeHistoryByKey.get(String(row.employee_code || '').trim())
          || [];
        const routeSummary = technicianTrackerSummarizeRoute(routeHistory);
        const latestPoint = hasGps ? {
          latitude,
          longitude,
          recordedAt: row.recorded_at || null,
          recordedAtIso: row.recorded_at_iso || null,
          timestamp: row.recorded_at_iso || row.recorded_at || null,
          timestampIso: row.recorded_at_iso || null,
        } : null;
        const assignedJob = jobsForTracker.find((job) => technicianTrackerJobMatches(job, row)) || null;
        const geofenceAlert = technicianTrackerBuildGeofenceAlert({ technician: row, latest: latestPoint, job: assignedJob });
        const operationalState = technicianTrackerOperationalState({ latest: latestPoint, routeSummary, job: assignedJob });
        return {
          id: row.technician_id || row.employee_code,
          technicianId: row.technician_id || '',
          technician_id: row.technician_id || '',
          employeeCode: row.employee_code || '',
          emp_code: row.employee_code || '',
          name: row.technician_name || '',
          full_name: row.technician_name || '',
          latitude: hasGps ? latitude : null,
          longitude: hasGps ? longitude : null,
          accuracy: row.accuracy == null ? null : Number(row.accuracy),
          address: row.address || '',
          recordedAt: row.recorded_at || null,
          recordedAtIso: row.recorded_at_iso || null,
          timestamp: row.recorded_at_iso || row.recorded_at || null,
          timestampIso: row.recorded_at_iso || null,
          last_seen: row.recorded_at_iso || row.recorded_at || null,
          lastSeenIso: row.recorded_at_iso || null,
          source: row.source || '',
          isRecent: hasGps ? isRecentTechnicianLocation(row.recorded_at) : false,
          status: hasGps && isRecentTechnicianLocation(row.recorded_at) ? 'Active' : hasGps ? 'Stale' : 'Offline',
          liveState: hasGps && isRecentTechnicianLocation(row.recorded_at) ? 'Live' : hasGps ? 'Stale' : 'Offline',
          movementStatus: operationalState,
          routeSummary,
          assignedJob: technicianTrackerJobContext(assignedJob),
          geofenceAlert,
          attendance: {
            date: row.attendance_date_value || '',
            status: row.attendance_status || '',
            checkIn: row.check_in_value || '',
            checkOut: row.check_out_value || '',
            punchInAddress: row.punch_in_address || '',
            punchOutAddress: row.punch_out_address || '',
          },
          routeHistory,
        };
      });
    });
    return res.json({ success: true, items });
  } catch (error) {
    console.warn('[technician-location] failed to load live tracking:', error.message || error);
    return res.json({ success: true, items: [] });
  }
});

app.get('/api/technicians/:id/route-history', async (req, res) => {
  if (!withMysqlConnection) return res.json({ success: true, items: [] });
  const id = String(req.params?.id || '').trim();
  if (!id) return res.json({ success: true, items: [] });

  try {
    const routeDate = String(req.query?.date || '').trim();
    const selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(routeDate)
      ? routeDate
      : new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const jobsForTracker = (canUseMysql() ? await loadJobsFromMysql() : readJsonFile(jobsFile, []))
      .filter((job) => {
        const status = technicianTrackerJobStatus(job);
        if (['deleted', 'cancelled', 'canceled', 'archived'].includes(status)) return false;
        const jobDate = technicianTrackerJobDate(job);
        return !jobDate || jobDate === selectedDate;
      });
    const items = await withMysqlConnection(async (conn) => {
      await ensureTechnicianLocationTables(conn);
      const params = [id, id];
      let dateWhere = INDIA_TODAY_RECORDED_SQL;
      if (/^\d{4}-\d{2}-\d{2}$/.test(routeDate)) {
        dateWhere = 'DATE(DATE_ADD(recorded_at, INTERVAL 330 MINUTE)) = ?';
        params.push(routeDate);
      }
      const [rows] = await conn.query(
        `
          SELECT id, latitude, longitude, accuracy, address, recorded_at,
                 DATE_FORMAT(recorded_at, '%Y-%m-%dT%H:%i:%sZ') AS recorded_at_iso,
                 source
          FROM technician_location_history
          WHERE (technician_id = ? OR employee_code = ?)
            AND ${dateWhere}
          ORDER BY recorded_at ASC, id ASC
          LIMIT 500
        `,
        params
      );
      return rows
        .map((row) => {
          const latitude = Number(row.latitude);
          const longitude = Number(row.longitude);
          if (!isValidTechnicianCoordinate(latitude, longitude)) return null;
          return {
            id: row.id,
            latitude,
            longitude,
            accuracy: row.accuracy == null ? null : Number(row.accuracy),
            address: row.address || '',
            recordedAt: row.recorded_at,
            recordedAtIso: row.recorded_at_iso || null,
            timestamp: row.recorded_at_iso || row.recorded_at,
            timestampIso: row.recorded_at_iso || null,
            source: row.source || 'live',
          };
        })
        .filter(Boolean);
    });
    const summary = technicianTrackerSummarizeRoute(items);
    const jobStops = jobsForTracker
      .filter((job) => {
        const identities = new Set([id].map((value) => String(value || '').trim().toLowerCase()).filter(Boolean));
        return [...technicianTrackerJobTechnicianValues(job), ...technicianTrackerJobTechnicianNames(job)]
          .some((value) => identities.has(String(value || '').trim().toLowerCase()));
      })
      .map((job) => {
        const context = technicianTrackerJobContext(job);
        if (!context?.latitude || !context?.longitude) return null;
        const nearest = items.reduce((best, point) => {
          const distanceKm = technicianTrackerDistanceKm(Number(point.latitude), Number(point.longitude), context.latitude, context.longitude);
          if (distanceKm === null) return best;
          if (!best || distanceKm < best.distanceKm) return { point, distanceKm };
          return best;
        }, null);
        return {
          ...context,
          nearestUpdate: technicianTrackerTimestampValue(nearest?.point),
          distanceKm: nearest ? Number(nearest.distanceKm.toFixed(3)) : null,
          status: nearest && nearest.distanceKm <= 0.2 ? 'visited' : 'not-reached',
        };
      })
      .filter(Boolean);
    return res.json({ success: true, items, summary, jobStops });
  } catch (error) {
    console.warn('[technician-location] failed to load route history:', error.message || error);
    return res.json({ success: true, items: [] });
  }
});

app.post('/api/upload', upload.single('image'), security.validateUploadedFiles, (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  res.json({ imageUrl: `${resolveServerOrigin(req)}/uploads/${req.file.filename}` });
});

app.use((error, req, res, next) => {
  if (!error) return next();
  if (error.message === 'CORS origin denied') {
    return res.status(403).json({ error: 'Origin is not allowed' });
  }
  if ([400, 413].includes(Number(error.status))) return res.status(Number(error.status)).json({ error: Number(error.status) === 413 ? 'Request too large' : 'Invalid request' });
  if (Number(error.status) === 404) {
    return res.status(404).json({ error: 'Not found' });
  }
  if (error instanceof multer.MulterError) {
    return res.status(400).json({ error: 'Upload rejected: check file type and size' });
  }
  console.error('Unhandled request error:', error && error.stack ? error.stack : error);
  return res.status(500).json({ error: 'Internal server error' });
});

let serverInstance = null;
const PORTAL_JSON_SNAPSHOT_INTERVAL_MS = Math.max(30000, Number(process.env.PORTAL_JSON_SNAPSHOT_INTERVAL_MS || 60000));

const startPortalJsonSnapshotSync = () => {
  if (global.__PORTAL_JSON_SNAPSHOT_TIMER__ || !canUseMysql()) return;
  global.__PORTAL_JSON_SNAPSHOT_TIMER__ = setInterval(() => schedulePortalJsonSnapshotSync(0), PORTAL_JSON_SNAPSHOT_INTERVAL_MS);
  if (typeof global.__PORTAL_JSON_SNAPSHOT_TIMER__.unref === 'function') {
    global.__PORTAL_JSON_SNAPSHOT_TIMER__.unref();
  }
};

const listenOnce = () => {
  if (global.__SKUAS_SERVER_LISTENING__ || serverInstance) {
    console.warn('SERVER LISTEN SKIPPED: already listening in this process');
    return serverInstance;
  }

  global.__SKUAS_SERVER_LISTENING__ = true;
  serverInstance = app.listen(PORT, '0.0.0.0', () => {
    startGuardedMarketingScheduler?.();
  });

  serverInstance.on('error', (error) => {
    global.__SKUAS_SERVER_LISTENING__ = false;
    console.error('SERVER LISTEN ERROR:', error && error.stack ? error.stack : error);
    if (guardedStartup) {
      process.exitCode = 1;
      void pool.end();
    }
  });

  return serverInstance;
};

const startServer = async () => {
  if (global.__SKUAS_STARTUP_RUNNING__) {
    console.warn('SERVER STARTUP SKIPPED: startup already running in this process');
    return;
  }

  global.__SKUAS_STARTUP_RUNNING__ = true;
  if (guardedStartup) {
    if (!canUseMysql()) throw new StartupSafetyError('MySQL configuration is required');
    try {
      privateDocuments.validateStorage();
    } catch {
      throw new StartupSafetyError('Private document storage or signing configuration is unavailable');
    }
    guardedEmployees = await validateStartupSchema(pool, readEmployeesForMirror);
    console.info('GUARDED STARTUP READY: schema validated. Automatic migrations and maintenance snapshots are suspended.');
    console.info(resumeGuardedScheduledMarketing
      ? 'Scheduled WhatsApp will resume after listening'
      : 'Scheduled WhatsApp is suspended');
    listenOnce();
    return;
  }
  if (canUseMysql()) {
    try {
      await runAutoMigrations(pool);
      await cleanupDeprecatedSettingsStorage();
      const backfillResult = await backfillBankBalancesFromInvoices();
      if (backfillResult?.skipped) {
        console.log(`BANK BALANCE BACKFILL SKIPPED: ${backfillResult.reason}`);
      } else {
        console.log(`BANK BALANCE BACKFILL COMPLETED: invoices=${backfillResult.invoiceCount || 0}`);
      }
      startPortalJsonSnapshotSync();
    } catch (error) {
      console.error('AUTO MIGRATION STARTUP ERROR:', error && error.stack ? error.stack : error);
    }
  } else {
    console.warn('AUTO MIGRATION SKIPPED: MySQL is not configured.');
    try {
      await cleanupDeprecatedSettingsStorage();
      const backfillResult = await backfillBankBalancesFromInvoices();
      if (backfillResult?.skipped) {
        console.log(`BANK BALANCE BACKFILL SKIPPED: ${backfillResult.reason}`);
      } else {
        console.log(`BANK BALANCE BACKFILL COMPLETED: invoices=${backfillResult.invoiceCount || 0}`);
      }
    } catch (error) {
      console.error('SETTINGS CLEANUP STARTUP ERROR:', error && error.stack ? error.stack : error);
    }
  }

  listenOnce();
};

startServer().catch(async (error) => {
  if (guardedStartup) {
    console.error('GUARDED STARTUP ABORTED:', error instanceof StartupSafetyError ? error.message : 'Database validation or employee read failed');
    process.exitCode = 1;
    await pool.end();
    return;
  }
  console.error('SERVER STARTUP ERROR:', error && error.stack ? error.stack : error);
  listenOnce();
});
