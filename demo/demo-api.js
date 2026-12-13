// Faux serveur pour la page de démonstration : mêmes réponses que l'API réelle,
// mais tout se passe dans le navigateur (données dans data.json + stockage local).
const demoNorm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const demoLoad = (k, d) => { try { return JSON.parse(localStorage.getItem('demo:' + k)) ?? d; } catch { return d; } };
const demoSave = (k, v) => { try { localStorage.setItem('demo:' + k, JSON.stringify(v)); } catch {} };
const demoErr = (status, message) => Object.assign(new Error(message), { status });
const DEMO_UNITS = { piece: 'Pièce', boite: 'Boîte', carton: 'Carton', palette: 'Palette' };
const DEMO_STATUS = { recue: 'Reçue', preparation: 'En préparation', expediee: 'Expédiée', livree: 'Livrée' };
const DEMO_FRANCO = 50000;
let demoData = null;
const demoMem = { user: demoLoad('user', null), clients: null, orders: demoLoad('orders', []) };

async function demoReady() {
  if (demoData) return demoData;
  const res = await fetch('data.json');
  if (!res.ok) throw demoErr(500, 'Données de démonstration introuvables.');
  const d = await res.json();
  d.byId = new Map(d.products.map((p) => [p.id, p]));
  for (const p of d.products) {
    p.search = demoNorm([p.ref, p.code, p.name, d.categories.find((c) => c.id === p.categoryId)?.name, p.description,
      ...p.specs.flat(), ...p.units.map((u) => u.ean)].join(' '));
  }
  demoMem.clients = demoLoad('clients', null) || d.clients;
  d.deliveries = d.deliveries || [];
  d.history = d.history || [];
  d.posts = d.posts || [];
  window.__DEMO__.scans = d.scans;
  return (demoData = d);
}

