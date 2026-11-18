// ─── CONTAGEM DE ESTOQUE MULTI-DISPOSITIVO (18/11) ───
// Sessão de contagem por loja com LINK público (token): a equipe conta do celular
// com a loja aberta, várias pessoas ao mesmo tempo (as contagens SOMAM por produto).
// O fechamento e os ajustes de inventário são feitos depois, pelo dono, fora daqui.
// O token dá acesso apenas a: buscar produto ativo (sku/nome) e lançar contagens.
const { v4: uuidv4 } = require('uuid');
const path = require('path');

function setup(app, pool) {
  pool.query(`
    CREATE TABLE IF NOT EXISTS count_sessions (
      id TEXT PRIMARY KEY,
      token TEXT UNIQUE NOT NULL,
      stock_id TEXT NOT NULL,
      titulo TEXT,
      status TEXT DEFAULT 'aberta',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      closed_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS count_entries (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      qty INTEGER NOT NULL,
      counter TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_count_entries_session ON count_entries(session_id, product_id);
  `).catch(e => console.error('contagem tables:', e.message));

  const sessaoDoToken = async (token) => {
    if (!/^[0-9a-f-]{36}$/i.test(String(token || ''))) return null;
    const r = await pool.query('SELECT * FROM count_sessions WHERE token = $1', [token]);
    return r.rows[0] || null;
  };

  // Página (mobile) — o token vai na query (?t=)
  app.get('/contagem', (req, res) => res.sendFile(path.join(__dirname, 'public', 'contagem.html')));

  // Info da sessão + totais
  app.get('/api/public-count/:token/session', async (req, res) => {
    try {
      const s = await sessaoDoToken(req.params.token);
      if (!s) return res.status(404).json({ error: 'Sessão não encontrada' });
      const tot = await pool.query(
        `SELECT COALESCE(SUM(qty),0)::int AS pecas, COUNT(DISTINCT product_id)::int AS produtos,
                COUNT(DISTINCT counter)::int AS pessoas
         FROM count_entries WHERE session_id = $1`, [s.id]);
      res.json({ titulo: s.titulo, stock_id: s.stock_id, status: s.status, totais: tot.rows[0] });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Busca de produto ATIVO por sku/ean/nome (campos mínimos; sem custo)
  app.get('/api/public-count/:token/search', async (req, res) => {
    try {
      const s = await sessaoDoToken(req.params.token);
      if (!s) return res.status(404).json({ error: 'Sessão não encontrada' });
      const q = String(req.query.q || '').trim();
      if (q.length < 2) return res.json([]);
      const r = await pool.query(
        `SELECT p.id, p.sku, p.name, p.size, p.color, p.category, p.price,
                COALESCE(st.quantity, 0) AS saldo_sistema
         FROM products p
         LEFT JOIN stock st ON st.product_id = p.id AND st.stock_id = $2
         WHERE p.active = true AND (p.sku ILIKE $1 OR p.ean = $3 OR p.name ILIKE $1)
         ORDER BY (p.sku ILIKE $1) DESC, p.name LIMIT 12`,
        [`%${q}%`, s.stock_id, q]);
      res.json(r.rows);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Lança uma contagem (soma com as demais da sessão)
  app.post('/api/public-count/:token/entries', async (req, res) => {
    try {
      const s = await sessaoDoToken(req.params.token);
      if (!s) return res.status(404).json({ error: 'Sessão não encontrada' });
      if (s.status !== 'aberta') return res.status(409).json({ error: 'Esta contagem já foi finalizada' });
      const { product_id, qty, counter } = req.body || {};
      const n = parseInt(qty, 10);
      if (!product_id || !Number.isInteger(n) || n < 1 || n > 500) {
        return res.status(400).json({ error: 'Quantidade inválida (1 a 500)' });
      }
      const p = await pool.query('SELECT id FROM products WHERE id = $1 AND active = true', [product_id]);
      if (!p.rows.length) return res.status(404).json({ error: 'Produto não encontrado' });
      const id = uuidv4();
      await pool.query(
        'INSERT INTO count_entries (id, session_id, product_id, qty, counter) VALUES ($1,$2,$3,$4,$5)',
        [id, s.id, product_id, n, String(counter || 'sem nome').slice(0, 40)]);
      const tot = await pool.query(
        'SELECT COALESCE(SUM(qty),0)::int AS total_produto FROM count_entries WHERE session_id = $1 AND product_id = $2',
        [s.id, product_id]);
      res.json({ ok: true, id, total_produto: tot.rows[0].total_produto });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Minhas contagens (para conferir/desfazer)
  app.get('/api/public-count/:token/entries', async (req, res) => {
    try {
      const s = await sessaoDoToken(req.params.token);
      if (!s) return res.status(404).json({ error: 'Sessão não encontrada' });
      const counter = String(req.query.counter || '').slice(0, 40);
      const r = await pool.query(
        `SELECT e.id, e.product_id, e.qty, e.created_at, p.sku, p.name, p.size, p.color
         FROM count_entries e JOIN products p ON p.id = e.product_id
         WHERE e.session_id = $1 AND e.counter = $2
         ORDER BY e.created_at DESC LIMIT 60`, [s.id, counter]);
      res.json(r.rows);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Desfazer um lançamento (enquanto a sessão está aberta)
  app.delete('/api/public-count/:token/entries/:id', async (req, res) => {
    try {
      const s = await sessaoDoToken(req.params.token);
      if (!s) return res.status(404).json({ error: 'Sessão não encontrada' });
      if (s.status !== 'aberta') return res.status(409).json({ error: 'Contagem já finalizada' });
      await pool.query('DELETE FROM count_entries WHERE id = $1 AND session_id = $2', [req.params.id, s.id]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
}

module.exports = { setup };
