const D = require('better-sqlite3');
const db = new D('./data/library.db');
const r = db.prepare("SELECT value FROM settings WHERE key=?").get('admin-credentials');
if (r) {
  const cred = JSON.parse(r.value);
  console.log('Username:', cred.username);
  console.log('Password:', cred.password);
} else {
  console.log('NOT SET in DB — using defaults:');
  console.log('Username: admin');
  console.log('Password: admin123');
}
