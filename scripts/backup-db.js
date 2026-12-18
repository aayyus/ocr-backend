// Dump the whole database to a plain .sql file (tables + rows) on stdout.
// Used by .github/workflows/db-backup.yml, which encrypts the result.
//
//   DB_HOST=... DB_PORT=4000 DB_USER=... DB_PASSWORD=... node scripts/backup-db.js > backup.sql
//
// Restore (into an empty database):
//   mysql --ssl-mode=VERIFY_IDENTITY -h HOST -P 4000 -u USER -p ocr_app < backup.sql
const mysql = require('mysql2/promise');

(async () => {
  // Either separate settings (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME),
  // where the password is used exactly as written, or one DB_URL address.
  const u = process.env.DB_URL ? new URL(process.env.DB_URL) : null;
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || u?.hostname,
    port: Number(process.env.DB_PORT || u?.port) || 3306,
    user: process.env.DB_USER || decodeURIComponent(u?.username || ''),
    // Trimmed: a copied password often brings a stray space or line break.
    password: (process.env.DB_PASSWORD || decodeURIComponent(u?.password || '')).trim(),
    database: process.env.DB_NAME || u?.pathname.replace(/^\//, '') || 'ocr_app',
    ssl: process.env.DB_SSL === 'false' ? undefined : { minVersion: 'TLSv1.2', rejectUnauthorized: true },
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });

  // --counts: print "table rows" per table instead of a dump (restore check).
  if (process.argv.includes('--counts')) {
    const [list] = await db.query("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
    for (const name of list.map(t => Object.values(t)[0]).sort()) {
      const [[c]] = await db.query(`SELECT COUNT(*) AS n FROM \`${name}\``);
      process.stdout.write(`${name} ${c.n}\n`);
    }
    await db.end();
    return;
  }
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
