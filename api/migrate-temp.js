// Migration complete 2026-12-09; endpoint disabled.
module.exports = async (req, res) => res.status(410).json({ error: 'gone' });
