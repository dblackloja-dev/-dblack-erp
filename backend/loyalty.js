// CLIENTE BLACK — lógica JS: cotação do PDV, config, cadastro, job diário e rotas.
// As regras de dinheiro (cashback, saldo, nível) rodam em trigger no Postgres
// (loyalty-db.js) para cobrir vendas inseridas por fora da API (dblack-chat).
const express = require('express');

const TIERS = ['BLACK', 'GOLD', 'DIAMOND'];
const TIER_LABEL = { BLACK: 'BLACK', GOLD: 'BLACK GOLD', DIAMOND: 'BLACK DIAMOND' };
const CASH_METHODS = new Set(['PIX', 'DINHEIRO']);
const STRING_KEYS = new Set(['cashback_redeem_from', 'promo_from', 'promo_to', 'last_daily_run']);

const round2 = (n) => Math.round(n * 100) / 100;
const onlyDigits = (s) => String(s || '').replace(/\D/g, '');
const fmtBRL = (n) => `R$ ${Number(n || 0).toFixed(2).replace('.', ',')}`;
// Data local Brasil YYYY-MM-DD
const todayBR = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);

function isValidCPF(cpf) {
  cpf = onlyDigits(cpf);
  if (cpf.length !== 11 || /^(\d)\1+$/.test(cpf)) return false;
  const calc = (len) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += parseInt(cpf[i]) * (len + 1 - i);
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return calc(9) === parseInt(cpf[9]) && calc(10) === parseInt(cpf[10]);
}

// Convenção do banco: dígitos SEM o 55 (como o trigger e o backfill gravam)
function normPhone(p) {
  let d = onlyDigits(p);
  if (d.length >= 12 && d.startsWith('55')) d = d.slice(2);
  return d;
}

const genId = () => require('crypto').randomUUID().split('-')[0] + Date.now().toString(36).slice(-4);

// ─── Config ───
async function getConfig(pool) {
  const { rows } = await pool.query('SELECT key, value FROM loyalty_config');
  const cfg = {};
  for (const r of rows) cfg[r.key] = STRING_KEYS.has(r.key) ? r.value : (Number(r.value) || 0);
  return cfg;
}
async function setConfig(pool, obj, by) {
  const ALLOWED = new Set(['window_days','min_valid_sale','gold_min_sales','gold_min_value','diamond_min_sales','diamond_min_value',
    'grace_days','discount_BLACK','discount_GOLD','discount_DIAMOND','cashback_BLACK','cashback_GOLD','cashback_DIAMOND',
    'cashback_expiry_days','min_redeem','max_promo_discount_for_redeem','cashback_redeem_from','promo_active','promo_from','promo_to',
    'notify_days_before_expiry','notify_grace_days_before']);
  for (const [k, v] of Object.entries(obj || {})) {
    if (!ALLOWED.has(k)) continue;
    await pool.query(`INSERT INTO loyalty_config (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = $2`, [k, String(v)]);
  }
  return getConfig(pool);
}
function isPromoActive(cfg) {
  if (Number(cfg.promo_active) === 1) return true;
  if (cfg.promo_from && cfg.promo_to) { const t = todayBR(); return t >= cfg.promo_from && t <= cfg.promo_to; }
  return false;
}

// ─── Cliente ───
const isEnrolled = (c) => !!c && onlyDigits(c.cpf).length === 11 && !String(c.tags || '').includes('Interno');

async function findCustomer(pool, { id, cpf, phone }) {
  if (id) return (await pool.query('SELECT * FROM customers WHERE id = $1', [id])).rows[0] || null;
  if (cpf) return (await pool.query('SELECT * FROM customers WHERE cpf = $1', [onlyDigits(cpf)])).rows[0] || null;
  if (phone) {
    const d = normPhone(phone);
    if (d.length < 8) return null;
    return (await pool.query(
      `SELECT * FROM customers
       WHERE regexp_replace(COALESCE(whatsapp,''),'[^0-9]','','g') IN ($1, '55'||$1)
          OR regexp_replace(COALESCE(phone,''),'[^0-9]','','g') IN ($1, '55'||$1)
       ORDER BY created_at LIMIT 1`, [d])).rows[0] || null;
  }
  return null;
}

function progressTexts(p) {
  if (!p) return {};
  const out = {};
  if (p.next_tier) {
    const s = Number(p.sales_missing || 0), v = Number(p.value_missing || 0);
    out.nextText = `Faltam ${s} compra${s === 1 ? '' : 's'} ou ${fmtBRL(v)} para ${TIER_LABEL[p.next_tier]}`;
  } else out.nextText = 'Você está no nível máximo';
  if (p.keep_sales_missing !== undefined) {
    const s = Number(p.keep_sales_missing || 0), v = Number(p.keep_value_missing || 0);
    out.keepText = (s === 0 || v === 0) ? `Mantém ${TIER_LABEL[p.tier]}` : `${s} compra${s === 1 ? '' : 's'} ou ${fmtBRL(v)}`;
    if (p.grace_until) out.keepText += ` até ${String(p.grace_until).split('-').reverse().join('/')}`;
  }
  return out;
}

