const http = require('http');
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();
const { Pool } = require('pg');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error('DATABASE_URL is required. Example: postgres://user:password@host:5432/database');
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false }
});

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}

function json(res, status, payload) {
  send(res, status, JSON.stringify(payload), { 'Content-Type': TYPES['.json'] });
}

function isAuthed(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;

  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const splitAt = decoded.indexOf(':');
  if (splitAt === -1) return false;

  const user = decoded.slice(0, splitAt);
  const pass = decoded.slice(splitAt + 1);
  return user === ADMIN_USER && pass === ADMIN_PASSWORD;
}

function requireAuth(req, res) {
  if (isAuthed(req)) return true;
  send(res, 401, 'Authentication required', {
    'WWW-Authenticate': 'Basic realm="RBHOOD Admin"',
    'Content-Type': 'text/plain; charset=utf-8'
  });
  return false;
}

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS leads (
      id UUID PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      telegram TEXT,
      experience TEXT,
      message TEXT,
      source TEXT,
      page TEXT,
      ip TEXT,
      user_agent TEXT
    );
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS leads_created_at_idx ON leads (created_at DESC);');
}

function mapLead(row) {
  return {
    id: row.id,
    createdAt: row.created_at,
    name: row.name,
    phone: row.phone,
    telegram: row.telegram,
    experience: row.experience,
    message: row.message,
    source: row.source,
    page: row.page,
    ip: row.ip,
    userAgent: row.user_agent
  };
}

async function readLeads() {
  const result = await pool.query(`
    SELECT id, created_at, name, phone, telegram, experience, message, source, page, ip, user_agent
    FROM leads
    ORDER BY created_at DESC
  `);
  return result.rows.map(mapLead);
}

async function createLead(lead) {
  const result = await pool.query(
    `
      INSERT INTO leads (
        id, created_at, name, phone, telegram, experience, message, source, page, ip, user_agent
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING id, created_at
    `,
    [
      lead.id,
      lead.createdAt,
      lead.name,
      lead.phone,
      lead.telegram,
      lead.experience,
      lead.message,
      lead.source,
      lead.page,
      lead.ip,
      lead.userAgent
    ]
  );
  return mapLead(result.rows[0]);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      throw new Error('Payload too large');
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString('utf8');
}

function clean(value, limit = 500) {
  return String(value || '').trim().slice(0, limit);
}

async function handleLeadCreate(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    json(res, 400, { ok: false, error: 'Invalid JSON' });
    return;
  }

  const lead = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    name: clean(payload.name, 120),
    phone: clean(payload.phone, 80),
    telegram: clean(payload.telegram, 80),
    experience: clean(payload.experience, 120),
    message: clean(payload.message, 1000),
    source: clean(payload.source || 'landing', 80),
    page: clean(req.headers.referer || '', 300),
    ip: clean(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '', 120),
    userAgent: clean(req.headers['user-agent'] || '', 300)
  };

  if (!lead.name || !lead.phone) {
    json(res, 422, { ok: false, error: 'Name and phone are required' });
    return;
  }

  const saved = await createLead(lead);
  json(res, 201, { ok: true, lead: { id: saved.id, createdAt: saved.createdAt } });
}

async function serveFile(req, res, requestedPath) {
  const safePath = path.normalize(requestedPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(ROOT, safePath);

  if (!filePath.startsWith(ROOT)) {
    send(res, 403, 'Forbidden', { 'Content-Type': 'text/plain; charset=utf-8' });
    return;
  }

  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new Error('Not a file');
    const ext = path.extname(filePath).toLowerCase();
    const body = await fs.readFile(filePath);
    send(res, 200, body, { 'Content-Type': TYPES[ext] || 'application/octet-stream' });
  } catch {
    send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'POST' && url.pathname === '/api/leads') {
      await handleLeadCreate(req, res);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/leads') {
      if (!requireAuth(req, res)) return;
      json(res, 200, { ok: true, leads: await readLeads() });
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/admin' || url.pathname === '/admin.html')) {
      if (!requireAuth(req, res)) return;
      await serveFile(req, res, 'admin.html');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      await serveFile(req, res, 'Landing.html');
      return;
    }

    if (req.method === 'GET') {
      await serveFile(req, res, decodeURIComponent(url.pathname.slice(1)));
      return;
    }

    send(res, 405, 'Method not allowed', { 'Content-Type': 'text/plain; charset=utf-8' });
  } catch (error) {
    console.error(error);
    json(res, 500, { ok: false, error: 'Server error' });
  }
});

initDb()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`RBHOOD site: http://localhost:${PORT}`);
      console.log(`Admin panel: http://localhost:${PORT}/admin`);
      console.log(`Login: ${ADMIN_USER} / ${ADMIN_PASSWORD}`);
      console.log('Database: PostgreSQL connected');
    });
  })
  .catch(error => {
    console.error('PostgreSQL connection failed');
    console.error(error);
    process.exit(1);
  });
