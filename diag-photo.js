const fs   = require('fs');
const path = require('path');

// Check the server photo save logic and the buildPhotoCache
const srv = fs.readFileSync('server.js', 'utf8');

// 1. Find the PUT handler photo section
const idx1 = srv.indexOf('app.put(\'/api/students/:id\'');
console.log('=== PUT /api/students/:id ===');
console.log(srv.slice(idx1, idx1 + 1000));

// 2. Find buildPhotoCache
const idx2 = srv.indexOf('function buildPhotoCache');
console.log('\n=== buildPhotoCache ===');
console.log(srv.slice(idx2, idx2 + 500));

// 3. Find save-single photo endpoint
const idx3 = srv.indexOf('/api/photos/save-single');
console.log('\n=== save-single ===');
console.log(srv.slice(idx3, idx3 + 400));

// 4. Check what files are in the photos dir for one student
const PHOTOS_DIR = path.join(__dirname, 'data', 'photos');
const files = fs.readdirSync(PHOTOS_DIR);
// Find duplicates (same student, different extensions)
const byBase = {};
files.forEach(f => {
  const ext  = path.extname(f).slice(1);
  const base = path.basename(f, '.' + ext);
  if (!byBase[base]) byBase[base] = [];
  byBase[base].push(f);
});
const dups = Object.entries(byBase).filter(([,v]) => v.length > 1);
console.log('\n=== Students with multiple photo files ===');
dups.forEach(([base, files]) => console.log(base, '->', files));
console.log('Total duplicates:', dups.length);
