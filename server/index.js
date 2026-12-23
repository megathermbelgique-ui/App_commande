'use strict';
process.removeAllListeners('warning'); // masque l'avertissement « SQLite experimental » de Node
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { open, normalize, UNITS, UNIT_LABELS, STATUSES, STATUS_LABELS, PERMISSIONS } = require('./db');
const createAuth = require('./auth');
const { hashPassword, publicUser } = createAuth;
const createPricing = require('./pricing');
const { orderPdf, statementPdf, reminderPdf } = require('./pdf');
const { parseCsv } = require('./csv');
const { readRows, sendWorkbook, headerKey } = require('./excel');
const { deliveryProvince } = require('./provinces');
const mail = require('./mail');
const { TEMPLATE_COLUMNS, expandRows, yes } = require('./import-format');
const fs = require('node:fs');
const { structuredRef, validIban } = require('./payment');

const ROOT = path.join(__dirname, '..');

const CLIENT_FIELDS = [
  'number', 'name', 'vat', 'hq_address', 'hq_zip', 'hq_city', 'del_address', 'del_zip', 'del_city',
  'hours', 'phone', 'email', 'manager_name', 'manager_phone', 'accounting_name', 'accounting_phone',
  'accounting_email', 'iban', 'notes',
];

const str = (v, max = 2000) => String(v ?? '').trim().slice(0, max);
const pct = (v) => {
  const n = Number(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n * 100) / 100)) : 0;
};
const cents = (v) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : 0;
};
// Photo d'article : adresse https, ou image du catalogue fourni avec l'application.
const isImage = (v) => /^https:\/\//.test(v) || /^\/(catalog|uploads)\/[\w.-]+$/.test(v);
const likeTokens = (query) => normalize(query).split(/\s+/).filter(Boolean).slice(0, 8);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function createApp(store) {
  const { q, tx } = store;
  const auth = createAuth(store);
  const pricing = createPricing(store);
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; frame-ancestors 'none'"
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(self)');
    if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.use(express.json({ limit: '25mb' }));

  // --- Fichiers statiques : app mobile sur /, interface PC sur /admin ---
  const noCache = { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') };
  app.get('/vendor/zxing.min.js', (req, res) =>
    res.sendFile(path.join(ROOT, 'node_modules/@zxing/library/umd/index.min.js'), { maxAge: '30d' })
  );
  const uploadDir = store.uploadDir || null;
  if (uploadDir) app.use('/uploads', express.static(uploadDir, { maxAge: '30d' }));
  app.use('/catalog', express.static(path.join(ROOT, 'catalog/img'), { maxAge: '7d' }));
  app.use('/shared', express.static(path.join(ROOT, 'public/shared'), noCache));
  app.use('/admin', express.static(path.join(ROOT, 'public/admin'), noCache));
  app.use('/', express.static(path.join(ROOT, 'public/app'), noCache));

  // --- API ---
  const api = express.Router();
  app.use('/api', api);
  api.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    // Anti-CSRF : toute écriture doit porter un en-tête qu'un autre site ne peut pas envoyer.
    if (req.method !== 'GET' && req.get('X-Requested-With') !== 'app') {
      return res.status(403).json({ error: 'Requête refusée.' });
    }
    next();
  });

  api.post('/login', auth.login);
  api.post('/logout', auth.logout);
  api.get('/me', (req, res) => {
    const u = auth.currentUser(req);
    res.json({ user: u ? publicUser(u) : null });
  });

  const user = auth.requireUser;
  const admin = auth.requireAdmin;
  const role = (...roles) => (req, res, next) => user(req, res, () => {
    if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'Accès non autorisé pour ce compte.' });
    next();
  });
  // Personnel du bureau : l'administrateur a tous les accès, un compte « bureau » ceux qu'on lui a accordés.
  const isStaff = (u) => u.role === 'admin' || u.role === 'bureau';
  const can = (u, perm) => u.role === 'admin' || (u.role === 'bureau' && publicUser(u).permissions.includes(perm));
  const need = (perm) => (req, res, next) => (can(req.user, perm) ? next() : res.status(403).json({ error: "Votre compte n'a pas accès à cette partie." }));
  const seller = role('admin', 'bureau', 'delegue');   // prise de commande : pas les livreurs
  const driver = role('admin', 'livreur');   // livraisons
  const today = () => new Date().toISOString().slice(0, 10);

  // ---------- Clients ----------
  const canSee = (u, c) => isStaff(u) || c.delegate_id == null || c.delegate_id === u.id;
  const publicClient = (c, u) => {
    const out = { id: c.id, active: !!c.active, discountPct: c.discount_pct, delegateId: c.delegate_id,
      francoCents: c.franco_cents, createdAt: c.created_at, creditLimitCents: c.credit_limit_cents, onHold: !!c.on_hold };
    for (const f of CLIENT_FIELDS) out[f] = c[f];
    return out;
  };
  function loadClient(req, id) {
    const c = q('SELECT * FROM clients WHERE id = ?').get(Number(id));
    if (!c || !canSee(req.user, c) || (!c.active && !isStaff(req.user))) {
      throw new HttpError(404, 'Client introuvable.');
    }
    return c;
  }

  api.get('/clients', seller, (req, res) => {
    const where = [];
    const args = [];
    if (!isStaff(req.user)) {
      where.push('active = 1 AND (delegate_id IS NULL OR delegate_id = ?)');
      args.push(req.user.id);
    }
    for (const t of likeTokens(req.query.q)) {
      where.push('search LIKE ?');
      args.push(`%${t}%`);
    }
    const rows = q(
      `SELECT * FROM clients ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY name COLLATE NOCASE LIMIT 500`
    ).all(...args);
    res.json({ clients: rows.map((c) => publicClient(c, req.user)) });
  });

  api.get('/clients/:id', seller, (req, res) => {
    const c = loadClient(req, req.params.id);
    const out = { client: publicClient(c, req.user), credit: pricing.credit(c) };
    if (isStaff(req.user)) {
      out.discounts = q(
        `SELECT d.kind, d.target_id AS targetId, d.pct,
           CASE d.kind WHEN 'product' THEN (SELECT ref || ' — ' || name FROM products WHERE id = d.target_id)
                       ELSE (SELECT name FROM categories WHERE id = d.target_id) END AS label
         FROM client_discounts d WHERE d.client_id = ? ORDER BY d.kind, label`
      ).all(c.id);
    }
    res.json(out);
  });

  function saveClient(req, existing) {
    const b = req.body || {};
    const isAdmin = can(req.user, 'clients');
    const data = {};
    for (const f of CLIENT_FIELDS) data[f] = b[f] !== undefined ? str(b[f]) : existing ? existing[f] : '';
    if (!data.name) throw new HttpError(400, 'Le nom du client est obligatoire.');
    // Remises, franco et attribution : uniquement depuis l'interface PC (administrateur).
    data.discount_pct = isAdmin && b.discountPct !== undefined ? pct(b.discountPct) : existing?.discount_pct ?? 0;
    data.franco_cents = isAdmin && b.francoCents !== undefined
      ? (b.francoCents === null || b.francoCents === '' ? null : cents(b.francoCents))
      : existing?.franco_cents ?? null;
    data.delegate_id = isAdmin && b.delegateId !== undefined
      ? (b.delegateId ? Number(b.delegateId) : null)
      : existing ? existing.delegate_id : (isAdmin ? null : req.user.id);
    data.active = isAdmin && b.active !== undefined ? (b.active ? 1 : 0) : existing?.active ?? 1;
    // Limite de crédit et mise en attente : décision du bureau uniquement.
    data.credit_limit_cents = isAdmin && b.creditLimitCents !== undefined
      ? (b.creditLimitCents === null || b.creditLimitCents === '' ? null : cents(b.creditLimitCents))
      : existing?.credit_limit_cents ?? null;
    data.on_hold = isAdmin && b.onHold !== undefined ? (b.onHold ? 1 : 0) : existing?.on_hold ?? 0;
    const cols = Object.keys(data);
    return tx(() => {
      let id;
      if (existing) {
        id = existing.id;
        q(`UPDATE clients SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE id = ?`).run(
          ...cols.map((c) => data[c]), id
        );
      } else {
        id = q(`INSERT INTO clients(${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(
          ...cols.map((c) => data[c])
        ).lastInsertRowid;
        if (!data.number) q('UPDATE clients SET number = ? WHERE id = ?').run('C' + String(id).padStart(5, '0'), id);
      }
      if (isAdmin && Array.isArray(b.discounts)) {
        q('DELETE FROM client_discounts WHERE client_id = ?').run(id);
        for (const d of b.discounts) {
          const kind = d.kind === 'category' ? 'category' : 'product';
          let target = Number(d.targetId) || null;
          if (!target && kind === 'product' && d.ref) {
            target = q('SELECT id FROM products WHERE ref = ?').get(str(d.ref))?.id;
            if (!target) throw new HttpError(400, `Référence article inconnue : ${str(d.ref)}`);
          }
          if (!target) continue;
          q('INSERT OR REPLACE INTO client_discounts(client_id, kind, target_id, pct) VALUES (?, ?, ?, ?)').run(
            id, kind, target, pct(d.pct)
          );
        }
      }
      store.refreshClientSearch(id);
      return q('SELECT * FROM clients WHERE id = ?').get(id);
    });
  }

  api.post('/clients', seller, (req, res) => {
    res.status(201).json({ client: publicClient(saveClient(req, null), req.user) });
  });
  api.put('/clients/:id', seller, (req, res) => {
    res.json({ client: publicClient(saveClient(req, loadClient(req, req.params.id)), req.user) });
  });

  const optionalClient = (req) => (req.query.client ? loadClient(req, req.query.client) : null);

  // ---------- Catalogue ----------
  api.get('/categories', user, (req, res) => {
    res.json({
      // L'interface PC demande toutes les catégories (?all=1) ; l'application ne reçoit que celles qui sont activées.
      categories: q(
        `SELECT c.id, c.name, c.sort, c.active,
           (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.active = 1) AS count
         FROM categories c ${isStaff(req.user) && req.query.all ? '' : 'WHERE c.active = 1'} ORDER BY c.sort, c.name COLLATE NOCASE`
      ).all().map((c) => ({ ...c, active: !!c.active })),
    });
  });

  function listProducts(req, includeInactive) {
    const where = includeInactive ? [] : ['p.active = 1', '(c.id IS NULL OR c.active = 1)'];
    const args = [];
    if (req.query.new) where.push('p.is_new = 1');
    if (req.query.category) {
      where.push('p.category_id = ?');
      args.push(Number(req.query.category));
    }
    for (const t of likeTokens(req.query.q)) {
      where.push('p.search LIKE ?');
      args.push(`%${t}%`);
    }
    return q(
      `SELECT p.id, p.ref, p.code, p.name, p.image_url AS imageUrl, p.active, p.category_id AS categoryId,
         c.name AS category,
         (SELECT price_cents FROM product_units u WHERE u.product_id = p.id
            ORDER BY CASE unit WHEN 'piece' THEN 0 ELSE 1 END, qty LIMIT 1) AS priceCents,
         (SELECT unit FROM product_units u WHERE u.product_id = p.id
            ORDER BY CASE unit WHEN 'piece' THEN 0 ELSE 1 END, qty LIMIT 1) AS unit,
         (SELECT COUNT(*) FROM product_units u WHERE u.product_id = p.id) AS unitCount,
         (p.stock_out = 1 AND (p.stock_back_on = '' OR p.stock_back_on >= date('now'))) AS outOfStock, p.stock_back_on AS stockBackOn, p.is_new AS isNew
       FROM products p LEFT JOIN categories c ON c.id = p.category_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY p.name COLLATE NOCASE LIMIT 300`
    ).all(...args);
  }

  api.get('/products', user, (req, res) => res.json({ products: listProducts(req, false) }));

  api.get('/products/:id', user, (req, res) => {
    const p = pricing.productDetail(Number(req.params.id), optionalClient(req));
    if (!p) throw new HttpError(404, 'Article introuvable.');
    res.json({ product: p });
  });

  // Scan : code-barres d'un conditionnement, ou à défaut référence exacte, puis code article.
  api.get('/scan/:code', user, (req, res) => {
    const code = str(req.params.code, 80);
    let unit = null;
    let row = q(
      `SELECT u.product_id AS id, u.unit FROM product_units u JOIN products p ON p.id = u.product_id
       WHERE u.ean = ? AND u.ean != '' AND p.active = 1`
    ).get(code);
    if (row) unit = row.unit;
    else row = q('SELECT id FROM products WHERE ref = ? AND active = 1').get(code)
      || q("SELECT id FROM products WHERE code = ? AND code != '' AND active = 1").get(code);
    if (!row) throw new HttpError(404, `Aucun article pour le code ${code}.`);
    res.json({ product: pricing.productDetail(row.id, optionalClient(req)), unit });
  });

  // Recommandations pour un client : ce qu'il commande d'habitude et qui n'est pas dans le panier,
  // complété au besoin par les articles les plus commandés par les autres clients.
  api.get('/clients/:id/recommendations', seller, (req, res) => {
    const client = loadClient(req, req.params.id);
    const exclude = new Set(String(req.query.exclude || '').split(',').map(Number).filter(Boolean));
    const usable = (id) => {
      if (exclude.has(id)) return null;
      const p = q(`SELECT p.id, p.ref, p.code, p.name, p.image_url AS imageUrl, p.stock_out, p.stock_back_on FROM products p
        LEFT JOIN categories c ON c.id = p.category_id WHERE p.id = ? AND p.active = 1 AND (c.id IS NULL OR c.active = 1)`).get(id);
      if (!p || pricing.outOfStock(p)) return null;
      const u = q(`SELECT unit, price_cents FROM product_units WHERE product_id = ? ORDER BY CASE unit WHEN 'piece' THEN 0 ELSE 1 END, qty LIMIT 1`).get(id);
      if (!u) return null;
      exclude.add(id);
      return { id: p.id, ref: p.ref, code: p.code, name: p.name, imageUrl: p.imageUrl, priceCents: u.price_cents, unit: u.unit,
        unitCount: q('SELECT COUNT(*) AS n FROM product_units WHERE product_id = ?').get(id).n };
    };
    const out = [];
    const day = (iso) => iso.slice(0, 10).split('-').reverse().join('/');
    for (const r of q(`SELECT l.product_id AS id, COUNT(DISTINCT l.order_id) AS n, MAX(o.created_at) AS last FROM order_lines l
        JOIN orders o ON o.id = l.order_id WHERE o.client_id = ? AND o.status != 'annulee' AND l.removed = 0 AND l.product_id IS NOT NULL
        GROUP BY l.product_id ORDER BY n DESC, last DESC LIMIT 40`).all(client.id)) {
      if (out.length >= 6) break;
      const p = usable(r.id);
      if (p) out.push({ ...p, reason: `Déjà commandé ${r.n} fois · dernière fois le ${day(r.last)}` });
    }
    if (out.length < 6) {
      for (const r of q(`SELECT l.product_id AS id, COUNT(DISTINCT o.client_id) AS n FROM order_lines l JOIN orders o ON o.id = l.order_id
          WHERE o.status != 'annulee' AND l.removed = 0 AND l.product_id IS NOT NULL AND o.client_id != ?
          GROUP BY l.product_id ORDER BY n DESC, COUNT(*) DESC LIMIT 40`).all(client.id)) {
        if (out.length >= 6) break;
        const p = usable(r.id);
        if (p) out.push({ ...p, reason: r.n > 1 ? `Commandé par ${r.n} autres clients` : 'Commandé par un autre client' });
      }
    }
    res.json({ recommendations: out });
  });

  // Actualités de l'application : « Prochainement » et « Informations » (les nouveautés sont des articles marqués « nouveau »).
  const publicPost = (p) => ({ id: p.id, kind: p.kind, title: p.title, body: p.body, imageUrl: p.image_url, date: p.date, active: !!p.active });
  api.get('/posts', user, (req, res) => {
    const kind = req.query.kind === 'information' ? 'information' : 'prochainement';
    res.json({ posts: q(`SELECT * FROM posts WHERE kind = ? AND active = 1 ORDER BY CASE WHEN date = '' THEN created_at ELSE date END ${kind === 'information' ? 'DESC' : 'ASC'}, id DESC`).all(kind).map(publicPost) });
  });

  api.get('/promos', user, (req, res) => {
    const d = new Date().toISOString().slice(0, 10);
    const rows = q(
      `SELECT pr.*, p.ref, p.name FROM promos pr JOIN products p ON p.id = pr.product_id
       WHERE pr.active = 1 AND p.active = 1 AND (pr.starts_on = '' OR pr.starts_on <= ?)
         AND (pr.ends_on = '' OR pr.ends_on >= ?) ORDER BY pr.id DESC`
    ).all(d, d);
    res.json({ promos: rows.map((r) => ({ ...pricing.publicPromo(r), ref: r.ref, productName: r.name })) });
  });

  // ---------- Implantations : assortiment type pour un linéaire de N mètres ----------
  const meters = (v) => {
    const n = Math.round(Number(String(v ?? '').replace(',', '.')) * 100) / 100;
    return Number.isFinite(n) && n > 0 && n <= 1000 ? n : null;
  };
  const implantationItems = (id) =>
    q(`SELECT i.product_id AS productId, i.unit, i.qty, p.ref, p.name, p.active
       FROM implantation_items i JOIN products p ON p.id = i.product_id WHERE i.implantation_id = ? ORDER BY i.id`).all(id);

  api.get('/implantations', user, (req, res) => {
    res.json({
      implantations: q(
        `SELECT m.id, m.name, m.meters, m.extra_pct AS extraPct, (SELECT COUNT(*) FROM implantation_items i WHERE i.implantation_id = m.id) AS count
         FROM implantations m WHERE m.active = 1 ORDER BY m.meters, m.name COLLATE NOCASE`
      ).all(),
    });
  });

  // Détail chiffré pour un client : ce qui peut partir au panier, et ce qui ne le peut pas (article sans prix).
  api.get('/implantations/:id', user, (req, res) => {
    const m = q('SELECT id, name, meters, extra_pct AS extraPct FROM implantations WHERE id = ? AND active = 1').get(Number(req.params.id));
    if (!m) throw new HttpError(404, 'Implantation introuvable.');
    const items = implantationItems(m.id);
    const full = pricing.quote(optionalClient(req), items.map((i) => ({ ...i, implantationId: m.id })));
    const out = new Set(full.lines.filter((l) => l.outOfStock).map((l) => `${l.productId}:${l.unit}`));
    const quote = noCost({ ...full, lines: full.lines.filter((l) => !l.outOfStock) });
    quote.totalCents = quote.lines.reduce((t, l) => t + l.totalCents, 0);
    const priced = new Set(quote.lines.map((l) => `${l.productId}:${l.unit}`));
    res.json({
      implantation: m,
      lines: quote.lines,
      totalCents: quote.totalCents,
      unavailable: items.filter((i) => !priced.has(`${i.productId}:${i.unit}`))
        .map((i) => ({ ref: i.ref, name: i.name, qty: i.qty, unitLabel: UNIT_LABELS[i.unit] || i.unit,
          reason: out.has(`${i.productId}:${i.unit}`) ? 'rupture de stock' : 'sans prix' })),
    });
  });

  // ---------- Panier / commandes ----------
  // Le prix d'achat sert aux marges : il ne part jamais vers l'application.
  const noCost = (quote) => ({ ...quote, lines: quote.lines.map(({ costCents, ...l }) => l) });
  api.post('/quote', seller, (req, res) => {
    const client = loadClient(req, req.body?.clientId);
    res.json(noCost(pricing.quote(client, req.body?.lines)));
  });

  const publicOrder = (o) => ({
    id: o.id, number: o.number, status: o.status, statusLabel: STATUS_LABELS[o.status] || o.status,
    note: o.note, totalCents: o.total_cents, vatPct: o.vat_pct, createdAt: o.created_at,
    clientId: o.client_id, userName: o.user_name, client: JSON.parse(o.client_snapshot),
    province: deliveryProvince(JSON.parse(o.client_snapshot)),
    totalTtcCents: Math.round(o.total_cents * (1 + o.vat_pct / 100)),
    invoiceNumber: o.invoice_number, structuredRef: structuredRef(o.invoice_number)?.display || '', invoicedOn: o.invoiced_on, dueOn: o.due_on, paidOn: o.paid_on,
    late: !!o.invoice_number && !o.paid_on && !!o.due_on && o.due_on < today(),
    reminders: o.reminders, lastReminderOn: o.last_reminder_on, deliveredAt: o.delivered_at, changedAt: o.changed_at,
    removedCount: q('SELECT COUNT(*) AS n FROM order_lines WHERE order_id = ? AND removed = 1').get(o.id).n,
    creditedCents: q('SELECT COALESCE(SUM(amount_cents), 0) AS c FROM credit_notes WHERE order_id = ?').get(o.id).c,
  });
  const publicLine = (l) => ({
    id: l.id, removed: !!l.removed, removedReason: l.removed_reason,
    productId: l.product_id, ref: l.ref, name: l.name, unit: l.unit, unitLabel: l.unitLabel, unitQty: l.unit_qty, qty: l.qty,
    baseCents: l.base_cents, discountPct: l.discount_pct, promo: !!l.promo, extraPct: l.extra_pct, netCents: l.net_cents,
    totalCents: l.total_cents, implantationId: l.implantation_id, implantationName: l.implantation_name,
  });
  function loadOrder(req, id) {
    const o = q('SELECT * FROM orders WHERE id = ?').get(Number(id));
    const mine = isStaff(req.user) || o?.user_id === req.user.id
      || (req.user.role === 'livreur' && ['preparation', 'expediee', 'livree'].includes(o?.status));
    if (!o || !mine) {
      throw new HttpError(404, 'Commande introuvable.');
    }
    return o;
  }
  const orderLines = (id) =>
    q('SELECT * FROM order_lines WHERE order_id = ? ORDER BY id').all(id)
      .map((l) => ({ ...l, unitLabel: UNIT_LABELS[l.unit] || l.unit }));

  api.post('/orders', seller, (req, res) => {
    const client = loadClient(req, req.body?.clientId);
    if (!client.active) throw new HttpError(400, 'Ce client est désactivé.');
    const order = tx(() => {
      const quote = pricing.quote(client, req.body?.lines);
      if (!quote.lines.length) throw new HttpError(400, 'Le panier est vide.');
      if (quote.credit?.blocked) throw new HttpError(400, quote.credit.reason);
      if (quote.outOfStock.length) throw new HttpError(400, `Article(s) en rupture de stock : ${quote.outOfStock.join(', ')}. Retirez-les du panier.`);
      if (!quote.canOrder) {
        throw new HttpError(400, `Franco non atteint : il manque ${(quote.missingCents / 100).toFixed(2)} € HT.`);
      }
      const snapshot = {};
      for (const f of CLIENT_FIELDS) snapshot[f] = client[f];
      const id = q(
        `INSERT INTO orders(client_id, user_id, note, total_cents, vat_pct, client_snapshot, user_name)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(client.id, req.user.id, str(req.body?.note), quote.totalCents,
        Number(store.settings().vat_pct) || 0, JSON.stringify(snapshot),
        req.user.name || req.user.username).lastInsertRowid;
      const number = `CMD-${new Date().getFullYear()}-${String(id).padStart(5, '0')}`;
      q('UPDATE orders SET number = ? WHERE id = ?').run(number, id);
      for (const l of quote.lines) {
        q(
          `INSERT INTO order_lines(order_id, product_id, ref, name, unit, unit_qty, qty, base_cents,
             discount_pct, promo, net_cents, total_cents, implantation_id, implantation_name, extra_pct, cost_cents)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(id, l.productId, l.ref, l.name, l.unit, l.unitQty, l.qty, l.baseCents, l.discountPct,
          l.promo ? 1 : 0, l.netCents, l.totalCents, l.implantationId, l.implantationName, l.extraPct, l.costCents ?? null);
      }
      return q('SELECT * FROM orders WHERE id = ?').get(id);
    });
    res.status(201).json({ order: publicOrder(order) });
  });

  function findOrders(req) {
    const where = [];
    const args = [];
    if (!isStaff(req.user)) {
      where.push('user_id = ?');
      args.push(req.user.id);
    }
    if (STATUSES.includes(req.query.status)) {
      where.push('status = ?');
      args.push(req.query.status);
    }
    if (req.query.client) {
      where.push('client_id = ?');
      args.push(Number(req.query.client));
    }
    if (req.query.id) {
      where.push('id = ?');
      args.push(Number(req.query.id));
    }
    for (const t of likeTokens(req.query.q)) {
      where.push('(lower(number) LIKE ? OR lower(client_snapshot) LIKE ? OR lower(user_name) LIKE ? OR lower(invoice_number) LIKE ?)');
      args.push(`%${t}%`, `%${t}%`, `%${t}%`, `%${t}%`);
    }
    return q(
      `SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 5000`
    ).all(...args);
  }
  api.get('/orders', user, (req, res) => res.json({ orders: findOrders(req).slice(0, 500).map(publicOrder) }));

  api.get('/orders/:id', user, (req, res) => {
    const o = loadOrder(req, req.params.id);
    res.json({
      order: publicOrder(o),
      lines: orderLines(o.id).map(publicLine),
      hasProof: !!q('SELECT 1 AS x FROM delivery_proofs WHERE order_id = ?').get(o.id),
      creditNotes: q('SELECT number, amount_cents AS amountCents, reason, created_on AS createdOn FROM credit_notes WHERE order_id = ? ORDER BY id').all(o.id),
    });
  });

  // ---------- Livraisons : tournée du livreur et preuve de réception ----------
  api.get('/deliveries', driver, (req, res) => {
    const rows = q("SELECT * FROM orders WHERE status IN ('preparation', 'expediee') ORDER BY id").all();
    res.json({ deliveries: rows.map((o) => ({ ...publicOrder(o),
      lineCount: q('SELECT COUNT(*) AS n FROM order_lines WHERE order_id = ?').get(o.id).n })) });
  });
  const image = (v, kind, max) => {
    const s = String(v || '');
    if (!s) return '';
    if (!new RegExp(`^data:image/${kind};base64,[A-Za-z0-9+/=]+$`).test(s) || s.length > max) {
      throw new HttpError(400, 'Image invalide ou trop lourde.');
    }
    return s;
  };
  api.post('/deliveries/:id/proof', driver, (req, res) => {
    const o = loadOrder(req, req.params.id);
    if (!['preparation', 'expediee'].includes(o.status)) throw new HttpError(400, "Cette commande n'est pas en cours de livraison.");
    const receivedBy = str(req.body?.receivedBy, 120);
    const signature = image(req.body?.signature, 'png', 400000);
    const photo = image(req.body?.photo, 'jpeg', 4000000);
    if (!receivedBy) throw new HttpError(400, 'Indiquez le nom de la personne qui reçoit la marchandise.');
    if (!signature) throw new HttpError(400, 'La signature est obligatoire.');
    tx(() => {
      q(`INSERT OR REPLACE INTO delivery_proofs(order_id, received_by, signature, photo, user_name) VALUES (?, ?, ?, ?, ?)`)
        .run(o.id, receivedBy, signature, photo, req.user.name || req.user.username);
      q("UPDATE orders SET status = 'livree', delivered_at = datetime('now') WHERE id = ?").run(o.id);
    });
    res.status(201).json({ ok: true });
  });
  api.get('/orders/:id/proof', user, (req, res) => {
    const o = loadOrder(req, req.params.id);
    const p = q('SELECT * FROM delivery_proofs WHERE order_id = ?').get(o.id);
    if (!p) throw new HttpError(404, 'Pas de preuve de livraison pour cette commande.');
    res.json({ proof: { receivedBy: p.received_by, signature: p.signature, photo: p.photo, userName: p.user_name, createdAt: p.created_at } });
  });

  api.get('/orders/:id/pdf', user, (req, res) => {
    const o = loadOrder(req, req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.dl ? 'attachment' : 'inline'}; filename="${o.number}.pdf"`);
    orderPdf({ ...o, client: JSON.parse(o.client_snapshot) }, orderLines(o.id), store.settings(), res);
  });
  // Bon de livraison (sans prix, avec la signature si la livraison est faite).
  api.get('/orders/:id/delivery.pdf', user, (req, res) => {
    const o = loadOrder(req, req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.dl ? 'attachment' : 'inline'}; filename="BL-${o.number}.pdf"`);
    orderPdf({ ...o, client: JSON.parse(o.client_snapshot) }, orderLines(o.id), store.settings(), res, undefined,
      { kind: 'livraison', proof: q('SELECT * FROM delivery_proofs WHERE order_id = ?').get(o.id) });
  });

  api.get('/settings', user, (req, res) => {
    const s = store.settings();
    res.json({ francoCents: Number(s.franco_cents), francoBlocking: s.franco_blocking === '1', vatPct: Number(s.vat_pct) });
  });

  // ================= Administration (interface PC uniquement) =================
  const adm = express.Router();
  // Chaque partie de l'interface PC demande l'accès correspondant.
  const AREAS = [
    [/^\/orders\/\d+\/(invoice|credit-note|reminder)/, 'factures'], [/^\/credit/, 'factures'], [/^\/orders/, 'commandes'],
    [/^\/(statements|stats|charges)/, 'chiffres'], [/^\/(products|categories|promos|implantations|uploads|posts)/, 'articles'],
    [/^\/clients/, 'clients'], [/^\/users/, 'identifiants'], [/^\/settings/, 'parametres'],
  ];
  api.use('/admin', user, (req, res, next) => {
    if (!isStaff(req.user)) return res.status(403).json({ error: 'Réservé au bureau.' });
    const area = AREAS.find(([re]) => re.test(req.path));
    if (area && !can(req.user, area[1])) return res.status(403).json({ error: "Votre compte n'a pas accès à cette partie." });
    next();
  }, adm);

  adm.patch('/orders/:id', (req, res) => {
    const id = Number(req.params.id);
    const o = q('SELECT * FROM orders WHERE id = ?').get(id);
    if (!o) throw new HttpError(404, 'Commande introuvable.');
    const b = req.body || {};
    if (b.status !== undefined) {
      if (!STATUSES.includes(b.status)) throw new HttpError(400, 'Statut invalide.');
      q('UPDATE orders SET status = ? WHERE id = ?').run(b.status, id);
    }
    if (b.paid !== undefined) {
      if (!can(req.user, 'factures')) throw new HttpError(403, "Votre compte n'a pas accès aux paiements.");
      q('UPDATE orders SET paid_on = ? WHERE id = ?').run(b.paid ? today() : '', id);
    }
    res.json({ order: publicOrder(q('SELECT * FROM orders WHERE id = ?').get(id)) });
  });

  // Retirer un article d'une commande (rupture) : il ne sera pas livré ni facturé, et n'est pas mis en reliquat.
  // Le délégué le voit dans l'application ; le client est prévenu par e-mail si l'envoi est configuré.
  adm.post('/orders/:id/lines/:lineId/:action', async (req, res) => {
    const id = Number(req.params.id);
    const remove = req.params.action === 'remove';
    if (!remove && req.params.action !== 'restore') throw new HttpError(404, 'Introuvable.');
    const reason = str(req.body?.reason, 200) || 'Rupture de stock';
    const { o, line } = tx(() => {
      const o = q('SELECT * FROM orders WHERE id = ?').get(id);
      const line = q('SELECT * FROM order_lines WHERE id = ? AND order_id = ?').get(Number(req.params.lineId), id);
      if (!o || !line) throw new HttpError(404, 'Ligne introuvable.');
      if (o.invoice_number) throw new HttpError(400, 'Commande déjà facturée : faites une note de crédit.');
      if (['livree', 'annulee'].includes(o.status)) throw new HttpError(400, 'Cette commande ne peut plus être modifiée.');
      q('UPDATE order_lines SET removed = ?, removed_reason = ? WHERE id = ?').run(remove ? 1 : 0, remove ? reason : '', line.id);
      const total = q('SELECT COALESCE(SUM(total_cents), 0) AS t FROM order_lines WHERE order_id = ? AND removed = 0').get(id).t;
      q("UPDATE orders SET total_cents = ?, changed_at = datetime('now') WHERE id = ?").run(total, id);
      return { o: q('SELECT * FROM orders WHERE id = ?').get(id), line };
    });
    let notice = null;
    if (remove && req.body?.notify !== false) {
      const c = JSON.parse(o.client_snapshot);
      const s = store.settings();
      notice = await mail.send({ to: c.email, subject: `Commande ${o.number} : article non livré`,
        text: `Bonjour,\n\nL'article suivant de votre commande ${o.number} ne pourra pas être livré et a été retiré de la commande :\n\n`
          + `  ${line.ref} — ${line.name} (${line.qty} × ${UNIT_LABELS[line.unit] || line.unit})\n  Motif : ${reason}\n\n`
          + `Il ne sera pas facturé. Le reste de la commande est maintenu.\n\n${s.company_name || ''}` });
    }
    res.json({ order: publicOrder(o), notice });
  });

  // Rappel de paiement : compté, daté, et envoyé au client par e-mail avec la lettre en pièce jointe si l'envoi est configuré.
  const pdfBuffer = (make) => new Promise((resolve, reject) => {
    const doc = make();
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  const dueInfo = (o) => {
    const credited = q('SELECT COALESCE(SUM(amount_cents), 0) AS c FROM credit_notes WHERE order_id = ?').get(o.id).c;
    return { dueCents: Math.round((o.total_cents - credited) * (1 + o.vat_pct / 100)),
      daysLate: Math.max(0, Math.round((Date.parse(today()) - Date.parse(o.due_on)) / 86400e3)) };
  };
  async function remind(id) {
    const o = q('SELECT * FROM orders WHERE id = ?').get(id);
    if (!o) throw new HttpError(404, 'Commande introuvable.');
    if (!o.invoice_number || o.paid_on) throw new HttpError(400, "Un rappel ne concerne qu'une facture impayée.");
    q('UPDATE orders SET reminders = reminders + 1, last_reminder_on = ? WHERE id = ?').run(today(), id);
    const fresh = q('SELECT * FROM orders WHERE id = ?').get(id);
    const snap = JSON.parse(o.client_snapshot);
    const live = o.client_id ? q('SELECT * FROM clients WHERE id = ?').get(o.client_id) : null;
    const s = store.settings();
    const info = dueInfo(fresh);
    const order = { ...fresh, client: snap };
    const eur = (c) => (c / 100).toFixed(2).replace('.', ',') + ' €';
    const sent = await mail.send({
      to: live?.accounting_email || live?.email || snap.accounting_email || snap.email,
      subject: `Rappel de paiement n° ${fresh.reminders} — facture ${o.invoice_number}`,
      text: `Bonjour,\n\nSauf erreur de notre part, la facture ${o.invoice_number} du ${o.invoiced_on.split('-').reverse().join('/')}, `
        + `d'un montant restant dû de ${eur(info.dueCents)}, était payable pour le ${o.due_on.split('-').reverse().join('/')} et reste impayée.\n\n`
        + `Nous vous remercions de bien vouloir la régler` + (s.company_iban ? ` sur le compte ${s.company_iban}` : '') + `, avec la communication ${o.invoice_number}.\n`
        + `Si votre paiement a croisé ce message, veuillez ne pas en tenir compte.\n\n${s.company_name || ''}`,
      attachments: mail.configured() ? [
        { filename: `rappel-${o.invoice_number}.pdf`, content: await pdfBuffer(() => reminderPdf(order, s, null, undefined, { ...info, level: fresh.reminders })) },
        { filename: `${o.invoice_number}.pdf`, content: await pdfBuffer(() => orderPdf(order, orderLines(o.id), s, null, undefined, { kind: 'facture', dueCents: info.dueCents })) },
      ] : undefined,
    });
    return { order: publicOrder(fresh), emailed: sent.sent, reason: sent.reason || '' };
  }
  adm.post('/orders/:id/reminder', async (req, res) => res.json(await remind(Number(req.params.id))));
  adm.get('/orders/:id/reminder.pdf', (req, res) => {
    const o = q('SELECT * FROM orders WHERE id = ?').get(Number(req.params.id));
    if (!o || !o.invoice_number) throw new HttpError(404, 'Facture introuvable.');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.dl ? 'attachment' : 'inline'}; filename="rappel-${o.invoice_number}.pdf"`);
    reminderPdf({ ...o, client: JSON.parse(o.client_snapshot) }, store.settings(), res, undefined, { ...dueInfo(o), level: Math.max(1, o.reminders) });
  });
  // Rappels automatiques : tous les N jours après l'échéance (réglage dans Paramètres), seulement si l'e-mail est configuré.
  app.locals.runAutoReminders = async () => {
    const s = store.settings();
    const every = Math.max(1, Number(s.reminder_days) || 0);
    if (s.reminder_auto !== '1' || !mail.configured()) return 0;
    const limit = new Date(Date.now() - every * 86400e3).toISOString().slice(0, 10);
    const due = q(`SELECT id FROM orders WHERE invoice_number != '' AND paid_on = '' AND status != 'annulee' AND due_on != '' AND due_on < ?
      AND CASE WHEN last_reminder_on != '' THEN last_reminder_on ELSE due_on END <= ?`).all(today(), limit);
    for (const r of due) await remind(r.id).catch((e) => console.error('Rappel automatique :', e.message));
    return due.length;
  };

  // Facturation : numéro attribué à la suite, échéance selon le délai de paiement.
  adm.post('/orders/:id/invoice', (req, res) => {
    const id = Number(req.params.id);
    const order = tx(() => {
      const o = q('SELECT * FROM orders WHERE id = ?').get(id);
      if (!o) throw new HttpError(404, 'Commande introuvable.');
      if (o.status === 'annulee') throw new HttpError(400, 'Une commande annulée ne se facture pas.');
      if (!o.invoice_number) {
        const s = store.settings();
        const seq = (Number(s.invoice_seq) || 0) + 1;
        const due = new Date(Date.now() + (Number(s.payment_days) || 0) * 86400e3).toISOString().slice(0, 10);
        q("INSERT OR REPLACE INTO settings(key, value) VALUES ('invoice_seq', ?)").run(String(seq));
        q('UPDATE orders SET invoice_number = ?, invoiced_on = ?, due_on = ? WHERE id = ?').run(
          `FAC-${new Date().getFullYear()}-${String(seq).padStart(5, '0')}`, today(), due, id);
      }
      return q('SELECT * FROM orders WHERE id = ?').get(id);
    });
    res.json({ order: publicOrder(order) });
  });
  adm.get('/orders/:id/invoice.pdf', (req, res) => {
    const o = q('SELECT * FROM orders WHERE id = ?').get(Number(req.params.id));
    if (!o || !o.invoice_number) throw new HttpError(404, 'Facture introuvable.');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.dl ? 'attachment' : 'inline'}; filename="${o.invoice_number}.pdf"`);
    orderPdf({ ...o, client: JSON.parse(o.client_snapshot) }, orderLines(o.id), store.settings(), res, undefined, { kind: 'facture', dueCents: dueInfo(o).dueCents });
  });
  // Note de crédit : diminue une facture (retour, erreur de prix, geste commercial). Numérotée à la suite, non supprimable.
  adm.post('/orders/:id/credit-note', (req, res) => {
    const id = Number(req.params.id);
    const amount = cents(req.body?.amountCents);
    const reason = str(req.body?.reason, 300);
    const number = tx(() => {
      const o = q('SELECT * FROM orders WHERE id = ?').get(id);
      if (!o || !o.invoice_number) throw new HttpError(400, "Une note de crédit se rattache à une commande facturée.");
      const already = q('SELECT COALESCE(SUM(amount_cents), 0) AS c FROM credit_notes WHERE order_id = ?').get(id).c;
      if (!(amount > 0)) throw new HttpError(400, 'Montant invalide.');
      if (already + amount > o.total_cents) {
        throw new HttpError(400, `Le total des notes de crédit dépasserait la facture (reste ${((o.total_cents - already) / 100).toFixed(2)} € HT).`);
      }
      const seq = (Number(store.settings().credit_seq) || 0) + 1;
      q("INSERT OR REPLACE INTO settings(key, value) VALUES ('credit_seq', ?)").run(String(seq));
      const n = `NC-${new Date().getFullYear()}-${String(seq).padStart(5, '0')}`;
      q('INSERT INTO credit_notes(number, order_id, amount_cents, reason, created_on) VALUES (?, ?, ?, ?, ?)').run(n, id, amount, reason, today());
      return n;
    });
    res.status(201).json({ number });
  });

  // Relevé mensuel d'un délégué : par client, ses factures et notes de crédit du mois (montants HT).
  const monthOf = (v) => (/^\d{4}-(0[1-9]|1[0-2])$/.test(String(v)) ? String(v) : today().slice(0, 7));
  function statement(month, userName) {
    const rows = [
      ...q(`SELECT o.client_snapshot AS snap, o.client_id AS clientId, 'facture' AS type, o.invoice_number AS number, o.invoiced_on AS date,
              o.number AS orderNumber, o.total_cents AS amountCents, '' AS reason
            FROM orders o WHERE o.user_name = ? AND o.invoice_number != '' AND o.status != 'annulee' AND o.invoiced_on LIKE ?`).all(userName, month + '%'),
      ...q(`SELECT o.client_snapshot AS snap, o.client_id AS clientId, 'credit' AS type, n.number, n.created_on AS date,
              o.invoice_number AS orderNumber, -n.amount_cents AS amountCents, n.reason
            FROM credit_notes n JOIN orders o ON o.id = n.order_id WHERE o.user_name = ? AND n.created_on LIKE ?`).all(userName, month + '%'),
    ];
    const clients = [];
    for (const r of rows) {
      const c = JSON.parse(r.snap);
      const key = r.clientId ?? c.name;
      let g = clients.find((x) => x.key === key);
      if (!g) clients.push((g = { key, name: c.name, number: c.number, rows: [], totalCents: 0 }));
      g.rows.push({ type: r.type, number: r.number, date: r.date, orderNumber: r.orderNumber, amountCents: r.amountCents, reason: r.reason });
      g.totalCents += r.amountCents;
    }
    clients.sort((a, b) => a.name.localeCompare(b.name, 'fr'));
    for (const g of clients) g.rows.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
    const sum = (type) => rows.filter((r) => r.type === type).reduce((t, r) => t + r.amountCents, 0);
    const total = sum('facture') + sum('credit');
    const commissionPct = q('SELECT commission_pct AS p FROM users WHERE name = ? OR username = ? ORDER BY (name = ?) DESC LIMIT 1').get(userName, userName, userName)?.p || 0;
    return { delegate: userName, month, clients, invoicesCents: sum('facture'), creditsCents: sum('credit'), totalCents: total,
      invoiceCount: rows.filter((r) => r.type === 'facture').length, commissionPct, commissionCents: Math.round(total * commissionPct / 100) };
  }
  adm.get('/statements', (req, res) => {
    const month = monthOf(req.query.month);
    const names = q(`SELECT DISTINCT user_name AS n FROM orders WHERE user_name != '' ORDER BY user_name COLLATE NOCASE`).all().map((r) => r.n);
    res.json({ month, delegates: names.map((n) => {
      const s = statement(month, n);
      return { name: n, clients: s.clients.length, invoiceCount: s.invoiceCount, invoicesCents: s.invoicesCents, creditsCents: s.creditsCents, totalCents: s.totalCents,
        commissionPct: s.commissionPct, commissionCents: s.commissionCents };
    }) });
  });
  adm.get('/statements/pdf', (req, res) => {
    const s = statement(monthOf(req.query.month), str(req.query.name, 120));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.dl ? 'attachment' : 'inline'}; filename="releve-${s.month}-${encodeURIComponent(s.delegate.replace(/\s+/g, '-'))}.pdf"`);
    statementPdf(s, store.settings(), res);
  });

  // Statistiques d'une période (mois AAAA-MM ou année AAAA) : chiffre d'affaires facturé, charges et marge.
  adm.get('/stats', (req, res) => {
    const period = /^\d{4}(-(0[1-9]|1[0-2]))?$/.test(String(req.query.period)) ? String(req.query.period) : today().slice(0, 7);
    const like = period + '%';
    const invoiced = `o.invoice_number != '' AND o.status != 'annulee' AND o.invoiced_on LIKE ?`;
    const one = (sql, ...args) => Number(Object.values(q(sql).get(...args))[0]) || 0;
    const invoices = one(`SELECT COALESCE(SUM(o.total_cents), 0) FROM orders o WHERE ${invoiced}`, like);
    const credits = one(`SELECT COALESCE(SUM(n.amount_cents), 0) FROM credit_notes n WHERE n.created_on LIKE ?`, like);
    const revenue = invoices - credits;
    const withCost = can(req.user, 'achats');
    const cost = one(`SELECT COALESCE(SUM(l.cost_cents * l.qty), 0) FROM order_lines l JOIN orders o ON o.id = l.order_id
      WHERE ${invoiced} AND l.removed = 0 AND l.cost_cents IS NOT NULL`, like);
    const noCost = q(`SELECT COUNT(*) AS n, COALESCE(SUM(l.total_cents), 0) AS t FROM order_lines l JOIN orders o ON o.id = l.order_id
      WHERE ${invoiced} AND l.removed = 0 AND l.cost_cents IS NULL`).get(like);
    // Par délégué : chiffre net (factures − notes de crédit) et commission.
    const map = new Map();
    const slot = (name, pct) => map.get(name) || map.set(name, { name, revenueCents: 0, commissionPct: pct || 0 }).get(name);
    for (const r of q(`SELECT o.user_name AS name, u.commission_pct AS pct, SUM(o.total_cents) AS t FROM orders o LEFT JOIN users u ON u.id = o.user_id
      WHERE ${invoiced} GROUP BY o.user_name`).all(like)) slot(r.name, r.pct).revenueCents += r.t;
    for (const r of q(`SELECT o.user_name AS name, u.commission_pct AS pct, SUM(n.amount_cents) AS t FROM credit_notes n JOIN orders o ON o.id = n.order_id
      LEFT JOIN users u ON u.id = o.user_id WHERE n.created_on LIKE ? GROUP BY o.user_name`).all(like)) slot(r.name, r.pct).revenueCents -= r.t;
    const byDelegate = [...map.values()].map((d) => ({ ...d, commissionCents: Math.round(d.revenueCents * d.commissionPct / 100) }))
      .sort((a, b) => b.revenueCents - a.revenueCents);
    const commissions = byDelegate.reduce((t, d) => t + d.commissionCents, 0);
    const byCategory = q(`SELECT COALESCE(c.name, 'Sans catégorie') AS name, SUM(l.total_cents) AS revenueCents FROM order_lines l
      JOIN orders o ON o.id = l.order_id LEFT JOIN products p ON p.id = l.product_id LEFT JOIN categories c ON c.id = p.category_id
      WHERE ${invoiced} AND l.removed = 0 GROUP BY 1 ORDER BY 2 DESC`).all(like);
    const charges = q('SELECT id, month, label, amount_cents AS amountCents FROM charges WHERE month LIKE ? ORDER BY month, id').all(like);
    const other = charges.reduce((t, c) => t + c.amountCents, 0);
    res.json({ period, revenueCents: revenue, invoicesCents: invoices, creditsCents: credits, commissionsCents: commissions, chargesCents: other, charges,
      byDelegate, byCategory, withCost,
      ...(withCost ? { costCents: cost, marginCents: revenue - cost - commissions - other, linesWithoutCost: noCost.n, revenueWithoutCostCents: noCost.t } : {}) });
  });
  adm.post('/charges', (req, res) => {
    const month = String(req.body?.month || '');
    const label = str(req.body?.label, 120);
    const amount = cents(req.body?.amountCents);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(400, 'Mois invalide.');
    if (!label || !(amount > 0)) throw new HttpError(400, 'Libellé et montant sont obligatoires.');
    res.status(201).json({ id: q('INSERT INTO charges(month, label, amount_cents) VALUES (?, ?, ?)').run(month, label, amount).lastInsertRowid });
  });
  adm.delete('/charges/:id', (req, res) => {
    q('DELETE FROM charges WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  // Encours par client : ce qui reste dû, la limite, et les factures en retard.
  adm.get('/credit', (req, res) => {
    const clients = q('SELECT * FROM clients ORDER BY name COLLATE NOCASE').all().map((c) => {
      const cr = pricing.credit(c);
      const late = q(
        "SELECT COUNT(*) AS n FROM orders WHERE client_id = ? AND invoice_number != '' AND paid_on = '' AND due_on != '' AND due_on < ? AND status != 'annulee'"
      ).get(c.id, today()).n;
      return { id: c.id, name: c.name, number: c.number, limitCents: cr.limitCents, outstandingCents: cr.outstandingCents, onHold: cr.onHold, late };
    });
    res.json({ clients: clients.filter((c) => c.outstandingCents > 0 || c.onHold || c.limitCents != null) });
  });

  adm.get('/settings', (req, res) => res.json({ settings: store.settings(), mailConfigured: mail.configured() }));
  adm.put('/settings', (req, res) => {
    const b = req.body || {};
    const next = {};
    if (b.franco_cents !== undefined) next.franco_cents = String(cents(b.franco_cents));
    if (b.franco_blocking !== undefined) next.franco_blocking = b.franco_blocking ? '1' : '0';
    if (b.vat_pct !== undefined) next.vat_pct = String(pct(b.vat_pct));
    if (b.reminder_auto !== undefined) next.reminder_auto = b.reminder_auto ? '1' : '0';
    if (b.reminder_days !== undefined) next.reminder_days = String(Math.max(1, Math.floor(Number(b.reminder_days)) || 15));
    if (b.payment_days !== undefined) next.payment_days = String(Math.max(0, Math.floor(Number(b.payment_days)) || 0));
    if (b.company_iban && !validIban(b.company_iban)) throw new HttpError(400, "Le numéro de compte IBAN n'est pas valide : vérifiez la saisie.");
    if (b.company_logo !== undefined) {
      // Logo : PNG ou JPEG, envoyé par l'écran Paramètres ; chaîne vide pour le retirer.
      const logo = String(b.company_logo || '');
      if (logo && (!/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(logo) || logo.length > 700000)) {
        throw new HttpError(400, 'Logo invalide : image PNG ou JPEG de 500 Ko au plus.');
      }
      next.company_logo = logo;
    }
    for (const k of ['company_name', 'company_address', 'company_vat', 'company_phone', 'company_email', 'company_iban', 'company_bic']) {
      if (b[k] !== undefined) next[k] = str(b[k]);
    }
    for (const [k, v] of Object.entries(next)) q('INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)').run(k, v);
    res.json({ settings: store.settings() });
  });

  // Catégories
  adm.post('/categories', (req, res) => {
    const name = str(req.body?.name, 100);
    if (!name) throw new HttpError(400, 'Nom obligatoire.');
    const id = q('INSERT INTO categories(name, sort) VALUES (?, ?)').run(name, Number(req.body?.sort) || 0).lastInsertRowid;
    res.status(201).json({ id });
  });
  adm.put('/categories/:id', (req, res) => {
    const name = str(req.body?.name, 100);
    if (!name) throw new HttpError(400, 'Nom obligatoire.');
    const id = Number(req.params.id);
    q('UPDATE categories SET name = ?, sort = ?, active = ? WHERE id = ?').run(name, Number(req.body?.sort) || 0, req.body?.active === false ? 0 : 1, id);
    for (const p of q('SELECT id FROM products WHERE category_id = ?').all(id)) store.refreshProductSearch(p.id);
    res.json({ ok: true });
  });
  adm.delete('/categories/:id', (req, res) => {
    const id = Number(req.params.id);
    if (q('SELECT 1 AS x FROM products WHERE category_id = ? LIMIT 1').get(id)) {
      throw new HttpError(400, 'Cette catégorie contient encore des articles.');
    }
    q('DELETE FROM categories WHERE id = ?').run(id);
    res.json({ ok: true });
  });

  // Articles
  const adminProduct = (id, withCost = false) => {
    const p = q('SELECT * FROM products WHERE id = ?').get(id);
    if (!p) throw new HttpError(404, 'Article introuvable.');
    let specs = [];
    try { specs = JSON.parse(p.specs); } catch {}
    return {
      id: p.id, ref: p.ref, code: p.code, name: p.name, categoryId: p.category_id, description: p.description, specs,
      imageUrl: p.image_url, active: !!p.active, stockOut: !!p.stock_out, stockBackOn: p.stock_back_on, isNew: !!p.is_new, maxDiscountPct: p.max_discount_pct,
      units: q('SELECT unit, qty, price_cents AS priceCents, ean, cost_cents AS costCents FROM product_units WHERE product_id = ?').all(id)
        .map(({ costCents, ...u }) => (withCost ? { ...u, costCents } : u)),
    };
  };
  // Fichier importé : Excel (.xlsx, envoyé en base64) ou CSV. Colonnes repérées par leur nom.
  async function uploadedRows(req) {
    let rows;
    if (req.body?.xlsx) {
      try {
        rows = await readRows(Buffer.from(String(req.body.xlsx), 'base64'));
      } catch {
        throw new HttpError(400, 'Fichier Excel illisible. Enregistrez-le au format .xlsx.');
      }
    } else {
      rows = parseCsv(String(req.body?.csv || '')).map((r) =>
        Object.fromEntries(Object.entries(r).map(([k, v]) => [headerKey(k), v])));
    }
    if (!rows.length) throw new HttpError(400, 'Fichier vide ou illisible.');
    return rows;
  }
  const col = (r, ...names) => {
    for (const n of names) if (r[n] !== undefined && r[n] !== '') return r[n];
    return '';
  };
  const decimal = (v) => Number(String(v).replace(/[^0-9,.-]/g, '').replace(',', '.'));

  // Export Excel des articles : même format que l'import, pour compléter prix et codes-barres.
  // Modèle et export Excel des articles : une ligne par article, mêmes colonnes que l'import.
  const sheetColumns = (withCost) => TEMPLATE_COLUMNS.filter(([k]) => withCost || k !== 'prix_achat_piece')
    .map(([key, width]) => ({ header: key, key, width,
      text: /^(ref|code|ean_|promo_debut|promo_fin|nouveau|rupture)/.test(key), money: /^prix_/.test(key) }));
  const helpSheet = (withCost) => ({ name: 'Explications', columns: [{ header: 'Colonne', key: 'c', width: 20 }, { header: 'À quoi elle sert', key: 'd', width: 120 }],
    rows: [...TEMPLATE_COLUMNS.filter(([k]) => withCost || k !== 'prix_achat_piece').map(([c, , d]) => ({ c, d })),
      { c: '', d: '' },
      { c: 'À savoir', d: 'Seule la colonne ref est obligatoire. Une cellule vide ne modifie pas ce qui est déjà enregistré.' },
      { c: '', d: 'Une ligne par article. Les colonnes peuvent être dans un autre ordre ; celles que vous n\'utilisez pas peuvent être supprimées.' },
      { c: '', d: 'Les nombres s\'écrivent avec une virgule ou un point (3,90 ou 3.90). Les remises en pourcentage sans le signe % (5 pour 5 %).' }] });
  adm.get('/products/template', async (req, res) => {
    const withCost = can(req.user, 'achats');
    await sendWorkbook(res, 'modele-articles.xlsx', [{ name: 'Articles', columns: sheetColumns(withCost), rows: [
      { ref: 'EXEMPLE-001', code: '012345', nom: 'Tournevis plat 5,5 x 100 mm', categorie: 'Tournevis', description: 'Lame chrome-vanadium, manche bi-matière.',
        caracteristiques: 'Empreinte: Plate 5,5 mm | Longueur: 100 mm', photo: '', prix_piece: 3.9, ean_piece: '5200000000011',
        qte_boite: 10, remise_boite: 5, ean_boite: '5200000000028', qte_carton: 60, remise_carton: 10, ean_carton: '5200000000035',
        qte_palette: 1200, prix_palette: 3978, ean_palette: '5200000000042', remise_max: 30, promo_remise: 15, promo_qte_min: 20,
        promo_debut: '2027-01-01', promo_fin: '2027-01-31', nouveau: 'oui', rupture: 'non', prix_achat_piece: 2.4 },
      { ref: 'EXEMPLE-002', nom: 'Perceuse-visseuse 20 V', categorie: 'Outillage sans fil', prix_piece: 89, ean_piece: '5200000000059',
        qte_carton: 4, prix_carton: 331, remise_max: 25, nouveau: 'non', prix_achat_piece: 55 },
    ] }, helpSheet(withCost)]);
  });
  adm.get('/products/export', async (req, res) => {
    const withCost = can(req.user, 'achats');
    const rows = q(
      `SELECT p.*, c.name AS category FROM products p LEFT JOIN categories c ON c.id = p.category_id
       WHERE p.active = 1 ORDER BY c.sort, c.name, p.ref`
    ).all().map((p) => {
      const units = Object.fromEntries(q('SELECT * FROM product_units WHERE product_id = ?').all(p.id).map((u) => [u.unit, u]));
      let specs = [];
      try { specs = JSON.parse(p.specs); } catch {}
      const promo = q("SELECT * FROM promos WHERE product_id = ? AND title = ? AND active = 1").get(p.id, `Promo ${p.ref}`);
      const row = { ref: p.ref, code: p.code, nom: p.name, categorie: p.category || '', description: p.description,
        caracteristiques: specs.map(([k, v]) => (v ? `${k}: ${v}` : k)).join(' | '), photo: /^https:/.test(p.image_url) ? p.image_url : '',
        prix_piece: units.piece ? units.piece.price_cents / 100 : null, ean_piece: units.piece?.ean || '',
        remise_max: p.max_discount_pct, nouveau: p.is_new ? 'oui' : 'non', rupture: pricing.outOfStock(p) ? 'oui' : 'non',
        promo_remise: promo?.discount_pct ?? null, promo_qte_min: promo?.min_qty ?? null, promo_debut: promo?.starts_on || '', promo_fin: promo?.ends_on || '',
        prix_achat_piece: units.piece?.cost_cents == null ? null : units.piece.cost_cents / 100 };
      for (const u of ['boite', 'carton', 'palette']) {
        if (!units[u]) continue;
        Object.assign(row, { [`qte_${u}`]: units[u].qty, [`prix_${u}`]: units[u].price_cents / 100, [`ean_${u}`]: units[u].ean });
      }
      return row;
    });
    await sendWorkbook(res, 'articles.xlsx', [{ name: 'Articles', rows, columns: sheetColumns(withCost) }, helpSheet(withCost)]);
  });

  // Export Excel des commandes (filtres de la liste, ou une seule commande avec ?id=).
  adm.get('/orders/export', async (req, res) => {
    const orders = findOrders(req);
    const head = [];
    const lines = [];
    for (const o of orders) {
      const c = JSON.parse(o.client_snapshot);
      const hasDel = c.del_address || c.del_city;
      const date = o.created_at.slice(0, 16);
      head.push({
        numero: o.number, date, statut: STATUS_LABELS[o.status] || o.status, delegue: o.user_name,
        client: c.name, n_client: c.number, tva: c.vat,
        adresse: c.hq_address, cp: c.hq_zip, localite: c.hq_city,
        liv_adresse: hasDel ? c.del_address : c.hq_address, liv_cp: hasDel ? c.del_zip : c.hq_zip,
        liv_localite: hasDel ? c.del_city : c.hq_city, horaires: c.hours,
        total_ht: o.total_cents / 100, tva_pct: o.vat_pct,
        total_ttc: Math.round(o.total_cents * (1 + o.vat_pct / 100)) / 100, remarque: o.note,
      });
      for (const l of orderLines(o.id).filter((x) => !x.removed)) {
        const code = l.product_id ? q('SELECT code FROM products WHERE id = ?').get(l.product_id)?.code || '' : '';
        lines.push({
          numero: o.number, date, client: c.name, n_client: c.number, ref: l.ref, code, designation: l.name,
          qte: l.qty, unite: l.unitLabel, pieces_par_unite: l.unit_qty, pieces: l.qty * l.unit_qty,
          prix_base: l.base_cents / 100, remise_pct: l.discount_pct, promo: l.promo ? 'oui' : '',
          prix_net: l.net_cents / 100, total_ht: l.total_cents / 100,
        });
      }
    }
    const name = orders.length === 1 && req.query.id ? `${orders[0].number}.xlsx` : 'commandes.xlsx';
    await sendWorkbook(res, name, [
      { name: 'Commandes', rows: head, columns: [
        { header: 'N° commande', key: 'numero', width: 18 }, { header: 'Date', key: 'date', width: 17 },
        { header: 'Statut', key: 'statut', width: 15 }, { header: 'Délégué', key: 'delegue', width: 18 },
        { header: 'Client', key: 'client', width: 30 }, { header: 'N° client', key: 'n_client', width: 12, text: true },
        { header: 'TVA', key: 'tva', width: 18 }, { header: 'Adresse siège', key: 'adresse', width: 28 },
        { header: 'CP', key: 'cp', width: 8, text: true }, { header: 'Localité', key: 'localite', width: 18 },
        { header: 'Adresse livraison', key: 'liv_adresse', width: 28 }, { header: 'CP livraison', key: 'liv_cp', width: 11, text: true },
        { header: 'Localité livraison', key: 'liv_localite', width: 18 }, { header: 'Horaires', key: 'horaires', width: 24 },
        { header: 'Total HT', key: 'total_ht', width: 12, money: true }, { header: 'TVA %', key: 'tva_pct', width: 8 },
        { header: 'Total TTC', key: 'total_ttc', width: 12, money: true }, { header: 'Remarque', key: 'remarque', width: 40 },
      ] },
      { name: 'Lignes', rows: lines, columns: [
        { header: 'N° commande', key: 'numero', width: 18 }, { header: 'Date', key: 'date', width: 17 },
        { header: 'Client', key: 'client', width: 30 }, { header: 'N° client', key: 'n_client', width: 12, text: true },
        { header: 'Référence', key: 'ref', width: 20, text: true }, { header: 'Code article', key: 'code', width: 12, text: true },
        { header: 'Désignation', key: 'designation', width: 50 }, { header: 'Quantité', key: 'qte', width: 10 },
        { header: 'Unité', key: 'unite', width: 10 }, { header: 'Pièces / unité', key: 'pieces_par_unite', width: 13 },
        { header: 'Total pièces', key: 'pieces', width: 12 }, { header: 'Prix de base HT', key: 'prix_base', width: 15, money: true },
        { header: 'Remise %', key: 'remise_pct', width: 10 }, { header: 'Promo', key: 'promo', width: 8 },
        { header: 'Prix net HT', key: 'prix_net', width: 13, money: true }, { header: 'Total HT', key: 'total_ht', width: 13, money: true },
      ] },
    ]);
  });

  // Clients : export et import Excel.
  const CLIENT_COLUMNS = [
    ['numero', 'number', 12], ['nom', 'name', 32], ['tva', 'vat', 18], ['adresse_siege', 'hq_address', 28],
    ['cp_siege', 'hq_zip', 9], ['localite_siege', 'hq_city', 18], ['adresse_livraison', 'del_address', 28],
    ['cp_livraison', 'del_zip', 11], ['localite_livraison', 'del_city', 18], ['horaires', 'hours', 24],
    ['telephone', 'phone', 16], ['email', 'email', 28], ['responsable', 'manager_name', 22],
    ['tel_responsable', 'manager_phone', 16], ['contact_compta', 'accounting_name', 22],
    ['tel_compta', 'accounting_phone', 16], ['email_compta', 'accounting_email', 28], ['iban', 'iban', 24],
    ['remarques', 'notes', 36],
  ];
  adm.get('/clients/export', async (req, res) => {
    const rows = q('SELECT * FROM clients ORDER BY name COLLATE NOCASE').all().map((c) => ({
      ...Object.fromEntries(CLIENT_COLUMNS.map(([h, f]) => [h, c[f]])), remise: c.discount_pct,
    }));
    await sendWorkbook(res, 'clients.xlsx', [{ name: 'Clients', rows, columns: [
      ...CLIENT_COLUMNS.map(([h, , width]) => ({ header: h, key: h, width, text: true })),
      { header: 'remise', key: 'remise', width: 9 },
    ] }]);
  });
  adm.post('/clients/import', async (req, res) => {
    const rows = await uploadedRows(req);
    res.json(tx(() => {
      let created = 0, updated = 0;
      const errors = [];
      rows.forEach((r, i) => {
        const data = Object.fromEntries(CLIENT_COLUMNS.map(([h, f]) => [f, str(r[h])]));
        data.name ||= str(col(r, 'client', 'societe', 'raison_sociale'));
        data.number ||= str(col(r, 'n_client', 'numero_client'));
        const vatKey = data.vat.replace(/[^0-9a-z]/gi, '').toLowerCase();
        let c = data.number ? q('SELECT * FROM clients WHERE number = ?').get(data.number) : null;
        if (!c && vatKey) {
          c = q('SELECT * FROM clients').all().find((x) => x.vat.replace(/[^0-9a-z]/gi, '').toLowerCase() === vatKey) || null;
        }
        if (!c && !data.name) return errors.push(`Ligne ${i + 2} : nom du client manquant.`);
        const discount = r.remise !== undefined && r.remise !== '' ? pct(decimal(r.remise)) : null;
        let id;
        if (c) {
          id = c.id;
          const set = Object.entries(data).filter(([, v]) => v !== ''); // une cellule vide ne vide pas la fiche
          for (const [f, v] of set) q(`UPDATE clients SET ${f} = ? WHERE id = ?`).run(v, id);
          updated++;
        } else {
          const fields = Object.keys(data);
          id = q(`INSERT INTO clients(${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`).run(
            ...fields.map((f) => data[f])).lastInsertRowid;
          if (!data.number) q('UPDATE clients SET number = ? WHERE id = ?').run('C' + String(id).padStart(5, '0'), id);
          created++;
        }
        if (discount != null) q('UPDATE clients SET discount_pct = ? WHERE id = ?').run(discount, id);
        store.refreshClientSearch(id);
      });
      return { created, updated, errors };
    }));
  });

  adm.get('/products', (req, res) => res.json({ products: listProducts(req, true) }));
  // Photo d'article envoyée depuis l'ordinateur (PNG ou JPEG) : enregistrée dans le dossier de données.
  adm.post('/uploads', (req, res) => {
    const m = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.dataUrl || ''));
    if (!m) throw new HttpError(400, 'Image invalide : choisissez un fichier PNG ou JPEG.');
    const bytes = Buffer.from(m[2], 'base64');
    const png = bytes.subarray(0, 4).toString('hex') === '89504e47';
    const jpg = bytes.subarray(0, 2).toString('hex') === 'ffd8';
    if (!(m[1] === 'png' ? png : jpg)) throw new HttpError(400, 'Le fichier ne correspond pas à une image PNG ou JPEG.');
    if (bytes.length > 4e6) throw new HttpError(400, 'Image trop lourde (4 Mo au plus).');
    if (!uploadDir) throw new HttpError(400, "L'envoi de photos n'est pas disponible sur ce serveur.");
    fs.mkdirSync(uploadDir, { recursive: true });
    const name = `${crypto.randomBytes(12).toString('hex')}.${m[1] === 'png' ? 'png' : 'jpg'}`;
    fs.writeFileSync(path.join(uploadDir, name), bytes);
    res.status(201).json({ url: `/uploads/${name}` });
  });
  // Rupture de stock : pour une durée indéterminée, ou jusqu'à une date de retour.
  adm.post('/products/:id/stock', (req, res) => {
    const back = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.backOn)) ? req.body.backOn : '';
    const r = q('UPDATE products SET stock_out = ?, stock_back_on = ? WHERE id = ?').run(req.body?.out ? 1 : 0, req.body?.out ? back : '', Number(req.params.id));
    if (!r.changes) throw new HttpError(404, 'Article introuvable.');
    res.json({ ok: true });
  });
  adm.get('/products/:id', (req, res) => res.json({ product: adminProduct(Number(req.params.id), can(req.user, 'achats')) }));

  // withCost : l'utilisateur peut voir et modifier les prix d'achat ; sinon ceux déjà enregistrés sont conservés.
  function writeUnits(productId, units, withCost) {
    const oldCost = new Map(q('SELECT unit, cost_cents FROM product_units WHERE product_id = ?').all(productId).map((u) => [u.unit, u.cost_cents]));
    q('DELETE FROM product_units WHERE product_id = ?').run(productId);
    for (const u of Array.isArray(units) ? units : []) {
      if (!UNITS.includes(u.unit)) continue;
      const ean = str(u.ean, 40);
      if (ean) {
        const clash = q(
          `SELECT p.ref FROM product_units x JOIN products p ON p.id = x.product_id WHERE x.ean = ? AND x.product_id != ?`
        ).get(ean, productId);
        if (clash) throw new HttpError(400, `Le code-barres ${ean} est déjà utilisé par l'article ${clash.ref}.`);
      }
      const cost = !withCost ? oldCost.get(u.unit) ?? null : u.costCents === null || u.costCents === undefined || u.costCents === '' ? null : cents(u.costCents);
      q('INSERT INTO product_units(product_id, unit, qty, price_cents, ean, cost_cents) VALUES (?, ?, ?, ?, ?, ?)').run(
        productId, u.unit, u.unit === 'piece' ? 1 : Math.max(1, Math.floor(Number(u.qty)) || 1), cents(u.priceCents), ean, cost
      );
    }
  }
  function saveProduct(req, id) {
    const b = req.body || {};
    const ref = str(b.ref, 60);
    const name = str(b.name, 200);
    if (!ref || !name) throw new HttpError(400, 'Référence et nom sont obligatoires.');
    const dup = q('SELECT id FROM products WHERE ref = ?').get(ref);
    if (dup && dup.id !== id) throw new HttpError(400, `La référence ${ref} existe déjà.`);
    const specs = (Array.isArray(b.specs) ? b.specs : [])
      .map((s) => [str(s?.[0], 100), str(s?.[1], 300)]).filter((s) => s[0]);
    const vals = [ref, str(b.code, 40), name, b.categoryId ? Number(b.categoryId) : null, str(b.description, 5000),
      JSON.stringify(specs), isImage(str(b.imageUrl)) ? str(b.imageUrl) : '', b.active === false ? 0 : 1];
    return tx(() => {
      if (id) {
        q(`UPDATE products SET ref = ?, code = ?, name = ?, category_id = ?, description = ?, specs = ?, image_url = ?, active = ? WHERE id = ?`)
          .run(...vals, id);
      } else {
        id = q(`INSERT INTO products(ref, code, name, category_id, description, specs, image_url, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(...vals).lastInsertRowid;
      }
      writeUnits(id, b.units, can(req.user, 'achats'));
      const back = /^\d{4}-\d{2}-\d{2}$/.test(String(b.stockBackOn)) ? b.stockBackOn : '';
      if (b.stockOut !== undefined) q('UPDATE products SET stock_out = ?, stock_back_on = ? WHERE id = ?').run(b.stockOut ? 1 : 0, b.stockOut ? back : '', id);
      if (b.isNew !== undefined) q('UPDATE products SET is_new = ? WHERE id = ?').run(b.isNew ? 1 : 0, id);
      if (b.maxDiscountPct !== undefined) q('UPDATE products SET max_discount_pct = ? WHERE id = ?').run(b.maxDiscountPct === null || b.maxDiscountPct === '' ? null : pct(b.maxDiscountPct), id);
      store.refreshProductSearch(id);
      return adminProduct(id, can(req.user, 'achats'));
    });
  }
  adm.post('/products', (req, res) => res.status(201).json({ product: saveProduct(req, null) }));
  adm.put('/products/:id', (req, res) => {
    adminProduct(Number(req.params.id));
    res.json({ product: saveProduct(req, Number(req.params.id)) });
  });

  // Import Excel ou CSV : une ligne par (article, conditionnement).
  adm.post('/products/import', async (req, res) => {
    const rows = expandRows(await uploadedRows(req));
    // Import « dans une catégorie » : tous les articles du fichier y sont rangés, quelle que soit leur colonne catégorie.
    const forced = req.body?.categoryId ? q('SELECT id FROM categories WHERE id = ?').get(Number(req.body.categoryId)) : null;
    if (req.body?.categoryId && !forced) throw new HttpError(400, 'Catégorie introuvable.');
    const unitOf = (v) => {
      const n = normalize(v).replace(/s$/, '');
      return { '': 'piece', piece: 'piece', pc: 'piece', pce: 'piece', boite: 'boite', carton: 'carton', palette: 'palette' }[n];
    };
    const result = tx(() => {
      let created = 0, updated = 0, noPrice = 0, promos = 0;
      const errors = [];
      const touched = new Set();
      rows.forEach((r, i) => {
        const line = r._line || i + 2;
        if (r._error) return errors.push(`Ligne ${line} : ${r._error}`);
        const ref = str(col(r, 'ref', 'reference'), 60);
        let code = str(col(r, 'code', 'code_article'), 40);
        if (/^\d{1,5}$/.test(code)) code = code.padStart(6, '0'); // Excel retire les zéros de tête
        if (!ref) return errors.push(`Ligne ${line} : référence manquante.`);
        const unit = unitOf(col(r, 'unite', 'conditionnement'));
        if (!unit) return errors.push(`Ligne ${line} : unité inconnue « ${col(r, 'unite', 'conditionnement')} ».`);
        let p = q('SELECT * FROM products WHERE ref = ?').get(ref);
        const name = str(col(r, 'nom', 'designation', 'libelle'), 200);
        const catName = str(col(r, 'categorie', 'famille'), 100);
        let catId = forced ? forced.id : null;
        if (!forced && catName) {
          catId = q('SELECT id FROM categories WHERE name = ?').get(catName)?.id
            ?? q('INSERT INTO categories(name) VALUES (?)').run(catName).lastInsertRowid;
        }
        const specsTxt = col(r, 'caracteristiques', 'specs');
        const specs = specsTxt
          ? specsTxt.split('|').map((s) => s.split(/:(.*)/s).slice(0, 2).map((x) => (x || '').trim())).filter((s) => s[0]).map((s) => [s[0], s[1] || ''])
          : null;
        const desc = col(r, 'description');
        const img = col(r, 'image', 'image_url');
        if (!p) {
          if (!name) return errors.push(`Ligne ${line} : nom manquant pour le nouvel article ${ref}.`);
          const id = q('INSERT INTO products(ref, code, name, category_id, description, specs, image_url) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(ref, code, name, catId, str(desc, 5000), JSON.stringify(specs || []), isImage(img) ? img : '').lastInsertRowid;
          p = { id };
          created++;
        } else if (!touched.has(p.id)) {
          q('UPDATE products SET code = ?, name = ?, category_id = ?, description = ?, specs = ?, image_url = ? WHERE id = ?').run(
            code || p.code, name || p.name, catId ?? p.category_id, desc ? str(desc, 5000) : p.description,
            specs ? JSON.stringify(specs) : p.specs, isImage(img) ? img : p.image_url, p.id
          );
          updated++;
        }
        if (!touched.has(p.id)) {
          // Colonnes par article du modèle : remise maximale, nouveauté, rupture, promo.
          if ((r.remise_max ?? '') !== '') q('UPDATE products SET max_discount_pct = ? WHERE id = ?').run(pct(decimal(r.remise_max)), p.id);
          const fresh = yes(r.nouveau ?? '');
          if (fresh !== null) q('UPDATE products SET is_new = ? WHERE id = ?').run(fresh ? 1 : 0, p.id);
          const out = yes(r.rupture ?? '');
          if (out !== null) q("UPDATE products SET stock_out = ?, stock_back_on = '' WHERE id = ?").run(out ? 1 : 0, p.id);
          if ((r.promo_remise ?? '') !== '') {
            const title = `Promo ${ref}`;
            const rate = pct(decimal(r.promo_remise));
            const date = (v) => (/^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 10) : '');
            const old = q('SELECT id FROM promos WHERE product_id = ? AND title = ?').get(p.id, title);
            const vals = [Math.max(1, Math.floor(decimal(r.promo_qte_min ?? '')) || 1), rate, date(r.promo_debut), date(r.promo_fin), rate > 0 ? 1 : 0];
            if (old) q('UPDATE promos SET min_qty = ?, discount_pct = ?, starts_on = ?, ends_on = ?, active = ? WHERE id = ?').run(...vals, old.id);
            else if (rate > 0) q('INSERT INTO promos(title, product_id, min_qty, discount_pct, starts_on, ends_on, active) VALUES (?, ?, ?, ?, ?, ?, ?)').run(title, p.id, ...vals);
            promos++;
          }
        }
        touched.add(p.id);
        const priceTxt = col(r, 'prix', 'prix_ht');
        if (priceTxt === '') return void noPrice++; // ligne sans prix : fiche mise à jour, pas de tarif
        const price = decimal(priceTxt);
        if (!Number.isFinite(price) || price < 0) {
          return errors.push(`Ligne ${line} : prix invalide pour ${ref}.`);
        }
        const ean = str(col(r, 'ean', 'code_barres', 'codebarre'), 40);
        if (ean) {
          const clash = q(
            `SELECT p.ref FROM product_units x JOIN products p ON p.id = x.product_id
             WHERE x.ean = ? AND NOT (x.product_id = ? AND x.unit = ?)`
          ).get(ean, p.id, unit);
          if (clash) return errors.push(`Ligne ${line} : code-barres ${ean} déjà utilisé (${clash.ref}).`);
        }
        const qty = unit === 'piece' ? 1 : Math.max(1, Math.floor(Number(col(r, 'qte', 'quantite', 'qte_par_unite'))) || 1);
        q(`INSERT INTO product_units(product_id, unit, qty, price_cents, ean) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(product_id, unit) DO UPDATE SET qty = excluded.qty, price_cents = excluded.price_cents, ean = excluded.ean`)
          .run(p.id, unit, qty, Math.round(price * 100), ean);
        const costTxt = col(r, 'prix_achat', 'achat');
        if (costTxt !== '' && can(req.user, 'achats')) {
          const cost = decimal(costTxt);
          if (Number.isFinite(cost) && cost >= 0) q('UPDATE product_units SET cost_cents = ? WHERE product_id = ? AND unit = ?').run(Math.round(cost * 100), p.id, unit);
        }
      });
      for (const id of touched) store.refreshProductSearch(id);
      return { created, updated, noPrice, promos, errors };
    });
    res.json(result);
  });

  // Actualités
  adm.get('/posts', (req, res) => res.json({ posts: q('SELECT * FROM posts ORDER BY kind, id DESC').all().map(publicPost) }));
  function savePost(req, id) {
    const b = req.body || {};
    const title = str(b.title, 200);
    if (!title) throw new HttpError(400, 'Titre obligatoire.');
    const vals = [b.kind === 'information' ? 'information' : 'prochainement', title, str(b.body, 5000), isImage(str(b.imageUrl)) ? str(b.imageUrl) : '',
      /^\d{4}-\d{2}-\d{2}$/.test(String(b.date)) ? b.date : '', b.active === false ? 0 : 1];
    if (id) {
      if (!q('UPDATE posts SET kind = ?, title = ?, body = ?, image_url = ?, date = ?, active = ? WHERE id = ?').run(...vals, id).changes) throw new HttpError(404, 'Introuvable.');
      return id;
    }
    return q('INSERT INTO posts(kind, title, body, image_url, date, active) VALUES (?, ?, ?, ?, ?, ?)').run(...vals).lastInsertRowid;
  }
  adm.post('/posts', (req, res) => res.status(201).json({ id: savePost(req, null) }));
  adm.put('/posts/:id', (req, res) => res.json({ id: savePost(req, Number(req.params.id)) }));
  adm.delete('/posts/:id', (req, res) => {
    q('DELETE FROM posts WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  // Implantations
  adm.get('/implantations', (req, res) => {
    res.json({
      implantations: q(
        `SELECT m.id, m.name, m.meters, m.active, m.extra_pct AS extraPct, (SELECT COUNT(*) FROM implantation_items i WHERE i.implantation_id = m.id) AS count
         FROM implantations m ORDER BY m.meters, m.name COLLATE NOCASE`
      ).all().map((m) => ({ ...m, active: !!m.active })),
    });
  });
  adm.get('/implantations/:id', (req, res) => {
    const m = q('SELECT * FROM implantations WHERE id = ?').get(Number(req.params.id));
    if (!m) throw new HttpError(404, 'Implantation introuvable.');
    res.json({ implantation: { ...m, extraPct: m.extra_pct, active: !!m.active,
      items: implantationItems(m.id).map((i) => ({ ref: i.ref, name: i.name, unit: i.unit, qty: i.qty })) } });
  });
  function saveImplantation(req, id) {
    const b = req.body || {};
    const name = str(b.name, 120);
    const len = meters(b.meters);
    if (!name) throw new HttpError(400, 'Nom obligatoire.');
    if (!len) throw new HttpError(400, 'Longueur en mètres invalide.');
    const items = [];
    const unknown = [];
    for (const it of Array.isArray(b.items) ? b.items : []) {
      const ref = str(it.ref, 60);
      if (!ref) continue;
      const p = q('SELECT id FROM products WHERE ref = ?').get(ref)
        || q("SELECT id FROM products WHERE code = ? AND code != ''").get(ref);
      if (!p) { unknown.push(ref); continue; }
      items.push([p.id, UNITS.includes(it.unit) ? it.unit : 'piece', Math.max(1, Math.floor(Number(it.qty)) || 1)]);
    }
    if (unknown.length) throw new HttpError(400, `Référence(s) inconnue(s) : ${unknown.slice(0, 10).join(', ')}`);
    return tx(() => {
      if (id) {
        const r = q('UPDATE implantations SET name = ?, meters = ?, active = ?, extra_pct = ? WHERE id = ?').run(name, len, b.active === false ? 0 : 1, pct(b.extraPct), id);
        if (!r.changes) throw new HttpError(404, 'Implantation introuvable.');
      } else {
        id = q('INSERT INTO implantations(name, meters, active, extra_pct) VALUES (?, ?, ?, ?)').run(name, len, b.active === false ? 0 : 1, pct(b.extraPct)).lastInsertRowid;
      }
      q('DELETE FROM implantation_items WHERE implantation_id = ?').run(id);
      for (const it of items) q('INSERT INTO implantation_items(implantation_id, product_id, unit, qty) VALUES (?, ?, ?, ?)').run(id, ...it);
      return id;
    });
  }
  adm.post('/implantations', (req, res) => res.status(201).json({ id: saveImplantation(req, null) }));
  adm.put('/implantations/:id', (req, res) => res.json({ id: saveImplantation(req, Number(req.params.id)) }));
  adm.delete('/implantations/:id', (req, res) => {
    q('DELETE FROM implantations WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  // Promos
  adm.get('/promos', (req, res) => {
    const rows = q(
      `SELECT pr.*, p.ref, p.name FROM promos pr JOIN products p ON p.id = pr.product_id ORDER BY pr.id DESC`
    ).all();
    res.json({ promos: rows.map((r) => ({ ...pricing.publicPromo(r), ref: r.ref, productName: r.name })) });
  });
  function savePromo(req, id) {
    const b = req.body || {};
    const title = str(b.title, 200);
    const product = q('SELECT id FROM products WHERE ref = ?').get(str(b.ref));
    if (!title) throw new HttpError(400, 'Titre obligatoire.');
    if (!product) throw new HttpError(400, `Référence article inconnue : ${str(b.ref)}`);
    const date = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : '');
    const vals = [title, str(b.description), product.id, Math.max(1, Math.floor(Number(b.minQty)) || 1),
      pct(b.discountPct), date(b.startsOn), date(b.endsOn), b.active === false ? 0 : 1];
    if (id) {
      const r = q(`UPDATE promos SET title = ?, description = ?, product_id = ?, min_qty = ?, discount_pct = ?,
        starts_on = ?, ends_on = ?, active = ? WHERE id = ?`).run(...vals, id);
      if (!r.changes) throw new HttpError(404, 'Promo introuvable.');
      return id;
    }
    return q(`INSERT INTO promos(title, description, product_id, min_qty, discount_pct, starts_on, ends_on, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(...vals).lastInsertRowid;
  }
  adm.post('/promos', (req, res) => res.status(201).json({ id: savePromo(req, null) }));
  adm.put('/promos/:id', (req, res) => res.json({ id: savePromo(req, Number(req.params.id)) }));
  adm.delete('/promos/:id', (req, res) => {
    q('DELETE FROM promos WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: true });
  });

  // Utilisateurs. Seul un administrateur crée ou modifie les comptes du bureau et les administrateurs,
  // règle les permissions et les commissions ; l'accès « identifiants » ne couvre que délégués et livreurs.
  adm.get('/users', (req, res) => res.json({ users: q('SELECT * FROM users ORDER BY username').all().map(publicUser), permissions: PERMISSIONS }));
  const roleOf = (r) => (['admin', 'bureau', 'delegue', 'livreur'].includes(r) ? r : 'delegue');
  const fieldRole = (u) => u === 'delegue' || u === 'livreur';
  const checkPassword = (p) => {
    if (String(p || '').length < 8) throw new HttpError(400, 'Le mot de passe doit contenir au moins 8 caractères.');
    return hashPassword(p);
  };
  const permsOf = (list) => JSON.stringify((Array.isArray(list) ? list : []).filter((p) => PERMISSIONS[p]));
  const mayManage = (req, targetRole) => {
    if (req.user.role !== 'admin' && !fieldRole(targetRole)) {
      throw new HttpError(403, 'Seul un administrateur gère les comptes du bureau et les administrateurs.');
    }
  };
  adm.post('/users', (req, res) => {
    const b = req.body || {};
    const username = str(b.username, 60);
    const role = roleOf(b.role);
    mayManage(req, role);
    if (!username) throw new HttpError(400, "Nom d'utilisateur obligatoire.");
    if (q('SELECT 1 AS x FROM users WHERE username = ?').get(username)) throw new HttpError(400, "Ce nom d'utilisateur existe déjà.");
    const admin = req.user.role === 'admin';
    const id = q('INSERT INTO users(username, name, password_hash, role, permissions, commission_pct) VALUES (?, ?, ?, ?, ?, ?)').run(
      username, str(b.name, 100), checkPassword(b.password), role, admin && role === 'bureau' ? permsOf(b.permissions) : '[]',
      admin ? pct(b.commissionPct) : 0
    ).lastInsertRowid;
    res.status(201).json({ id });
  });
  adm.put('/users/:id', (req, res) => {
    const id = Number(req.params.id);
    const u = q('SELECT * FROM users WHERE id = ?').get(id);
    if (!u) throw new HttpError(404, 'Utilisateur introuvable.');
    const b = req.body || {};
    const role = b.role === undefined ? u.role : roleOf(b.role);
    mayManage(req, u.role);
    mayManage(req, role);
    const active = b.active === undefined ? u.active : b.active ? 1 : 0;
    if (id === req.user.id && (role !== u.role || !active)) {
      throw new HttpError(400, 'Vous ne pouvez pas modifier votre propre rôle ni désactiver votre compte.');
    }
    const admin = req.user.role === 'admin';
    q('UPDATE users SET name = ?, role = ?, active = ?, permissions = ?, commission_pct = ? WHERE id = ?').run(
      b.name === undefined ? u.name : str(b.name, 100), role, active,
      role !== 'bureau' ? '[]' : admin && b.permissions !== undefined ? permsOf(b.permissions) : u.permissions,
      admin && b.commissionPct !== undefined ? pct(b.commissionPct) : u.commission_pct, id
    );
    if (b.password) {
      q('UPDATE users SET password_hash = ? WHERE id = ?').run(checkPassword(b.password), id);
      q('DELETE FROM sessions WHERE user_id = ?').run(id);
    }
    if (!active) q('DELETE FROM sessions WHERE user_id = ?').run(id);
    res.json({ ok: true });
  });

  adm.delete('/users/:id', (req, res) => {
    const id = Number(req.params.id);
    if (id === req.user.id) throw new HttpError(400, 'Vous ne pouvez pas supprimer votre propre compte.');
    const u = q('SELECT * FROM users WHERE id = ?').get(id);
    if (!u) throw new HttpError(404, 'Utilisateur introuvable.');
    mayManage(req, u.role);
    // Ses commandes et ses clients sont conservés (le nom du délégué reste sur les commandes).
    q('DELETE FROM users WHERE id = ?').run(id);
    res.json({ ok: true });
  });

  api.use((req, res) => res.status(404).json({ error: 'Introuvable.' }));
  app.use((err, req, res, next) => {
    const status = err.status || (err.type === 'entity.too.large' ? 413 : 500);
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? 'Erreur du serveur.' : err.message });
  });

  return app;
}

// Premier démarrage : crée le compte administrateur.
function ensureAdmin(store) {
  const { q } = store;
  if (q("SELECT 1 AS x FROM users WHERE role = 'admin' LIMIT 1").get()) return null;
  const username = process.env.ADMIN_USER || 'admin';
  const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
  q("INSERT INTO users(username, name, password_hash, role) VALUES (?, 'Administrateur', ?, 'admin')").run(
    username, hashPassword(password)
  );
  return { username, password, generated: !process.env.ADMIN_PASSWORD };
}

// Démarre le serveur. Si le port est déjà pris, essaie les suivants (utile au lanceur Windows).
function start({ quiet = false } = {}) {
  const dataDir = process.env.DATA_DIR || path.join(ROOT, 'data');
  const store = open(path.join(dataDir, 'commandes.db'));
  store.uploadDir = path.join(dataDir, 'uploads');
  const created = ensureAdmin(store);
  if (!store.q('SELECT 1 AS x FROM products LIMIT 1').get()) {
    if (process.env.SEED_CATALOG !== '0') {
      const n = require('./catalog')(store);
      if (n && !quiet) console.log(`Catalogue Bormann Pro chargé : ${n} articles (sans prix : à compléter dans l'interface PC).`);
    }
    if (process.env.SEED_DEMO !== '0') {
      require('./seed')(store);
      if (!quiet) console.log('Données de démonstration chargées (articles, clients et promos fictifs).');
    }
  }
  const app = createApp(store);
  setInterval(() => app.locals.runAutoReminders().catch((e) => console.error(e)), 3600e3).unref();
  const first = Number(process.env.PORT) || 3000;
  return new Promise((resolve, reject) => {
    const tryPort = (port) => {
      const server = app.listen(port);
      server.once('listening', () => {
        if (!quiet) {
          console.log(`Serveur démarré : http://localhost:${port}  (interface PC : /admin)`);
          if (created) {
            console.log('──────────────────────────────────────────────');
            console.log(` Compte administrateur créé : ${created.username}`);
            if (created.generated) console.log(` Mot de passe (à noter, affiché une seule fois) : ${created.password}`);
            console.log('──────────────────────────────────────────────');
          }
        }
        resolve({ port, created, server });
      });
      server.once('error', (e) => (e.code === 'EADDRINUSE' && port < first + 20 && !process.env.PORT ? tryPort(port + 1) : reject(e)));
    };
    tryPort(first);
  });
}

if (require.main === module) start().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { createApp, ensureAdmin, start };