const demoPromos = (id) => demoData.promos.filter((p) => p.productId === id);
function demoPrice(p, u, client, pieces, extraPct = 0) {
  let pct = client ? client.discountPct || 0 : 0;
  let promo = false;
  for (const x of demoPromos(p.id)) if (pieces >= x.minQty && x.discountPct > pct) { pct = x.discountPct; promo = true; }
  const net = Math.round(u.priceCents * (1 - pct / 100) * (1 - extraPct / 100));
  const max = p.maxDiscountPct;
  if (max != null && net < Math.round(u.priceCents * (1 - max / 100))) {
    return { baseCents: u.priceCents, discountPct: max, promo, extraPct: 0, capped: true, netCents: Math.round(u.priceCents * (1 - max / 100)) };
  }
  return { baseCents: u.priceCents, discountPct: pct, promo, extraPct, capped: false, netCents: net };
}
const demoEuros = (cents) => (cents / 100).toFixed(2).replace('.', ',') + ' €';
// Mêmes règles que le serveur : avantage d'un conditionnement, conseil au délégué, crédit.
function demoSaving(u, ref) {
  if (!ref || u.qty <= ref.qty || !ref.priceCents) return null;
  const pct = (1 - u.priceCents / u.qty / (ref.priceCents / ref.qty)) * 100;
  const diff = Math.round(ref.priceCents / ref.qty - u.priceCents / u.qty);
  if (pct < 0.05) return null;
  const whole = Math.abs(pct - Math.round(pct)) < 0.05;
  if (!whole && diff < 1) return null;
  return { pct, perPieceCents: diff, label: whole ? `-${Math.round(pct)} %` : `-${demoEuros(diff)} par pièce` };
}
function demoHint(units, u, qty) {
  const pieces = qty * u.qty;
  const next = units.find((x) => x.qty > u.qty && x.priceCents / x.qty < u.priceCents / u.qty - 0.0001);
  if (!next) return null;
  const label = DEMO_UNITS[next.unit].toLowerCase();
  const adv = demoSaving(next, u);
  const gain = adv ? ` (${adv.label})` : '';
  if (pieces % next.qty === 0) {
    const n = pieces / next.qty;
    return { text: `Même quantité en ${n} ${label}${n > 1 ? 's' : ''} : prix par ${label}${gain}.`, action: { unit: next.unit, qty: n, label: `Passer à ${n} ${label}${n > 1 ? 's' : ''}` } };
  }
  if (pieces < next.qty && pieces >= next.qty * 0.7) {
    const missing = next.qty - pieces;
    return { text: `Ajoutez ${missing} pièce${missing > 1 ? 's' : ''} pour avoir le prix par ${label}${gain}.`, action: { unit: next.unit, qty: 1, label: `Passer à 1 ${label}` } };
  }
  return null;
}
function demoCredit(client, newTotalCents = 0) {
  if (!client) return null;
  const outstandingCents = demoMem.orders.filter((o) => o.clientId === client.id).reduce((t, o) => t + Math.round(o.totalCents * 1.21), 0);
  const orderCents = Math.round(newTotalCents * 1.21);
  const limitCents = client.creditLimitCents ?? null;
  let reason = '';
  if (client.onHold) reason = 'Client en attente : aucune commande ne peut être passée. Contactez le bureau.';
  else if (limitCents != null && outstandingCents + orderCents > limitCents) {
    reason = `Limite de crédit dépassée : encours ${demoEuros(outstandingCents)} + cette commande ${demoEuros(orderCents)} TTC, pour une limite de ${demoEuros(limitCents)}.`;
  }
  return { limitCents, outstandingCents, orderCents, onHold: !!client.onHold, blocked: !!reason, reason };
}
function demoDetail(p, client) {
  return {
    id: p.id, ref: p.ref, code: p.code, name: p.name, categoryId: p.categoryId,
    category: demoData.categories.find((c) => c.id === p.categoryId)?.name || '', description: p.description,
    specs: p.specs, imageUrl: p.imageUrl, clientDiscountPct: client ? client.discountPct || 0 : 0,
    outOfStock: !!p.stockOut, stockBackOn: p.stockOut ? p.stockBackOn || '' : '', isNew: !!p.isNew,
    units: p.units.map((u) => ({ unit: u.unit, label: DEMO_UNITS[u.unit], qty: u.qty, ean: u.ean, saving: demoSaving(u, p.units[0]), ...demoPrice(p, u, client, u.qty) })),
    promos: demoPromos(p.id),
  };
}
function demoQuote(client, lines) {
  const clean = [];
  const pieces = new Map();
  for (const l of lines || []) {
    const p = demoData.byId.get(Number(l.productId));
    const u = p?.units.find((x) => x.unit === l.unit);
    const qty = Math.floor(Number(l.qty));
    if (!u || !(qty > 0)) continue;
    clean.push({ p, u, qty, plan: demoData.implantations.find((x) => x.id === Number(l.implantationId)) || null });
    pieces.set(p.id, (pieces.get(p.id) || 0) + qty * u.qty);
  }
  let totalCents = 0;
  const out = clean.map(({ p, u, qty, plan }) => {
    const extra = plan && plan.items.some((i) => i.productId === p.id) ? plan.extraPct || 0 : 0;
    const pr = demoPrice(p, u, client, pieces.get(p.id), extra);
    totalCents += pr.netCents * qty;
    return { productId: p.id, ref: p.ref, name: p.name, unit: u.unit, unitLabel: DEMO_UNITS[u.unit], unitQty: u.qty, qty, ...pr, totalCents: pr.netCents * qty,
      implantationId: plan ? plan.id : null, implantationName: plan ? `${plan.name} — ${String(plan.meters).replace('.', ',')} m` : '',
      hint: plan ? null : demoHint(p.units, u, qty), outOfStock: !!p.stockOut };
  });
  const missingCents = Math.max(0, DEMO_FRANCO - totalCents);
  const credit = demoCredit(client, totalCents);
  const gone = out.filter((l) => l.outOfStock).map((l) => l.ref);
  return { lines: out, totalCents, francoCents: DEMO_FRANCO, missingCents, francoBlocking: true, credit, outOfStock: gone,
    canOrder: out.length > 0 && missingCents === 0 && !(credit && credit.blocked) && !gone.length };
}
const demoTokens = (q) => demoNorm(q).split(/\s+/).filter(Boolean);
const demoClient = (id) => {
  const c = demoMem.clients.find((x) => x.id === Number(id));
  if (!c) throw demoErr(404, 'Client introuvable.');
  return c;
};

