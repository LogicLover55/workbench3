'use strict';
const path = require('path');
const dbm = require('../backend/repo/db');
const { load } = require('../backend/app/config');

const cfg = load();
const dest = path.join(cfg.root, 'db', 'test.db');
console.log('root=', cfg.root);
console.log('dest=', dest);
try {
  const src = dbm.open(cfg, { write: false });
  console.log('opened src, readOnlyMode=', src.readOnlyMode, 'file=', src.file);
  const destSql = dest.replace(/\\/g, '/').replace(/'/g, "''");
  src.exec(`VACUUM INTO '${destSql}'`);
  console.log('VACUUM INTO done');
} catch (e) {
  console.error('ERROR:', e.message);
  console.error(e.stack);
}
const fs = require('fs');
console.log('exists after:', fs.existsSync(dest));
if (fs.existsSync(dest)) console.log('size:', fs.statSync(dest).size);