async function customerSummary(pool, c) {
  if (!c) return null;
  const cfg = await getConfig(pool);
  const enrolled = isEnrolled(c);
  const tier = enrolled ? (c.tier || 'BLACK') : null;
  const bal = enrolled ? (await pool.query('SELECT loyalty_balance($1) b', [c.id])).rows[0].b : 0;
  const prog = enrolled ? (await pool.query('SELECT loyalty_progress($1) p', [c.id])).rows[0].p : null;
  const nx = enrolled ? (await pool.query(
    `SELECT remaining amount, to_char(expires_at,'YYYY-MM-DD') expires_at FROM cashback_ledger
     WHERE customer_id=$1 AND type='earn' AND remaining>0 AND expires_at>NOW() ORDER BY expires_at LIMIT 1`, [c.id])).rows[0] : null;
  return {
    id: c.id, name: c.name, cpf: c.cpf, whatsapp: c.whatsapp, birthdate: c.birthdate, enrolled,
    tier, tier_label: tier ? TIER_LABEL[tier] : null, tier_since: c.tier_since, grace_until: c.grace_until,
    discount_pct: tier ? cfg['discount_' + tier] : 0, cashback_pct: tier ? cfg['cashback_' + tier] : 0,
    balance: round2(Number(bal) || 0), next_expiring: nx || null,
    progress: prog ? { ...prog, ...progressTexts(prog) } : null,
  };
}

/**
 * Cadastro/adesão: exige CPF válido. Se já existir cliente com o mesmo telefone e
 * sem CPF (base do backfill), completa o cadastro em vez de duplicar.
 */
async function enrollCustomer(pool, data) {
  const cpf = onlyDigits(data.cpf);
  if (!isValidCPF(cpf)) throw Object.assign(new Error('CPF inválido'), { status: 400 });
  const phone = normPhone(data.whatsapp || data.phone);
  if (phone.length < 10) throw Object.assign(new Error('WhatsApp obrigatório (com DDD)'), { status: 400 });
  const name = String(data.name || '').trim();

  const byCpf = await findCustomer(pool, { cpf });
  const byPhone = await findCustomer(pool, { phone });
  if (byCpf && byPhone && byCpf.id !== byPhone.id) throw Object.assign(new Error('CPF já cadastrado em outro número'), { status: 409 });
  // CPF existe mas com outro WhatsApp → não troca sozinho (anti-fraude; atendente ajusta no CRM)
  if (byCpf && !byPhone && normPhone(byCpf.whatsapp || byCpf.phone) !== phone)
    throw Object.assign(new Error('CPF já cadastrado com outro WhatsApp — fale com uma atendente para atualizar'), { status: 409 });

  let c = byCpf || byPhone;
  if (c && onlyDigits(c.cpf).length === 11 && onlyDigits(c.cpf) !== cpf) throw Object.assign(new Error('Este número já tem outro CPF cadastrado'), { status: 409 });

  if (c) {
    await pool.query(
      `UPDATE customers SET cpf=$1, whatsapp=COALESCE(NULLIF(whatsapp,''),$2),
        name=CASE WHEN $3<>'' AND (name LIKE 'Cliente %' OR name='') THEN $3 ELSE name END,
        birthdate=COALESCE(NULLIF($4,''), birthdate), lgpd_consent_at=COALESCE(lgpd_consent_at, NOW()),
        tier_since=COALESCE(tier_since, NOW())
       WHERE id=$5`, [cpf, phone, name, data.birthdate || '', c.id]);
  } else {
    if (!name) throw Object.assign(new Error('Nome obrigatório'), { status: 400 });
    c = { id: genId() };
    await pool.query(
      `INSERT INTO customers (id, name, phone, whatsapp, cpf, birthdate, tags, lgpd_consent_at, tier, tier_since)
       VALUES ($1,$2,$3,$3,$4,$5,'["Novo"]',NOW(),'BLACK',NOW())`,
      [c.id, name, phone, cpf, data.birthdate || '']);
  }
  await pool.query('SELECT loyalty_apply_tier($1)', [c.id]); // histórico de 90d pode dar upgrade imediato
  const fresh = await findCustomer(pool, { id: c.id });
  const cfg = await getConfig(pool);
  const t = fresh.tier || 'BLACK';
  await pool.query(`SELECT loyalty_emit('welcome', $1, 'welcome', $2::jsonb)`,
    [fresh.id, JSON.stringify({ nivel: t, desconto: cfg['discount_' + t], cashback: cfg['cashback_' + t] })]);
  return { customer: fresh, created: !byCpf && !byPhone };
}

// ─── Cupom de campanha (código único por cliente, 1 uso, substitui desconto de nível) ───
const fmtBRDate = (d) => String(d || '').split('-').reverse().join('/');

