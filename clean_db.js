const fs = require('fs');
const path = require('path');

const dbPath = path.join(__dirname, 'data', 'db.json');
let db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));

let cleaned = 0;
for (let s of db.students) {
  if (s.photoUrl !== undefined) {
    delete s.photoUrl;
    cleaned++;
  }
}

fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));
console.log(`Cleaned ${cleaned} hardcoded photoUrls from db.json.`);
