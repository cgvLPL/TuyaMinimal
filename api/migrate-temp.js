// TEMPORARY beta->live household migration endpoint. Guarded by MIGRATE_SECRET.
// Remove after migration. Exports/imports only tenant-scoped kv rows.
const { neon } = require('@neondatabase/serverless');
const PREFIXES = ['t:', 'tenant:', 'tenantemail:', 'tenants:', 'invite:'];
module.exports = async (req, res) => {
  if (!process.env.MIGRATE_SECRET || req.headers['x-migrate-secret'] !== process.env.MIGRATE_SECRET) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  const sql = neon(process.env.DATABASE_URL || process.env.POSTGRES_URL);
  await sql.query(`CREATE TABLE IF NOT EXISTS tuyahome_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)`);
  const where = PREFIXES.map((_, i) => `key LIKE $${i + 1}`).join(' OR ');
  const likes = PREFIXES.map((p) => p + '%');
  if (req.method === 'GET') {
    const rows = await sql.query(`SELECT key, value, expires_at FROM tuyahome_kv WHERE ${where}`, likes);
    const counts = {};
    for (const r of rows) { const p = PREFIXES.find((x) => r.key.startsWith(x)); counts[p] = (counts[p] || 0) + 1; }
    return res.json({ counts, rows });
  }
  if (req.method === 'POST') {
    const rows = (req.body && req.body.rows) || [];
    let n = 0; const counts = {};
    for (const r of rows) {
      if (!PREFIXES.some((p) => String(r.key).startsWith(p))) continue;
      await sql.query(`INSERT INTO tuyahome_kv (key, value, expires_at) VALUES ($1,$2,$3)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
        [r.key, r.value, r.expires_at || null]);
      n++; const p = PREFIXES.find((x) => r.key.startsWith(x)); counts[p] = (counts[p] || 0) + 1;
    }
    return res.json({ imported: n, counts });
  }
  return res.status(405).json({ error: 'method' });
};
