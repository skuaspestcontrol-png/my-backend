const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { signToken, verifyToken } = require('./portalAuth');

const LINK_LIFETIME_MS = 15 * 60 * 1000;
const STORAGE_LIFETIME_MS = LINK_LIFETIME_MS + 5 * 60 * 1000;
const PROVIDER_ROUTE = '/api/public/whatsapp-pdfs';
const ATTACHMENT_ID = /^[a-f0-9]{48}$/;
const PURPOSES = new Set(['invoice', 'salary-slip']);

function contains(root, file) {
  const relative = path.relative(root, file);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

// Resolve existing symlinks even when the configured directory has yet to be created.
function canonicalPath(file) {
  try {
    return fs.realpathSync(file);
  } catch (error) {
    const parent = path.dirname(file);
    if (error.code !== 'ENOENT' || parent === file) throw error;
    return path.join(canonicalPath(parent), path.basename(file));
  }
}

function ensurePrivateDirectory(directory) {
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return checkPrivateDirectory(directory);
}

function checkPrivateDirectory(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) {
    throw new Error('Private document directory has unsafe permissions');
  }
  return directory;
}

function noStore(res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function isLegacyDocument(file) {
  const parts = file.toLowerCase().split(/[\\/]+/);
  return /^whatsapp-(invoice|salary-slip)-.*\.pdf$/.test(parts.at(-1)) || parts.includes('salary-slips');
}

function createPrivateDocuments({ root, exposedRoots, secret }) {
  const configuredRoot = path.resolve(root);
  const servedRoots = exposedRoots.filter(Boolean).map(directory => path.resolve(directory));
  const key = String(secret || '').length >= 32
    ? crypto.createHmac('sha256', secret).update('whatsapp-private-pdf-v1').digest('hex')
    : null;
  let cleanupTimer;

  function docsRoot({ create = true } = {}) {
    const parent = canonicalPath(path.dirname(configuredRoot));
    const directory = path.join(parent, path.basename(configuredRoot));
    const publicRoots = servedRoots.flatMap(served => [served, canonicalPath(served)]);
    if (publicRoots.some(served => contains(served, directory) || contains(directory, served))) {
      throw new Error('Private document storage overlaps public storage');
    }
    return create ? ensurePrivateDirectory(directory) : checkPrivateDirectory(directory);
  }

  function validateStorage() {
    if (!key) throw new Error('Private document signing is unavailable');
    const directory = docsRoot({ create: false });
    fs.accessSync(directory, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    for (const name of ['provider-pdfs', 'salary-slips']) {
      const child = path.join(directory, name);
      try {
        checkPrivateDirectory(child);
        fs.accessSync(child, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }

  function cleanup(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !ATTACHMENT_ID.test(path.basename(entry.name, '.pdf')) || !entry.name.endsWith('.pdf')) continue;
      const file = path.join(directory, entry.name);
      try {
        if (fs.lstatSync(file).mtimeMs < Date.now() - STORAGE_LIFETIME_MS) fs.unlinkSync(file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }

  function createProviderUrl({ origin, purpose, bytes }) {
    if (!key || !PURPOSES.has(purpose)) throw new Error('Private attachment signing is unavailable');
    if (!Buffer.isBuffer(bytes) || bytes.subarray(0, 5).toString() !== '%PDF-') {
      throw new Error('Private attachment must be a PDF');
    }
    const id = crypto.randomBytes(24).toString('hex');
    const url = new URL(`${PROVIDER_ROUTE}/${purpose}/${id}.pdf`, origin);
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new Error('Public server origin is not configured for WhatsApp attachments.');
    }
    const directory = ensurePrivateDirectory(path.join(docsRoot(), 'provider-pdfs'));
    if (!cleanupTimer) {
      cleanup(directory);
      cleanupTimer = setInterval(() => {
        try {
          cleanup(path.join(docsRoot(), 'provider-pdfs'));
        } catch {
          // Signed access expires independently of storage cleanup.
        }
      }, LINK_LIFETIME_MS);
      cleanupTimer.unref();
    }
    fs.writeFileSync(path.join(directory, id + '.pdf'), bytes, { flag: 'wx', mode: 0o600 });
    const now = Date.now();
    url.searchParams.set('ticket', signToken({ id, role: 'whatsapp-pdf', purpose, iat: now, exp: now + LINK_LIFETIME_MS }, key));
    return url.toString();
  }

  function serveProviderPdf(req, res) {
    noStore(res);
    const { purpose, id } = req.params;
    const ticket = req.query.ticket;
    const payload = key && typeof ticket === 'string' ? verifyToken(ticket, key) : null;
    if (!ATTACHMENT_ID.test(id) || !PURPOSES.has(purpose) || payload?.purpose !== purpose
      || payload.id !== id || payload.role !== 'whatsapp-pdf' || payload.exp - payload.iat > LINK_LIFETIME_MS) {
      return res.sendStatus(404);
    }
    let handle;
    try {
      const directory = checkPrivateDirectory(path.join(docsRoot({ create: false }), 'provider-pdfs'));
      handle = fs.openSync(path.join(directory, id + '.pdf'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(handle);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) return res.sendStatus(404);
      const buffer = fs.readFileSync(handle);
      if (buffer.subarray(0, 5).toString() !== '%PDF-') return res.sendStatus(404);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'attachment; filename="attachment.pdf"');
      return res.send(buffer);
    } catch {
      return res.sendStatus(404);
    } finally {
      if (handle !== undefined) fs.closeSync(handle);
    }
  }

  function writeSalarySlip(recordKey, bytes) {
    if (!recordKey) throw new Error('Salary slip record identity is required');
    const directory = ensurePrivateDirectory(path.join(docsRoot(), 'salary-slips'));
    const id = crypto.createHash('sha256').update(recordKey).digest('hex');
    const file = path.join(directory, id + '.pdf');
    const pending = path.join(directory, crypto.randomUUID() + '.tmp');
    const handle = fs.openSync(pending, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(handle, bytes);
      } finally {
        fs.closeSync(handle);
      }
      fs.renameSync(pending, file);
    } catch (error) {
      fs.rmSync(pending, { force: true });
      throw error;
    }
  }

  function protectStatic(directory) {
    const served = path.resolve(directory);
    return (req, res, next) => {
      if (!['GET', 'HEAD'].includes(req.method)) return next();
      const deny = () => { noStore(res); return res.sendStatus(404); };
      let name;
      try { name = decodeURIComponent(req.path); } catch { return deny(); }
      if (name.includes('\0') || isLegacyDocument(name)) return deny();
      const file = path.resolve(served, '.' + name);
      if (!contains(served, file)) return deny();
      fs.realpath(file, (error, resolved) => {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return next();
        if (error || isLegacyDocument(resolved)) return deny();
        if (contains(configuredRoot, resolved)) return deny();
        try {
          const canonicalRoot = path.join(canonicalPath(path.dirname(configuredRoot)), path.basename(configuredRoot));
          if (contains(canonicalRoot, resolved)) return deny();
        } catch {
          // An unavailable private root cannot issue a delivery ticket.
        }
        return next();
      });
    };
  }

  return { createProviderUrl, serveProviderPdf, protectStatic, writeSalarySlip, validateStorage };
}

// Providers can reflect the request in response text. Keep bearer capabilities server-side.
function redactProviderLinks(value, links) {
  const tokens = links.filter(Boolean).map(link => new URL(link).searchParams).flatMap(params => [
    params.get('ticket'), params.get('share')
  ]).filter(Boolean);
  function redact(entry) {
    if (typeof entry === 'string') return tokens.reduce((text, token) => text.replaceAll(token, '[redacted]'), entry);
    if (Array.isArray(entry)) return entry.map(redact);
    if (entry && typeof entry === 'object') {
      return Object.fromEntries(Object.entries(entry).map(([name, content]) => [redact(name), redact(content)]));
    }
    return entry;
  }
  return redact(value);
}

module.exports = { createPrivateDocuments, PROVIDER_ROUTE, redactProviderLinks };