async function api(path, { method = 'GET', body } = {}) {
  await demoReady();
  const [route, qs] = path.split('?');
  const query = new URLSearchParams(qs || '');
  const client = query.get('client') ? demoClient(query.get('client')) : null;
  let m;
  if (route === '/me') return { user: demoMem.user };
  if (route === '/login') {
    const name = String(body.username || '').trim();
    if (!name || !body.password) throw demoErr(401, "Entrez un nom d'utilisateur et un mot de passe.");
    // Démo : le nom « livreur » ouvre l'écran des tournées, tout autre nom celui du délégué.
    demoMem.user = { id: 1, username: name, name, role: demoNorm(name) === 'livreur' ? 'livreur' : 'delegue', active: true };
    demoSave('user', demoMem.user);
    return { user: demoMem.user };
  }
  if (route === '/logout') { demoMem.user = null; demoSave('user', null); return { ok: true }; }
  if (route === '/settings') return { francoCents: DEMO_FRANCO, francoBlocking: true, vatPct: 21 };
  if (route === '/categories') {
    return { categories: demoData.categories.filter((c) => c.active !== false).map((c) => ({ ...c, count: demoData.products.filter((p) => p.categoryId === c.id).length })) };
  }
  if (route === '/products') {
    const t = demoTokens(query.get('q'));
    const cat = Number(query.get('category')) || null;
    const list = demoData.products.filter((p) => (!cat || p.categoryId === cat) && (!query.get('new') || p.isNew) && t.every((x) => p.search.includes(x)))
      .sort((a, b) => a.name.localeCompare(b.name, 'fr')).slice(0, 300);
    return { products: list.map((p) => ({ id: p.id, ref: p.ref, code: p.code, name: p.name, imageUrl: p.imageUrl, categoryId: p.categoryId,
      priceCents: p.units.length ? p.units[0].priceCents : null, unit: p.units[0]?.unit || null, unitCount: p.units.length,
      outOfStock: !!p.stockOut, stockBackOn: p.stockBackOn || '', isNew: !!p.isNew })) };
  }
  if ((m = route.match(/^\/products\/(\d+)$/))) {
    const p = demoData.byId.get(Number(m[1]));
    if (!p) throw demoErr(404, 'Article introuvable.');
    return { product: demoDetail(p, client) };
  }
  if ((m = route.match(/^\/scan\/(.+)$/))) {
    const code = decodeURIComponent(m[1]).trim();
    let unit = null;
    let p = demoData.products.find((x) => x.units.some((u) => u.ean && u.ean === code && (unit = u.unit)));
    p ||= demoData.products.find((x) => x.ref.toLowerCase() === code.toLowerCase() || (x.code && x.code === code));
    if (!p) throw demoErr(404, `Aucun article pour le code ${code}.`);
    return { product: demoDetail(p, client), unit };
  }
  if (route === '/posts') {
    const kind = query.get('kind') === 'information' ? 'information' : 'prochainement';
    return { posts: demoData.posts.filter((x) => x.kind === kind && x.active).sort((a, b) => (kind === 'information' ? b.date.localeCompare(a.date) : a.date.localeCompare(b.date))) };
  }
  // Recommandations : habitudes du client (commandes d'exemple + celles passées dans la démo), puis achats des autres clients.
  if ((m = route.match(/^\/clients\/(\d+)\/recommendations$/))) {
    const id = Number(m[1]);
    const exclude = new Set(String(query.get('exclude') || '').split(',').map(Number).filter(Boolean));
    const all = [...demoData.history, ...demoMem.orders.map((o) => ({ clientId: o.clientId, createdAt: o.createdAt, productIds: o.lines.map((l) => l.productId) }))];
    const count = (orders) => {
      const n = new Map();
      for (const o of orders) for (const pid of new Set(o.productIds)) n.set(pid, { n: (n.get(pid)?.n || 0) + 1, last: o.createdAt > (n.get(pid)?.last || '') ? o.createdAt : n.get(pid).last });
      return [...n].sort((a, b) => b[1].n - a[1].n || b[1].last.localeCompare(a[1].last));
    };
    const out = [];
    const take = (pid, reason) => {
      const p = demoData.byId.get(pid);
      if (out.length >= 6 || exclude.has(pid) || !p || p.stockOut || !p.units.length) return;
      exclude.add(pid);
      out.push({ id: p.id, ref: p.ref, code: p.code, name: p.name, imageUrl: p.imageUrl, priceCents: p.units[0].priceCents, unit: p.units[0].unit, unitCount: p.units.length, reason });
    };
    for (const [pid, v] of count(all.filter((o) => o.clientId === id))) take(pid, `Déjà commandé ${v.n} fois · dernière fois le ${v.last.slice(0, 10).split('-').reverse().join('/')}`);
    for (const [pid, v] of count(all.filter((o) => o.clientId !== id))) take(pid, v.n > 1 ? `Commandé par ${v.n} autres clients` : 'Commandé par un autre client');
    return { recommendations: out };
  }
  if (route === '/promos') {
    return { promos: demoData.promos.map((x) => ({ ...x, ref: demoData.byId.get(x.productId).ref, productName: demoData.byId.get(x.productId).name })) };
  }
  if (route === '/implantations') {
    return { implantations: demoData.implantations.map((x) => ({ id: x.id, name: x.name, meters: x.meters, extraPct: x.extraPct || 0, count: x.items.length })) };
  }
  if ((m = route.match(/^\/implantations\/(\d+)$/))) {
    const x = demoData.implantations.find((e) => e.id === Number(m[1]));
    if (!x) throw demoErr(404, 'Implantation introuvable.');
    const stocked = (i) => !demoData.byId.get(i.productId)?.stockOut;
    const quote = demoQuote(client, x.items.filter(stocked).map((i) => ({ ...i, implantationId: x.id })));
    const priced = new Set(quote.lines.map((l) => `${l.productId}:${l.unit}`));
    return { implantation: { id: x.id, name: x.name, meters: x.meters, extraPct: x.extraPct || 0 }, lines: quote.lines, totalCents: quote.totalCents,
      unavailable: x.items.filter((i) => !priced.has(`${i.productId}:${i.unit}`)).map((i) => {
        const p = demoData.byId.get(i.productId);
        return { ref: p?.ref || '', name: p?.name || '', qty: i.qty, unitLabel: DEMO_UNITS[i.unit], reason: p?.stockOut ? 'rupture de stock' : 'sans prix' };
      }) };
  }
  if (route === '/clients' && method === 'GET') {
    const t = demoTokens(query.get('q'));
    const text = (c) => demoNorm([c.number, c.name, c.vat, c.vat.replace(/[^0-9a-z]/gi, ''), c.hq_city, c.hq_zip, c.manager_name, c.email].join(' '));
    return { clients: demoMem.clients.filter((c) => t.every((x) => text(c).includes(x))).sort((a, b) => a.name.localeCompare(b.name, 'fr')) };
  }
  if (route === '/clients' && method === 'POST') {
    if (!String(body.name || '').trim()) throw demoErr(400, 'Le nom du client est obligatoire.');
    const id = Math.max(0, ...demoMem.clients.map((c) => c.id)) + 1;
    const blank = Object.fromEntries(Object.keys(demoData.clients[0]).map((k) => [k, '']));
    const c = { ...blank, ...body, id, active: true, discountPct: 0, francoCents: null, delegateId: 1, creditLimitCents: null, onHold: false };
    c.number ||= 'C' + String(id).padStart(5, '0');
    demoMem.clients.push(c);
    demoSave('clients', demoMem.clients);
    return { client: c };
  }
  if ((m = route.match(/^\/clients\/(\d+)$/))) {
    const c = demoClient(m[1]);
    if (method === 'PUT') {
      if (!String(body.name || '').trim()) throw demoErr(400, 'Le nom du client est obligatoire.');
      Object.assign(c, body, { id: c.id, discountPct: c.discountPct });
      demoSave('clients', demoMem.clients);
    }
    return { client: c, credit: demoCredit(c) };
  }
  if (route === '/quote') return demoQuote(demoClient(body.clientId), body.lines);
  if (route === '/orders' && method === 'POST') {
    const c = demoClient(body.clientId);
    const quote = demoQuote(c, body.lines);
    if (!quote.lines.length) throw demoErr(400, 'Le panier est vide.');
    if (quote.credit?.blocked) throw demoErr(400, quote.credit.reason);
    if (quote.outOfStock.length) throw demoErr(400, `Article(s) en rupture de stock : ${quote.outOfStock.join(', ')}. Retirez-les du panier.`);
    if (!quote.canOrder) throw demoErr(400, 'Franco non atteint.');
    const id = demoMem.orders.length + 1;
    const order = { id, number: `CMD-${new Date().getFullYear()}-${String(id).padStart(5, '0')}`, status: 'recue', statusLabel: DEMO_STATUS.recue,
      note: String(body.note || ''), totalCents: quote.totalCents, vatPct: 21,
      province: '', createdAt: new Date().toISOString().slice(0, 19).replace('T', ' '), clientId: c.id, userName: demoMem.user?.name || '', client: { ...c }, lines: quote.lines };
    demoMem.orders.unshift(order);
    demoSave('orders', demoMem.orders);
    return { order };
  }
  if (route === '/orders') return { orders: demoMem.orders };
  if ((m = route.match(/^\/orders\/(\d+)$/))) {
    const o = (demoMem.user?.role === 'livreur' ? demoData.deliveries : demoMem.orders).find((x) => x.id === Number(m[1]));
    if (!o) throw demoErr(404, 'Commande introuvable.');
    return { order: o, lines: o.lines };
  }
  // Tournée du livreur : commandes d'exemple, la signature est gardée sur l'appareil.
  if (route === '/deliveries') {
    const done = demoLoad('delivered', []);
    return { deliveries: demoData.deliveries.filter((o) => !done.includes(o.id)).map((o) => ({ ...o, lineCount: o.lines.length })) };
  }
  if ((m = route.match(/^\/deliveries\/(\d+)\/proof$/))) {
    if (!String(body.receivedBy || '').trim()) throw demoErr(400, 'Indiquez le nom de la personne qui reçoit la marchandise.');
    if (!body.signature) throw demoErr(400, 'La signature est obligatoire.');
    demoSave('delivered', [...demoLoad('delivered', []), Number(m[1])]);
    return { ok: true };
  }
  throw demoErr(404, 'Introuvable.');
}

// Photos : chargées par paquets (img-N.json), à la demande.
const demoChunks = new Map();
window.__DEMO__ = { scans: [] };
window.__resolveImage = async (url) => {
  const file = String(url).split('/').pop();
  const n = (await demoReady()).imageChunk[file];
  if (n == null) return '';
  if (!demoChunks.has(n)) demoChunks.set(n, fetch(`img-${n}.json`).then((r) => r.json()).catch(() => ({})));
  const b64 = (await demoChunks.get(n))[file];
  return b64 ? 'data:image/jpeg;base64,' + b64 : '';
};
async function startScanner() {
  throw new Error('Caméra indisponible dans la démonstration.');
}