async function checkCoupon(pool, { code, customer, subtotal }) {
  const cp = (await pool.query('SELECT * FROM coupons WHERE upper(code) = upper($1)', [String(code).trim()])).rows[0];
  if (!cp) return { error: 'Cupom não encontrado — confira o código.' };
  const t = todayBR();
  if (Number(cp.max_uses) > 0) {
    // compartilhado: um código p/ todos, 1 resgate por cliente, limite global de usos
    if (!customer) return { coupon: cp, error: 'Cupom: busque o cliente pelo CPF para aplicar.' };
    if (!isEnrolled(customer)) return { coupon: cp, error: 'Cupom exclusivo Cliente Black — cadastre o CPF do cliente.' };
    const r = (await pool.query(
      `SELECT COUNT(*)::int uses, COUNT(*) FILTER (WHERE customer_id = $2)::int mine
       FROM coupon_redemptions WHERE coupon_id = $1`, [cp.id, customer.id])).rows[0];
    if (r.mine > 0) return { coupon: cp, error: 'Cupom já resgatado por este cliente (1 por CPF).' };
    if (r.uses >= Number(cp.max_uses)) return { coupon: cp, error: 'Cupom esgotado — todos os brindes já foram resgatados.' };
  } else {
    if (cp.redeemed_at) return { coupon: cp, error: 'Cupom já utilizado.' };
    if (customer && customer.id !== cp.customer_id) return { coupon: cp, error: 'Cupom pertence a outro cliente — confira o cadastro.' };
  }
  if (t < cp.valid_from) return { coupon: cp, error: `Cupom válido a partir de ${fmtBRDate(cp.valid_from)}.` };
  if (t > cp.valid_to) return { coupon: cp, error: `Cupom venceu em ${fmtBRDate(cp.valid_to)}.` };
  if (round2(Number(subtotal) || 0) < Number(cp.min_subtotal))
    return { coupon: cp, error: `Cupom vale para compras a partir de ${fmtBRL(cp.min_subtotal)}.` };
  return { coupon: cp };
}

// Desconto do cupom: valor fixo (value) tem prioridade sobre percentual (pct)
function couponAmount(cp, subtotal) {
  const sub = round2(Number(subtotal) || 0);
  const fixed = Number(cp.value) || 0;
  if (fixed > 0) return round2(Math.min(fixed, sub));
  return round2(sub * (Number(cp.pct) || 0) / 100);
}

// ─── Cotação (PDV chama a cada mudança de carrinho/pagamento) ───
async function quoteSale(pool, p) {
  const cfg = await getConfig(pool);
  const couponCode = String(p.coupon_code || '').trim();
  // Trava de CPF (14/10): o cupom NÃO identifica mais o cliente sozinho — o caixa
  // precisa buscar o cliente pelo CPF e o cadastro tem que bater com o dono do código.
  const c = p.customer_id ? await findCustomer(pool, { id: p.customer_id })
    : p.phone ? await findCustomer(pool, { phone: p.phone }) : null;
  const enrolled = isEnrolled(c);
  const tier = enrolled ? (c.tier || 'BLACK') : null;
  const subtotal = round2(Number(p.subtotal) || 0);
  const maxPromo = Number(p.max_item_promo_pct) || 0;
  const promo = isPromoActive(cfg) || maxPromo > 0;
  const cash = CASH_METHODS.has(String(p.payment_method || '').toUpperCase());
  const warnings = [];

  // cupom só à vista (PIX/Dinheiro), como o desconto de nível — e substitui o de nível
  let coupon = null;
  let couponPct = 0;
  let couponFixed = 0;
  if (couponCode) {
    const chk = !c
      ? { error: 'Busque o cliente pelo CPF para aplicar o cupom — o código é travado no CPF do titular.' }
      : await checkCoupon(pool, { code: couponCode, customer: c, subtotal });
    const giftChk = chk.coupon ? String(chk.coupon.gift_label || '').trim() : '';
    if (chk.error) warnings.push(chk.error);
    else if (giftChk) coupon = chk.coupon; // brinde: não é desconto — vale em qualquer pagamento e acumula com desconto manual/nível
    else if (!cash) warnings.push('Cupom só vale à vista (PIX/Dinheiro).');
    else if (maxPromo > 0) warnings.push('Cupom não acumula com desconto manual — remova o desconto para aplicar.');
    else {
      coupon = chk.coupon;
      couponPct = Number(coupon.pct) || 0;
      couponFixed = Number(coupon.value) || 0;
    }
  }
  const couponGift = coupon ? String(coupon.gift_label || '').trim() : '';

  let discountPct = 0;
  if (enrolled && cash && !promo && !couponPct && !couponFixed) discountPct = Number(cfg['discount_' + tier]) || 0;
  if (!c) warnings.push('Cadastre o cliente (CPF) para desconto à vista e cashback.');
  else if (!enrolled) warnings.push('Cliente sem CPF — cadastre o CPF para ativar os benefícios Cliente Black.');
  if (couponGift) warnings.push(`Cupom ${coupon.code}: ${couponGift} de BRINDE 🎁 (1 por cliente) — entra na venda como item de R$ 0.`);
  if (couponPct || couponFixed) warnings.push(`Cupom ${coupon.code} aplicado: ${couponFixed > 0 ? fmtBRL(couponFixed) : couponPct + '%'} (substitui o desconto de nível).`);
  else {
    if (enrolled && promo && cash) warnings.push('Promoção ativa: desconto de nível não se aplica nesta venda.');
    if (enrolled && !cash) warnings.push('Desconto de nível só à vista (PIX/Dinheiro).');
  }
  const couponValue = coupon ? couponAmount(coupon, subtotal) : 0;
  const discountValue = round2(subtotal * discountPct / 100);
  const afterDiscount = round2(subtotal - discountValue - couponValue);

  const balanceAvailable = enrolled ? round2(Number((await pool.query('SELECT loyalty_balance($1) b', [c.id])).rows[0].b) || 0) : 0;
  let balanceUsable = 0;
  if (enrolled && balanceAvailable > 0) {
    if (todayBR() < String(cfg.cashback_redeem_from)) warnings.push(`Resgate de saldo abre em ${String(cfg.cashback_redeem_from).split('-').reverse().join('/')}.`);
    else if (maxPromo > Number(cfg.max_promo_discount_for_redeem)) warnings.push(`Saldo não vale com liquidação acima de ${cfg.max_promo_discount_for_redeem}%.`);
    else if (balanceAvailable < Number(cfg.min_redeem)) warnings.push(`Saldo mínimo para resgate: ${fmtBRL(cfg.min_redeem)}.`);
    else balanceUsable = Math.min(balanceAvailable, afterDiscount);
  }
  const balanceUsed = round2(Math.min(Number(p.use_balance) || 0, balanceUsable));
  const totalPago = round2(afterDiscount - balanceUsed);

  let cashbackPct = enrolled ? (Number(cfg['cashback_' + tier]) || 0) : 0;
  if (enrolled && tier !== 'BLACK') {
    const bd = (await pool.query('SELECT loyalty_is_birthday_day($1) b', [c.id])).rows[0].b;
    if (bd) cashbackPct *= 2;
  }
  const cashbackValue = round2(totalPago * cashbackPct / 100);

  let prog = null;
  if (enrolled) {
    const pr = (await pool.query('SELECT loyalty_progress($1) p', [c.id])).rows[0].p;
    prog = pr ? { ...pr, ...progressTexts(pr) } : null;
  }

  return {
    customer: c ? { id: c.id, name: c.name, enrolled, tier, tier_label: tier ? TIER_LABEL[tier] : null, grace_until: c.grace_until } : null,
    tier, tierDiscountPct: discountPct, tierDiscountValue: discountValue,
    coupon: coupon ? { code: coupon.code, campaign: coupon.campaign, pct: couponPct, value: couponValue, gift: couponGift || undefined } : null,
    couponCode: coupon ? coupon.code : '', couponPct, couponValue,
    subtotal, afterDiscount, balanceAvailable, balanceUsable, balanceUsed, totalPago,
    cashbackPct, cashbackValue, promoActive: promo, maxItemPromoPct: maxPromo,
    progress: prog, warnings,
  };
}

