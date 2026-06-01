/**
 * NDHSCCI St. Albert Library System
 * Backend Server — Express + JSON file database
 */

const express = require('express');
const fs      = require('fs');
const path    = require('path');
const cors    = require('cors');
const os      = require('os');

const app        = express();
const PORT       = 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR   = path.join(__dirname, 'data');
const DB_FILE    = path.join(DATA_DIR, 'db.json');
const PHOTOS_DIR = path.join(DATA_DIR, 'photos');

// ── Get local network IP ─────────────────────────────────────────
function getLocalIP() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}

// ── Ensure folders exist ─────────────────────────────────────────
[DATA_DIR, PHOTOS_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

// ── One-time migration: strip base64 photos from db.json ─────────
// Older versions stored photos inside student records, making db.json
// very large. This runs once at startup and moves any embedded photos
// to /data/photos/ so the DB stays small.
(function migratePhotos() {
  try {
    if (!fs.existsSync(DB_FILE)) return;
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (!db.students) return;
    let migrated = 0;
    db.students = db.students.map(s => {
      if (!s.photo) return s;
      try {
        const base64 = s.photo.replace(/^data:image\/\w+;base64,/, '');
        const ext    = (s.photo.match(/^data:image\/(\w+);/) || [])[1] || 'jpg';
        const dest   = path.join(PHOTOS_DIR, `${s.studentNumber}.${ext}`);
        if (!fs.existsSync(dest)) {
          fs.writeFileSync(dest, Buffer.from(base64, 'base64'));
        }
        migrated++;
      } catch {}
      const { photo, ...rest } = s;
      return rest;
    });
    if (migrated > 0) {
      fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
      console.log(`[MIGRATION] Moved ${migrated} embedded photo(s) from db.json → ${PHOTOS_DIR}`);
    }
  } catch (e) {
    console.warn('[MIGRATION] Photo migration skipped:', e.message);
  }
})();

// ── DB helpers (with in-memory cache) ────────────────────────────
// Cache the parsed DB in memory so we don't re-read + re-parse the
// file on every single HTTP request.  The cache is invalidated on
// every write, and lazy-loaded on the next read.
let _dbCache = null;

function readDB() {
  if (_dbCache) return _dbCache;
  if (!fs.existsSync(DB_FILE)) {
    const blank = { students:[], archived:[], graduates:[], activity:[], claimed:[], settings:{}, scanLog:[] };
    writeDB(blank);
    return blank;
  }
  const raw = fs.readFileSync(DB_FILE, 'utf8');
  let d;
  try { d = JSON.parse(raw); }
  catch(e) {
    // File is corrupt — back it up and throw so callers never write empty data over it
    const bak = DB_FILE + '.corrupt.' + Date.now();
    fs.copyFileSync(DB_FILE, bak);
    console.error(`[DB ERROR] db.json is corrupt — backed up to ${bak}`);
    throw new Error('db_corrupt');
  }
  d.students  = d.students  || [];
  d.archived  = d.archived  || [];
  d.graduates = d.graduates || [];
  d.activity  = d.activity  || [];
  d.claimed   = d.claimed   || [];
  d.settings  = d.settings  || {};
  d.scanLog   = d.scanLog   || [];
  _dbCache = d;
  return d;
}

function writeDB(data) {
  // Strip any embedded photos that may have leaked in — never store
  // base64 images inside db.json (they belong in /data/photos/).
  if (data.students) {
    data.students = data.students.map(s => {
      if (!s.photo) return s;
      const { photo, ...rest } = s;
      return rest;
    });
  }
  _dbCache = data;
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// ── Middleware ───────────────────────────────────────────────────
app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.static(PUBLIC_DIR));

// Serve student photos as static files — avoids embedding them in db.json
app.use('/photos', express.static(PHOTOS_DIR));

// ── Request timeout (20 s) ───────────────────────────────────────
// Prevents hung requests from blocking the event loop indefinitely.
app.use((req, res, next) => {
  const t = setTimeout(() => {
    if (!res.headersSent) {
      console.warn(`[TIMEOUT] ${req.method} ${req.path} exceeded 20s`);
      res.status(503).json({ error: 'Request timed out. The server may be busy — please try again.' });
    }
  }, 20_000);
  res.on('finish', () => clearTimeout(t));
  res.on('close',  () => clearTimeout(t));
  next();
});

// ════════════════════════════════════════════════════════════════
//  AUTH  — server-side login verification + rate limiting
// ════════════════════════════════════════════════════════════════

// In-memory login attempt tracker  { ip -> { count, lockedUntil } }
const loginAttempts = {};
const MAX_ATTEMPTS  = 5;      // lock after 5 wrong tries
const LOCK_MS       = 5 * 60 * 1000; // 5-minute lockout

// Prune expired entries every 10 minutes so the map never grows unbounded
setInterval(() => {
  const now = Date.now();
  for (const ip of Object.keys(loginAttempts)) {
    if (loginAttempts[ip].lockedUntil < now) delete loginAttempts[ip];
  }
}, 10 * 60 * 1000);

function getClientIp(req) {
  return (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
}

// POST /api/auth/login  — verifies username+password, never exposes password to browser
app.post('/api/auth/login', (req, res) => {
  const ip  = getClientIp(req);
  const now = Date.now();
  const rec = loginAttempts[ip] || { count: 0, lockedUntil: 0 };

  // Check lockout
  if (rec.lockedUntil > now) {
    const secsLeft = Math.ceil((rec.lockedUntil - now) / 1000);
    return res.status(429).json({ error: `Too many failed attempts. Try again in ${secsLeft}s.` });
  }

  const { username, password } = req.body;
  const db   = readDB();
  const cred = db.settings['admin-credentials']
    ? JSON.parse(db.settings['admin-credentials'])
    : { username: 'admin', password: 'admin123' };

  if (
    typeof username === 'string' && typeof password === 'string' &&
    username.trim() === cred.username.trim() &&
    password         === cred.password
  ) {
    // Success — clear attempt counter
    delete loginAttempts[ip];
    console.log(`[AUTH] Admin login from ${ip}`);
    return res.json({ ok: true });
  }

  // Failed — increment counter
  rec.count += 1;
  if (rec.count >= MAX_ATTEMPTS) {
    rec.lockedUntil = now + LOCK_MS;
    rec.count       = 0;
    console.warn(`[AUTH] IP ${ip} locked out after ${MAX_ATTEMPTS} failed attempts`);
  }
  loginAttempts[ip] = rec;
  const attemptsLeft = MAX_ATTEMPTS - rec.count;
  return res.status(401).json({
    error: attemptsLeft > 0
      ? `Incorrect credentials. ${attemptsLeft} attempt${attemptsLeft===1?'':'s'} remaining.`
      : 'Account locked. Try again in 5 minutes.',
  });
});

// POST /api/auth/change-credentials  — change username and/or password
app.post('/api/auth/change-credentials', (req, res) => {
  const ip  = getClientIp(req);
  const now = Date.now();
  const rec = loginAttempts[ip] || { count: 0, lockedUntil: 0 };

  if (rec.lockedUntil > now) {
    const secsLeft = Math.ceil((rec.lockedUntil - now) / 1000);
    return res.status(429).json({ error: `Too many failed attempts. Try again in ${secsLeft}s.` });
  }

  const { currentPassword, newUsername, newPassword } = req.body;
  const db   = readDB();
  const cred = db.settings['admin-credentials']
    ? JSON.parse(db.settings['admin-credentials'])
    : { username: 'admin', password: 'admin123' };

  // Verify current password
  if (!currentPassword || currentPassword !== cred.password) {
    rec.count += 1;
    if (rec.count >= MAX_ATTEMPTS) {
      rec.lockedUntil = now + LOCK_MS;
      rec.count = 0;
    }
    loginAttempts[ip] = rec;
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }

  // Apply changes
  if (newUsername && newUsername.trim()) cred.username = newUsername.trim();
  if (newPassword && newPassword.length >= 4) cred.password = newPassword;
  else if (newPassword && newPassword.length < 4) {
    return res.status(400).json({ error: 'New password must be at least 4 characters.' });
  }

  db.settings['admin-credentials'] = JSON.stringify(cred);
  writeDB(db);
  delete loginAttempts[ip];
  console.log(`[AUTH] Credentials updated by ${ip}`);
  res.json({ ok: true });
});

// POST /api/auth/change-pin  — change the 4-digit admin panel PIN
app.post('/api/auth/change-pin', (req, res) => {
  const { currentPin, newPin } = req.body;
  const db  = readDB();
  const savedPin = db.settings['admin-pin'] || '1234';

  if (!currentPin || currentPin !== savedPin) {
    return res.status(401).json({ error: 'Current PIN is incorrect.' });
  }
  if (!newPin || !/^\d{4}$/.test(newPin)) {
    return res.status(400).json({ error: 'New PIN must be exactly 4 digits.' });
  }

  db.settings['admin-pin'] = newPin;
  writeDB(db);
  console.log(`[AUTH] Admin PIN changed`);
  res.json({ ok: true });
});

// POST /api/auth/skip  — verifies the admin registration-skip code server-side
// The actual code is NEVER sent to the browser.
app.post('/api/auth/skip', (req, res) => {
  const ip  = getClientIp(req);
  const now = Date.now();
  const rec = loginAttempts[`skip_${ip}`] || { count: 0, lockedUntil: 0 };

  if (rec.lockedUntil > now) {
    const secsLeft = Math.ceil((rec.lockedUntil - now) / 1000);
    return res.status(429).json({ error: `Too many attempts. Try again in ${secsLeft}s.` });
  }

  const { code } = req.body;
  const db        = readDB();
  // Admin skip code is stored in settings; falls back to a hard default only on server
  const skipCode  = db.settings['admin-skip-code'] || 'admin2025';

  if (typeof code === 'string' && code === skipCode) {
    delete loginAttempts[`skip_${ip}`];
    return res.json({ ok: true });
  }

  rec.count += 1;
  if (rec.count >= MAX_ATTEMPTS) {
    rec.lockedUntil = now + LOCK_MS;
    rec.count       = 0;
  }
  loginAttempts[`skip_${ip}`] = rec;
  return res.status(401).json({ error: 'Incorrect code.' });
});

// ════════════════════════════════════════════════════════════════
//  SERVER INFO  (used by app to show network URL)
// ════════════════════════════════════════════════════════════════
app.get('/api/server-info', (req, res) => {
  const ip = getLocalIP();
  res.json({ ip, port: PORT, networkUrl: `http://${ip}:${PORT}` });
});

// GET /api/auth/admin-pin — returns the current admin PIN (protected by same network trust)
app.get('/api/auth/admin-pin', (req, res) => {
  const db = readDB();
  res.json({ pin: db.settings['admin-pin'] || '1234' });
});

// GET /api/ping — used by scan-in.html to auto-detect the server on the LAN
app.get('/api/ping', (req, res) => {
  res.json({ ok: true, server: 'st-albert-library' });
});

// GET /api/debug/sync — shows what the server currently has stored (for troubleshooting)
app.get('/api/debug/sync', (req, res) => {
  try {
    const db    = readDB();
    const blobs = readBlobs();
    const clrRaw = blobs['clearance-list'] || db.settings['clearance-list'];
    let clrCount = 0;
    try { clrCount = clrRaw ? JSON.parse(clrRaw).length : 0; } catch {}
    const credsRaw = db.settings['admin-credentials'];
    let credsUser = null;
    try { credsUser = credsRaw ? JSON.parse(credsRaw).username : null; } catch {}
    res.json({
      students:        db.students?.length ?? 0,
      clearances:      clrCount,
      scanLog:         db.scanLog?.length  ?? 0,
      claimed:         db.claimed?.length  ?? 0,
      hasCredentials:  !!credsRaw,
      credentialsUser: credsUser,
      settingsKeys:    Object.keys(db.settings || {}),
      blobKeys:        Object.keys(blobs || {}),
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ════════════════════════════════════════════════════════════════
//  STUDENTS
// ════════════════════════════════════════════════════════════════

// ── Photo URL cache ───────────────────────────────────────────────
// Build a map of studentNumber → photoUrl once from the photos folder.
// Rebuilding on every request caused 1,400+ fs.existsSync() calls per
// GET /api/students which was the main source of slowness.
let _photoCache = null;

function buildPhotoCache() {
  _photoCache = {};
  try {
    const files = fs.readdirSync(PHOTOS_DIR);
    for (const f of files) {
      const ext  = path.extname(f).slice(1).toLowerCase();
      const base = path.basename(f, '.' + ext);
      // Only keep the first match per student number (jpg preferred order)
      if (!_photoCache[base]) {
        _photoCache[base] = `/photos/${f}?t=${fs.statSync(path.join(PHOTOS_DIR, f)).mtimeMs}`;
      }
    }
  } catch (_) {}
}

function findPhotoUrl(studentNumber) {
  if (!studentNumber) return null;
  if (!_photoCache) buildPhotoCache();
  return _photoCache[studentNumber] || null;
}

function invalidatePhotoCache() {
  _photoCache = null;
}

// Delete ALL existing photo files for a student number (all extensions)
// so that uploading a new photo never leaves stale old-extension files.
function deleteOldPhotos(studentNumber) {
  if (!studentNumber) return;
  for (const ext of ['jpg', 'jpeg', 'png', 'webp']) {
    const p = path.join(PHOTOS_DIR, `${studentNumber}.${ext}`);
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
  }
}

app.get('/api/students', (req, res) => {
  // Strip embedded base64 photos — they are served as static files via /photos/.
  // Add photoUrl so the frontend knows where to load the image from disk.
  if (!_photoCache) buildPhotoCache();
  const students = readDB().students.map(({ photo, photoUrl: stalePhotoUrl, ...s }) => {
    const photoUrl = findPhotoUrl(s.studentNumber);
    return photoUrl ? { ...s, photoUrl } : s;
  });
  res.json(students);
});

app.post('/api/students', (req, res) => {
  const db = readDB();
  const s  = req.body;
  if (db.students.find(x => x.studentNumber === s.studentNumber))
    return res.status(400).json({ error: 'duplicate' });

  // Save photo to disk immediately and remove it from the DB record.
  // The photo is then served via the static /photos/ route.
  if (s.photo && s.studentNumber) {
    try {
      const base64 = s.photo.replace(/^data:image\/\w+;base64,/, '');
      if (base64 && base64.length > 100 && base64 !== 'null' && base64 !== 'undefined') {
        const ext    = (s.photo.match(/^data:image\/(\w+);/) || [])[1] || 'jpg';
        deleteOldPhotos(s.studentNumber);
        fs.writeFileSync(path.join(PHOTOS_DIR, `${s.studentNumber}.${ext}`), Buffer.from(base64, 'base64'));
        invalidatePhotoCache();
      }
    } catch (e) { console.warn('[PHOTO] Failed to save photo for', s.studentNumber, e.message); }
  }
  const { photo, ...studentData } = s;
  const student = { ...studentData, id: studentData.id || newId() };
  db.students.push(student);
  writeDB(db);
  res.json({ ok: true, id: student.id });
});

app.get('/api/students/lookup/:num', (req, res) => {
  if (!_photoCache) buildPhotoCache();
  const db  = readDB();
  const num = decodeURIComponent(req.params.num).toUpperCase().trim();
  const raw = db.students.find(x => x.studentNumber.toUpperCase().trim() === num);
  if (!raw) return res.status(404).json({ error: 'Not found' });
  // Strip embedded base64 photo (same as GET /api/students) and attach photoUrl
  const { photo, photoUrl: stalePhotoUrl, ...s } = raw;
  const photoUrl = findPhotoUrl(s.studentNumber);
  res.json(photoUrl ? { ...s, photoUrl } : s);
});

app.put('/api/students/:id', (req, res) => {
  const db  = readDB();
  const idx = db.students.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });

  // If a new photo was sent, persist it to disk and keep it out of db.json.
  const { photo, photoUrl, ...updateData } = req.body;
  if (photo) {
    const num = updateData.studentNumber || db.students[idx].studentNumber;
    if (num) {
      try {
        const base64 = photo.replace(/^data:image\/\w+;base64,/, '');
        if (base64 && base64.length > 100 && base64 !== 'null' && base64 !== 'undefined') {
          const ext    = (photo.match(/^data:image\/(\w+);/) || [])[1] || 'jpg';
          deleteOldPhotos(num);
          fs.writeFileSync(path.join(PHOTOS_DIR, `${num}.${ext}`), Buffer.from(base64, 'base64'));
          invalidatePhotoCache();
        }
      } catch (e) { console.warn('[PHOTO] Failed to save photo for', num, e.message); }
    }
  }
  const merged = { ...db.students[idx], ...updateData };
  // Delete any key the client explicitly set to null (e.g. inactiveStatus on restore)
  Object.keys(merged).forEach(k => { if (merged[k] === null) delete merged[k]; });
  db.students[idx] = merged;
  writeDB(db);
  res.json({ ok: true });
});

app.delete('/api/students/:id', (req, res) => {
  const db  = readDB();
  const idx = db.students.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const [s] = db.students.splice(idx, 1);
  db.archived.unshift({ ...s, archivedAt: new Date().toLocaleString() });
  writeDB(db);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════
//  ARCHIVED
// ════════════════════════════════════════════════════════════════

app.get('/api/archived', (req, res) => {
  res.json(readDB().archived);
});

app.post('/api/restore/:id', (req, res) => {
  const db  = readDB();
  const idx = db.archived.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const [s] = db.archived.splice(idx, 1);
  const { archivedAt, ...student } = s;
  db.students.push(student);
  writeDB(db);
  res.json({ ok: true });
});

app.delete('/api/archived/:id', (req, res) => {
  const db  = readDB();
  const idx = db.archived.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  db.archived.splice(idx, 1);
  writeDB(db);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════
//  GRADUATES
// ════════════════════════════════════════════════════════════════

app.get('/api/graduates', (req, res) => {
  res.json(readDB().graduates);
});

// POST /api/graduates — add a pre-built graduate entry (used by restore flow)
app.post('/api/graduates', (req, res) => {
  const db = readDB();
  const entry = { ...req.body, id: req.body.id || newId() };
  // Avoid duplicate by id
  if (!db.graduates.find(g => g.id === entry.id)) {
    db.graduates.unshift(entry);
    writeDB(db);
  }
  res.json({ ok: true });
});

// POST /api/graduate/:id — atomic: move student from students → graduates
// This is the correct endpoint to call when graduating a student.
// It does NOT touch archived, unlike DELETE /api/students/:id.
app.post('/api/graduate/:id', (req, res) => {
  const db  = readDB();
  const idx = db.students.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Student not found' });
  const [s] = db.students.splice(idx, 1);
  const now = new Date();
  const graduatedEntry = {
    ...s,
    ...req.body,                  // batch, graduationYear, graduatedDate from client
    id:            s.id,          // keep original id
    graduatedAt:   req.body.graduatedAt   || now.toISOString(),
    graduatedDate: req.body.graduatedDate || now.toLocaleDateString('en-US', { month:'short', day:'numeric', year:'numeric' }),
    isNew:         false,
  };
  db.graduates.unshift(graduatedEntry);
  writeDB(db);
  console.log(`  [GRADUATE] ${s.name} (${s.studentNumber}) — Batch ${req.body.batch || '?'}`);
  res.json({ ok: true, graduate: graduatedEntry });
});

// DELETE /api/graduates/:id — permanently remove a graduate record
app.delete('/api/graduates/:id', (req, res) => {
  const db  = readDB();
  const idx = db.graduates.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  db.graduates.splice(idx, 1);
  writeDB(db);
  res.json({ ok: true });
});

// POST /api/graduates/:id/restore — move graduate back to active students
app.post('/api/graduates/:id/restore', (req, res) => {
  const db  = readDB();
  const idx = db.graduates.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  const [g] = db.graduates.splice(idx, 1);
  const { graduatedAt, graduatedDate, batch, graduationYear, ...studentData } = g;
  db.students.push({ ...studentData, isNew: false });
  writeDB(db);
  console.log(`  [RESTORE-GRAD] ${g.name} (${g.studentNumber}) restored to active`);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════
//  ACTIVITY LOG
// ════════════════════════════════════════════════════════════════

app.get('/api/activity', (req, res) => {
  res.json(readDB().activity.slice(0, 200));
});

app.post('/api/activity', (req, res) => {
  const db = readDB();
  db.activity.unshift({ id: newId(), ...req.body });
  if (db.activity.length > 500) db.activity.length = 500;
  writeDB(db);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════
//  CLAIMED IDs
// ════════════════════════════════════════════════════════════════

app.get('/api/claimed', (req, res) => {
  res.json(readDB().claimed);
});

app.post('/api/claim', (req, res) => {
  const db  = readDB();
  const inputNum = (req.body.studentNumber || '').toUpperCase().trim();
  const s   = db.students.find(x => (x.studentNumber || '').toUpperCase().trim() === inputNum);
  if (!s) return res.status(404).json({ error: 'Student not found' });
  const now = new Date();
  const record = {
    id:            newId(),
    studentId:     s.id,
    name:          s.name,           // alias — frontend uses both r.name and r.studentName
    studentName:   s.name,
    studentNumber: s.studentNumber,
    course:        s.course  || '',
    year:          s.year    || '',
    section:       s.section || '',
    photoUrl:      findPhotoUrl(s.studentNumber) || '',  // photo served as static file — never stored in db.json
    claimedAt:     req.body.claimedAt || now.toLocaleString(),
    claimedDate:   now.toLocaleDateString(),
    claimedTime:   now.toLocaleTimeString(),
  };
  db.claimed.unshift(record);
  writeDB(db);
  res.json({ success: true, record });
});

app.delete('/api/claim/:num', (req, res) => {
  const db  = readDB();
  const num = decodeURIComponent(req.params.num);
  db.claimed = db.claimed.filter(c => c.studentNumber !== num);
  writeDB(db);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════
//  SETTINGS
//  Large blob keys (wallpaper, personnel, logos) are stored in a
//  separate blobs.json so db.json stays small and fast.
// ════════════════════════════════════════════════════════════════

const BLOBS_FILE = path.join(DATA_DIR, 'blobs.json');

// Keys whose values can be large (base64 images etc.) — stored in blobs.json
const BLOB_KEYS = new Set([
  'kiosk_wallpaper',
  'personnel_list',
  'prog_logos',
  'kiosk_text_style',
  'kiosk_appearance',
  'custom_verses',
  'announcements',
  'clearance-list',   // can be large (hundreds of students)
]);

function readBlobs() {
  if (!fs.existsSync(BLOBS_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(BLOBS_FILE, 'utf8')); }
  catch(e) {
    const bak = BLOBS_FILE + '.corrupt.' + Date.now();
    fs.copyFileSync(BLOBS_FILE, bak);
    console.error('[BLOBS ERROR] blobs.json corrupt — backed up to', bak);
    return {};
  }
}

function writeBlobs(data) {
  fs.writeFileSync(BLOBS_FILE, JSON.stringify(data, null, 2), 'utf8');
}

app.get('/api/settings/all', (req, res) => {
  const db   = readDB();
  const blobs = readBlobs();
  const safe = { ...db.settings, ...blobs };
  PROTECTED_SETTINGS.forEach(k => delete safe[k]);
  res.json(safe);
});

// Keys that must NEVER be exposed to the browser via /api/settings/all
// NOTE: admin-credentials IS readable via direct GET /api/settings/admin-credentials
//       because the frontend needs it to populate the login screen on fresh browsers.
//       It is only excluded from the /all bulk dump.
const PROTECTED_SETTINGS = new Set(['admin-skip-code']);

app.get('/api/settings/:key', (req, res) => {
  const key = req.params.key;
  // Never expose the skip code
  if (key === 'admin-skip-code') {
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (BLOB_KEYS.has(key)) {
    const blobs = readBlobs();
    return res.json({ value: blobs[key] ?? null });
  }
  const db = readDB();
  res.json({ value: db.settings[key] ?? null });
});

app.post('/api/settings', (req, res) => {
  const { key, value } = req.body;
  if (!key) return res.status(400).json({ error: 'Missing key' });

  if (BLOB_KEYS.has(key)) {
    // Store large blobs separately so db.json stays fast
    const blobs = readBlobs();
    if (value === null || value === undefined) {
      delete blobs[key];
    } else {
      blobs[key] = value;
    }
    writeBlobs(blobs);

    // Also remove it from db.settings if it was stored there previously (migration)
    try {
      const db = readDB();
      if (db.settings && key in db.settings) {
        delete db.settings[key];
        writeDB(db);
      }
    } catch(_) {}

    return res.json({ ok: true });
  }

  const db = readDB();
  if (value === null || value === undefined) {
    delete db.settings[key];
  } else {
    db.settings[key] = value;
  }
  writeDB(db);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════
//  PHOTOS
// ════════════════════════════════════════════════════════════════

app.post('/api/photos/save-single', (req, res) => {
  const { studentNumber, photo } = req.body;
  if (!photo || !studentNumber) return res.json({ ok: false });
  try {
    const base64 = photo.replace(/^data:image\/\w+;base64,/, '');
    if (base64 && base64.length > 100 && base64 !== 'null' && base64 !== 'undefined') {
      const ext    = (photo.match(/^data:image\/(\w+);/) || [])[1] || 'jpg';
      deleteOldPhotos(studentNumber);
      fs.writeFileSync(path.join(PHOTOS_DIR, `${studentNumber}.${ext}`), Buffer.from(base64, 'base64'));
      invalidatePhotoCache();
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/photos/export-all', async (req, res) => {
  const db = readDB();
  let saved = 0;
  // Use async writes in a for-of loop so the event loop is not frozen between writes.
  for (const s of db.students) {
    if (!s.photo || !s.studentNumber) continue;
    try {
      const base64 = s.photo.replace(/^data:image\/\w+;base64,/, '');
      const ext    = (s.photo.match(/^data:image\/(\w+);/) || [])[1] || 'jpg';
      await fs.promises.writeFile(path.join(PHOTOS_DIR, `${s.studentNumber}.${ext}`), Buffer.from(base64, 'base64'));
      saved++;
    } catch {}
  }
  res.json({ ok: true, saved, folder: PHOTOS_DIR });
});

// ════════════════════════════════════════════════════════════════
//  BACKUP & RESTORE
// ════════════════════════════════════════════════════════════════

app.post('/api/backup/restore', (req, res) => {
  const data = req.body;
  if (!data.students || !data.archived) return res.status(400).json({ error: 'Invalid backup' });
  const db    = readDB();
  db.students  = data.students  || [];
  db.archived  = data.archived  || [];
  db.graduates = data.graduates || [];
  db.activity  = data.activity  || [];
  db.claimed   = data.claimed   || [];
  if (data.settings) db.settings = data.settings;
  writeDB(db);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════
//  SCAN LOG  (kiosk check-ins from scan-in.html)
// ════════════════════════════════════════════════════════════════

app.get('/api/scan-log', (req, res) => {
  const db  = readDB();
  const all = db.scanLog;

  // Build a quick lookup map: studentNumber (uppercased) → photoUrl
  // Photos are stored as files in /data/photos/ — use findPhotoUrl() to resolve them.
  // (s.photo is always stripped from db.json records, so we can't read it from there.)
  if (!_photoCache) buildPhotoCache();
  function enrich(entries) {
    return entries.map(e => {
      const key = (e.studentNumber || '').toUpperCase().trim();
      const photoUrl = findPhotoUrl(key) || findPhotoUrl((e.studentNumber || '').trim());
      return photoUrl ? { ...e, photoUrl } : e;
    });
  }

  // Optional ?date=YYYY-MM-DD filter (used by admin panel for today's log)
  if (req.query.date) {
    const d = req.query.date; // e.g. "2026-03-30"
    return res.json(enrich(all.filter(e => (e.timestamp || '').startsWith(d))));
  }
  // Optional ?today=1 shortcut
  if (req.query.today) {
    const today = new Date().toISOString().slice(0, 10);
    return res.json(enrich(all.filter(e => (e.timestamp || '').startsWith(today))));
  }
  res.json(enrich(all));
});

// GET /api/scan-log/status/:studentNumber
// Returns whether a student is currently checked in (has a check-in with no matching check-out today)
app.get('/api/scan-log/status/:num', (req, res) => {
  const db  = readDB();
  const num = decodeURIComponent(req.params.num).toUpperCase().trim();
  const today = new Date().toISOString().slice(0, 10);
  const todayEntries = db.scanLog
    .filter(e => (e.studentNumber || '').toUpperCase().trim() === num && (e.timestamp || '').startsWith(today))
    .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp)); // oldest first

  // Walk entries: track last action
  let lastType = null;
  for (const e of todayEntries) {
    lastType = e.type || 'check-in'; // legacy entries without type treated as check-in
  }
  const isCheckedIn = lastType === 'check-in';
  res.json({ isCheckedIn, lastType, count: todayEntries.length });
});

app.post('/api/scan-log', (req, res) => {
  const db  = readDB();
  const now = new Date();
  // NOTE: photo is intentionally excluded — storing base64 photos in the
  // scan log would make db.json grow by hundreds of KB per check-in.
  const entry = {
    id:            newId(),
    studentNumber: req.body.studentNumber || '',
    name:          req.body.name          || '',
    course:        req.body.course        || '',
    year:          req.body.year          || '',
    section:       req.body.section       || '',
    gender:        req.body.gender        || '',
    type:          req.body.type          || 'check-in',   // 'check-in' | 'check-out'
    timestamp:     req.body.timestamp     || now.toISOString(),
    date:          req.body.date          || now.toLocaleDateString('en-US', { month:'short', day:'numeric', year:'numeric' }),
    time:          req.body.time          || now.toLocaleTimeString('en-US', { hour:'2-digit', minute:'2-digit', second:'2-digit' }),
  };
  db.scanLog.unshift(entry);
  if (db.scanLog.length > 10000) db.scanLog.length = 10000;
  writeDB(db);
  const tag = entry.type === 'check-out' ? 'SCAN-OUT' : 'SCAN-IN';
  console.log(`  [${tag}] ${entry.name} (${entry.studentNumber}) — ${entry.time}`);
  res.json({ ok: true, id: entry.id });
});

// Clear the entire scan log (requires typed confirmation on the frontend)
app.delete('/api/scan-log/clear', (req, res) => {
  const db = readDB();
  db.scanLog = [];
  writeDB(db);
  res.json({ ok: true });
});



// ── app.listen() moved to bottom — all routes must be registered first ──


// ════════════════════════════════════════════════════════════════
//  OPAC — THESES
// ════════════════════════════════════════════════════════════════

// ── OPAC cache (same pattern as _dbCache) ─────────────────────────
let _opacCache = null;

function readOPAC() {
  if (_opacCache) return _opacCache;
  const f = path.join(DATA_DIR, 'opac.json');
  if (!fs.existsSync(f)) {
    const blank = { theses:[], borrows:[], opacStudents:[], customPrograms:[], programOverrides:{}, programLogos:{}, lcshCustom:[] };
    writeOPAC(blank);
    return blank;
  }
  const raw = fs.readFileSync(f, 'utf8');
  let d;
  try { d = JSON.parse(raw); }
  catch(e) {
    const bak = f + '.corrupt.' + Date.now();
    fs.copyFileSync(f, bak);
    console.error(`[OPAC ERROR] opac.json is corrupt — backed up to ${bak}`);
    throw new Error('opac_corrupt');
  }
  d.theses            = d.theses            || [];
  d.borrows           = d.borrows           || [];
  d.opacStudents      = d.opacStudents      || [];
  d.customPrograms    = d.customPrograms    || [];
  d.programOverrides  = d.programOverrides  || {};
  d.programLogos      = d.programLogos      || {};
  d.lcshCustom        = d.lcshCustom        || [];
  _opacCache = d;
  return d;
}

function writeOPAC(data) {
  _opacCache = data;
  fs.writeFileSync(path.join(DATA_DIR, 'opac.json'), JSON.stringify(data, null, 2), 'utf8');
}

// Theses CRUD
app.get('/api/theses', (req, res) => {
  res.json(readOPAC().theses);
});

app.post('/api/theses', (req, res) => {
  const db = readOPAC();
  const t  = { ...req.body, id: req.body.id || ('th_' + newId()) };
  if (db.theses.find(x => x.f001 === t.f001))
    return res.status(400).json({ error: 'duplicate_accession' });
  db.theses.push(t);
  writeOPAC(db);
  res.json({ ok: true, id: t.id });
});

app.put('/api/theses/:id', (req, res) => {
  const db  = readOPAC();
  const idx = db.theses.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  db.theses[idx] = { ...db.theses[idx], ...req.body };
  writeOPAC(db);
  res.json({ ok: true });
});

app.delete('/api/theses/:id', (req, res) => {
  const db = readOPAC();
  db.theses = db.theses.filter(t => t.id !== req.params.id);
  writeOPAC(db);
  res.json({ ok: true });
});

// Bulk seed (for sample data on first load)
app.post('/api/theses/seed', (req, res) => {
  const db      = readOPAC();
  const samples = req.body.theses || [];
  let added = 0;
  samples.forEach(s => {
    if (!db.theses.find(x => x.id === s.id)) { db.theses.push(s); added++; }
  });
  if (added) writeOPAC(db);
  res.json({ ok: true, added });
});

// ════════════════════════════════════════════════════════════════
//  OPAC — BORROWS
// ════════════════════════════════════════════════════════════════

app.get('/api/borrows', (req, res) => {
  res.json(readOPAC().borrows);
});

app.post('/api/borrows', (req, res) => {
  const db = readOPAC();
  const tx = { ...req.body, id: req.body.id || ('bw_' + newId()) };
  // Idempotent: prevent duplicate entries on retry from another PC
  if (db.borrows.find(x => x.id === tx.id)) {
    return res.json({ ok: true, id: tx.id, duplicate: true });
  }
  db.borrows.push(tx);
  writeOPAC(db);
  console.log('  [BORROW] Saved:', tx.id, '-', (tx.thesisTitle||'').substring(0,40), 'by', tx.studentName||'?');
  res.status(201).json({ ok: true, id: tx.id });
});

// Named routes MUST be before /:id so Express matches them correctly
app.get('/api/borrows/active', (req, res) => {
  const db  = readOPAC();
  const txs = db.borrows
    .filter(b => b.status === 'borrowed')
    .sort((a, b) => new Date(b.borrowedAt) - new Date(a.borrowedAt));
  res.json(txs);
});

app.get('/api/borrows/student/:num', (req, res) => {
  const db  = readOPAC();
  const num = decodeURIComponent(req.params.num);
  const txs = db.borrows
    .filter(b => b.studentSchoolId === num || b.studentId === num)
    .sort((a, b) => new Date(b.borrowedAt) - new Date(a.borrowedAt));
  res.json(txs);
});

app.put('/api/borrows/:id', (req, res) => {
  const db  = readOPAC();
  const idx = db.borrows.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  db.borrows[idx] = { ...db.borrows[idx], ...req.body };
  writeOPAC(db);
  const u = db.borrows[idx];
  if (u.status === 'returned')
    console.log('  [RETURN] Done:', u.id, '-', (u.thesisTitle||'').substring(0,40));
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════
//  OPAC — STUDENTS (OPAC-managed, separate from library registry)
// ════════════════════════════════════════════════════════════════

app.get('/api/opac-students', (req, res) => {
  res.json(readOPAC().opacStudents);
});

app.post('/api/opac-students', (req, res) => {
  const db = readOPAC();
  const s  = req.body;
  if (db.opacStudents.find(x => x.studentId === s.studentId))
    return res.status(400).json({ error: 'duplicate' });
  const stu = { ...s, id: s.id || ('stu_' + newId()) };
  db.opacStudents.push(stu);
  writeOPAC(db);
  res.json({ ok: true, id: stu.id });
});

app.put('/api/opac-students/:id', (req, res) => {
  const db  = readOPAC();
  const idx = db.opacStudents.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });
  db.opacStudents[idx] = { ...db.opacStudents[idx], ...req.body };
  writeOPAC(db);
  res.json({ ok: true });
});

app.delete('/api/opac-students/:id', (req, res) => {
  const db = readOPAC();
  db.opacStudents = db.opacStudents.filter(s => s.id !== req.params.id);
  writeOPAC(db);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════
//  OPAC — LCSH CUSTOM SUBJECTS
//  Atomic add/remove endpoints — never do a full replace so that
//  concurrent saves from multiple PCs cannot overwrite each other.
// ════════════════════════════════════════════════════════════════

// GET — return the full custom term list
function handleGetLcshCustom(req, res) {
  const db = readOPAC();
  res.json(db.lcshCustom || []);
}

// POST /api/lcsh/custom/add  — add a SINGLE term (idempotent, server-side merge)
app.post('/api/lcsh/custom/add', (req, res) => {
  const db = readOPAC();
  db.lcshCustom = db.lcshCustom || [];
  const label = (req.body.l || req.body.label || '').trim();
  if (!label) return res.status(400).json({ error: 'Missing label' });
  const exists = db.lcshCustom.some(t => t.l.toLowerCase() === label.toLowerCase());
  if (!exists) {
    db.lcshCustom.push({ l: label, c: 'custom', sh: req.body.sh || 'local' });
    writeOPAC(db);
  }
  res.json({ ok: true, added: !exists });
});

// DELETE /api/lcsh/custom/term  — remove a SINGLE term by label
app.delete('/api/lcsh/custom/term', (req, res) => {
  const db = readOPAC();
  db.lcshCustom = db.lcshCustom || [];
  const label = (req.body.l || req.body.label || '').trim();
  if (!label) return res.status(400).json({ error: 'Missing label' });
  const before = db.lcshCustom.length;
  db.lcshCustom = db.lcshCustom.filter(t => t.l.toLowerCase() !== label.toLowerCase());
  if (db.lcshCustom.length !== before) writeOPAC(db);
  res.json({ ok: true });
});

// POST /api/lcsh/custom (legacy bulk-sync — kept for backward compat but now
// MERGES instead of replacing, so stale clients can't wipe newer server terms)
function handlePostLcshCustom(req, res) {
  const db = readOPAC();
  db.lcshCustom = db.lcshCustom || [];
  const incoming = req.body.terms || req.body.subjects || [];
  let changed = false;
  incoming.forEach(t => {
    const label = (t.l || '').trim();
    if (!label) return;
    if (!db.lcshCustom.some(x => x.l.toLowerCase() === label.toLowerCase())) {
      db.lcshCustom.push({ l: label, c: 'custom', sh: t.sh || 'local' });
      changed = true;
    }
  });
  if (changed) writeOPAC(db);
  res.json({ ok: true });
}

app.get('/api/lcsh/custom',  handleGetLcshCustom);
app.get('/api/lcsh-custom',  handleGetLcshCustom);
app.post('/api/lcsh/custom', handlePostLcshCustom);
app.post('/api/lcsh-custom', handlePostLcshCustom);

// ════════════════════════════════════════════════════════════════
//  OPAC — PROGRAMS (custom + overrides)
// ════════════════════════════════════════════════════════════════

function readPrograms() {
  const db = readOPAC();
  return {
    customs:   db.customPrograms   || [],
    overrides: db.programOverrides || {},
    logos:     db.programLogos     || {},
  };
}

function writePrograms(customs, overrides, logos, db) {
  // FIX: accept the already-read db to avoid a second readOPAC() race.
  // If db is not passed, fall back to reading fresh (safe for simple callers).
  const target = db || readOPAC();
  target.customPrograms   = customs;
  target.programOverrides = overrides;
  target.programLogos     = logos;
  writeOPAC(target);
}

// GET all programs data (customs + overrides + logos)
app.get('/api/programs', (req, res) => {
  res.json(readPrograms());
});

// POST — bulk replace all custom programs (used by saveCustomPrograms)
app.post('/api/programs/bulk-customs', (req, res) => {
  // FIX: atomic read, strip logos from customs items, write atomically
  const db = readOPAC();
  const overrides = db.programOverrides || {};
  const logos     = db.programLogos     || {};
  const incoming  = req.body.customs    || [];

  // Strip logo from each custom item and move to programLogos
  const cleanCustoms = incoming.map(p => {
    const { logo, ...rest } = p;
    if (logo) logos[p.code] = logo;
    return rest;
  });

  writePrograms(cleanCustoms, overrides, logos, db);
  res.json({ ok: true });
});

// POST — add a new custom program
app.post('/api/programs', (req, res) => {
  const db = readOPAC();
  const customs   = db.customPrograms   || [];
  const overrides = db.programOverrides || {};
  const logos     = db.programLogos     || {};
  const p = req.body;
  if (!p.code) return res.status(400).json({ error: 'Missing program code' });
  if (customs.find(x => x.code === p.code))
    return res.status(400).json({ error: 'duplicate' });
  // FIX: strip logo out of the customs record — logos live in programLogos only
  const { logo, ...programData } = p;
  customs.push(programData);
  if (logo) logos[p.code] = logo;
  writePrograms(customs, overrides, logos, db);
  res.json({ ok: true });
});

// PUT — update a custom program or save an override for a built-in
app.put('/api/programs/:code', (req, res) => {
  // FIX: read once and pass db through to avoid race condition
  const db = readOPAC();
  const customs   = db.customPrograms   || [];
  const overrides = db.programOverrides || {};
  const logos     = db.programLogos     || {};
  const code = req.params.code;
  const body = req.body;

  // FIX: always handle logo in programLogos — strip it from body before spreading
  const { logo, ...dataFields } = body;
  if (logo !== undefined) {
    if (logo) logos[code] = logo;
    else      delete logos[code];
  }

  // Check if it's a custom program
  const idx = customs.findIndex(x => x.code === code);
  if (idx !== -1) {
    // FIX: spread only dataFields (no logo) to keep customs items logo-free
    const { logo: _existingLogo, ...existingData } = customs[idx];
    customs[idx] = { ...existingData, ...dataFields };
    writePrograms(customs, overrides, logos, db);
    return res.json({ ok: true });
  }

  // Otherwise save as override (built-in programs)
  const { logo: _ovLogo, ...overrideFields } = dataFields;
  overrides[code] = { ...(overrides[code] || {}), ...overrideFields };
  writePrograms(customs, overrides, logos, db);
  res.json({ ok: true });
});

// DELETE — remove a custom program
app.delete('/api/programs/:code', (req, res) => {
  const db = readOPAC();
  const overrides = db.programOverrides || {};
  const logos     = db.programLogos     || {};
  let   customs   = db.customPrograms   || [];
  const code = req.params.code;
  customs = customs.filter(x => x.code !== code);
  delete overrides[code];
  delete logos[code];
  writePrograms(customs, overrides, logos, db);
  res.json({ ok: true });
});

// DELETE override only — reset a built-in program to factory defaults
app.delete('/api/programs/:code/override', (req, res) => {
  const db = readOPAC();
  const customs   = db.customPrograms   || [];
  const overrides = db.programOverrides || {};
  const logos     = db.programLogos     || {};
  const code = req.params.code;
  delete overrides[code];
  delete logos[code];
  writePrograms(customs, overrides, logos, db);
  res.json({ ok: true });
});

// ════════════════════════════════════════════════════════════════
//  LIB ACCOUNTS  (librarian accounts + avatars)
// ════════════════════════════════════════════════════════════════

app.get('/api/lib-accounts', (req, res) => {
  const db = readDB();
  res.json(db.libAccounts || []);
});

app.post('/api/lib-accounts', (req, res) => {
  const db = readDB();
  db.libAccounts = req.body.accounts || [];
  writeDB(db);
  res.json({ ok: true });
});

// Save/get avatars separately (base64 images — stored in db.libAvatars map)
app.get('/api/lib-avatars', (req, res) => {
  const db = readDB();
  res.json(db.libAvatars || {});
});

app.post('/api/lib-avatars', (req, res) => {
  const db = readDB();
  db.libAvatars = req.body.avatars || {};
  writeDB(db);
  res.json({ ok: true });
});

// ── Global error handler — MUST be after all routes ─────────────
// Catches any sync throw from route handlers (e.g. db_corrupt, disk full).
// Placing it here ensures OPAC routes are also covered.
app.use((err, req, res, next) => {
  console.error('[SERVER ERROR]', err.message || err);
  if (res.headersSent) return next(err);
  const msg = (err.message === 'db_corrupt' || err.message === 'opac_corrupt')
    ? 'Database file is corrupt — a backup was saved. Contact the system administrator.'
    : 'Internal server error';
  res.status(500).json({ error: msg });
});

// ── SPA fallback — MUST be last, after all API routes ────────────
// If this is before any route, it intercepts all GET requests including /api/*
app.get('*', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});
// ── Start — MUST be after all routes and SPA fallback ────────────
// Using HTTP instead of HTTPS — the selfsigned certificate is incompatible
// with Node 24's OpenSSL 3.x, causing ERR_SSL_VERSION_OR_CIPHER_MISMATCH.
// For a local library LAN system, HTTP is simpler and more reliable.
const http = require('http');

const server = http.createServer(app)
  .listen(PORT, '0.0.0.0', () => {
    const ip = getLocalIP();
    console.log('');
    const w = 56;
    const pad = (s) => s + ' '.repeat(Math.max(0, w - s.length - 2)) + '║';
    console.log('  ╔' + '═'.repeat(w) + '╗');
    console.log('  ║' + pad('   St. Albert Library System  ✔  RUNNING'));
    console.log('  ╠' + '═'.repeat(w) + '╣');
    console.log('  ║' + pad(`   This computer  →  http://localhost:${PORT}`));
    console.log('  ║' + pad(`   Other devices  →  http://${ip}:${PORT}`));
    console.log('  ╚' + '═'.repeat(w) + '╝');
    console.log('');

    // ── Pre-warm caches so the very first client request is fast ─────
    try { readDB();          console.log('  [CACHE] DB ready'); }       catch(_) {}
    try { readOPAC();        console.log('  [CACHE] OPAC ready'); }     catch(_) {}
    try { buildPhotoCache(); console.log(`  [CACHE] Photos indexed: ${Object.keys(_photoCache).length}`); } catch(_) {}
    console.log('  Share the "Other devices" URL with any computer on the');
    console.log('  same WiFi/network to access the system from there.');
    console.log('');
  })
  .on('error', e => {
    if (e.code === 'EADDRINUSE') {
      console.error(`\n  [ERROR] Port ${PORT} already in use.\n`);
      process.exit(1);
    }
    throw e;
  });

// ── Connection timeouts ──────────────────────────────────────────
// Prevent idle keep-alive connections (especially from other PCs on
// the LAN) from piling up and exhausting resources.
server.keepAliveTimeout = 30_000;   // close idle connections after 30s
server.headersTimeout   = 35_000;   // must be > keepAliveTimeout