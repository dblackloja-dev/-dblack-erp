const express = require('express');
const compression = require('compression');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
require('dotenv').config();
const Anthropic = require('@anthropic-ai/sdk');

// uncaughtException: loga e reinicia limpo (Railway/PM2 restartam o processo)
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT FATAL]', err.stack || err.message);
  setTimeout(() => process.exit(1), 1000); // dá tempo pro log flush
});
// unhandledRejection: loga mas não derruba (promises rejeitadas geralmente não corrompem estado)
process.on('unhandledRejection', (err) => { console.error('[UNHANDLED]', err?.message || err); });

const { queryAll, queryOne, queryRun, initDB, pool, connectWithTimeout } = require('./database');
const app = express();
const PORT = process.env.PORT || 3001;
const UPLOAD_DIR = path.resolve(__dirname, process.env.UPLOAD_DIR || '../uploads');
// JWT_SECRET DEVE ser definido no .env — sem fallback inseguro
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('❌ ERRO: JWT_SECRET não está definido no .env! O servidor não pode iniciar sem ele.');
  process.exit(1);
}

// Garante que a pasta de uploads existe
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// CORS — lista fixa de origens permitidas (definir no .env separado por vírgula)
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:5173,http://localhost:3000').split(',').map(s => s.trim());
app.use((req, res, next) => {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,PATCH,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(compression());
app.use(express.json({ limit: '10mb' }));
app.use('/uploads', express.static(UPLOAD_DIR));

// Timeout global: evita requests pendurados (30s para GET, 60s para escritas)
app.use((req, res, next) => {
  const timeout = req.method === 'GET' ? 30000 : 60000;
  res.setTimeout(timeout, () => {
    if (!res.headersSent) {
      console.error(`[TIMEOUT] ${req.method} ${req.path} excedeu ${timeout / 1000}s`);
      res.status(504).json({ error: 'Tempo limite excedido. Tente novamente.' });
    }
  });
  next();
});

// ─── AUTH MIDDLEWARE ───
const authMiddleware = (req, res, next) => {
  if (req.path === '/auth/login') return next();
  if (req.path === '/auth/verify') return next();
  if (req.path === '/qz-cert' || req.path === '/qz-sign') return next();
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) return res.status(401).json({ error: 'Token necessário' });
  try {
    req.user = jwt.verify(auth.split(' ')[1], JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Token inválido ou expirado' });
  }
};
// Pré-cadastro público do Cliente Black (link na bio) — único endpoint sem token, com rate limit
const loyalty = require('./loyalty');
app.post('/api/loyalty/public-signup', loyalty.publicSignupHandler(pool));
// Cupom de campanha p/ o checkout (banco separado): checar e resgatar, com rate limit
const publicCoupons = loyalty.publicCouponHandlers(pool);
app.post('/api/loyalty/public-coupon-check', publicCoupons.check);
app.post('/api/loyalty/public-coupon-redeem', publicCoupons.redeem);
// Página pública de adesão (link enviado pelo chat/bio) — mesma origem do endpoint acima
app.get('/cliente-black', (req, res) => res.sendFile(path.join(__dirname, 'public', 'cliente-black.html')));
// Contagem de estoque multi-dispositivo: link público por loja (token), equipe conta do celular
require('./contagem').setup(app, pool);

// ─── ETIQUETAS 50x75 — fila pro agente local da Elgin L42 (PC da loja) ───
// 04/11: o caminho Chrome→driver girava/desalinhava a impressão sem conserto confiável;
// o agente local consome esta fila e imprime RAW (linguagem nativa) direto na L42.
pool.query(`CREATE TABLE IF NOT EXISTS label_jobs (
  id SERIAL PRIMARY KEY,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  printed_at TIMESTAMPTZ
)`).then(() =>
  // 22/12: duas impressoras de preço — 'elgin' (L42 da loja) e 'zebra' (ZD220 da matriz).
  // O agente da loja não manda ?printer= e segue recebendo só os jobs 'elgin'.
  pool.query(`ALTER TABLE label_jobs ADD COLUMN IF NOT EXISTS printer TEXT DEFAULT 'elgin'`)
).catch(e => console.error('label_jobs:', e.message));
const labelAgentAuth = (req, res, next) => {
  const t = process.env.LABEL_AGENT_TOKEN;
  if (!t) return res.status(503).json({ error: 'LABEL_AGENT_TOKEN não configurado no servidor' });
  if (req.headers['x-label-token'] !== t) return res.status(403).json({ error: 'Não autorizado' });
  next();
};
app.get('/api/labels/pending', labelAgentAuth, async (req, res) => {
  const printer = req.query.printer === 'zebra' ? 'zebra' : 'elgin';
  res.json(await queryAll("SELECT id, payload FROM label_jobs WHERE printed_at IS NULL AND COALESCE(printer,'elgin') = $1 ORDER BY id ASC LIMIT 10", [printer]));
});
app.post('/api/labels/:id/printed', labelAgentAuth, async (req, res) => {
  await queryRun('UPDATE label_jobs SET printed_at = NOW() WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
});

app.use('/api', authMiddleware);

// ─── RBAC MIDDLEWARE — controle de permissão por role ───
// Roles: admin > gestor > gerente > vendedor
const requireRole = (...allowedRoles) => (req, res, next) => {
  if (!req.user || !allowedRoles.includes(req.user.role)) {
    return res.status(403).json({ error: 'Sem permissão para esta ação' });
  }
  next();
};

// ─── CLIENTE BLACK — quote, cadastro, config, dashboard, jobs ───
app.use('/api', loyalty.router(pool, { requireRole }));

// ─── 🎙️ ESCUTA DO CAIXA — anti "venda por fora" (upload, análise e painel) ───
require('./escuta').setup(app, pool, requireRole);

// Tela de etiquetas manda o lote pra fila do agente (precisa estar logado no ERP)
app.post('/api/labels/queue', async (req, res) => {
  const labels = Array.isArray(req.body?.labels) ? req.body.labels : [];
  if (!labels.length) return res.status(400).json({ error: 'Nenhuma etiqueta na fila' });
  if (labels.length > 400) return res.status(400).json({ error: 'Máximo de 400 etiquetas por envio' });
  const printer = req.body?.printer === 'zebra' ? 'zebra' : 'elgin';
  await queryRun('INSERT INTO label_jobs (payload, printer) VALUES ($1, $2)', [JSON.stringify({ labels, by: req.user?.name || req.user?.username || '' }), printer]);
  res.json({ ok: true, count: labels.length });
});

// ─── LIBERAÇÃO REMOTA DE DESCONTO ───
// O caixa pede a liberação de um desconto acima do limite e um admin/gestor/gerente
// aprova de qualquer computador (sem digitar senha no PDV). Pedido expira em 15 min.
const AUTH_REQ_TTL = "created_at > NOW() - interval '15 minutes'";

app.post('/api/discount-auth', async (req, res) => {
  try {
    const { store_id, subtotal, discount_value, discount_pct, customer_name } = req.body;
    if (!(Number(discount_value) > 0)) return res.status(400).json({ error: 'Desconto inválido' });
    // Um pedido ativo por caixa — pedir de novo cancela o anterior
    await queryRun("UPDATE discount_auth_requests SET status = 'canceled' WHERE status = 'pending' AND requested_by_id = $1", [req.user.id]);
    const id = uuidv4();
    await queryRun(
      `INSERT INTO discount_auth_requests (id, store_id, requested_by_id, requested_by_name, subtotal, discount_value, discount_pct, customer_name, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',NOW())`,
      [id, store_id || '', req.user.id, req.user.name || '', Number(subtotal) || 0, Number(discount_value), Number(discount_pct) || 0, customer_name || '']
    );
    res.json({ id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Pendentes (sino do admin) — só dos últimos 15 min
app.get('/api/discount-auth/pending', requireRole('admin', 'gestor', 'gerente'), async (req, res) => {
  try {
    const rows = await queryAll(`SELECT * FROM discount_auth_requests WHERE status = 'pending' AND ${AUTH_REQ_TTL} ORDER BY created_at`);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Status de um pedido (o PDV fica pollando enquanto aguarda)
app.get('/api/discount-auth/:id', async (req, res) => {
  try {
    const r = await queryOne('SELECT * FROM discount_auth_requests WHERE id = $1', [req.params.id]);
    if (!r) return res.status(404).json({ error: 'Pedido não encontrado' });
    if (r.status === 'pending' && new Date(r.created_at).getTime() < Date.now() - 15 * 60 * 1000) r.status = 'expired';
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Decisão remota — fica registrado quem liberou/negou
app.post('/api/discount-auth/:id/decide', requireRole('admin', 'gestor', 'gerente'), async (req, res) => {
  try {
    const approved = req.body.approved === true;
    const result = await queryRun(
      `UPDATE discount_auth_requests SET status = $1, decided_by_id = $2, decided_by_name = $3, decided_at = NOW()
       WHERE id = $4 AND status = 'pending' AND ${AUTH_REQ_TTL}`,
      [approved ? 'approved' : 'denied', req.user.id, req.user.name || '', req.params.id]
    );
    if (!result.rowCount) return res.status(409).json({ error: 'Pedido já decidido, cancelado ou expirado' });
    res.json({ ok: true, status: approved ? 'approved' : 'denied' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Caixa desiste do pedido
app.post('/api/discount-auth/:id/cancel', async (req, res) => {
  try {
    await queryRun("UPDATE discount_auth_requests SET status = 'canceled' WHERE id = $1 AND status = 'pending' AND requested_by_id = $2", [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Multer — upload de fotos de produtos
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `product-${Date.now()}-${Math.random().toString(36).slice(2, 6)}${ext}`);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|gif|webp/;
    const ok = allowed.test(path.extname(file.originalname).toLowerCase()) && allowed.test(file.mimetype);
    cb(ok ? null : new Error('Apenas imagens!'), ok);
  }
});

// Helpers
const genId = () => uuidv4().split('-')[0] + Date.now().toString(36).slice(-4);
// Data local Brasil (UTC-3) no formato YYYY-MM-DD — evita bug de fuso com toISOString (UTC)
const today = () => { const d = new Date(Date.now() - 3 * 60 * 60 * 1000); return d.toISOString().split('T')[0]; };
const now = () => new Date().toISOString();
// CURRENT_DATE do PostgreSQL usa timezone do servidor (UTC). Usar timezone Brasil nos queries.
const CURRENT_DATE_BR = "(NOW() AT TIME ZONE 'America/Sao_Paulo')::date";

// ═══════════════════════════════════════════
// ═══  STORES                             ═══
// ═══════════════════════════════════════════
app.get('/api/stores', async (req, res) => {
  try {
    const stores = await queryAll('SELECT * FROM stores');
    res.json(stores);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  SETTINGS (configurações gerais)    ═══
// ═══════════════════════════════════════════
// Retorna todas as configurações como objeto { chave: valor }
app.get('/api/settings', async (req, res) => {
  try {
    const rows = await queryAll('SELECT key, value FROM settings');
    const out = {};
    rows.forEach(r => { try { out[r.key] = JSON.parse(r.value); } catch { out[r.key] = r.value; } });
    res.json(out);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.put('/api/settings/:key', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    const { value } = req.body;
    await queryRun(
      `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_by = $3, updated_at = NOW()`,
      [req.params.key, JSON.stringify(value), req.user.name || req.user.id]
    );
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ─── SORTEIO "NÚMERO DA SORTE" ───
// Venda no PDV >= valor mínimo gera número sequencial (settings.raffle {active, min}).
// O PDV RESERVA o número antes de imprimir o cupom (auto-print não espera o POST da
// venda, que vai pela fila offline); o POST /api/sales garante o número de qualquer
// jeito — tudo idempotente por sale_id.
// Devolve ARRAY com todos os números da venda (1 número a cada R$ min — ex.: 199,80 = 2 números).
// Idempotente por (sale_id, seq); teto de 50 números por venda.
async function raffleEnter(s) {
  let cfg = null;
  try { cfg = JSON.parse((await queryOne(`SELECT value FROM settings WHERE key = 'raffle'`))?.value || 'null'); } catch {}
  if (!cfg?.active) return null;
  const min = +cfg.min > 0 ? +cfg.min : 99.9;
  const qty = Math.min(Math.floor((+s.total || 0) / min), 50);
  if (qty < 1 || (s.status || 'Concluída') === 'Cancelada') return null;
  // Regra do dono (24/10): venda AVULSA (sem cliente identificado) não concorre —
  // não tem como contatar o ganhador. Identificou o cliente, ganha número.
  const nomeCliente = String(s.customer || '').trim();
  if (!nomeCliente || /^avulso$/i.test(nomeCliente)) return null;
  const phone = String(s.phone || '').replace(/\D/g, '');
  for (let seq = 1; seq <= qty; seq++) {
    await queryRun(
      `INSERT INTO raffle_entries (sale_id, seq, store_id, customer, customer_id, total, phone)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (sale_id, seq) DO NOTHING`,
      [s.sale_id, seq, s.store_id || '', s.customer || 'Avulso', s.customer_id || '', +s.total || 0, phone]);
  }
  // Reserva do PDV pode vir sem telefone; o POST /api/sales completa depois
  if (phone) await queryRun(`UPDATE raffle_entries SET phone = $1 WHERE sale_id = $2 AND COALESCE(phone,'') = ''`, [phone, s.sale_id]).catch(() => {});
  const rows = await queryAll('SELECT n FROM raffle_entries WHERE sale_id = $1 ORDER BY seq', [s.sale_id]);
  return rows.length ? rows.map(r => r.n) : null;
}

// Página do sorteio ao vivo (pra filmar): login admin + números girando + confete
app.get('/sorteio', (req, res) => {
  res.set('Content-Type', 'text/html; charset=utf-8').send(require('./sorteio-page'));
});

app.post('/api/raffle/reserve', async (req, res) => {
  try {
    const { sale_id, store_id, customer, customer_id, total, phone } = req.body || {};
    if (!sale_id) return res.status(400).json({ error: 'sale_id obrigatório' });
    const nums = await raffleEnter({ sale_id, store_id, customer, customer_id, total, phone });
    res.json({ number: nums?.[0] ?? null, numbers: nums || [] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/raffle/by-sale/:id', async (req, res) => {
  try {
    const rows = await queryAll('SELECT n FROM raffle_entries WHERE sale_id = $1 ORDER BY seq', [req.params.id]);
    res.json({ number: rows[0]?.n ?? null, numbers: rows.map(r => r.n) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/raffle/entries', requireRole('admin', 'gestor', 'gerente'), async (req, res) => {
  try {
    // Entradas 'ck_%' são pedidos pagos da lojinha/checkout (sem venda no PDV) — sempre válidas
    const entries = await queryAll(
      `SELECT e.n, e.sale_id, e.customer, e.store_id, e.total, e.created_at,
              COALESCE(s.cupom, e.customer_id) AS cupom, s.status
       FROM raffle_entries e LEFT JOIN sales s ON s.id = e.sale_id
       ORDER BY e.n DESC LIMIT 200`);
    let draws = [];
    try { draws = JSON.parse((await queryOne(`SELECT value FROM settings WHERE key = 'raffle_draws'`))?.value || '[]'); } catch {}
    const naoAvulso = e => { const n = String(e.customer || '').trim(); return n && !/^avulso$/i.test(n); };
    const isValid = e => naoAvulso(e) && ((e.status && e.status !== 'Cancelada') || (!e.status && String(e.sale_id || '').startsWith('ck_')));
    res.json({ count: entries.length ? entries[0].n : 0, valid: entries.filter(isValid).length, entries, draws });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/raffle/draw', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    // Concorre: venda do PDV/chat não-cancelada OU pedido pago da lojinha ('ck_%', sem venda no PDV)
    const w = await queryOne(
      `SELECT e.n, e.customer, e.store_id, e.total, COALESCE(s.cupom, e.customer_id) AS cupom, s.customer_whatsapp
       FROM raffle_entries e LEFT JOIN sales s ON s.id = e.sale_id
       WHERE ((s.id IS NOT NULL AND s.status != 'Cancelada') OR (s.id IS NULL AND e.sale_id LIKE 'ck_%'))
         AND TRIM(COALESCE(e.customer, '')) <> '' AND LOWER(TRIM(e.customer)) <> 'avulso'
       ORDER BY random() LIMIT 1`);
    if (!w) return res.status(404).json({ error: 'Nenhum número válido para sortear.' });
    const winner = { ...w, at: new Date().toISOString(), by: req.user.name || req.user.id };
    let draws = [];
    try { draws = JSON.parse((await queryOne(`SELECT value FROM settings WHERE key = 'raffle_draws'`))?.value || '[]'); } catch {}
    draws.unshift(winner);
    await queryRun(
      `INSERT INTO settings (key, value, updated_by, updated_at) VALUES ('raffle_draws', $1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_by = $2, updated_at = NOW()`,
      [JSON.stringify(draws.slice(0, 20)), winner.by]);
    res.json(winner);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── PEÇAS NO SITE — CONFERÊNCIA DE ESTOQUE COM FOTO ───
// O checkout grava em site_links os DBK que subiram pro site (nome lá pode ser outro;
// o DBK é o elo). Cada loja PRECISA conferir a peça fisicamente (contagem + foto)
// antes de o estoque dela valer na venda online. A contagem ajusta o estoque na hora.
// Matriz FORA da conferência (decisão do dono 05/11): o estoque do site já é
// contado na matriz no próprio cadastro — só Divino e São João conferem.
const SITE_CONF_STOCKS = ['loja1', 'loja2'];
const SITE_CONF_LABEL = { loja1: 'Divino', loja2: 'São João', shared_matriz: 'Matriz' };

// Venda na matriz/e-commerce baixa a peça vinculada também no SITE (pedido do dono 18/11).
// A variação vem do popup do caixa (item.site_variants); sem escolha, o site baixa
// da variação de maior estoque. Lojas 1/2 ficam fora: o pool online delas já é
// capado no estoque vivo. Fire-and-forget — falha nunca afeta a venda.
const CHECKOUT_URL = (process.env.CHECKOUT_URL || '').replace(/\/$/, '');
const CHECKOUT_TOKEN = process.env.CHECKOUT_TOKEN || '';
async function siteDebitFromSale(saleId, items) {
  if (!CHECKOUT_URL || !CHECKOUT_TOKEN || !Array.isArray(items) || !items.length) return;
  const ids = [...new Set(items.map(i => i && i.id).filter(Boolean))];
  if (!ids.length) return;
  const prods = await queryAll('SELECT id, sku FROM products WHERE id = ANY($1)', [ids]);
  const skuOf = Object.fromEntries(prods.map(p => [p.id, String(p.sku || '').toUpperCase()]));
  const allSkus = [...new Set(Object.values(skuOf).filter(Boolean))];
  if (!allSkus.length) return;
  const linked = new Set((await queryAll('SELECT sku FROM site_links WHERE sku = ANY($1)', [allSkus])).map(r => r.sku));
  const out = [];
  for (const it of items) {
    const sku = skuOf[it.id];
    if (!sku || !linked.has(sku)) continue;
    const qty = Math.max(1, parseInt(it.qty) || 1);
    const chosen = (Array.isArray(it.site_variants) ? it.site_variants : []).slice(0, qty);
    for (const v of chosen) out.push({ erp_sku: sku, qty: 1, color: v.color || '', size: v.size || '' });
    if (qty - chosen.length > 0) out.push({ erp_sku: sku, qty: qty - chosen.length });
  }
  if (!out.length) return;
  for (let t = 1; t <= 3; t++) {
    try {
      const r = await fetch(`${CHECKOUT_URL}/api/integration/erp-sale`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-integration-token': CHECKOUT_TOKEN },
        body: JSON.stringify({ sale_id: `pdv_${saleId}`, origin: 'pdv-matriz', items: out }),
        signal: AbortSignal.timeout(15000),
      });
      if (r.ok) {
        const j = await r.json().catch(() => ({}));
        if (!j.duplicate) console.log(`🛒 Baixa no site (venda PDV ${saleId}):`, JSON.stringify(j.items || out));
        return;
      }
      throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      if (t === 3) throw e;
      await new Promise(rs => setTimeout(rs, 1500 * t));
    }
  }
}

// Tudo que está no site + status de conferência por loja (o sino do App usa isso)
app.get('/api/site-links', async (req, res) => {
  try {
    const links = await queryAll(`
      SELECT l.sku, l.site_product, l.variants, l.photo, l.linked_at, p.name AS erp_name, p.id AS product_id
      FROM site_links l LEFT JOIN products p ON p.sku = l.sku
      ORDER BY l.linked_at DESC`);
    const confs = await queryAll(`
      SELECT c.sku, c.store_id, c.qty_counted, c.user_name, c.created_at
      FROM site_confs c JOIN site_links l ON l.sku = c.sku
      WHERE c.created_at >= l.linked_at`);
    const stocks = await queryAll(`
      SELECT p.sku, s.stock_id, s.quantity
      FROM site_links l JOIN products p ON p.sku = l.sku
      JOIN stock s ON s.product_id = p.id WHERE s.stock_id = ANY($1)`, [SITE_CONF_STOCKS]);
    res.json({ links, confs, stocks });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Loja confere a peça: contagem POR COR/TAMANHO (grade do site) + foto obrigatória.
// O total ajusta o estoque do ERP; o detalhe por variação vai pro site saber quais
// tamanhos cada loja tem de verdade.
app.post('/api/site-confs', async (req, res) => {
  try {
    const { sku, stock_id, photo, details } = req.body || {};
    if (!SITE_CONF_STOCKS.includes(stock_id)) return res.status(400).json({ error: 'Loja inválida' });
    if (!Array.isArray(details) || details.length === 0) return res.status(400).json({ error: 'Informe a contagem por cor/tamanho' });
    const det = details.map(d => ({ color: String(d.color || ''), size: String(d.size || ''), qty: parseInt(d.qty, 10) }));
    if (det.some(d => !Number.isInteger(d.qty) || d.qty < 0)) return res.status(400).json({ error: 'Contagem inválida' });
    const qtd = det.reduce((s, d) => s + d.qty, 0);
    // Foto da câmera é opcional: a identificação visual vem da foto do SITE na tela
    if (photo && String(photo).length > 2_000_000) return res.status(400).json({ error: 'Foto grande demais — tente de novo' });
    const link = await queryOne(`SELECT sku FROM site_links WHERE sku = $1`, [sku]);
    if (!link) return res.status(404).json({ error: 'Essa peça não está (mais) no site' });
    const prod = await queryOne(`SELECT id, name FROM products WHERE sku = $1`, [sku]);
    if (!prod) return res.status(404).json({ error: 'Produto não encontrado no ERP' });

    const cur = await queryOne(`SELECT quantity FROM stock WHERE stock_id = $1 AND product_id = $2`, [stock_id, prod.id]);
    const atual = cur ? cur.quantity : 0;
    if (qtd !== atual) {
      await queryRun(
        `INSERT INTO stock (stock_id, product_id, quantity) VALUES ($1, $2, $3)
         ON CONFLICT (stock_id, product_id) DO UPDATE SET quantity = $3`,
        [stock_id, prod.id, qtd]);
      await queryRun(
        `INSERT INTO stock_movements (id, stock_id, product_id, type, quantity, reason, user_name, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
        ['sconf' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), stock_id, prod.id,
         qtd > atual ? 'ajuste_entrada' : 'ajuste_saida', Math.abs(qtd - atual),
         `Conferência peça no site (${sku}): sistema ${atual} → contado ${qtd}`, req.user.name || '']);
    }
    await queryRun(
      `INSERT INTO site_confs (sku, store_id, qty_counted, photo, user_name, details) VALUES ($1, $2, $3, $4, $5, $6)`,
      [sku, stock_id, qtd, photo ? String(photo) : null, req.user.name || '', JSON.stringify(det)]);
    console.log(`🛒 Conferência site: ${sku} em ${SITE_CONF_LABEL[stock_id]} = ${qtd} pçs (${req.user.name})${qtd !== atual ? ` — ajuste ${atual}→${qtd}` : ''}`);
    res.json({ ok: true, adjusted: qtd - atual });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  AUTH / USERS                       ═══
// ═══════════════════════════════════════════
app.post('/api/auth/login', async (req, res) => {
  try {
    const { login, password } = req.body;
    const user = await queryOne(
      `SELECT * FROM users WHERE (LOWER(name) = LOWER($1) OR LOWER(email) = LOWER($1)) AND active = true`,
      [login]
    );
    if (!user) return res.status(401).json({ error: 'Usuário ou senha inválidos' });

    let valid = false;
    if (user.password?.startsWith('$2')) {
      // Senha já com bcrypt
      valid = await bcrypt.compare(password, user.password);
    } else {
      // Senha em texto puro (legado) — valida e já atualiza para bcrypt
      valid = user.password === password || user.pin === password;
      if (valid) {
        const hash = await bcrypt.hash(password, 10);
        await queryRun('UPDATE users SET password = $1 WHERE id = $2', [hash, user.id]);
      }
    }

    if (!valid) return res.status(401).json({ error: 'Usuário ou senha inválidos' });

    const token = jwt.sign(
      { id: user.id, name: user.name, role: user.role, store_id: user.store_id },
      JWT_SECRET,
      { expiresIn: '12h' }
    );

    const { password: _p, pin: _pin, ...safeUser } = user;
    res.json({ ...safeUser, token });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Verifica se uma senha pertence a um usuário com permissão de cancelar
// Otimizado: verifica senhas legadas primeiro (rápido) e limita bcrypt a 3 tentativas por vez
app.post('/api/auth/verify', async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.json({ authorized: false });
    const users = await queryAll(`SELECT * FROM users WHERE active = true AND role IN ('admin','gestor','gerente')`);

    // Primeiro: verifica senhas legadas (texto puro) — instantâneo
    for (const u of users) {
      if (u.password && !u.password.startsWith('$2')) {
        if (u.password === password || u.pin === password) {
          // Atualiza para bcrypt em background
          bcrypt.hash(password, 10).then(hash => {
            queryRun('UPDATE users SET password = $1 WHERE id = $2', [hash, u.id]).catch(() => {});
          });
          const { password: _p, pin: _pin, ...safeUser } = u;
          return res.json({ authorized: true, user: safeUser });
        }
      }
    }

    // Depois: verifica senhas bcrypt em paralelo (evita bloquear event loop ~600ms)
    const bcryptUsers = users.filter(u => u.password?.startsWith('$2'));
    if (bcryptUsers.length > 0) {
      const results = await Promise.all(bcryptUsers.map(u => bcrypt.compare(password, u.password)));
      const idx = results.findIndex(v => v);
      if (idx !== -1) {
        const { password: _p, pin: _pin, ...safeUser } = bcryptUsers[idx];
        return res.json({ authorized: true, user: safeUser });
      }
    }

    res.json({ authorized: false });
  } catch(e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Retorna o usuário autenticado pelo token
app.get('/api/auth/me', async (req, res) => {
  try {
    const user = await queryOne('SELECT * FROM users WHERE id = $1 AND active = true', [req.user.id]);
    if (!user) return res.status(401).json({ error: 'Usuário não encontrado' });
    const { password: _p, pin: _pin, ...safeUser } = user;
    res.json(safeUser);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.get('/api/users', async (req, res) => {
  try {
    const users = await queryAll('SELECT id, name, email, role, store_id, active, avatar, created_at FROM users ORDER BY name');
    res.json(users);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/users', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    const { name, email, password, pin, role, store_id, avatar } = req.body;
    const id = genId();
    const rawPass = password || pin || 'mudar123';
    const hash = await bcrypt.hash(rawPass, 10);
    await queryRun(
      'INSERT INTO users (id, name, email, password, role, store_id, avatar) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, name, email || '', hash, role || 'vendedor', store_id || 'all', avatar || name.slice(0, 2).toUpperCase()]
    );
    res.json({ id, name, email, role, store_id, active: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.put('/api/users/:id', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    const { name, email, password, pin, role, store_id, active, avatar } = req.body;
    const rawPass = password || pin;
    let hash = undefined;
    if (rawPass && !rawPass.startsWith('$2')) {
      hash = await bcrypt.hash(rawPass, 10);
    }
    if (hash) {
      await queryRun(
        'UPDATE users SET name=$1, email=$2, password=$3, role=$4, store_id=$5, active=$6, avatar=$7 WHERE id=$8',
        [name, email || '', hash, role, store_id, active !== false, avatar, req.params.id]
      );
    } else {
      await queryRun(
        'UPDATE users SET name=$1, email=$2, role=$3, store_id=$4, active=$5, avatar=$6 WHERE id=$7',
        [name, email || '', role, store_id, active !== false, avatar, req.params.id]
      );
    }
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.delete('/api/users/:id', requireRole('admin'), async (req, res) => {
  try {
    if (req.params.id === req.user.id) return res.status(400).json({ error: 'Você não pode excluir seu próprio usuário' });
    await queryRun('DELETE FROM users WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  PRODUCTS                           ═══
// ═══════════════════════════════════════════
app.get('/api/products', async (req, res) => {
  try {
    // A coluna photo NÃO pode ser lida aqui: com fotos base64 multi-MB no banco, qualquer
    // expressão sobre ela (até um LIKE) descomprime TODAS as fotos e a listagem trava por
    // minutos (tabela chegou a 3GB em 2026-08-19). Fotos vêm em lote via /products/photos.
    const products = await queryAll(`SELECT id, name, sku, ean, ref, category, brand, supplier, size, color, price, price_avista, cost, margin, min_stock, img,
      NULL as photo,
      variations, active, created_at, updated_at FROM products ORDER BY created_at DESC`);
    products.forEach(p => {
      try { p.variations = JSON.parse(p.variations || '[]'); } catch { p.variations = []; }
    });
    res.json(products);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Custo automático (regra do dono, 10/09/2026): o custo real não é revelado aos
// colaboradores, então cadastros sem custo — ou com custo igual ao preço, hábito de
// quem preenchia os dois campos — têm o custo derivado do preço pela margem padrão
// (markup 122% → custo = preço ÷ 2,22). Custo real diferente do preço (informado pelo
// admin) é sempre respeitado. Margem ajustável em settings.default_margin.{percent}.
const DEFAULT_MARGIN_PERCENT = 122;
async function resolveCost(price, cost) {
  const p = +price || 0;
  const c = +cost || 0;
  if (c > 0 && Math.abs(c - p) > 0.005) return c;
  let pct = DEFAULT_MARGIN_PERCENT;
  try {
    const row = await queryOne("SELECT value FROM settings WHERE key = 'default_margin'");
    const v = row ? JSON.parse(row.value) : null;
    if (v && +v.percent > 0) pct = +v.percent;
  } catch {}
  return Math.round((p / (1 + pct / 100)) * 100) / 100;
}

app.post('/api/products', async (req, res) => {
  try {
    const p = req.body;
    // Trava contra frontend desatualizado (pré-19/08/2026): o gerador antigo criava
    // SKU DBK-100000+ e EAN 789+sequencial sem dígito verificador (leitor não bipa).
    // O catálogo novo recomeçou em DBK-0001, então SKU gerado nessa faixa = página velha.
    const skuLegado = /^DBK-(\d+)$/.exec(p.sku || '');
    if (skuLegado && parseInt(skuLegado[1]) >= 100000) {
      return res.status(400).json({ error: 'Esta máquina está com o sistema desatualizado — pressione Ctrl+F5 no navegador e cadastre o produto novamente' });
    }
    const id = p.id || genId();
    const cost = await resolveCost(p.price, p.cost);
    const margin = cost > 0 ? ((p.price - cost) / cost * 100) : 0;
    const vars = JSON.stringify(p.variations || []);
    await queryRun(
      `INSERT INTO products (id, name, sku, ean, ref, category, brand, supplier, size, color, price, cost, margin, min_stock, img, photo, variations, active, price_avista)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [id, p.name, p.sku, p.ean || '', p.ref || '', p.category || 'Camisetas', p.brand || "D'Black",
       p.supplier || '', p.size || '', p.color || '', p.price, cost, margin, p.min_stock ?? 0,
       p.img || '👕', p.photo || '', vars, p.active !== false, (+p.price_avista > 0 ? +p.price_avista : null)]
    );

    // Inicializa estoque em todos os stock_ids
    const stores = await queryAll('SELECT DISTINCT stock_id FROM stores');
    for (const s of stores) {
      await queryRun(
        'INSERT INTO stock (stock_id, product_id, quantity) VALUES ($1,$2,0) ON CONFLICT DO NOTHING',
        [s.stock_id, id]
      );
    }

    res.json({ id, ...p, cost, margin, variations: p.variations || [] });
  } catch (e) {
    if (res.headersSent) return;
    // 23505 = unique_violation: antes devolvia 500 genérico e o caixa tentava de novo às cegas
    if (e.code === '23505') {
      const campo = /sku/i.test(e.constraint || '') ? 'SKU' : /ean/i.test(e.constraint || '') ? 'EAN' : 'SKU/EAN';
      return res.status(400).json({ error: `${campo} já cadastrado em outro produto — busque pelo código antes de cadastrar de novo` });
    }
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/products/:id', async (req, res) => {
  try {
    const p = req.body;
    const cost = await resolveCost(p.price, p.cost);
    const margin = cost > 0 ? ((p.price - cost) / cost * 100) : 0;
    const vars = JSON.stringify(p.variations || []);
    await queryRun(
      `UPDATE products SET name=$1, sku=$2, ean=$3, ref=$4, category=$5, brand=$6, supplier=$7, size=$8, color=$9,
       price=$10, cost=$11, margin=$12, min_stock=$13, img=$14, photo=$15, variations=$16, active=$17, price_avista=$18, updated_at=NOW() WHERE id=$19`,
      [p.name, p.sku, p.ean || '', p.ref || '', p.category, p.brand, p.supplier || '', p.size || '',
       p.color || '', p.price, cost, margin, p.min_stock ?? 0, p.img || '👕', p.photo || '', vars, p.active !== false, (+p.price_avista > 0 ? +p.price_avista : null), req.params.id]
    );
    res.json({ success: true, cost, margin });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Renomeia/mescla categoria em massa (gerenciador de categorias do catálogo)
app.post('/api/products/rename-category', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    const { from, to } = req.body || {};
    if (!from || !to || !String(to).trim()) return res.status(400).json({ error: 'from/to obrigatórios' });
    const r = await pool.query('UPDATE products SET category = $2, updated_at = NOW() WHERE category = $1', [from, String(to).trim()]);
    res.json({ updated: r.rowCount });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.delete('/api/products/:id', async (req, res) => {
  try {
    await queryRun('UPDATE products SET active = false WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Retorna fotos de produtos específicos (por IDs via query string)
app.get('/api/products/photos', async (req, res) => {
  try {
    const { ids } = req.query;
    if (!ids) return res.json({});
    const idList = ids.split(',').slice(0, 50); // máximo 50 por vez
    const placeholders = idList.map((_, i) => `$${i + 1}`).join(',');
    const rows = await queryAll(`SELECT id, photo FROM products WHERE id IN (${placeholders}) AND photo IS NOT NULL AND photo != ''`, idList);
    const map = {};
    rows.forEach(r => { map[r.id] = r.photo; });
    res.json(map);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Busca foto de um produto específico
app.get('/api/products/:id/photo', async (req, res) => {
  try {
    const p = await queryOne('SELECT photo FROM products WHERE id = $1', [req.params.id]);
    res.json({ photo: p?.photo || '' });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Upload de foto
app.post('/api/products/:id/photo', upload.single('photo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Nenhuma imagem enviada' });
    const photoUrl = `/uploads/${req.file.filename}`;
    await queryRun('UPDATE products SET photo = $1 WHERE id = $2', [photoUrl, req.params.id]);
    res.json({ photo: photoUrl });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  CATEGORIES                         ═══
// ═══════════════════════════════════════════
app.get('/api/categories', async (req, res) => {
  try {
    const rows = await queryAll('SELECT name FROM categories ORDER BY name');
    res.json(rows.map(c => c.name));
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/categories', async (req, res) => {
  try {
    await queryRun('INSERT INTO categories (name) VALUES ($1) ON CONFLICT DO NOTHING', [req.body.name]);
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: 'Categoria já existe' }); }
});

app.delete('/api/categories/:name', async (req, res) => {
  try {
    await queryRun('DELETE FROM categories WHERE name = $1', [req.params.name]);
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  STOCK                              ═══
// ═══════════════════════════════════════════
app.get('/api/stock', async (req, res) => {
  try {
    const rows = await queryAll('SELECT stock_id, product_id, quantity FROM stock');
    const result = {};
    rows.forEach(r => {
      if (!result[r.stock_id]) result[r.stock_id] = {};
      result[r.stock_id][r.product_id] = r.quantity;
    });
    res.json(result);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.get('/api/stock/:stockId', async (req, res) => {
  try {
    const rows = await queryAll('SELECT product_id, quantity FROM stock WHERE stock_id = $1', [req.params.stockId]);
    const result = {};
    rows.forEach(r => { result[r.product_id] = r.quantity; });
    res.json(result);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Sync em massa — recebe todo o estoque de uma vez (batched para performance)
app.post('/api/stock/bulk', async (req, res) => {
  try {
    const { stock } = req.body; // { stockId: { productId: qty, ... }, ... }
    let count = 0;
    const values = [];
    const params = [];
    let idx = 1;
    for (const [stockId, products] of Object.entries(stock)) {
      for (const [productId, quantity] of Object.entries(products)) {
        values.push(`($${idx},$${idx+1},$${idx+2})`);
        params.push(stockId, productId, quantity);
        idx += 3;
        count++;
      }
    }
    if (values.length > 0) {
      // Batch em grupos de 200 para evitar query muito grande
      const BATCH_SIZE = 200;
      for (let i = 0; i < values.length; i += BATCH_SIZE) {
        const batchValues = values.slice(i, i + BATCH_SIZE);
        const batchParams = params.slice(i * 3, (i + BATCH_SIZE) * 3);
        // Recalcula placeholders para o batch
        const batchPlaceholders = [];
        for (let j = 0; j < batchValues.length; j++) {
          batchPlaceholders.push(`($${j*3+1},$${j*3+2},$${j*3+3})`);
        }
        await queryRun(
          `INSERT INTO stock (stock_id, product_id, quantity) VALUES ${batchPlaceholders.join(',')} ON CONFLICT (stock_id, product_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
          batchParams
        );
      }
    }
    res.json({ success: true, count });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.put('/api/stock/:stockId/:productId', async (req, res) => {
  try {
    const { quantity, delta, type, reason, user_name } = req.body;
    const { stockId, productId } = req.params;

    if (delta !== undefined) {
      await queryRun(
        'UPDATE stock SET quantity = GREATEST(0, quantity + $1) WHERE stock_id = $2 AND product_id = $3',
        [delta, stockId, productId]
      );
    } else {
      await queryRun(
        'INSERT INTO stock (stock_id, product_id, quantity) VALUES ($1,$2,$3) ON CONFLICT (stock_id, product_id) DO UPDATE SET quantity = $3',
        [stockId, productId, quantity]
      );
    }

    if (type) {
      await queryRun(
        'INSERT INTO stock_movements (id, stock_id, product_id, type, quantity, reason, user_name) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [genId(), stockId, productId, type, Math.abs(delta ?? quantity), reason || '', user_name || '']
      );
    }

    const current = await queryOne('SELECT quantity FROM stock WHERE stock_id = $1 AND product_id = $2', [stockId, productId]);
    res.json({ quantity: current?.quantity || 0 });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/stock/transfer', async (req, res) => {
  const client = await connectWithTimeout();
  try {
    const { fromStockId, toStockId, productId, quantity, user_name } = req.body;

    await client.query('BEGIN');

    // Trava a linha de estoque para evitar race condition
    const { rows } = await client.query(
      'SELECT quantity FROM stock WHERE stock_id = $1 AND product_id = $2 FOR UPDATE',
      [fromStockId, productId]
    );
    if (!rows[0] || rows[0].quantity < quantity) {
      await client.query('ROLLBACK').catch(() => {});
      return res.status(400).json({ error: 'Estoque insuficiente' });
    }

    await client.query('UPDATE stock SET quantity = quantity - $1 WHERE stock_id = $2 AND product_id = $3', [quantity, fromStockId, productId]);
    await client.query(
      'INSERT INTO stock (stock_id, product_id, quantity) VALUES ($1,$2,$3) ON CONFLICT (stock_id, product_id) DO UPDATE SET quantity = stock.quantity + $3',
      [toStockId, productId, quantity]
    );

    await client.query(
      'INSERT INTO stock_movements (id, stock_id, product_id, type, quantity, reason, from_store, to_store, user_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [genId(), fromStockId, productId, 'transfer_out', quantity, 'Transferência', fromStockId, toStockId, user_name || '']
    );
    await client.query(
      'INSERT INTO stock_movements (id, stock_id, product_id, type, quantity, reason, from_store, to_store, user_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [genId(), toStockId, productId, 'transfer_in', quantity, 'Transferência', fromStockId, toStockId, user_name || '']
    );

    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// Cupom de transferência (2ª via): o frontend manda o payload completo do cupom.
// id vem do cliente → idempotente (fila offline pode reenviar).
app.post('/api/transfers', async (req, res) => {
  try {
    const { id, fromStockId, toStockId, data } = req.body;
    if (!id || !data) return res.status(400).json({ error: 'id e data são obrigatórios' });
    await queryRun(
      'INSERT INTO transfers (id, from_stock_id, to_stock_id, data) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING',
      [id, fromStockId || '', toStockId || '', JSON.stringify(data)]
    );
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.get('/api/transfers', async (req, res) => {
  try {
    const { stockId } = req.query;
    const limit = Math.min(+req.query.limit || 30, 200);
    const rows = stockId
      ? await queryAll('SELECT * FROM transfers WHERE from_stock_id = $1 OR to_stock_id = $1 ORDER BY created_at DESC LIMIT $2', [stockId, limit])
      : await queryAll('SELECT * FROM transfers ORDER BY created_at DESC LIMIT $1', [limit]);
    res.json(rows);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.get('/api/stock/movements/:stockId', async (req, res) => {
  try {
    const movements = await queryAll(
      'SELECT * FROM stock_movements WHERE stock_id = $1 ORDER BY created_at DESC LIMIT 100',
      [req.params.stockId]
    );
    res.json(movements);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  SALES                              ═══
// ═══════════════════════════════════════════
app.get('/api/sales', async (req, res) => {
  try {
    const { store_id, days } = req.query;
    // days=N limita ao período recente (evita payload gigante que travava o app); sem days retorna tudo (compatibilidade)
    const conditions = [];
    const params = [];
    if (store_id) { params.push(store_id); conditions.push(`store_id = $${params.length}`); }
    if (days && parseInt(days) > 0) { params.push(parseInt(days)); conditions.push(`created_at >= NOW() - ($${params.length} || ' days')::interval`); }
    const sales = await queryAll(
      `SELECT * FROM sales ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''} ORDER BY created_at DESC`,
      params
    );
    sales.forEach(s => {
      try { s.items = JSON.parse(s.items); } catch { s.items = []; }
      try { s.payments = JSON.parse(s.payments || '[]'); } catch { s.payments = []; }
    });
    res.json(sales);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Totais agregados de TODAS as vendas (calculado no banco — leve) para os dashboards
app.get('/api/sales/stats', async (req, res) => {
  try {
    const stats = await queryAll(
      `SELECT store_id, COUNT(*) as count, COALESCE(SUM(total),0) as total
       FROM sales WHERE status != 'Cancelada' GROUP BY store_id`
    );
    res.json(stats);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/sales', async (req, res) => {
  const client = await connectWithTimeout();
  try {
    const s = req.body;
    const id = s.id || genId();

    // Cliente Black: se a venda usa saldo, confere ANTES de gravar (evita desconto sem saldo;
    // o trigger ainda faz clamp num race raro e emite evento balance_shortfall)
    if (Number(s.balance_used) > 0) {
      const cust = await loyalty.findCustomer(pool, s.customer_id ? { id: s.customer_id } : { phone: s.customer_whatsapp });
      const bal = cust ? Number((await client.query('SELECT loyalty_balance($1) b', [cust.id])).rows[0].b) : 0;
      if (!cust || bal + 0.001 < Number(s.balance_used)) {
        return res.status(409).json({ error: 'Saldo Cliente Black insuficiente — refaça a cotação.' });
      }
    }

    // 🎁 Vale presente como pagamento: valida ANTES de gravar.
    // Replay da fila offline (mesmo sale_id já debitado) pula a validação.
    const giftCode = String(s.gift_code || '').trim().toUpperCase();
    const giftValue = Math.round((+s.gift_value || 0) * 100) / 100;
    if (giftCode && giftValue > 0) {
      const already = await queryOne('SELECT 1 FROM gift_card_uses WHERE sale_id = $1', [id]);
      if (!already) {
        const gc = await queryOne('SELECT * FROM gift_cards WHERE code = $1', [giftCode]);
        if (!gc) return res.status(409).json({ error: 'Vale presente ' + giftCode + ' não encontrado.' });
        if (gc.status !== 'ativo') return res.status(409).json({ error: 'Vale ' + giftCode + ' já foi ' + (gc.status === 'usado' ? 'totalmente utilizado' : 'cancelado') + '.' });
        if (gc.expires_at && new Date(gc.expires_at) < new Date()) return res.status(409).json({ error: 'Vale ' + giftCode + ' vencido em ' + new Date(gc.expires_at).toLocaleDateString('pt-BR') + '.' });
        if (+gc.balance + 0.001 < giftValue) return res.status(409).json({ error: 'Saldo do vale ' + giftCode + ' é R$ ' + (+gc.balance).toFixed(2) + ' — refaça o pagamento.' });
      }
    }

    // Cupom de campanha: revalida ANTES de gravar (o trigger só marca o resgate)
    if (String(s.coupon_code || '').trim()) {
      const cust = await loyalty.findCustomer(pool, s.customer_id ? { id: s.customer_id } : { phone: s.customer_whatsapp });
      const chk = await loyalty.checkCoupon(pool, { code: s.coupon_code, customer: cust, subtotal: s.subtotal });
      if (chk.error) return res.status(409).json({ error: chk.error + ' Refaça a cotação.' });
    }

    await client.query('BEGIN');

    // INSERT primeiro: se for replay da fila offline (mesmo id), rowCount=0 e o
    // estoque NÃO baixa de novo (mesma classe de bug do incidente das trocas 10/09)
    const ins = await client.query(
      `INSERT INTO sales (id, store_id, date, customer, customer_id, customer_whatsapp, seller, seller_id, items, subtotal, discount, discount_label, total, payment, payments, status, cupom, emp_id, discount_auth_by, tier_discount_pct, tier_discount_value, balance_used, max_item_promo_pct, coupon_code, coupon_discount_pct, coupon_discount_value)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
       ON CONFLICT (id) DO NOTHING`,
      [id, s.store_id, s.date || today(), s.customer || 'Avulso', s.customer_id || '',
       s.customer_whatsapp || '', s.seller || '', s.seller_id || '',
       JSON.stringify(s.items), s.subtotal || 0, s.discount || 0, s.discount_label || '',
       s.total, s.payment || '', JSON.stringify(s.payments || []), s.status || 'Concluída', s.cupom || '', s.emp_id || null, s.discount_auth_by || null,
       s.tier_discount_pct || 0, s.tier_discount_value || 0, s.balance_used || 0, s.max_item_promo_pct || 0,
       String(s.coupon_code || '').trim().toUpperCase(), s.coupon_discount_pct || 0, s.coupon_discount_value || 0]
    );

    // Baixa estoque com lock (FOR UPDATE) para evitar race condition em vendas simultâneas
    if (ins.rowCount > 0 && s.items && s.stock_id) {
      for (const item of s.items) {
        await client.query(
          'SELECT quantity FROM stock WHERE stock_id = $1 AND product_id = $2 FOR UPDATE',
          [s.stock_id, item.id]
        );
        await client.query(
          'UPDATE stock SET quantity = quantity - $1 WHERE stock_id = $2 AND product_id = $3',
          [item.qty, s.stock_id, item.id]
        );
      }
    }

    // 🎁 Debita o vale presente junto com a venda (idempotente por sale_id)
    if (ins.rowCount > 0 && giftCode && giftValue > 0) {
      const useIns = await client.query(
        `INSERT INTO gift_card_uses (sale_id, code, amount) VALUES ($1,$2,$3) ON CONFLICT (sale_id) DO NOTHING`,
        [id, giftCode, giftValue]
      );
      if (useIns.rowCount > 0) {
        await client.query(
          `UPDATE gift_cards SET balance = GREATEST(0, ROUND((balance - $2)::numeric, 2)),
                 status = CASE WHEN balance - $2 <= 0.009 THEN 'usado' ELSE status END
           WHERE code = $1`,
          [giftCode, giftValue]
        );
      }
    }

    await client.query('COMMIT');

    // Peça vinculada vendida na matriz/e-commerce → baixa também no site
    if (ins.rowCount > 0 && s.stock_id === 'shared_matriz') {
      siteDebitFromSale(id, s.items).catch(e => console.error('🛒 Baixa site:', e.message));
    }

    // Sorteio: garante o número da sorte (idempotente; normalmente o PDV já reservou antes do cupom)
    let lucky_numbers = null;
    try {
      lucky_numbers = await raffleEnter({ sale_id: id, store_id: s.store_id, customer: s.customer, customer_id: s.customer_id, total: s.total, status: s.status, phone: s.customer_whatsapp });
    } catch (err) { console.error('raffle:', err.message); }

    res.json({ id, lucky_number: lucky_numbers?.[0] ?? null, lucky_numbers, ...s });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

app.put('/api/sales/:id', async (req, res) => {
  const client = await connectWithTimeout();
  try {
    const { status, payment, payments, canceled_by, canceled_at } = req.body;

    await client.query('BEGIN');

    // Se está cancelando, devolver itens ao estoque
    if (status === 'Cancelada') {
      const sale = await client.query('SELECT * FROM sales WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (sale.rows[0] && sale.rows[0].status !== 'Cancelada') {
        const saleData = sale.rows[0];
        const items = JSON.parse(saleData.items || '[]');
        const store = await client.query('SELECT stock_id FROM stores WHERE id = $1', [saleData.store_id]);
        const stockId = store.rows[0]?.stock_id || saleData.store_id;

        for (const item of items) {
          await client.query(
            'UPDATE stock SET quantity = quantity + $1 WHERE stock_id = $2 AND product_id = $3',
            [item.qty, stockId, item.id]
          );
          await client.query(
            'INSERT INTO stock_movements (id, stock_id, product_id, type, quantity, reason, user_name) VALUES ($1,$2,$3,$4,$5,$6,$7)',
            [genId(), stockId, item.id, 'devolucao_cancelamento', item.qty, `Cancelamento da venda ${req.params.id}`, canceled_by || '']
          );
        }
      }
    }

    // 🎁 Vale presente no cancelamento:
    // - venda PAGA com vale → devolve o saldo ao cartão
    // - venda que VENDEU o vale → cancela o cartão (só se ainda intocado)
    if (status === 'Cancelada') {
      const use = (await client.query('SELECT code, amount FROM gift_card_uses WHERE sale_id = $1', [req.params.id])).rows[0];
      if (use) {
        await client.query(
          `UPDATE gift_cards SET balance = ROUND((balance + $2)::numeric, 2),
                 status = CASE WHEN status = 'usado' THEN 'ativo' ELSE status END
           WHERE code = $1`,
          [use.code, use.amount]
        );
        await client.query('DELETE FROM gift_card_uses WHERE sale_id = $1', [req.params.id]);
      }
      const sold = (await client.query('SELECT code, value, balance, status FROM gift_cards WHERE sold_sale_id = $1', [req.params.id])).rows[0];
      if (sold) {
        if (Number(sold.balance) + 0.001 >= Number(sold.value)) {
          await client.query(`UPDATE gift_cards SET status = 'cancelado' WHERE code = $1`, [sold.code]);
        } else {
          console.warn(`🎁 Venda ${req.params.id} cancelada mas o vale ${sold.code} já foi usado em parte — cartão mantido.`);
        }
      }
    }

    await client.query(
      'UPDATE sales SET status=$1, payment=$2, payments=$3, canceled_by=$4, canceled_at=$5 WHERE id=$6',
      [status, payment || '', JSON.stringify(payments || []), canceled_by || '', canceled_at || '', req.params.id]
    );
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// ═══════════════════════════════════════════
// ═══  🎁 VALE PRESENTE                    ═══
// ═══════════════════════════════════════════
// Código curto sem caracteres ambíguos (sem 0/O/1/I) — ex.: VP-7K3M9X
const GIFT_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function genGiftCode() {
  let s = '';
  for (let i = 0; i < 6; i++) s += GIFT_ALPHABET[Math.floor(Math.random() * GIFT_ALPHABET.length)];
  return 'VP-' + s;
}
const GIFT_VALIDITY_MONTHS = 6;

// Vende um vale: cria o cartão + registra a venda no caixa (forma de pagamento real).
// Idempotente pelo sale_id gerado no PDV — replay da fila offline não duplica.
app.post('/api/gift-cards', async (req, res) => {
  const client = await connectWithTimeout();
  try {
    const b = req.body || {};
    const value = Math.round((+b.value || 0) * 100) / 100;
    if (!(value > 0)) return res.status(400).json({ error: 'Informe o valor do vale.' });
    if (value > 5000) return res.status(400).json({ error: 'Valor máximo do vale: R$ 5.000,00.' });
    const method = String(b.payment_method || 'Dinheiro').slice(0, 40);
    const saleId = b.sale_id || genId();

    // Replay? Devolve o vale já criado para esta venda
    const existing = await queryOne('SELECT * FROM gift_cards WHERE sold_sale_id = $1', [saleId]);
    if (existing) return res.json({ card: existing, sale_id: saleId, replay: true });

    let code = genGiftCode();
    await client.query('BEGIN');
    for (let i = 0; i < 5; i++) {
      const ins = await client.query(
        `INSERT INTO gift_cards (code, value, balance, buyer, buyer_phone, to_name, sold_sale_id, store_id, seller, expires_at)
         VALUES ($1,$2,$2,$3,$4,$5,$6,$7,$8, NOW() + ($9 || ' months')::interval)
         ON CONFLICT (code) DO NOTHING`,
        [code, value, String(b.buyer || '').slice(0, 80), String(b.buyer_phone || '').slice(0, 20),
         String(b.to_name || '').slice(0, 80), saleId, b.store_id || '', b.seller || '', String(GIFT_VALIDITY_MONTHS)]
      );
      if (ins.rowCount > 0) break;
      code = genGiftCode();
      if (i === 4) throw new Error('Não consegui gerar um código único — tente de novo.');
    }

    // Venda no caixa: dinheiro entra HOJE; o resgate futuro sai como forma "Vale Presente"
    await client.query(
      `INSERT INTO sales (id, store_id, date, customer, customer_id, customer_whatsapp, seller, seller_id, items, subtotal, discount, discount_label, total, payment, payments, status, cupom)
       VALUES ($1,$2,$3,$4,'','', $5,$6,$7,$8,0,'',$8,$9,$10,'Concluída',$11)
       ON CONFLICT (id) DO NOTHING`,
      [saleId, b.store_id || '', today(), b.buyer || 'Avulso', b.seller || '', b.seller_id || '',
       JSON.stringify([{ id: 'vale-presente', name: '🎁 Vale Presente ' + code + (b.to_name ? ' p/ ' + b.to_name : ''), qty: 1, price: value }]),
       value, method + ': ' + value.toFixed(2), JSON.stringify([{ method, value }]), code]
    );
    await client.query('COMMIT');

    const card = await queryOne('SELECT * FROM gift_cards WHERE code = $1', [code]);
    res.json({ card, sale_id: saleId });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (!res.headersSent) res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// Consulta saldo/validade de um vale (qualquer usuário logado — caixa confere na hora)
app.get('/api/gift-cards/:code', async (req, res) => {
  try {
    let raw = String(req.params.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (raw.startsWith('VP')) raw = raw.slice(2);
    const code = 'VP-' + raw;
    const gc = await queryOne('SELECT * FROM gift_cards WHERE code = $1', [code]);
    if (!gc) return res.status(404).json({ error: 'Vale presente não encontrado — confira o código.' });
    const expired = gc.expires_at && new Date(gc.expires_at) < new Date();
    res.json({ ...gc, expired, usable: gc.status === 'ativo' && !expired && +gc.balance > 0 });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Lista vales (gestão) — mais recentes primeiro, com uso agregado
app.get('/api/gift-cards', requireRole('admin', 'gestor', 'gerente'), async (req, res) => {
  try {
    const rows = await queryAll(
      `SELECT g.*, COALESCE(u.used, 0) AS used_total, u.last_use
       FROM gift_cards g
       LEFT JOIN (SELECT code, SUM(amount) used, MAX(created_at) last_use FROM gift_card_uses GROUP BY code) u ON u.code = g.code
       ORDER BY g.created_at DESC LIMIT 200`
    );
    res.json(rows);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  CUSTOMERS                          ═══
// ═══════════════════════════════════════════
app.get('/api/customers', async (req, res) => {
  try {
    const { limit } = req.query;
    const lim = Math.min(parseInt(limit) || 10000, 10000);
    const customers = await queryAll('SELECT * FROM customers ORDER BY name LIMIT $1', [lim]);
    customers.forEach(c => {
      try { c.tags = JSON.parse(c.tags || '[]'); } catch { c.tags = []; }
    });
    res.json(customers);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/customers', async (req, res) => {
  try {
    const c = req.body;
    const id = c.id || genId();
    // Cliente Black: CPF, quando informado, precisa ser válido e único
    const cpf = loyalty.onlyDigits(c.cpf);
    if (cpf && !loyalty.isValidCPF(cpf)) return res.status(400).json({ error: 'CPF inválido' });
    if (cpf) {
      const dup = await queryOne('SELECT id FROM customers WHERE cpf = $1', [cpf]);
      if (dup) return res.status(409).json({ error: 'CPF já cadastrado' });
    }
    await queryRun(
      `INSERT INTO customers (id, name, phone, email, cpf, whatsapp, city, notes, tags, points, total_spent, visits, birthdate, lgpd_consent_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, CASE WHEN $5 <> '' THEN NOW() END)`,
      [id, c.name, c.phone || '', c.email || '', cpf, loyalty.normPhone(c.whatsapp || c.phone) || '', c.city || '',
       c.notes || '', JSON.stringify(c.tags || ['Novo']), c.points || 0, c.total_spent || 0, c.visits || 0, c.birthdate || '']
    );
    if (cpf) await pool.query('SELECT loyalty_apply_tier($1)', [id]).catch(() => {});
    res.json({ id, ...c, cpf, tags: c.tags || ['Novo'] });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.put('/api/customers/:id', async (req, res) => {
  try {
    const c = req.body;
    const cpf = loyalty.onlyDigits(c.cpf);
    if (cpf && !loyalty.isValidCPF(cpf)) return res.status(400).json({ error: 'CPF inválido' });
    if (cpf) {
      const dup = await queryOne('SELECT id FROM customers WHERE cpf = $1 AND id <> $2', [cpf, req.params.id]);
      if (dup) return res.status(409).json({ error: 'CPF já cadastrado em outro cliente' });
    }
    await queryRun(
      `UPDATE customers SET name=$1, phone=$2, email=$3, cpf=$4, whatsapp=$5, city=$6, notes=$7, tags=$8, points=$9, total_spent=$10, visits=$11, birthdate=COALESCE(NULLIF($13,''), birthdate),
        lgpd_consent_at = COALESCE(lgpd_consent_at, CASE WHEN $4 <> '' THEN NOW() END) WHERE id=$12`,
      [c.name, c.phone || '', c.email || '', cpf, loyalty.normPhone(c.whatsapp || c.phone) || '', c.city || '',
       c.notes || '', JSON.stringify(c.tags || []), c.points || 0, c.total_spent || 0, c.visits || 0, req.params.id, c.birthdate || '']
    );
    if (cpf) await pool.query('SELECT loyalty_apply_tier($1)', [req.params.id]).catch(() => {});
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Resgate de pontos (Fidelidade) — idempotente: o cliente manda o id do resgate;
// replay (mesmo id) não desconta de novo. Saldo calculado no servidor.
app.post('/api/customers/:id/redeem', async (req, res) => {
  const client = await connectWithTimeout();
  try {
    const { id, points, reason } = req.body;
    const pts = parseInt(points);
    if (!pts || pts <= 0) return res.status(400).json({ error: 'points inválido' });

    await client.query('BEGIN');
    const ins = await client.query(
      `INSERT INTO loyalty_redemptions (id, customer_id, points, reason, user_name)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING`,
      [id || genId(), req.params.id, pts, reason || '', req.user?.name || '']
    );
    if (ins.rowCount > 0) {
      await client.query(
        'UPDATE customers SET points = GREATEST(0, points - $1) WHERE id = $2',
        [pts, req.params.id]
      );
    }
    const cust = await client.query('SELECT points FROM customers WHERE id = $1', [req.params.id]);
    await client.query('COMMIT');
    if (!cust.rows[0]) return res.status(404).json({ error: 'cliente não encontrado' });
    res.json({ points: cust.rows[0].points, applied: ins.rowCount > 0 });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (!res.headersSent) res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// ═══════════════════════════════════════════
// ═══  EXPENSES                           ═══
// ═══════════════════════════════════════════
app.get('/api/expenses', async (req, res) => {
  try {
    const { store_id, limit } = req.query;
    const lim = Math.min(parseInt(limit) || 500, 2000);
    const expenses = store_id
      ? await queryAll('SELECT * FROM expenses WHERE store_id = $1 ORDER BY date DESC LIMIT $2', [store_id, lim])
      : await queryAll('SELECT * FROM expenses ORDER BY date DESC LIMIT $1', [lim]);
    res.json(expenses);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/expenses', async (req, res) => {
  try {
    const e = req.body;
    const id = genId();
    await queryRun(
      'INSERT INTO expenses (id, store_id, date, category, description, value, recurring, expense_type) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, e.store_id, e.date || today(), e.category || '', e.description || '', e.value, e.recurring || false, e.expense_type || 'operacional']
    );
    res.json({ id, ...e });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.put('/api/expenses/:id', async (req, res) => {
  try {
    const e = req.body;
    await queryRun(
      'UPDATE expenses SET date=$1, category=$2, description=$3, value=$4, recurring=$5, expense_type=$6 WHERE id=$7',
      [e.date, e.category || '', e.description || '', e.value, e.recurring || false, e.expense_type || 'operacional', req.params.id]
    );
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.delete('/api/expenses/:id', async (req, res) => {
  try {
    // Busca a despesa para verificar se é do tipo caixa e remover o movimento correspondente
    const exp = await queryOne('SELECT * FROM expenses WHERE id = $1', [req.params.id]);
    await queryRun('DELETE FROM expenses WHERE id = $1', [req.params.id]);
    // Se for despesa de caixa, remove o movimento de saída correspondente
    if (exp && exp.expense_type === 'caixa') {
      await queryRun(
        "DELETE FROM cash_movements WHERE store_id = $1 AND type = 'saida' AND value = $2 AND description LIKE $3 AND created_at >= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date + interval '3 hours'",
        [exp.store_id, exp.value, `Despesa: ${exp.description}%`]
      );
    }
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ── Expense Categories ──
app.get('/api/expense-categories', async (req, res) => {
  try {
    const cats = await queryAll('SELECT * FROM expense_categories ORDER BY name');
    res.json(cats);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/expense-categories', async (req, res) => {
  try {
    await queryRun('INSERT INTO expense_categories (name) VALUES ($1)', [req.body.name]);
    res.json({ success: true, name: req.body.name });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.delete('/api/expense-categories/:name', async (req, res) => {
  try {
    await queryRun('DELETE FROM expense_categories WHERE name = $1', [decodeURIComponent(req.params.name)]);
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  CASH (sessões de caixa)            ═══
// ═══════════════════════════════════════════
// Cada abertura→fechamento é uma sessão em cash_sessions. Movimentos são
// vinculados à sessão (session_id), então não há mais recorte por "hoje"
// nem exclusão de movimentos antigos na abertura.

const getOpenSession = (storeId, userId) => queryOne(
  "SELECT * FROM cash_sessions WHERE store_id = $1 AND user_id = $2 AND status IN ('aberto','reaberto') ORDER BY opened_at DESC LIMIT 1",
  [storeId, userId]
);

const getSessionMovements = (session) => queryAll(
  `SELECT * FROM cash_movements WHERE session_id = $1
   OR (session_id IS NULL AND store_id = $2 AND user_id = $3 AND created_at >= $4 AND ($5::timestamp IS NULL OR created_at <= $5))
   ORDER BY created_at ASC`,
  [session.id, session.store_id, session.user_id, session.opened_at, session.status === 'fechado' || session.status === 'auto_fechado' ? session.closed_at : null]
);

// Agrupamento de formas de pagamento (mesma lógica da tela de fechamento)
const PAY_GROUP_OF = (method) => {
  const l = (method || '').toLowerCase().trim();
  if (l === 'dinheiro' || l.startsWith('dinheiro:')) return 'dinheiro';
  if (l === 'pix chave') return 'pixchave';
  if (l === 'pix') return 'pix';
  if (l.startsWith('créd') || l.startsWith('cred')) return 'credito';
  if (l.startsWith('déb') || l.startsWith('deb')) return 'debito';
  return 'outros';
};

// Calcula o esperado por forma de pagamento a partir do BANCO (fonte da verdade):
// vendas dentro da janela da sessão + movimentos da sessão.
async function computeSessionSummary(session) {
  const end = session.closed_at && (session.status === 'fechado' || session.status === 'auto_fechado') ? session.closed_at : null;
  const sales = await queryAll(
    `SELECT id, total, payment, payments, seller_id, discount, status, created_at FROM sales
     WHERE store_id = $1 AND status != 'Cancelada'
       AND created_at >= $2 AND ($3::timestamp IS NULL OR created_at <= $3)
       AND (seller_id = $4 OR seller_id = '' OR seller_id IS NULL)`,
    [session.store_id, session.opened_at, end, session.user_id]
  );

  const vendasPorGrupo = { dinheiro: 0, pix: 0, pixchave: 0, credito: 0, debito: 0, outros: 0 };
  let totalVendas = 0, totalDesc = 0;
  for (const v of sales) {
    totalVendas += +v.total || 0;
    totalDesc += +v.discount || 0;
    let pays = [];
    try { pays = JSON.parse(v.payments || '[]'); } catch {}
    if (!pays.length) pays = [{ method: (v.payment || '').split(':')[0].trim(), value: +v.total }];
    const paySum = pays.reduce((s, p) => s + (+p.value || 0), 0);
    const ratio = paySum > 0 && Math.abs(paySum - v.total) > 1 ? (v.total / paySum) : 1;
    for (const p of pays) {
      vendasPorGrupo[PAY_GROUP_OF(p.method)] += (+p.value || 0) * ratio;
    }
  }

  const movements = await getSessionMovements(session);
  let suprimentos = 0, sangrias = 0, trocasEstorno = 0;
  const trocasPorGrupo = { dinheiro: 0, pix: 0, pixchave: 0, credito: 0, debito: 0, outros: 0 };
  for (const m of movements) {
    const desc = m.description || '';
    const val = +m.value || 0;
    if (m.type === 'entrada') {
      if (desc.startsWith('Troca ')) {
        const method = (desc.match(/\(([^)]+)\)/) || [])[1] || '';
        trocasPorGrupo[method ? PAY_GROUP_OF(method) : 'dinheiro'] += val;
      } else if (!desc.startsWith('Venda ')) {
        suprimentos += val;
      }
    } else if (m.type === 'saida') {
      if (desc.startsWith('Estorno troca')) trocasEstorno += val;
      else sangrias += val;
    }
  }

  const fundo = +session.initial_value || 0;
  const esperado = {};
  for (const key of Object.keys(vendasPorGrupo)) {
    let t = vendasPorGrupo[key] + trocasPorGrupo[key];
    if (key === 'dinheiro') t += fundo + suprimentos - sangrias - trocasEstorno;
    esperado[key] = Math.round(t * 100) / 100;
    vendasPorGrupo[key] = Math.round(vendasPorGrupo[key] * 100) / 100;
  }

  return {
    session_id: session.id,
    opened_at: session.opened_at,
    closed_at: session.closed_at,
    initial_value: fundo,
    vendas: sales.length,
    total_vendas: Math.round(totalVendas * 100) / 100,
    total_descontos: Math.round(totalDesc * 100) / 100,
    vendas_por_grupo: vendasPorGrupo,
    trocas_por_grupo: trocasPorGrupo,
    suprimentos: Math.round(suprimentos * 100) / 100,
    sangrias: Math.round(sangrias * 100) / 100,
    trocas_estorno: Math.round(trocasEstorno * 100) / 100,
    esperado,
    movements
  };
}

app.get('/api/cash/:storeId', async (req, res) => {
  try {
    const userId = req.query.user_id || 'main';
    const storeId = req.params.storeId;
    const session = await getOpenSession(storeId, userId);
    const state = await queryOne('SELECT * FROM cash_state WHERE store_id = $1 AND user_id = $2', [storeId, userId]);

    let movements = [];
    if (session) {
      movements = await getSessionMovements(session);
    }
    // Sessão manda no estado (cash_state fica só como compatibilidade/fallback)
    const effState = session
      ? { store_id: storeId, user_id: userId, is_open: true, initial_value: +session.initial_value || 0, opened_at: session.opened_at, closed_at: null, close_report: null }
      : (state ? { ...state, is_open: false } : { store_id: storeId, user_id: userId, is_open: false, initial_value: 0 });
    // Último fechamento (para exibir na tela de abertura)
    if (!session) {
      const last = await queryOne(
        "SELECT * FROM cash_sessions WHERE store_id = $1 AND user_id = $2 AND status IN ('fechado','auto_fechado') ORDER BY closed_at DESC LIMIT 1",
        [storeId, userId]
      );
      if (last) {
        effState.closed_at = last.closed_at;
        effState.close_report = last.close_report;
        // valor do último fechamento em dinheiro (fundo sugerido)
        try { effState.initial_value = +(JSON.parse(last.close_report || '{}').counted?.dinheiro) || +state?.initial_value || 0; } catch {}
      }
    }
    res.json({ state: effState, session: session || null, movements });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/cash/:storeId', async (req, res) => {
  try {
    const { action, value, description, type, user_id, close_report, mov_id } = req.body;
    const storeId = req.params.storeId;
    const userId = user_id || 'main';
    const actorName = req.user?.name || '';

    if (action === 'open') {
      // Fecha automaticamente sessão esquecida aberta (dia anterior etc.) — preserva tudo para auditoria
      const stale = await getOpenSession(storeId, userId);
      if (stale) {
        await queryRun(
          `UPDATE cash_sessions SET status = 'auto_fechado', closed_at = NOW(), closed_by = $1,
           admin_notes = COALESCE(admin_notes,'') || 'Fechada automaticamente na abertura seguinte. ' WHERE id = $2`,
          ['sistema', stale.id]
        );
      }
      const sessionId = genId();
      await queryRun(
        'INSERT INTO cash_sessions (id, store_id, user_id, status, initial_value, opened_by) VALUES ($1,$2,$3,$4,$5,$6)',
        [sessionId, storeId, userId, 'aberto', value || 0, actorName]
      );
      // cash_state mantido por compatibilidade (Black IA, versões antigas do app)
      await queryRun(`
        INSERT INTO cash_state (store_id, user_id, is_open, initial_value, opened_at)
        VALUES ($1, $2, true, $3, NOW())
        ON CONFLICT (store_id, user_id)
        DO UPDATE SET is_open = true, initial_value = $3, opened_at = NOW()
      `, [storeId, userId, value || 0]);
      return res.json({ success: true, session_id: sessionId });
    }

    if (action === 'close') {
      const session = await getOpenSession(storeId, userId);
      // Validação: valor contado não pode ser absurdamente diferente do esperado
      if (close_report && close_report.esperado) {
        const esperadoDinheiro = +(close_report.esperado.dinheiro || 0);
        const contadoDinheiro = +(value || 0);
        const diff = Math.abs(contadoDinheiro - esperadoDinheiro);
        const MAX_DIFF = 1000;
        if (diff > MAX_DIFF && esperadoDinheiro > 0) {
          return res.status(400).json({
            error: `Valor em dinheiro contado (R$ ${contadoDinheiro.toFixed(2)}) está R$ ${diff.toFixed(2)} diferente do esperado (R$ ${esperadoDinheiro.toFixed(2)}). Verifique se digitou corretamente. Se estiver certo, fale com o gestor.`
          });
        }
      }
      if (session) {
        // Anexa o resumo calculado pelo servidor ao relatório (auditoria do que o sistema esperava)
        let report = close_report || null;
        try {
          const summary = await computeSessionSummary(session);
          report = { ...(close_report || {}), esperado_servidor: summary.esperado, total_vendas_servidor: summary.total_vendas, vendas_servidor: summary.vendas };
        } catch {}
        await queryRun(
          `UPDATE cash_sessions SET status = 'fechado', closed_at = NOW(), closed_by = $1, close_report = $2 WHERE id = $3`,
          [actorName, report ? JSON.stringify(report) : null, session.id]
        );
      }
      await queryRun(
        'UPDATE cash_state SET is_open = false, initial_value = $1, closed_at = NOW(), close_report = $2 WHERE store_id = $3 AND user_id = $4',
        [value || 0, close_report ? JSON.stringify(close_report) : null, storeId, userId]
      );
      return res.json({ success: true, session_id: session?.id || null });
    }

    if (action === 'movement') {
      const session = await getOpenSession(storeId, userId);
      // Usa mov_id do cliente (se enviado) para evitar duplicatas em timeout+retry
      const movId = mov_id || genId();
      await queryRun(
        'INSERT INTO cash_movements (id, store_id, user_id, type, value, description, session_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING',
        [movId, storeId, userId, type || 'entrada', value, description || '', session?.id || null, actorName]
      );
      return res.json({ success: true });
    }

    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Resumo do fechamento calculado no SERVIDOR (fonte da verdade para a tela de fechamento)
app.get('/api/cash/:storeId/summary', async (req, res) => {
  try {
    const userId = req.query.user_id || 'main';
    const session = req.query.session_id
      ? await queryOne('SELECT * FROM cash_sessions WHERE id = $1', [req.query.session_id])
      : await getOpenSession(req.params.storeId, userId);
    if (!session) return res.status(404).json({ error: 'Nenhuma sessão de caixa encontrada' });
    res.json(await computeSessionSummary(session));
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  CASH SESSIONS — GESTÃO (ADMIN)     ═══
// ═══════════════════════════════════════════
// Lista sessões (histórico de aberturas/fechamentos) — admin e gestor
app.get('/api/cash-sessions', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    const { store_id, date, limit } = req.query;
    const lim = Math.min(parseInt(limit) || 60, 300);
    const conditions = [];
    const params = [];
    if (store_id) { params.push(store_id); conditions.push(`store_id = $${params.length}`); }
    if (date) { params.push(date); conditions.push(`(opened_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Sao_Paulo')::date = $${params.length}::date`); }
    params.push(lim);
    const sessions = await queryAll(
      `SELECT * FROM cash_sessions ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''} ORDER BY opened_at DESC LIMIT $${params.length}`,
      params
    );
    res.json(sessions);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Detalhe de uma sessão com resumo calculado e movimentos — admin e gestor
app.get('/api/cash-sessions/:id', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    const session = await queryOne('SELECT * FROM cash_sessions WHERE id = $1', [req.params.id]);
    if (!session) return res.status(404).json({ error: 'Sessão não encontrada' });
    const summary = await computeSessionSummary(session);
    res.json({ session, summary });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Reabre um caixa fechado — SÓ ADMIN. Guarda o relatório anterior no histórico.
app.post('/api/cash-sessions/:id/reopen', requireRole('admin'), async (req, res) => {
  try {
    const session = await queryOne('SELECT * FROM cash_sessions WHERE id = $1', [req.params.id]);
    if (!session) return res.status(404).json({ error: 'Sessão não encontrada' });
    if (session.status === 'aberto' || session.status === 'reaberto') return res.status(400).json({ error: 'Esta sessão já está aberta' });
    // Não permite duas sessões abertas do mesmo operador na mesma loja
    const conflict = await getOpenSession(session.store_id, session.user_id);
    if (conflict) return res.status(400).json({ error: 'Já existe um caixa aberto para este operador nesta loja. Feche-o antes de reabrir.' });

    let history = [];
    try { history = JSON.parse(session.report_history || '[]'); } catch {}
    if (session.close_report) {
      history.push({ closed_at: session.closed_at, closed_by: session.closed_by, status: session.status, report: session.close_report, reopened_by: req.user.name, reopened_at: now() });
    }
    await queryRun(
      `UPDATE cash_sessions SET status = 'reaberto', closed_at = NULL, close_report = NULL,
       reopened_by = $1, reopened_at = NOW(), report_history = $2 WHERE id = $3`,
      [req.user.name, JSON.stringify(history), req.params.id]
    );
    await queryRun(`
      INSERT INTO cash_state (store_id, user_id, is_open, initial_value, opened_at)
      VALUES ($1, $2, true, $3, $4)
      ON CONFLICT (store_id, user_id)
      DO UPDATE SET is_open = true, initial_value = $3, opened_at = $4
    `, [session.store_id, session.user_id, +session.initial_value || 0, session.opened_at]);
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Edita valores de uma sessão (fundo inicial, valores contados, observação) — SÓ ADMIN
app.put('/api/cash-sessions/:id', requireRole('admin'), async (req, res) => {
  try {
    const session = await queryOne('SELECT * FROM cash_sessions WHERE id = $1', [req.params.id]);
    if (!session) return res.status(404).json({ error: 'Sessão não encontrada' });
    const { initial_value, counted, admin_notes } = req.body;

    let report = null;
    try { report = JSON.parse(session.close_report || 'null'); } catch {}
    let history = [];
    try { history = JSON.parse(session.report_history || '[]'); } catch {}

    if (counted && report) {
      // Guarda versão anterior antes de alterar
      history.push({ edited_by: req.user.name, edited_at: now(), previous_report: session.close_report });
      report.counted = { ...report.counted, ...counted };
      // Recalcula esperado/diferença com base no servidor
      const summary = await computeSessionSummary({ ...session, initial_value: initial_value !== undefined ? initial_value : session.initial_value });
      report.esperado = summary.esperado;
      const totalContado = Object.values(report.counted).reduce((s, v) => s + (+v || 0), 0);
      const totalEsperado = Object.values(summary.esperado).reduce((s, v) => s + (+v || 0), 0);
      report.diferenca = Math.round((totalContado - totalEsperado) * 100) / 100;
      report.ajustado_por = req.user.name;
      report.ajustado_em = now();
    }

    await queryRun(
      `UPDATE cash_sessions SET
        initial_value = COALESCE($1, initial_value),
        close_report = COALESCE($2, close_report),
        admin_notes = COALESCE($3, admin_notes),
        report_history = $4
       WHERE id = $5`,
      [initial_value !== undefined ? initial_value : null, report ? JSON.stringify(report) : null, admin_notes !== undefined ? admin_notes : null, JSON.stringify(history), req.params.id]
    );
    const updated = await queryOne('SELECT * FROM cash_sessions WHERE id = $1', [req.params.id]);
    res.json({ success: true, session: updated });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Lança movimento corretivo em uma sessão (entrada/saída de ajuste) — SÓ ADMIN
app.post('/api/cash-sessions/:id/movements', requireRole('admin'), async (req, res) => {
  try {
    const session = await queryOne('SELECT * FROM cash_sessions WHERE id = $1', [req.params.id]);
    if (!session) return res.status(404).json({ error: 'Sessão não encontrada' });
    const { type, value, description } = req.body;
    if (!value || +value <= 0) return res.status(400).json({ error: 'Valor inválido' });
    const movId = genId();
    await queryRun(
      'INSERT INTO cash_movements (id, store_id, user_id, type, value, description, session_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [movId, session.store_id, session.user_id, type === 'entrada' ? 'entrada' : 'saida', +value, `Ajuste admin: ${description || 'correção'}`, session.id, req.user.name]
    );
    res.json({ success: true, id: movId });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Exclui um movimento de caixa errado — SÓ ADMIN
app.delete('/api/cash-movements/:id', requireRole('admin'), async (req, res) => {
  try {
    const mov = await queryOne('SELECT * FROM cash_movements WHERE id = $1', [req.params.id]);
    if (!mov) return res.status(404).json({ error: 'Movimento não encontrado' });
    await queryRun('DELETE FROM cash_movements WHERE id = $1', [req.params.id]);
    res.json({ success: true, deleted: mov });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  CASH WITHDRAWALS (Retiradas)       ═══
// ═══════════════════════════════════════════
app.get('/api/withdrawals', async (req, res) => {
  try {
    const storeId = req.query.store_id;
    const withdrawals = storeId
      ? await queryAll('SELECT * FROM cash_withdrawals WHERE store_id = $1 ORDER BY created_at DESC LIMIT 200', [storeId])
      : await queryAll('SELECT * FROM cash_withdrawals ORDER BY created_at DESC LIMIT 500');
    res.json(withdrawals);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/withdrawals', async (req, res) => {
  try {
    const w = req.body;
    const id = w.id || genId();
    await queryRun(
      'INSERT INTO cash_withdrawals (id, store_id, value, description, responsible, destination) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING',
      [id, w.store_id, w.value, w.description || '', w.responsible || '', w.destination || '']
    );

    // Registra a saída no caixa para que o saldo seja atualizado
    const movId = w.mov_id || genId();
    const wSession = await getOpenSession(w.store_id, w.user_id || 'main');
    await queryRun(
      'INSERT INTO cash_movements (id, store_id, user_id, type, value, description, session_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING',
      [movId, w.store_id, w.user_id || 'main', 'saida', w.value, `Retirada: ${w.description || 'Sem descrição'} (${w.responsible || ''})`.trim(), wSession?.id || null, req.user?.name || '']
    );

    res.json({ id, ...w, created_at: new Date().toISOString() });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.delete('/api/withdrawals/:id', async (req, res) => {
  try {
    // Busca a retirada para saber store_id e valor antes de deletar
    const w = await queryOne('SELECT * FROM cash_withdrawals WHERE id = $1', [req.params.id]);
    await queryRun('DELETE FROM cash_withdrawals WHERE id = $1', [req.params.id]);
    // Remove o movimento de caixa correspondente (pela descrição)
    if (w) {
      await queryRun(
        "DELETE FROM cash_movements WHERE store_id = $1 AND type = 'saida' AND value = $2 AND description LIKE $3 AND created_at >= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date + interval '3 hours'",
        [w.store_id, w.value, `Retirada: ${w.description || 'Sem descrição'}%`]
      );
    }
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  CASH ADVANCES (Vales)              ═══
// ═══════════════════════════════════════════
app.get('/api/advances', async (req, res) => {
  try {
    const storeId = req.query.store_id;
    const month = req.query.month;
    let q = 'SELECT * FROM cash_advances';
    const params = [];
    const conditions = [];
    if (storeId) { conditions.push('store_id = $' + (params.length + 1)); params.push(storeId); }
    if (month) { conditions.push('month = $' + (params.length + 1)); params.push(month); }
    if (conditions.length) q += ' WHERE ' + conditions.join(' AND ');
    q += ' ORDER BY created_at DESC';
    const advances = await queryAll(q, params);
    res.json(advances);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/advances', async (req, res) => {
  try {
    const a = req.body;
    const id = a.id || genId();
    const month = a.month || new Date().toISOString().slice(0, 7);
    await queryRun(
      'INSERT INTO cash_advances (id, store_id, emp_id, emp_name, value, description, authorized_by, month) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING',
      [id, a.store_id, a.emp_id, a.emp_name, a.value, a.description || '', a.authorized_by || '', month]
    );

    // Registra saída no caixa
    const movId = a.mov_id || genId();
    const aSession = await getOpenSession(a.store_id, a.user_id || 'main');
    await queryRun(
      'INSERT INTO cash_movements (id, store_id, user_id, type, value, description, session_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING',
      [movId, a.store_id, a.user_id || 'main', 'saida', a.value, `Vale: ${a.emp_name} - ${a.description || 'Adiantamento'}`, aSession?.id || null, req.user?.name || '']
    );

    res.json({ id, ...a, month, created_at: new Date().toISOString() });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.delete('/api/advances/:id', async (req, res) => {
  try {
    // Busca o vale para saber store_id e valor antes de deletar
    const a = await queryOne('SELECT * FROM cash_advances WHERE id = $1', [req.params.id]);
    await queryRun('DELETE FROM cash_advances WHERE id = $1', [req.params.id]);
    // Remove o movimento de caixa correspondente (pela descrição)
    if (a) {
      await queryRun(
        "DELETE FROM cash_movements WHERE store_id = $1 AND type = 'saida' AND value = $2 AND description LIKE $3 AND created_at >= (NOW() AT TIME ZONE 'America/Sao_Paulo')::date + interval '3 hours'",
        [a.store_id, a.value, `Vale: ${a.emp_name}%`]
      );
    }
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Soma de vales por colaborador/mês (para folha de pagamento)
app.get('/api/advances/summary', async (req, res) => {
  try {
    const month = req.query.month;
    if (!month) return res.status(400).json({ error: 'Informe o mês (month=YYYY-MM)' });
    const summary = await queryAll(
      'SELECT emp_id, emp_name, SUM(value) as total FROM cash_advances WHERE month = $1 GROUP BY emp_id, emp_name',
      [month]
    );
    res.json(summary);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Compras de colaboradores (desconto em folha) — soma por colaborador/mês
app.get('/api/sales/employee-purchases', async (req, res) => {
  try {
    const month = req.query.month;
    if (!month) return res.status(400).json({ error: 'Informe o mês (month=YYYY-MM)' });
    const purchases = await queryAll(
      `SELECT emp_id, SUM(total) as total, COUNT(*) as count
       FROM sales
       WHERE emp_id IS NOT NULL AND emp_id != '' AND status = 'Concluída'
         AND created_at >= ($1 || '-01')::date AND created_at < (($1 || '-01')::date + interval '1 month')
       GROUP BY emp_id`,
      [month]
    );
    res.json(purchases);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// Detalhes das compras de um colaborador específico
app.get('/api/sales/employee-purchases/:empId', async (req, res) => {
  try {
    const month = req.query.month;
    if (!month) return res.status(400).json({ error: 'Informe o mês (month=YYYY-MM)' });
    const purchases = await queryAll(
      `SELECT id, date, items, total, store_id, cupom, created_at
       FROM sales
       WHERE emp_id = $1 AND status = 'Concluída'
         AND created_at >= ($2 || '-01')::date AND created_at < (($2 || '-01')::date + interval '1 month')
       ORDER BY created_at DESC`,
      [req.params.empId, month]
    );
    res.json(purchases);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  EMPLOYEES                          ═══
// ═══════════════════════════════════════════
app.get('/api/employees', async (req, res) => {
  try {
    const employees = await queryAll('SELECT * FROM employees ORDER BY name');
    res.json(employees);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/employees', requireRole('admin', 'gestor', 'gerente'), async (req, res) => {
  try {
    const e = req.body;
    const id = genId();
    await queryRun(
      'INSERT INTO employees (id, name, cpf, role, store_id, salary, pix, admission, active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true)',
      [id, e.name, e.cpf || '', e.role || 'Vendedor', e.store_id, e.salary || 0, e.pix || '', e.admission || today()]
    );
    res.json({ id, ...e, active: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.put('/api/employees/:id', async (req, res) => {
  try {
    const e = req.body;
    await queryRun(
      'UPDATE employees SET name=$1, cpf=$2, role=$3, store_id=$4, salary=$5, pix=$6, admission=$7, active=$8 WHERE id=$9',
      [e.name, e.cpf || '', e.role, e.store_id, e.salary || 0, e.pix || '', e.admission || '', e.active !== false, req.params.id]
    );
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.delete('/api/employees/:id', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    await queryRun('DELETE FROM employees WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  PAYROLLS                           ═══
// ═══════════════════════════════════════════
app.get('/api/payrolls', async (req, res) => {
  try {
    const payrolls = await queryAll('SELECT * FROM payrolls ORDER BY created_at DESC LIMIT 500');
    res.json(payrolls);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/payrolls', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    const p = req.body;
    // Idempotente: usa o id do cliente — replay da fila offline não duplica
    // (lição do incidente das trocas 10/09 e das 26k folhas demo de 2026-03)
    const id = p.id || genId();
    await queryRun(
      `INSERT INTO payrolls (id, month, emp_id, emp_name, emp_cpf, emp_role, emp_pix, store_id, store_name,
       base_salary, meta_bonus, awards, overtime, store_discount, advances, other_deductions,
       total_earnings, total_deductions, net_pay, paid, paid_date, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
       ON CONFLICT (id) DO NOTHING`,
      [id, p.month, p.emp_id, p.emp_name || '', p.emp_cpf || '', p.emp_role || '', p.emp_pix || '',
       p.store_id || '', p.store_name || '', p.base_salary || 0, p.meta_bonus || 0, p.awards || 0,
       p.overtime || 0, p.store_discount || 0, p.advances || 0, p.other_deductions || 0,
       p.total_earnings || 0, p.total_deductions || 0, p.net_pay || 0, p.paid || false, p.paid_date || null, p.notes || '']
    );
    res.json({ id, ...p });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.put('/api/payrolls/:id', async (req, res) => {
  try {
    const p = req.body;
    await queryRun(
      `UPDATE payrolls SET month=$1, emp_name=$2, emp_cpf=$3, emp_role=$4, emp_pix=$5,
       store_id=$6, store_name=$7, base_salary=$8, meta_bonus=$9, awards=$10, overtime=$11,
       store_discount=$12, advances=$13, other_deductions=$14,
       total_earnings=$15, total_deductions=$16, net_pay=$17, notes=$18 WHERE id=$19`,
      [p.month, p.emp_name || '', p.emp_cpf || '', p.emp_role || '', p.emp_pix || '',
       p.store_id || '', p.store_name || '', p.base_salary || 0, p.meta_bonus || 0, p.awards || 0,
       p.overtime || 0, p.store_discount || 0, p.advances || 0, p.other_deductions || 0,
       p.total_earnings || 0, p.total_deductions || 0, p.net_pay || 0, p.notes || '', req.params.id]
    );
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.delete('/api/payrolls/:id', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    await queryRun('DELETE FROM payrolls WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  SELLERS                            ═══
// ═══════════════════════════════════════════
app.get('/api/sellers', async (req, res) => {
  try {
    const sellers = await queryAll('SELECT * FROM sellers ORDER BY total_sold DESC');
    res.json(sellers);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.put('/api/sellers/:id', async (req, res) => {
  try {
    await queryRun('UPDATE sellers SET commission = $1 WHERE id = $2', [req.body.commission, req.params.id]);
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  EXCHANGES                          ═══
// ═══════════════════════════════════════════
app.get('/api/exchanges', async (req, res) => {
  try {
    const { store_id } = req.query;
    const exchanges = store_id
      ? await queryAll('SELECT * FROM exchanges WHERE store_id = $1 ORDER BY created_at DESC LIMIT 500', [store_id])
      : await queryAll('SELECT * FROM exchanges ORDER BY created_at DESC LIMIT 1000');
    exchanges.forEach(e => {
      try { e.items = JSON.parse(e.items || '[]'); } catch { e.items = []; }
      try { e.new_items = JSON.parse(e.new_items || '[]'); } catch { e.new_items = []; }
    });
    res.json(exchanges);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/exchanges', async (req, res) => {
  const client = await connectWithTimeout();
  try {
    const e = req.body;
    // Idempotência: usa o id gerado no cliente (frontend manda ex.id). A fila offline
    // das lojas reenvia o MESMO body em caso de falha/replay — sem isso, cada reenvio
    // criava uma troca nova e mexia no estoque de novo (incidente 10/09: 164 mil trocas
    // duplicadas). Vendas e movimentos de caixa já usam esse padrão de id do cliente.
    const id = e.id || genId();

    await client.query('BEGIN');

    const dup = await client.query('SELECT id FROM exchanges WHERE id = $1', [id]);
    if (dup.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.json({ id, ...e, _duplicate: true });
    }

    // Busca o stock_id da loja
    const storeResult = await client.query('SELECT stock_id FROM stores WHERE id = $1', [e.store_id]);
    const stockId = storeResult.rows[0]?.stock_id || e.store_id;

    // Devolve itens trocados ao estoque (entrada)
    if (e.items && e.items.length > 0) {
      for (const item of e.items) {
        await client.query(
          'UPDATE stock SET quantity = quantity + $1 WHERE stock_id = $2 AND product_id = $3',
          [item.qty || 1, stockId, item.id]
        );
        await client.query(
          'INSERT INTO stock_movements (id, stock_id, product_id, type, quantity, reason, user_name) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [genId(), stockId, item.id, 'troca_entrada', item.qty || 1, `Troca ${id} - devolução`, '']
        );
      }
    }

    // Baixa novos itens do estoque (saída)
    if (e.new_items && e.new_items.length > 0) {
      for (const item of e.new_items) {
        await client.query(
          'UPDATE stock SET quantity = GREATEST(0, quantity - $1) WHERE stock_id = $2 AND product_id = $3',
          [item.qty || 1, stockId, item.id]
        );
        await client.query(
          'INSERT INTO stock_movements (id, stock_id, product_id, type, quantity, reason, user_name) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [genId(), stockId, item.id, 'troca_saida', item.qty || 1, `Troca ${id} - novo item`, '']
        );
      }
    }

    await client.query(
      `INSERT INTO exchanges (id, store_id, date, customer, type, reason, items, new_items, difference, cupom_original, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, e.store_id, e.date || today(), e.customer || '', e.type || 'Troca', e.reason || '',
       JSON.stringify(e.items || []), JSON.stringify(e.new_items || []), e.difference || 0, e.cupom_original || '', 'Concluída']
    );

    await client.query('COMMIT');
    res.json({ id, ...e });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.put('/api/exchanges/:id/cancel', async (req, res) => {
  const client = await connectWithTimeout();
  try {
    const { id } = req.params;
    await client.query('BEGIN');

    // Busca a troca para reverter estoque
    const exResult = await client.query('SELECT * FROM exchanges WHERE id = $1', [id]);
    const ex = exResult.rows[0];
    if (!ex) { await client.query('ROLLBACK').catch(() => {}); return res.status(404).json({ error: 'Troca não encontrada' }); }

    const storeResult = await client.query('SELECT stock_id FROM stores WHERE id = $1', [ex.store_id]);
    const stockId = storeResult.rows[0]?.stock_id || ex.store_id;

    // Reverte estoque: itens devolvidos saem de volta, novos itens voltam ao estoque
    const items = typeof ex.items === 'string' ? JSON.parse(ex.items) : (ex.items || []);
    const newItems = typeof ex.new_items === 'string' ? JSON.parse(ex.new_items) : (ex.new_items || []);

    for (const item of items) {
      await client.query('UPDATE stock SET quantity = GREATEST(0, quantity - $1) WHERE stock_id = $2 AND product_id = $3', [item.qty || 1, stockId, item.id]);
      await client.query('INSERT INTO stock_movements (id, stock_id, product_id, type, quantity, reason, user_name) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [genId(), stockId, item.id, 'cancelamento_troca', item.qty || 1, `Cancelamento troca ${id} - devolvido ao cliente`, '']);
    }
    for (const item of newItems) {
      await client.query('UPDATE stock SET quantity = quantity + $1 WHERE stock_id = $2 AND product_id = $3', [item.qty || 1, stockId, item.id]);
      await client.query('INSERT INTO stock_movements (id, stock_id, product_id, type, quantity, reason, user_name) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [genId(), stockId, item.id, 'cancelamento_troca', item.qty || 1, `Cancelamento troca ${id} - retornado ao estoque`, '']);
    }

    // Estorna movimentação do caixa se houve diferença paga
    const diff = parseFloat(ex.difference) || 0;
    if (diff !== 0) {
      const userId = req.body.user_id || req.user?.id || 'main';
      const cupomRef = ex.cupom_original || '';
      // Se diff > 0, cliente pagou a mais na troca → estornar como saída
      // Se diff < 0, loja devolveu dinheiro → estornar como entrada
      const type = diff > 0 ? 'saida' : 'entrada';
      const value = Math.abs(diff);
      const exSession = await getOpenSession(ex.store_id, userId);
      await client.query(
        'INSERT INTO cash_movements (id, store_id, user_id, type, value, description, session_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [genId(), ex.store_id, userId, type, value, `Estorno troca cancelada - ${cupomRef}`, exSession?.id || null, req.user?.name || '']
      );
    }

    await client.query('UPDATE exchanges SET status = $1 WHERE id = $2', ['Cancelada', id]);
    await client.query('COMMIT');
    res.json({ success: true, difference_reversed: diff });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ error: e.message });
  } finally {
    client.release();
  }
});

// ═══════════════════════════════════════════
// ═══  PROMOS                             ═══
// ═══════════════════════════════════════════
app.get('/api/promos', async (req, res) => {
  try {
    const promos = await queryAll('SELECT * FROM promos ORDER BY created_at DESC');
    res.json(promos);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/promos', async (req, res) => {
  try {
    const p = req.body;
    const id = genId();
    await queryRun(
      'INSERT INTO promos (id, name, type, value, min_purchase, valid_until, active, usage_count) VALUES ($1,$2,$3,$4,$5,$6,true,0)',
      [id, p.name, p.type || 'percent', p.value, p.min_purchase || 0, p.valid_until || '']
    );
    res.json({ id, ...p, active: true, usage_count: 0 });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.put('/api/promos/:id', async (req, res) => {
  try {
    await queryRun('UPDATE promos SET active = $1 WHERE id = $2', [req.body.active !== false, req.params.id]);
    res.json({ success: true });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  INVESTMENTS                        ═══
// ═══════════════════════════════════════════
app.get('/api/investments', async (req, res) => {
  try {
    const investments = await queryAll('SELECT * FROM investments ORDER BY date DESC LIMIT 500');
    investments.forEach(i => {
      try { i.categories = JSON.parse(i.categories || '[]'); } catch { i.categories = []; }
    });
    res.json(investments);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.post('/api/investments', async (req, res) => {
  try {
    const i = req.body;
    const id = genId();
    await queryRun(
      'INSERT INTO investments (id, week, date, value, supplier, categories, notes) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [id, i.week || '', i.date || today(), i.value, i.supplier || '', JSON.stringify(i.categories || []), i.notes || '']
    );
    res.json({ id, ...i });
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ═══════════════════════════════════════════
// ═══  START SERVER                       ═══
// ═══════════════════════════════════════════
// Health check (sem autenticação)
// ── QZ Tray: chave privada e certificado lidos dos arquivos .pem ──

// Cache de certificado e chave privada (leitura única ao invés de a cada request)
let _qzPrivateKey = process.env.QZ_PRIVATE_KEY || null;
let _qzCert = null;
try { if (!_qzPrivateKey) _qzPrivateKey = fs.readFileSync(path.join(__dirname, 'qz-private.pem'), 'utf8'); } catch {}
try { _qzCert = fs.readFileSync(path.join(__dirname, 'qz-certificate.pem'), 'utf8'); } catch {}

app.post('/api/qz-sign', (req, res) => {
  try {
    const { data } = req.body;
    if (!_qzPrivateKey) return res.status(500).json({ error: 'Chave privada não configurada' });
    const sign = require('crypto').createSign('SHA1');
    sign.update(data);
    const signature = sign.sign(_qzPrivateKey, 'base64');
    res.json({ signature });
  } catch(e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.get('/api/qz-cert', (req, res) => {
  if (!_qzCert) return res.status(500).json({ error: 'Certificado não encontrado' });
  res.type('text/plain').send(_qzCert);
});

// ═══════════════════════════════════════════
// ═══  BLACK IA — AGENTE DE SUPORTE       ═══
// ═══════════════════════════════════════════

const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : null;

// Rate limiter simples (em memória) — com limpeza periódica para evitar memory leak
const agentLimits = {};
function checkAgentLimit(userId) {
  const now = Date.now();
  if (!agentLimits[userId] || agentLimits[userId].resetAt < now) {
    agentLimits[userId] = { count: 0, resetAt: now + 60000 };
  }
  agentLimits[userId].count++;
  return agentLimits[userId].count <= 20; // máx 20 msgs/min
}
// Limpa entradas expiradas a cada 5 minutos
setInterval(() => {
  const now = Date.now();
  for (const key of Object.keys(agentLimits)) {
    if (agentLimits[key].resetAt < now) delete agentLimits[key];
  }
}, 300000);

// ─── Definição das ferramentas do agente ───
const AGENT_TOOLS = [
  {
    name: 'consultar_caixa',
    description: 'Consulta o estado do caixa (aberto/fechado, saldo, movimentações) de uma loja',
    input_schema: {
      type: 'object',
      properties: { store_id: { type: 'string', description: 'ID da loja (loja1, loja2, loja3, loja4)' } },
      required: ['store_id']
    }
  },
  {
    name: 'abrir_caixa',
    description: 'Abre o caixa de uma loja com um valor inicial. SEMPRE peça confirmação antes.',
    input_schema: {
      type: 'object',
      properties: {
        store_id: { type: 'string', description: 'ID da loja' },
        valor_inicial: { type: 'number', description: 'Valor inicial do caixa em reais' }
      },
      required: ['store_id', 'valor_inicial']
    }
  },
  {
    name: 'fechar_caixa',
    description: 'Fecha o caixa de uma loja. SEMPRE peça confirmação antes.',
    input_schema: {
      type: 'object',
      properties: { store_id: { type: 'string', description: 'ID da loja' } },
      required: ['store_id']
    }
  },
  {
    name: 'registrar_movimento_caixa',
    description: 'Registra uma entrada (suprimento) ou saída (sangria) no caixa. SEMPRE peça confirmação antes.',
    input_schema: {
      type: 'object',
      properties: {
        store_id: { type: 'string', description: 'ID da loja' },
        tipo: { type: 'string', enum: ['entrada', 'saida'], description: 'Tipo: entrada (suprimento) ou saida (sangria)' },
        valor: { type: 'number', description: 'Valor em reais' },
        descricao: { type: 'string', description: 'Motivo do movimento' }
      },
      required: ['store_id', 'tipo', 'valor']
    }
  },
  {
    name: 'consultar_vendas',
    description: 'Lista as vendas de uma loja, opcionalmente filtrando por data',
    input_schema: {
      type: 'object',
      properties: {
        store_id: { type: 'string', description: 'ID da loja' },
        data: { type: 'string', description: 'Data no formato YYYY-MM-DD (opcional, padrão=hoje)' },
        limite: { type: 'number', description: 'Quantidade máxima de vendas (padrão=20)' }
      },
      required: ['store_id']
    }
  },
  {
    name: 'consultar_venda_por_id',
    description: 'Busca os detalhes completos de uma venda específica pelo ID ou cupom',
    input_schema: {
      type: 'object',
      properties: { busca: { type: 'string', description: 'ID da venda ou número do cupom' } },
      required: ['busca']
    }
  },
  {
    name: 'cancelar_venda',
    description: 'Cancela uma venda e devolve os itens ao estoque. Ação CRÍTICA — exige confirmação do usuário.',
    input_schema: {
      type: 'object',
      properties: {
        venda_id: { type: 'string', description: 'ID da venda a cancelar' },
        motivo: { type: 'string', description: 'Motivo do cancelamento' }
      },
      required: ['venda_id']
    }
  },
  {
    name: 'consultar_estoque',
    description: 'Consulta o estoque de um produto em uma ou todas as lojas',
    input_schema: {
      type: 'object',
      properties: {
        busca: { type: 'string', description: 'Nome ou SKU do produto' },
        stock_id: { type: 'string', description: 'ID do estoque (loja1, loja2, shared_matriz). Se vazio, mostra todos.' }
      },
      required: ['busca']
    }
  },
  {
    name: 'buscar_cliente',
    description: 'Busca um cliente pelo nome, telefone ou CPF',
    input_schema: {
      type: 'object',
      properties: { busca: { type: 'string', description: 'Nome, telefone ou CPF do cliente' } },
      required: ['busca']
    }
  },
  {
    name: 'notificar_denilson',
    description: 'Escala um problema para o Denilson (dono). Use quando não conseguir resolver o problema.',
    input_schema: {
      type: 'object',
      properties: {
        resumo: { type: 'string', description: 'Resumo do problema' },
        urgencia: { type: 'string', enum: ['baixa', 'media', 'alta'], description: 'Nível de urgência' }
      },
      required: ['resumo', 'urgencia']
    }
  }
];

// ─── Executor das ferramentas ───
async function executeTool(toolName, input, user) {
  switch (toolName) {
    case 'consultar_caixa': {
      // Consulta a sessão do próprio usuário; se não tiver, procura qualquer sessão aberta na loja
      let session = await getOpenSession(input.store_id, user.id);
      if (!session) session = await queryOne("SELECT * FROM cash_sessions WHERE store_id=$1 AND status IN ('aberto','reaberto') ORDER BY opened_at DESC LIMIT 1", [input.store_id]);
      if (!session) {
        const last = await queryOne("SELECT * FROM cash_sessions WHERE store_id=$1 ORDER BY opened_at DESC LIMIT 1", [input.store_id]);
        return { estado: 'fechado', ultimo_fechamento: last?.closed_at || null, valor_inicial: last?.initial_value };
      }
      const summary = await computeSessionSummary(session);
      return { estado: 'aberto', operador: session.user_id, valor_inicial: session.initial_value, aberto_em: session.opened_at, saldo_dinheiro_esperado: summary.esperado.dinheiro, vendas_na_sessao: summary.vendas, total_vendido: summary.total_vendas, movimentacoes_recentes: summary.movements.slice(-10) };
    }
    case 'abrir_caixa': {
      const current = await getOpenSession(input.store_id, user.id);
      if (current) return { erro: 'Caixa já está aberto!' };
      const sessionId = genId();
      await queryRun('INSERT INTO cash_sessions (id, store_id, user_id, status, initial_value, opened_by) VALUES ($1,$2,$3,$4,$5,$6)', [sessionId, input.store_id, user.id, 'aberto', input.valor_inicial, user.name + ' (via Black IA)']);
      await queryRun(`INSERT INTO cash_state (store_id, user_id, is_open, initial_value, opened_at) VALUES ($1,$2,true,$3,NOW())
        ON CONFLICT (store_id, user_id) DO UPDATE SET is_open=true, initial_value=$3, opened_at=NOW()`, [input.store_id, user.id, input.valor_inicial]);
      return { sucesso: true, mensagem: `Caixa aberto com R$${input.valor_inicial}` };
    }
    case 'fechar_caixa': {
      const current = await getOpenSession(input.store_id, user.id);
      if (!current) return { erro: 'Caixa já está fechado!' };
      await queryRun(`UPDATE cash_sessions SET status='fechado', closed_at=NOW(), closed_by=$1 WHERE id=$2`, [user.name + ' (via Black IA)', current.id]);
      await queryRun('UPDATE cash_state SET is_open=false, closed_at=NOW() WHERE store_id=$1 AND user_id=$2', [input.store_id, user.id]);
      return { sucesso: true, mensagem: 'Caixa fechado com sucesso' };
    }
    case 'registrar_movimento_caixa': {
      const id = uuidv4().split('-')[0] + Date.now().toString(36).slice(-4);
      const mvSession = await getOpenSession(input.store_id, user.id);
      await queryRun('INSERT INTO cash_movements (id, store_id, user_id, type, value, description, session_id, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())', [id, input.store_id, user.id, input.tipo, input.valor, input.descricao || '', mvSession?.id || null, user.name + ' (via Black IA)']);
      return { sucesso: true, mensagem: `${input.tipo === 'entrada' ? 'Suprimento' : 'Sangria'} de R$${input.valor} registrado` };
    }
    case 'consultar_vendas': {
      const data = input.data || new Date().toISOString().split('T')[0];
      const limit = input.limite || 20;
      const vendas = await queryAll('SELECT id, date, customer, seller, total, discount, status, payment, cupom, created_at FROM sales WHERE store_id=$1 AND date=$2 ORDER BY created_at DESC LIMIT $3', [input.store_id, data, limit]);
      return { data, total_vendas: vendas.length, valor_total: vendas.filter(v => v.status !== 'Cancelada').reduce((s, v) => s + parseFloat(v.total || 0), 0), vendas };
    }
    case 'consultar_venda_por_id': {
      let venda = await queryOne('SELECT * FROM sales WHERE id=$1', [input.busca]);
      if (!venda) venda = await queryOne('SELECT * FROM sales WHERE cupom=$1', [input.busca]);
      if (!venda) return { erro: 'Venda não encontrada' };
      try { venda.items = JSON.parse(venda.items); } catch { venda.items = []; }
      try { venda.payments = JSON.parse(venda.payments || '[]'); } catch { venda.payments = []; }
      return venda;
    }
    case 'cancelar_venda': {
      // Verifica permissão do usuário
      if (!['admin', 'gestor', 'gerente'].includes(user.role)) {
        return { erro: 'Sem permissão. Peça a um gerente ou admin para autorizar.' };
      }
      const venda = await queryOne('SELECT * FROM sales WHERE id=$1', [input.venda_id]);
      if (!venda) return { erro: 'Venda não encontrada' };
      if (venda.status === 'Cancelada') return { erro: 'Esta venda já foi cancelada' };
      // Cancela e devolve estoque
      const client = await connectWithTimeout();
      try {
        await client.query('BEGIN');
        await client.query('UPDATE sales SET status=$1, canceled_by=$2, canceled_at=$3 WHERE id=$4', ['Cancelada', user.name, new Date().toISOString(), input.venda_id]);
        const items = JSON.parse(venda.items || '[]');
        const store = await queryOne('SELECT stock_id FROM stores WHERE id=$1', [venda.store_id]);
        const stockId = store?.stock_id || venda.store_id;
        for (const item of items) {
          await client.query('UPDATE stock SET quantity = quantity + $1 WHERE stock_id=$2 AND product_id=$3', [item.qty, stockId, item.id]);
          await client.query('INSERT INTO stock_movements (id, stock_id, product_id, type, quantity, reason, user_name, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())', [uuidv4().split('-')[0], stockId, item.id, 'devolucao_cancelamento', item.qty, input.motivo || 'Cancelamento via Black IA', user.name]);
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      return { sucesso: true, mensagem: `Venda ${input.venda_id} cancelada. ${JSON.parse(venda.items || '[]').length} item(ns) devolvidos ao estoque.` };
    }
    case 'consultar_estoque': {
      if (!input.busca) return { erro: 'Informe o nome ou SKU do produto' };
      const produtos = await queryAll("SELECT id, name, sku, price FROM products WHERE active=true AND (LOWER(name) LIKE $1 OR LOWER(sku) LIKE $1) LIMIT 5", ['%' + input.busca.toLowerCase() + '%']);
      if (produtos.length === 0) return { erro: 'Nenhum produto encontrado' };
      const prodIds = produtos.map(p => p.id);
      const placeholders = prodIds.map((_, i) => `$${i + 1}`).join(',');
      const stockQuery = input.stock_id
        ? await queryAll(`SELECT stock_id, product_id, quantity FROM stock WHERE product_id IN (${placeholders}) AND stock_id = $${prodIds.length + 1}`, [...prodIds, input.stock_id])
        : await queryAll(`SELECT stock_id, product_id, quantity FROM stock WHERE product_id IN (${placeholders})`, prodIds);
      const stockMap = {};
      stockQuery.forEach(e => { if (!stockMap[e.product_id]) stockMap[e.product_id] = []; stockMap[e.product_id].push({ loja: e.stock_id, quantidade: e.quantity }); });
      return produtos.map(p => ({ produto: p.name, sku: p.sku, preco: p.price, estoques: stockMap[p.id] || [] }));
    }
    case 'buscar_cliente': {
      if (!input.busca) return { erro: 'Informe o nome, telefone ou CPF' };
      const clientes = await queryAll("SELECT id, name, phone, email, cpf, whatsapp, points, total_spent, visits FROM customers WHERE LOWER(name) LIKE $1 OR phone LIKE $1 OR cpf LIKE $1 LIMIT 5", ['%' + input.busca.toLowerCase() + '%']);
      return clientes.length > 0 ? clientes : { erro: 'Nenhum cliente encontrado' };
    }
    case 'notificar_denilson': {
      // Salva alerta especial no log
      await queryRun('INSERT INTO agent_logs (id, conversation_id, user_id, user_name, store_id, role, content, tool_name, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())', [uuidv4().split('-')[0], 'alerts', user.id, user.name, user.store_id, 'alert', JSON.stringify({ resumo: input.resumo, urgencia: input.urgencia, solicitante: user.name }), 'notificar_denilson']);
      return { sucesso: true, mensagem: `Alerta enviado para o Denilson (urgência: ${input.urgencia}). Ele será notificado assim que possível.` };
    }
    default:
      return { erro: 'Ferramenta desconhecida' };
  }
}

// ─── System prompt do agente ───
function buildSystemPrompt(user) {
  return `Você é a Black IA, assistente de suporte inteligente da D'Black Store.
Você ajuda os funcionários a resolver problemas com caixa, vendas e estoque.

SOBRE VOCÊ:
- Seu nome é Black IA
- Você é amigável, direto e eficiente
- Sempre fale em português brasileiro
- Use as ferramentas disponíveis para consultar dados reais — NUNCA invente

USUÁRIO ATUAL:
- Nome: ${user.name}
- Cargo: ${user.role}
- Loja: ${user.store_id}
- Data/hora: ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}

LOJAS:
- loja1 = D'Black Divino-MG
- loja2 = D'Black São João-MG
- loja3 = D'Black Matriz
- loja4 = D'Black E-commerce
- Loja3 e loja4 compartilham estoque "shared_matriz"

REGRAS IMPORTANTES:
1. Para QUALQUER ação que modifica dados (abrir/fechar caixa, sangria, cancelar venda), SEMPRE explique o que vai fazer e peça confirmação ANTES de usar a ferramenta
2. Se o usuário confirmar (sim, confirma, pode fazer, etc.), aí sim execute a ação
3. Se o usuário for "vendedor", ele NÃO pode cancelar vendas — oriente a chamar um gerente
4. Se não conseguir resolver um problema, use a ferramenta notificar_denilson
5. Seja breve nas respostas — os funcionários estão atendendo clientes
6. Quando mostrar valores, use formato brasileiro (R$ 1.234,56)

PROBLEMAS COMUNS QUE VOCÊ RESOLVE:
- Caixa não abre / não fecha → consulte o estado e oriente
- Diferença no caixa → consulte movimentações e identifique o problema
- Precisa cancelar venda → verifique a venda e cancele (se tiver permissão)
- Dúvida sobre estoque → consulte o estoque do produto
- Cliente quer trocar produto → oriente o passo a passo no sistema`;
}

// ─── Endpoint principal do chat ───
app.post('/api/agent/chat', async (req, res) => {
  if (!anthropic) return res.status(503).json({ error: 'Agente não configurado (ANTHROPIC_API_KEY ausente)' });
  if (!checkAgentLimit(req.user.id)) return res.status(429).json({ error: 'Muitas mensagens. Aguarde 1 minuto.' });

  try {
    const { message, conversationId } = req.body;
    if (!message) return res.status(400).json({ error: 'Mensagem obrigatória' });

    // Pega ou cria conversa
    let convId = conversationId;
    if (!convId) {
      convId = uuidv4().split('-')[0] + Date.now().toString(36).slice(-4);
      await queryRun('INSERT INTO agent_conversations (id, user_id, user_name, store_id) VALUES ($1,$2,$3,$4)', [convId, req.user.id, req.user.name, req.user.store_id]);
    } else {
      await queryRun('UPDATE agent_conversations SET last_message_at=NOW() WHERE id=$1', [convId]);
    }

    // Loga mensagem do usuário
    await queryRun('INSERT INTO agent_logs (id, conversation_id, user_id, user_name, store_id, role, content) VALUES ($1,$2,$3,$4,$5,$6,$7)', [uuidv4().split('-')[0] + Date.now().toString(36).slice(-4), convId, req.user.id, req.user.name, req.user.store_id, 'user', message]);

    // Carrega histórico da conversa (últimas 20 mensagens — limita para não estourar contexto)
    const history = await queryAll("SELECT role, content, tool_name, tool_input, tool_output FROM agent_logs WHERE conversation_id=$1 AND role IN ('user','assistant','tool_call','tool_result') ORDER BY created_at DESC LIMIT 20", [convId]);
    history.reverse(); // volta à ordem cronológica

    // Monta mensagens para a API Claude
    const messages = [];
    for (const h of history) {
      if (h.role === 'user') {
        messages.push({ role: 'user', content: h.content });
      } else if (h.role === 'assistant') {
        messages.push({ role: 'assistant', content: h.content });
      }
    }
    // Garante que a última mensagem do usuário está incluída
    if (messages.length === 0 || messages[messages.length - 1].content !== message) {
      messages.push({ role: 'user', content: message });
    }

    // Chama Claude com loop de ferramentas (máx 5 iterações)
    let finalResponse = '';
    let currentMessages = [...messages];
    for (let i = 0; i < 5; i++) {
      const response = await anthropic.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 1024,
        system: buildSystemPrompt(req.user),
        tools: AGENT_TOOLS,
        messages: currentMessages,
      });

      // Verifica se tem tool_use
      const toolUseBlocks = response.content.filter(b => b.type === 'tool_use');
      const textBlocks = response.content.filter(b => b.type === 'text');

      if (toolUseBlocks.length === 0) {
        // Sem ferramentas — resposta final
        finalResponse = textBlocks.map(b => b.text).join('\n');
        break;
      }

      // Executa cada ferramenta
      const toolResults = [];
      for (const toolBlock of toolUseBlocks) {
        // Loga a chamada da ferramenta
        await queryRun('INSERT INTO agent_logs (id, conversation_id, user_id, user_name, store_id, role, tool_name, tool_input) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [uuidv4().split('-')[0] + Date.now().toString(36).slice(-4), convId, req.user.id, req.user.name, req.user.store_id, 'tool_call', toolBlock.name, JSON.stringify(toolBlock.input)]);

        // Executa
        let result;
        try {
          result = await executeTool(toolBlock.name, toolBlock.input, req.user);
        } catch (err) {
          result = { erro: err.message };
        }

        // Loga o resultado
        await queryRun('INSERT INTO agent_logs (id, conversation_id, user_id, user_name, store_id, role, tool_name, tool_output) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [uuidv4().split('-')[0] + Date.now().toString(36).slice(-4), convId, req.user.id, req.user.name, req.user.store_id, 'tool_result', toolBlock.name, JSON.stringify(result)]);

        toolResults.push({ type: 'tool_result', tool_use_id: toolBlock.id, content: JSON.stringify(result) });
      }

      // Adiciona a resposta do assistente e os resultados das ferramentas
      currentMessages.push({ role: 'assistant', content: response.content });
      currentMessages.push({ role: 'user', content: toolResults });
    }

    // Loga resposta final do assistente
    if (finalResponse) {
      await queryRun('INSERT INTO agent_logs (id, conversation_id, user_id, user_name, store_id, role, content) VALUES ($1,$2,$3,$4,$5,$6,$7)', [uuidv4().split('-')[0] + Date.now().toString(36).slice(-4), convId, req.user.id, req.user.name, req.user.store_id, 'assistant', finalResponse]);
    }

    res.json({ conversationId: convId, message: finalResponse });
  } catch (e) {
    console.error('[Black IA] Erro:', e.message);
    res.status(500).json({ error: 'Erro ao processar mensagem: ' + e.message });
  }
});

// ─── Histórico de conversas (admin) ───
app.get('/api/agent/conversations', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    const convs = await queryAll('SELECT * FROM agent_conversations ORDER BY last_message_at DESC LIMIT 50');
    res.json(convs);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.get('/api/agent/conversations/:id/logs', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    const logs = await queryAll('SELECT * FROM agent_logs WHERE conversation_id=$1 ORDER BY created_at ASC', [req.params.id]);
    res.json(logs);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

// ─── Alertas pendentes (admin) ───
app.get('/api/agent/alerts', requireRole('admin', 'gestor'), async (req, res) => {
  try {
    const alerts = await queryAll("SELECT * FROM agent_logs WHERE tool_name='notificar_denilson' ORDER BY created_at DESC LIMIT 20");
    res.json(alerts);
  } catch (e) { if (!res.headersSent) res.status(500).json({ error: e.message }); }
});

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', db: 'connected', time: new Date().toISOString() });
  } catch(e) {
    res.status(503).json({ status: 'error', db: 'disconnected', error: e.message, time: new Date().toISOString() });
  }
});

// Inicia o servidor imediatamente e tenta conectar ao banco
app.listen(PORT, () => {
  console.log(`D'BLACK ERP rodando na porta ${PORT}`);
});

initDB().then(async () => {
  console.log('✅ Banco de dados conectado!');
  // Liberação remota de desconto (caixa pede, admin aprova de outro computador)
  await queryRun(`CREATE TABLE IF NOT EXISTS discount_auth_requests (
    id TEXT PRIMARY KEY,
    store_id TEXT DEFAULT '',
    requested_by_id TEXT NOT NULL,
    requested_by_name TEXT DEFAULT '',
    subtotal NUMERIC DEFAULT 0,
    discount_value NUMERIC NOT NULL,
    discount_pct NUMERIC DEFAULT 0,
    customer_name TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    decided_by_id TEXT,
    decided_by_name TEXT,
    decided_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`).catch(err => console.error('discount_auth_requests:', err.message));

  // Sorteio "Número da Sorte": o SERIAL n é o próprio número do cliente
  // Peças no site (checkout): vínculo por sku + conferência física por loja (com foto).
  // O checkout também cria essas tabelas (ensureSiteTables) — idempotente dos dois lados.
  await queryRun(`CREATE TABLE IF NOT EXISTS site_links (
    sku TEXT PRIMARY KEY,
    site_product TEXT NOT NULL DEFAULT '',
    linked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`).catch(err => console.error('site_links:', err.message));
  await queryRun(`ALTER TABLE site_links ADD COLUMN IF NOT EXISTS variants TEXT`).catch(() => {});
  await queryRun(`ALTER TABLE site_links ADD COLUMN IF NOT EXISTS photo TEXT`).catch(() => {});
  await queryRun(`CREATE TABLE IF NOT EXISTS site_confs (
    id SERIAL PRIMARY KEY,
    sku TEXT NOT NULL,
    store_id TEXT NOT NULL,
    qty_counted INTEGER NOT NULL,
    photo TEXT,
    user_name TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`).catch(err => console.error('site_confs:', err.message));
  await queryRun(`ALTER TABLE site_confs ADD COLUMN IF NOT EXISTS details TEXT`).catch(() => {});
  await queryRun(`CREATE INDEX IF NOT EXISTS site_confs_sku_store ON site_confs (sku, store_id)`).catch(() => {});

  await queryRun(`CREATE TABLE IF NOT EXISTS raffle_entries (
    n SERIAL PRIMARY KEY,
    sale_id TEXT UNIQUE NOT NULL,
    store_id TEXT DEFAULT '',
    customer TEXT DEFAULT '',
    customer_id TEXT DEFAULT '',
    total NUMERIC DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`).catch(err => console.error('raffle_entries:', err.message));
  // phone + notified_at: aviso automático do número via template WhatsApp (worker no dblack-chat)
  await queryRun(`ALTER TABLE raffle_entries ADD COLUMN IF NOT EXISTS phone TEXT DEFAULT ''`).catch(() => {});
  await queryRun(`ALTER TABLE raffle_entries ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ`).catch(() => {});
  // 23/10: 1 número A CADA R$ min em compras (seq 1..k por venda) — sale_id deixa de ser único sozinho
  await queryRun(`ALTER TABLE raffle_entries ADD COLUMN IF NOT EXISTS seq INTEGER NOT NULL DEFAULT 1`).catch(() => {});
  await queryRun(`ALTER TABLE raffle_entries DROP CONSTRAINT IF EXISTS raffle_entries_sale_id_key`).catch(() => {});
  await queryRun(`CREATE UNIQUE INDEX IF NOT EXISTS raffle_entries_sale_seq ON raffle_entries (sale_id, seq)`).catch(() => {});

  // 2ª via do cupom de transferência: o frontend salva o payload completo do cupom
  // (itens, cliente, quem pediu/separou) — reimprimível de qualquer máquina/loja
  await queryRun(`CREATE TABLE IF NOT EXISTS transfers (
    id TEXT PRIMARY KEY,
    from_stock_id TEXT NOT NULL DEFAULT '',
    to_stock_id TEXT NOT NULL DEFAULT '',
    data JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`).catch(err => console.error('transfers:', err.message));
  await queryRun(`CREATE INDEX IF NOT EXISTS transfers_from_idx ON transfers (from_stock_id, created_at DESC)`).catch(() => {});
  await queryRun(`CREATE INDEX IF NOT EXISTS transfers_to_idx ON transfers (to_stock_id, created_at DESC)`).catch(() => {});
  // 🎁 Vale Presente: vendido no PDV (vira código VP-XXXXX) e aceito como pagamento
  // em qualquer loja. Saldo parcial permitido; uso amarrado à venda (idempotente).
  await queryRun(`CREATE TABLE IF NOT EXISTS gift_cards (
    code TEXT PRIMARY KEY,
    value NUMERIC NOT NULL,
    balance NUMERIC NOT NULL,
    buyer TEXT DEFAULT '',
    buyer_phone TEXT DEFAULT '',
    to_name TEXT DEFAULT '',
    sold_sale_id TEXT,
    store_id TEXT DEFAULT '',
    seller TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ativo',
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`).catch(err => console.error('gift_cards:', err.message));
  await queryRun(`CREATE TABLE IF NOT EXISTS gift_card_uses (
    sale_id TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    amount NUMERIC NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`).catch(err => console.error('gift_card_uses:', err.message));
  await queryRun(`CREATE INDEX IF NOT EXISTS gift_card_uses_code ON gift_card_uses (code)`).catch(() => {});
  loyalty.scheduleDailyJob(pool); // Cliente Black: expiração de saldo, níveis, avisos (03h BRT)
}).catch(err => {
  console.error('❌ Falha ao inicializar banco:', err.message);
  // Não encerra o servidor — continua respondendo às requisições
});