// ─── Geração de cupons de campanha (idempotente por campaign+customer) ───
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I/L — fácil de ditar no caixa
function randCode(len) {
  const { randomInt } = require('crypto');
  let s = '';
  for (let i = 0; i < len; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return s;
}

async function generateCoupons(pool, { campaign, prefix, pct, value, min_subtotal, valid_from, valid_to, created_before, code, max_uses, gift_label }) {
  // Cupom COMPARTILHADO: passe code + max_uses (ex.: VIP5, 48 usos, gift_label 'LENÇO').
  // Idempotente por code; repetir a chamada atualiza limite/mínimo/validade/brinde.
  if (code && Number(max_uses) > 0) {
    if (!campaign || !valid_from || !valid_to) throw Object.assign(new Error('campaign, valid_from e valid_to são obrigatórios'), { status: 400 });
    const cod = String(code).trim().toUpperCase();
    const r = await pool.query(
      `INSERT INTO coupons (id, code, campaign, customer_id, pct, value, min_subtotal, valid_from, valid_to, gift_label, max_uses)
       VALUES ($1,$2,$3,'*',$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (code) DO UPDATE SET campaign=EXCLUDED.campaign, min_subtotal=EXCLUDED.min_subtotal,
         valid_from=EXCLUDED.valid_from, valid_to=EXCLUDED.valid_to, gift_label=EXCLUDED.gift_label, max_uses=EXCLUDED.max_uses
       RETURNING (xmax = 0) AS created`,
      [genId(), cod, campaign, Number(pct) || 0, Number(value) || 0, Number(min_subtotal) || 0, valid_from, valid_to,
       String(gift_label || '').trim(), Number(max_uses)]);
    return { campaign, code: cod, shared: true, max_uses: Number(max_uses), created: r.rows[0].created };
  }
  if (!campaign || (!pct && !value) || !valid_from || !valid_to) throw Object.assign(new Error('campaign, pct OU value, valid_from e valid_to são obrigatórios'), { status: 400 });
  const pfx = String(prefix || 'BLK').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const members = await pool.query(`
    SELECT id FROM customers
    WHERE length(regexp_replace(COALESCE(cpf,''),'[^0-9]','','g')) = 11 AND tags NOT LIKE '%Interno%'
      ${created_before ? 'AND created_at < $1' : ''}`, created_before ? [created_before] : []);
  let created = 0, existing = 0;
  for (const m of members.rows) {
    for (let attempt = 0; ; attempt++) {
      const code = `${pfx}-${randCode(4)}`;
      try {
        const r = await pool.query(
          `INSERT INTO coupons (id, code, campaign, customer_id, pct, value, min_subtotal, valid_from, valid_to)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (campaign, customer_id) DO NOTHING`,
          [genId(), code, campaign, m.id, Number(pct) || 0, Number(value) || 0, Number(min_subtotal) || 0, valid_from, valid_to]);
        r.rowCount > 0 ? created++ : existing++;
        break;
      } catch (e) {
        // colisão do código (unique em code) → sorteia outro
        if (attempt < 5 && /unique|duplicate/i.test(e.message)) continue;
        throw e;
      }
    }
  }
  return { campaign, members: members.rows.length, created, existing };
}

async function couponReport(pool, campaign) {
  const params = campaign ? [campaign] : [];
  const where = campaign ? 'WHERE cp.campaign = $1' : '';
  const rows = (await pool.query(`
    SELECT cp.code, cp.campaign, cp.pct, cp.min_subtotal, cp.valid_from, cp.valid_to,
           cp.redeemed_at, cp.redeemed_sale_id, cp.sent_at,
           c.id customer_id, c.name, c.whatsapp, COALESCE(NULLIF(c.tier,''),'BLACK') tier
    FROM coupons cp JOIN customers c ON c.id = cp.customer_id
    ${where} ORDER BY cp.redeemed_at DESC NULLS LAST, c.name`, params)).rows;
  const redeemed = rows.filter((r) => r.redeemed_at);
  const redeemedTotal = redeemed.length
    ? (await pool.query(`SELECT ROUND(COALESCE(SUM(total),0),2) s, ROUND(COALESCE(SUM(coupon_discount_value),0),2) d
                         FROM sales WHERE coupon_code <> '' AND status <> 'Cancelada'
                         ${campaign ? `AND coupon_code IN (SELECT code FROM coupons WHERE campaign = $1)` : ''}`, params)).rows[0]
    : { s: 0, d: 0 };
  // Cupons compartilhados (max_uses>0): contagem de usos + quem resgatou
  const shared = (await pool.query(`
    SELECT cp.code, cp.campaign, cp.gift_label, cp.max_uses, cp.min_subtotal, cp.valid_from, cp.valid_to,
           COUNT(r.id)::int uses
    FROM coupons cp LEFT JOIN coupon_redemptions r ON r.coupon_id = cp.id
    WHERE cp.max_uses > 0 ${campaign ? 'AND cp.campaign = $1' : ''}
    GROUP BY cp.id ORDER BY cp.code`, params)).rows;
  const sharedRedemptions = shared.length ? (await pool.query(`
    SELECT cp.code, c.name, c.whatsapp, r.sale_id, r.created_at
    FROM coupon_redemptions r JOIN coupons cp ON cp.id = r.coupon_id
    LEFT JOIN customers c ON c.id = r.customer_id
    WHERE cp.max_uses > 0 ${campaign ? 'AND cp.campaign = $1' : ''}
    ORDER BY r.created_at DESC`, params)).rows : [];
  return {
    total: rows.length, sent: rows.filter((r) => r.sent_at).length, redeemed: redeemed.length,
    sales_total: Number(redeemedTotal.s) || 0, discount_total: Number(redeemedTotal.d) || 0,
    coupons: rows, shared, shared_redemptions: sharedRedemptions,
  };
}

// ─── Job diário (03h BRT; também disparável via POST /api/loyalty/daily-job) ───
async function dailyJob(pool) {
  const cfg = await getConfig(pool);
  const stats = { expired: 0, expiring_notified: 0, evaluated: 0, grace_notified: 0, birthdays: 0 };

  // 1) expira saldo vencido
  const ex = await pool.query(`
    WITH ex AS (
      UPDATE cashback_ledger SET remaining = 0
      WHERE type='earn' AND remaining>0 AND expires_at<=NOW()
      RETURNING id, customer_id, remaining AS r
    )
    INSERT INTO cashback_ledger (id, customer_id, type, amount, note)
    SELECT 'expire-'||id, customer_id, 'expire', -ROUND(r,2), 'vencimento' FROM ex
    ON CONFLICT (id) DO NOTHING`);
  stats.expired = ex.rowCount;

  // 2) avisa saldo vencendo
  const expiring = await pool.query(`
    SELECT id, customer_id, remaining, expires_at, CEIL(EXTRACT(EPOCH FROM (expires_at - NOW()))/86400)::int dias
    FROM cashback_ledger
    WHERE type='earn' AND remaining>0 AND expiry_notified_at IS NULL
      AND expires_at > NOW() AND expires_at <= NOW() + ($1::int || ' days')::interval`,
    [Number(cfg.notify_days_before_expiry) || 15]);
  for (const e of expiring.rows) {
    await pool.query(`SELECT loyalty_emit('expiring', $1, $2, $3::jsonb)`,
      [e.customer_id, 'ledger:' + e.id, JSON.stringify({ valor: round2(Number(e.remaining)), dias: e.dias })]);
    await pool.query('UPDATE cashback_ledger SET expiry_notified_at = NOW() WHERE id = $1', [e.id]);
    stats.expiring_notified++;
  }

  // 3) varredura de níveis (inscritos com movimento recente, em carência ou acima de BLACK)
  const winPlus = (Number(cfg.window_days) || 90) + (Number(cfg.grace_days) || 30) + 1;
  const ids = await pool.query(`
    SELECT DISTINCT c.id FROM customers c
    WHERE length(regexp_replace(COALESCE(c.cpf,''),'[^0-9]','','g')) = 11 AND c.tags NOT LIKE '%Interno%'
      AND (c.grace_until IS NOT NULL OR COALESCE(NULLIF(c.tier,''),'BLACK') <> 'BLACK'
           OR EXISTS (SELECT 1 FROM sales s WHERE s.customer_id = c.id AND s.created_at >= NOW() - ($1::int||' days')::interval))`,
    [winPlus]);
  for (const r of ids.rows) {
    await pool.query('SELECT loyalty_apply_tier($1)', [r.id]);
    stats.evaluated++;
  }

  // lembrete de carência N dias antes do fim
  const graces = await pool.query(`
    SELECT id, tier, grace_until FROM customers
    WHERE grace_until IS NOT NULL AND grace_notified_at IS NULL
      AND grace_until <= NOW() + ($1::int || ' days')::interval`,
    [Number(cfg.notify_grace_days_before) || 10]);
  for (const g of graces.rows) {
    const pr = (await pool.query('SELECT loyalty_progress($1) p', [g.id])).rows[0].p;
    await pool.query(`SELECT loyalty_emit('grace_warning', $1, $2, $3::jsonb)`,
      [g.id, 'remind:' + String(g.grace_until).slice(0, 10),
       JSON.stringify({ nivel: g.tier, data: String(g.grace_until).slice(0, 10), progresso: pr })]);
    await pool.query('UPDATE customers SET grace_notified_at = NOW() WHERE id = $1', [g.id]);
    stats.grace_notified++;
  }

  // 4) aniversariantes do dia (GOLD/DIAMOND: cashback em dobro só hoje)
  const t = todayBR();
  const bd = await pool.query(`
    SELECT id FROM customers
    WHERE length(regexp_replace(COALESCE(cpf,''),'[^0-9]','','g')) = 11 AND tags NOT LIKE '%Interno%'
      AND COALESCE(whatsapp,'') <> '' AND COALESCE(NULLIF(tier,''),'BLACK') <> 'BLACK'
      AND (CASE WHEN birthdate ~ '^[0-9]{4}-' THEN substr(birthdate,6,5)
                WHEN birthdate ~ '^[0-9]{2}[-/][0-9]{2}' THEN substr(birthdate,1,2)||'-'||substr(birthdate,4,2)
                ELSE '' END) = $1`, [t.slice(5, 10)]);
  for (const b of bd.rows) {
    await pool.query(`SELECT loyalty_emit('birthday', $1, $2, '{}'::jsonb)`, [b.id, t]);
    stats.birthdays++;
  }

  await pool.query(`INSERT INTO loyalty_config (key, value) VALUES ('last_daily_run', $1)
                    ON CONFLICT (key) DO UPDATE SET value = $1`, [t]);
  return stats;
}

// Agendador: checa a cada 30 min; roda 1x/dia a partir das 3h BRT (persistido em loyalty_config)
function scheduleDailyJob(pool) {
  const tick = async () => {
    try {
      const hourBR = new Date(Date.now() - 3 * 3600000).getUTCHours();
      if (hourBR < 3) return;
      const last = (await pool.query(`SELECT value FROM loyalty_config WHERE key='last_daily_run'`)).rows[0]?.value;
      if (last === todayBR()) return;
      const stats = await dailyJob(pool);
      console.log('🖤 Cliente Black daily job:', JSON.stringify(stats));
    } catch (e) { console.error('loyalty daily job:', e.message); }
  };
  setInterval(tick, 30 * 60 * 1000);
  setTimeout(tick, 60 * 1000); // primeira checagem 1 min após o boot
}

// ─── Rotas (montadas sob /api, depois do authMiddleware) ───
function router(pool, { requireRole }) {
  const r = express.Router();
  const admin = requireRole ? requireRole('admin', 'gestor') : (req, res, next) => next();

  r.post('/sales/quote', async (req, res) => {
    try { res.json(await quoteSale(pool, req.body || {})); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/loyalty/enroll', async (req, res) => {
    try {
      const { customer, created } = await enrollCustomer(pool, req.body || {});
      res.json({ created, ...(await customerSummary(pool, customer)) });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });

  r.get('/loyalty/lookup', async (req, res) => {
    try {
      const q = String(req.query.q || '');
      const d = onlyDigits(q);
      const c = d.length === 11 && isValidCPF(d) ? await findCustomer(pool, { cpf: d })
        : d.length >= 8 ? await findCustomer(pool, { phone: d }) : null;
      if (!c) return res.status(404).json({ error: 'not_found' });
      res.json(await customerSummary(pool, c));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.get('/loyalty/customers/:id', async (req, res) => {
    try {
      const c = await findCustomer(pool, { id: req.params.id });
      if (!c) return res.status(404).json({ error: 'not_found' });
      const summary = await customerSummary(pool, c);
      const ledger = (await pool.query('SELECT * FROM cashback_ledger WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 100', [c.id])).rows;
      const history = (await pool.query('SELECT * FROM tier_history WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 50', [c.id])).rows;
      res.json({ ...summary, ledger, history });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.get('/loyalty/config', admin, async (req, res) => {
    try { res.json(await getConfig(pool)); } catch (e) { res.status(500).json({ error: e.message }); }
  });
  r.put('/loyalty/config', admin, async (req, res) => {
    try { res.json(await setConfig(pool, req.body || {}, req.user?.name)); } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/loyalty/recalc', admin, async (req, res) => {
    try {
      const ids = await pool.query(`SELECT id FROM customers WHERE length(regexp_replace(COALESCE(cpf,''),'[^0-9]','','g'))=11 AND tags NOT LIKE '%Interno%'`);
      let up = 0;
      for (const r2 of ids.rows) {
        const before = (await pool.query('SELECT tier FROM customers WHERE id=$1', [r2.id])).rows[0].tier;
        await pool.query('SELECT loyalty_apply_tier($1)', [r2.id]);
        const after = (await pool.query('SELECT tier FROM customers WHERE id=$1', [r2.id])).rows[0].tier;
        if (after !== before) up++;
      }
      res.json({ evaluated: ids.rows.length, changed: up });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Cupons de campanha
  r.post('/loyalty/coupons/generate', admin, async (req, res) => {
    try { res.json(await generateCoupons(pool, req.body || {})); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });
  r.get('/loyalty/coupons', admin, async (req, res) => {
    try { res.json(await couponReport(pool, req.query.campaign || null)); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  // Checagem avulsa (checkout/chat): não exige admin, não resgata — só valida
  r.post('/loyalty/coupons/check', async (req, res) => {
    try {
      const p = req.body || {};
      const c = p.customer_id ? await findCustomer(pool, { id: p.customer_id })
        : p.phone ? await findCustomer(pool, { phone: p.phone })
        : p.cpf ? await findCustomer(pool, { cpf: p.cpf }) : null;
      if (!c) return res.json({ valid: false, error: 'Identifique o cliente (CPF ou telefone) para validar o cupom — o código é travado no CPF do titular.' });
      const chk = await checkCoupon(pool, { code: p.code || '', customer: c, subtotal: p.subtotal });
      if (chk.error) return res.json({ valid: false, error: chk.error });
      const subtotal = round2(Number(p.subtotal) || 0);
      const pct = Number(chk.coupon.pct) || 0;
      const gift = String(chk.coupon.gift_label || '').trim();
      res.json({ valid: true, code: chk.coupon.code, pct, value: couponAmount(chk.coupon, subtotal),
                 gift: gift || undefined,
                 customer: { id: Number(chk.coupon.max_uses) > 0 ? c.id : chk.coupon.customer_id } });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/loyalty/daily-job', admin, async (req, res) => {
    try { res.json(await dailyJob(pool)); } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.get('/loyalty/dashboard', admin, async (req, res) => {
    try {
      const enrolledCond = `length(regexp_replace(COALESCE(cpf,''),'[^0-9]','','g'))=11 AND tags NOT LIKE '%Interno%'`;
      const byTier = (await pool.query(`SELECT COALESCE(NULLIF(tier,''),'BLACK') tier, COUNT(*)::int n FROM customers WHERE ${enrolledCond} GROUP BY 1`)).rows;
      const inGrace = (await pool.query(`SELECT COUNT(*)::int n FROM customers WHERE grace_until IS NOT NULL AND ${enrolledCond}`)).rows[0].n;
      const bal = (await pool.query(`SELECT ROUND(COALESCE(SUM(remaining),0),2) s FROM cashback_ledger WHERE type='earn' AND remaining>0 AND expires_at>NOW()`)).rows[0].s;
      const exp15 = (await pool.query(`SELECT ROUND(COALESCE(SUM(remaining),0),2) s FROM cashback_ledger WHERE type='earn' AND remaining>0 AND expires_at>NOW() AND expires_at<=NOW()+interval '15 days'`)).rows[0].s;
      const earned30 = (await pool.query(`SELECT ROUND(COALESCE(SUM(amount),0),2) s FROM cashback_ledger WHERE type='earn' AND created_at>=NOW()-interval '30 days'`)).rows[0].s;
      const redeemed30 = (await pool.query(`SELECT ROUND(COALESCE(-SUM(amount),0),2) s FROM cashback_ledger WHERE type='redeem' AND created_at>=NOW()-interval '30 days'`)).rows[0].s;
      const top = (await pool.query(`
        SELECT c.id, c.name, COALESCE(NULLIF(c.tier,''),'BLACK') tier, c.grace_until,
               ROUND(COALESCE(SUM(l.remaining) FILTER (WHERE l.type='earn' AND l.remaining>0 AND l.expires_at>NOW()),0),2) balance,
               ROUND(c.total_spent) gasto, c.visits
        FROM customers c LEFT JOIN cashback_ledger l ON l.customer_id = c.id
        WHERE ${enrolledCond.replace(/cpf/g, 'c.cpf').replace(/tags/g, 'c.tags')}
        GROUP BY c.id ORDER BY balance DESC, c.total_spent DESC LIMIT 50`)).rows;
      res.json({ by_tier: byTier, in_grace: inGrace, balance_total: bal, expiring_15d: exp15, earned_30d: earned30, redeemed_30d: redeemed30, top });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  return r;
}

// Pré-cadastro público (link na bio) — montar ANTES do authMiddleware, com rate limit simples
function publicSignupHandler(pool) {
  const hits = new Map(); // ip -> [timestamps]
  return async (req, res) => {
    const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.ip || '?';
    const now = Date.now();
    const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
    if (arr.length >= 10) return res.status(429).json({ error: 'Muitas tentativas — aguarde um minuto.' });
    arr.push(now); hits.set(ip, arr);
    try {
      const { customer } = await enrollCustomer(pool, { ...req.body, lgpd_consent: true });
      res.json({ ok: true, tier: customer.tier || 'BLACK' });
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  };
}

// Cupons para o checkout (banco próprio, sem auth do ERP) — montar ANTES do authMiddleware.
// Checar não vaza nada além da validade; resgatar exige saber um código válido não usado.
function publicCouponHandlers(pool) {
  const hits = new Map();
  const limited = (req, res) => {
    const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.ip || '?';
    const now = Date.now();
    const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
    if (arr.length >= 20) { res.status(429).json({ error: 'Muitas tentativas — aguarde um minuto.' }); return true; }
    arr.push(now); hits.set(ip, arr);
    return false;
  };
  return {
    check: async (req, res) => {
      if (limited(req, res)) return;
      try {
        const p = req.body || {};
        // identificação pelo CPF (pedido do dono 17/11: sem exigir o WhatsApp cadastrado); phone fica só de fallback
        const cpfDig = onlyDigits(p.cpf || '');
        let c = null;
        if (cpfDig.length === 11) c = await findCustomer(pool, { cpf: cpfDig });
        if (!c && p.phone) c = await findCustomer(pool, { phone: p.phone });
        if (!c) return res.json({ valid: false, error: cpfDig.length === 11
          ? 'CPF não encontrado no Cliente Black — confira o número ou faça seu cadastro na loja.'
          : 'Preencha seu CPF acima para validar o cupom.' });
        const chk = await checkCoupon(pool, { code: p.code || '', customer: c, subtotal: p.subtotal });
        if (chk.error) return res.json({ valid: false, error: chk.error });
        const gift = String(chk.coupon.gift_label || '').trim();
        // só à vista: no site, cupom de DESCONTO vale apenas no PIX; brinde vale em qualquer pagamento
        if (!gift && p.payment_method && !CASH_METHODS.has(String(p.payment_method).toUpperCase()))
          return res.json({ valid: false, error: 'Cupom só vale à vista — escolha PIX para usar o desconto.' });
        const subtotal = round2(Number(p.subtotal) || 0);
        const pct = Number(chk.coupon.pct) || 0;
        res.json({ valid: true, code: chk.coupon.code, pct, value: gift ? 0 : couponAmount(chk.coupon, subtotal), gift: gift || undefined });
      } catch (e) { res.status(500).json({ error: e.message }); }
    },
    redeem: async (req, res) => {
      if (limited(req, res)) return;
      try {
        const { code, ref, phone, cpf } = req.body || {};
        const cod = String(code || '').trim();
        const cp = (await pool.query('SELECT * FROM coupons WHERE upper(code) = upper($1)', [cod])).rows[0];
        if (!cp) return res.json({ redeemed: false });
        // compartilhado (max_uses>0): resgate por cliente em coupon_redemptions — identifica por CPF (fallback phone)
        if (Number(cp.max_uses) > 0) {
          const cpfDig = onlyDigits(cpf || '');
          let c = cpfDig.length === 11 ? await findCustomer(pool, { cpf: cpfDig }) : null;
          if (!c && phone) c = await findCustomer(pool, { phone });
          if (!c) return res.json({ redeemed: false, error: 'Cliente não identificado — envie o cpf (ou phone).' });
          const r = await pool.query(
            `INSERT INTO coupon_redemptions (id, coupon_id, customer_id, sale_id)
             SELECT $1, $2, $3, $4
             WHERE (SELECT COUNT(*) FROM coupon_redemptions WHERE coupon_id = $2) < $5
             ON CONFLICT DO NOTHING`,
            ['cr-' + String(ref || 'checkout'), cp.id, c.id, String(ref || 'checkout'), Number(cp.max_uses)]);
          return res.json({ redeemed: r.rowCount > 0 });
        }
        const r = await pool.query(
          `UPDATE coupons SET redeemed_at = NOW(), redeemed_sale_id = $2
           WHERE upper(code) = upper($1) AND redeemed_at IS NULL
             AND valid_from <= $3 AND valid_to >= $3
           RETURNING code`,
          [cod, String(ref || 'checkout'), todayBR()]);
        res.json({ redeemed: r.rowCount > 0 });
      } catch (e) { res.status(500).json({ error: e.message }); }
    },
  };
}

module.exports = {
  TIERS, TIER_LABEL, CASH_METHODS, fmtBRL, isValidCPF, normPhone, onlyDigits,
  getConfig, setConfig, isPromoActive, quoteSale, enrollCustomer, customerSummary,
  findCustomer, dailyJob, scheduleDailyJob, router, publicSignupHandler,
  checkCoupon, generateCoupons, couponReport, publicCouponHandlers,
};
