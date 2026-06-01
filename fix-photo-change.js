/**
 * Fix photo change not working:
 * 1. Delete stale duplicate photo files (22 students affected)
 * 2. Patch server.js: delete old photo files before saving new one
 * 3. Patch server.js: add ?t= timestamp to photoUrl for cache-busting
 */
const fs   = require('fs');
const path = require('path');

const PHOTOS_DIR  = path.join(__dirname, 'data', 'photos');
const SERVER_FILE = path.join(__dirname, 'server.js');
const EXTS = ['jpg', 'jpeg', 'png', 'webp'];

// ── STEP 1: Delete duplicate files — keep the newest one ──────────
console.log('=== STEP 1: Remove stale duplicate photo files ===');
const files = fs.readdirSync(PHOTOS_DIR);
const byBase = {};
files.forEach(f => {
  const ext  = path.extname(f).slice(1).toLowerCase();
  const base = path.basename(f, '.' + ext);
  if (!byBase[base]) byBase[base] = [];
  byBase[base].push(f);
});

let deleted = 0;
Object.entries(byBase).forEach(([base, fileList]) => {
  if (fileList.length <= 1) return;
  // Sort by mtime (newest last), keep newest, delete the rest
  const sorted = fileList.map(f => ({
    f,
    mtime: fs.statSync(path.join(PHOTOS_DIR, f)).mtimeMs
  })).sort((a,b) => a.mtime - b.mtime);

  // Delete all but the newest
  sorted.slice(0, -1).forEach(({f}) => {
    fs.unlinkSync(path.join(PHOTOS_DIR, f));
    console.log(`  Deleted stale: ${f} (kept ${sorted[sorted.length-1].f})`);
    deleted++;
  });
});
console.log(`Deleted ${deleted} stale duplicate files.\n`);

// ── STEP 2: Patch server.js ───────────────────────────────────────
let srv = fs.readFileSync(SERVER_FILE, 'utf8');
const srvBackup = SERVER_FILE + '.bak-photo3.' + Date.now();
fs.copyFileSync(SERVER_FILE, srvBackup);
console.log('[BACKUP SERVER]', srvBackup);

// 2a. Add a helper to delete all photo files for a student number
// (insert right after invalidatePhotoCache function)
const OLD_INVALIDATE = `function invalidatePhotoCache() {
  _photoCache = null;
}`;

const NEW_INVALIDATE = `function invalidatePhotoCache() {
  _photoCache = null;
}

// Delete ALL existing photo files for a student number (all extensions)
// so that uploading a new photo never leaves stale old-extension files.
function deleteOldPhotos(studentNumber) {
  if (!studentNumber) return;
  for (const ext of ['jpg', 'jpeg', 'png', 'webp']) {
    const p = path.join(PHOTOS_DIR, \`\${studentNumber}.\${ext}\`);
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
  }
}`;

if (!srv.includes(OLD_INVALIDATE)) {
  console.error('STEP 2a FAILED: invalidatePhotoCache target not found');
  process.exit(1);
}
srv = srv.split(OLD_INVALIDATE).join(NEW_INVALIDATE);
console.log('STEP 2a: Added deleteOldPhotos() helper');

// 2b. Call deleteOldPhotos before writing a new photo in POST /api/students
const OLD_POST_PHOTO = `      const base64 = s.photo.replace(/^data:image\\/\\w+;base64,/, '');
      const ext    = (s.photo.match(/^data:image\\/(\\w+);/) || [])[1] || 'jpg';
      fs.writeFileSync(path.join(PHOTOS_DIR, \`\${s.studentNumber}.\${ext}\`), Buffer.from(base64, 'base64'));
      invalidatePhotoCache();`;

const NEW_POST_PHOTO = `      const base64 = s.photo.replace(/^data:image\\/\\w+;base64,/, '');
      const ext    = (s.photo.match(/^data:image\\/(\\w+);/) || [])[1] || 'jpg';
      deleteOldPhotos(s.studentNumber);
      fs.writeFileSync(path.join(PHOTOS_DIR, \`\${s.studentNumber}.\${ext}\`), Buffer.from(base64, 'base64'));
      invalidatePhotoCache();`;

if (!srv.includes(OLD_POST_PHOTO)) {
  console.error('STEP 2b FAILED: POST photo target not found');
  process.exit(1);
}
srv = srv.split(OLD_POST_PHOTO).join(NEW_POST_PHOTO);
console.log('STEP 2b: POST /api/students now deletes old photo before saving');

// 2c. Call deleteOldPhotos before writing in PUT /api/students/:id
const OLD_PUT_PHOTO = `        const base64 = photo.replace(/^data:image\\/\\w+;base64,/, '');
        const ext    = (photo.match(/^data:image\\/(\\w+);/) || [])[1] || 'jpg';
        fs.writeFileSync(path.join(PHOTOS_DIR, \`\${num}.\${ext}\`), Buffer.from(base64, 'base64'));
        invalidatePhotoCache();`;

const NEW_PUT_PHOTO = `        const base64 = photo.replace(/^data:image\\/\\w+;base64,/, '');
        const ext    = (photo.match(/^data:image\\/(\\w+);/) || [])[1] || 'jpg';
        deleteOldPhotos(num);
        fs.writeFileSync(path.join(PHOTOS_DIR, \`\${num}.\${ext}\`), Buffer.from(base64, 'base64'));
        invalidatePhotoCache();`;

if (!srv.includes(OLD_PUT_PHOTO)) {
  console.error('STEP 2c FAILED: PUT photo target not found');
  process.exit(1);
}
srv = srv.split(OLD_PUT_PHOTO).join(NEW_PUT_PHOTO);
console.log('STEP 2c: PUT /api/students/:id now deletes old photo before saving');

// 2d. Call deleteOldPhotos in save-single endpoint
const OLD_SINGLE = `    fs.writeFileSync(path.join(PHOTOS_DIR, \`\${studentNumber}.\${ext}\`), Buffer.from(base64, 'base64'));
    invalidatePhotoCache();`;

const NEW_SINGLE = `    deleteOldPhotos(studentNumber);
    fs.writeFileSync(path.join(PHOTOS_DIR, \`\${studentNumber}.\${ext}\`), Buffer.from(base64, 'base64'));
    invalidatePhotoCache();`;

if (!srv.includes(OLD_SINGLE)) {
  console.error('STEP 2d FAILED: save-single target not found');
  process.exit(1);
}
srv = srv.split(OLD_SINGLE).join(NEW_SINGLE);
console.log('STEP 2d: save-single now deletes old photo before saving');

// 2e. Add cache-busting timestamp to photoUrl in findPhotoUrl and buildPhotoCache
// Update buildPhotoCache to store URL with timestamp
const OLD_CACHE_URL = "        _photoCache[base] = `/photos/${f}`;";
const NEW_CACHE_URL = "        _photoCache[base] = `/photos/${f}?t=${fs.statSync(path.join(PHOTOS_DIR, f)).mtimeMs}`;";

if (!srv.includes(OLD_CACHE_URL)) {
  console.error('STEP 2e FAILED: cache URL target not found');
  process.exit(1);
}
srv = srv.split(OLD_CACHE_URL).join(NEW_CACHE_URL);
console.log('STEP 2e: photoUrl now includes ?t= timestamp for browser cache-busting');

fs.writeFileSync(SERVER_FILE, srv, 'utf8');
console.log('\n✔ server.js patched. Restart the server to apply.');
