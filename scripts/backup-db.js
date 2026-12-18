// Dump the whole database to a plain .sql file (tables + rows) on stdout.
// Used by .github/workflows/db-backup.yml, which encrypts the result.
//
//   DB_URL=mysql://user:pass@host:4000/ocr_app node scripts/backup-db.js > backup.sql
//
// Restore (into an empty database):
//   mysql --ssl-mode=VERIFY_IDENTITY -h HOST -P 4000 -u USER -p ocr_app < backup.sql
const mysql = require('mysql2/promise');

(async () => {
  const u = new URL(process.env.DB_URL);
  const db = await mysql.createConnection({
    host: u.hostname,
    port: Number(u.port) || 3306,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, '') || 'ocr_app',
    ssl: process.env.DB_SSL === 'false' ? undefined : { minVersion: 'TLSv1.2', rejectUnauthorized: true },
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });

  const out = s => process.stdout.write(s + '\n');
  out(`-- FitLens database backup, ${new Date().toISOString()}`);
  out('SET FOREIGN_KEY_CHECKS = 0;');

  const [tables] = await db.query("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
  let total = 0;
  for (const t of tables) {
    const name = Object.values(t)[0];
    const [[create]] = await db.query(`SHOW CREATE TABLE \`${name}\``);
    out(`\nDROP TABLE IF EXISTS \`${name}\`;`);
    out(create['Create Table'] + ';');
    const [rows] = await db.query(`SELECT * FROM \`${name}\``);
    for (const row of rows) {
      const cols = Object.keys(row).map(c => `\`${c}\``).join(',');
      out(`INSERT INTO \`${name}\` (${cols}) VALUES (${Object.values(row).map(v => db.escape(v)).join(',')});`);
    }
    total += rows.length;
    console.error(`${name}: ${rows.length} rows`);
  }
  out('\nSET FOREIGN_KEY_CHECKS = 1;');
  console.error(`Backed up ${tables.length} tables, ${total} rows.`);
  await db.end();
})().catch(err => {
  console.error('Backup failed:', err.code || '', err.message);
  process.exit(1);
});
