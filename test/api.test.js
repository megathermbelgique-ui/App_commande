'use strict';
process.removeAllListeners('warning');
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../server/db');
const { createApp, ensureAdmin } = require('../server/index');
const { hashPassword } = require('../server/auth');
const seed = require('../server/seed');

let base;
let server;
let app;
let db;
const jars = {};

async function call(who, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'app', ...(jars[who] ? { Cookie: jars[who] } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const cookie = res.headers.get('set-cookie');
  if (cookie) jars[who] = cookie.split(';')[0];
  const type = res.headers.get('content-type') || '';
  return { status: res.status, data: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

test.before(async () => {
  process.env.ADMIN_PASSWORD = 'admin-password';
  const store = open(':memory:');
  ensureAdmin(store);
  seed(store);
  store.q("INSERT INTO users(username, name, password_hash, role) VALUES ('jean', 'Jean', ?, 'delegue')").run(hashPassword('jean-password'));
  store.q("INSERT INTO users(username, name, password_hash, role) VALUES ('lea', 'Léa', ?, 'delegue')").run(hashPassword('lea-password'));
  db = store;
  app = createApp(store);
  server = app.listen(0);
  base = `http://localhost:${server.address().port}/api`;
  assert.equal((await call('admin', 'POST', '/login', { username: 'admin', password: 'admin-password' })).status, 200);
  assert.equal((await call('jean', 'POST', '/login', { username: 'jean', password: 'jean-password' })).status, 200);
  assert.equal((await call('lea', 'POST', '/login', { username: 'lea', password: 'lea-password' })).status, 200);
});
test.after(() => server.close());

test('connexion refusée avec un mauvais mot de passe, API fermée sans session', async () => {
  assert.equal((await call('x', 'POST', '/login', { username: 'admin', password: 'nope' })).status, 401);
  assert.equal((await call('x', 'GET', '/products')).status, 401);
});

test('les écritures sans en-tête anti-CSRF sont refusées', async () => {
  const res = await fetch(base + '/logout', { method: 'POST', headers: { Cookie: jars.jean } });
  assert.equal(res.status, 403);
});

test('recherche catalogue par référence, nom et caractéristique (sans accents)', async () => {
  const names = async (q) => (await call('jean', 'GET', '/products?q=' + encodeURIComponent(q))).data.products.map((p) => p.ref);
  assert.deepEqual(await names('demo-003'), ['DEMO-003']);
  assert.deepEqual(await names('metre ruban'), ['DEMO-016']);
  assert.deepEqual(await names('sds-plus 2,6 j'), ['DEMO-022']);
});

test('scan : le code-barres donne l\'article et son conditionnement, au prix du client', async () => {
  const { data } = await call('jean', 'GET', '/scan/2000000001616?client=1');
  assert.equal(data.product.ref, 'DEMO-016');
  assert.equal(data.unit, 'boite');
  const piece = data.product.units.find((u) => u.unit === 'piece');
  assert.equal(piece.baseCents, 490);
  assert.equal(piece.netCents, 441); // remise client 10 %
  assert.equal((await call('jean', 'GET', '/scan/0000000000000?client=1')).status, 404);
});

test('devis : remise client, promo selon la quantité, franco', async () => {
  const { data } = await call('jean', 'POST', '/quote', {
    clientId: 1,
    lines: [{ productId: 16, unit: 'piece', qty: 9 }, { productId: 1, unit: 'piece', qty: 2 }],
  });
  assert.equal(data.lines[0].discountPct, 10);
  assert.equal(data.lines[0].promo, false);
  assert.equal(data.totalCents, 441 * 9 + 351 * 2);
  assert.equal(data.missingCents, 50000 - data.totalCents);
  assert.equal(data.canOrder, false);
  const promo = (await call('jean', 'POST', '/quote', { clientId: 1, lines: [{ productId: 16, unit: 'boite', qty: 1 }] })).data;
  assert.equal(promo.lines[0].promo, true); // 10 pièces → promo -20 %
  assert.equal(promo.lines[0].netCents, Math.round(4660 * 0.8));
});

test('commande : bloquée sous le franco, prix fixés par le serveur, PDF disponible', async () => {
  const low = await call('jean', 'POST', '/orders', { clientId: 1, lines: [{ productId: 1, unit: 'piece', qty: 1 }] });
  assert.equal(low.status, 400);
  const ok = await call('jean', 'POST', '/orders', {
    clientId: 1, note: 'Livrer le matin',
    lines: [{ productId: 22, unit: 'carton', qty: 2, netCents: 1, unitPrice: 1 }], // un prix envoyé par l'appareil est ignoré
  });
  assert.equal(ok.status, 201);
  assert.match(ok.data.order.number, /^CMD-\d{4}-\d{5}$/);
  assert.equal(ok.data.order.totalCents, Math.round(36828 * 0.9) * 2);
  const pdf = await call('jean', 'GET', `/orders/${ok.data.order.id}/pdf`);
  assert.equal(pdf.data.subarray(0, 5).toString(), '%PDF-');
  // un autre délégué ne voit pas cette commande
  assert.equal((await call('lea', 'GET', `/orders/${ok.data.order.id}`)).status, 404);
  assert.equal((await call('lea', 'GET', '/orders')).data.orders.length, 0);
  assert.equal((await call('admin', 'GET', '/orders')).data.orders.length, 1);
});

test('un délégué ne peut modifier ni prix, ni remises, ni statuts', async () => {
  assert.equal((await call('jean', 'PUT', '/admin/products/1', { ref: 'DEMO-001', name: 'x', units: [] })).status, 403);
  assert.equal((await call('jean', 'PATCH', '/admin/orders/1', { status: 'livree' })).status, 403);
  assert.equal((await call('jean', 'PUT', '/admin/settings', { franco_cents: 0 })).status, 403);
  const edited = await call('jean', 'PUT', '/clients/1', { name: 'Quincaillerie Démo SPRL', discountPct: 90, phone: '04 111 11 11' });
  assert.equal(edited.data.client.discountPct, 10); // remise inchangée
  assert.equal(edited.data.client.phone, '04 111 11 11');
});

test('administrateur : prix, remise par catégorie et statut de commande', async () => {
  const p = (await call('admin', 'GET', '/admin/products/1')).data.product;
  p.units.find((u) => u.unit === 'piece').priceCents = 500;
  assert.equal((await call('admin', 'PUT', '/admin/products/1', p)).status, 200);
  await call('admin', 'PUT', '/clients/1', { name: 'Quincaillerie Démo SPRL', discounts: [{ kind: 'category', targetId: p.categoryId, pct: 30 }] });
  const q = (await call('jean', 'POST', '/quote', { clientId: 1, lines: [{ productId: 1, unit: 'piece', qty: 1 }] })).data;
  assert.equal(q.lines[0].netCents, 350);
  assert.equal((await call('admin', 'PATCH', '/admin/orders/1', { status: 'expediee' })).status, 200);
  assert.equal((await call('jean', 'GET', '/orders/1')).data.order.statusLabel, 'Expédiée');
});

test('clients : création par un délégué, visible par lui seul et par l\'administrateur', async () => {
  const made = await call('jean', 'POST', '/clients', { name: 'Nouveau Magasin', vat: 'BE 0999.999.922', hq_city: 'Huy' });
  assert.equal(made.status, 201);
  assert.match(made.data.client.number, /^C\d{5}$/);
  const find = async (who) => (await call(who, 'GET', '/clients?q=0999999922')).data.clients.length;
  assert.equal(await find('jean'), 1);
  assert.equal(await find('lea'), 0);
  assert.equal(await find('admin'), 1);
});

test('import CSV : crée et met à jour articles et conditionnements', async () => {
  const csv = 'ref;nom;categorie;unite;qte;prix;ean;caracteristiques\n' +
    'NEW-1;Burin plat 250 mm;Burins;piece;1;"7,50";5200000000011;Longueur: 250 mm | Matière: Cr-V\n' +
    'NEW-1;;;carton;12;81;5200000000028;\n' +
    'DEMO-002;;;piece;1;4,80;;\n' +
    ';sans ref;;piece;1;1;;\n';
  const { data } = await call('admin', 'POST', '/admin/products/import', { csv });
  assert.equal(data.created, 1);
  assert.equal(data.updated, 1);
  assert.equal(data.errors.length, 1);
  const scan = (await call('jean', 'GET', '/scan/5200000000028')).data;
  assert.equal(scan.unit, 'carton');
  assert.equal(scan.product.units.find((u) => u.unit === 'carton').baseCents, 8100);
  assert.deepEqual(scan.product.specs[0], ['Longueur', '250 mm']);
  assert.equal((await call('jean', 'GET', '/products?q=demo-002')).data.products[0].priceCents, 480);
});

test('Excel : export des commandes, import des prix et des clients', async () => {
  const ExcelJS = require('exceljs');
  const load = async (path) => {
    const res = await call('admin', 'GET', path);
    assert.equal(res.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.data);
    return wb;
  };
  const orders = await load('/admin/orders/export');
  assert.equal(orders.getWorksheet('Commandes').getRow(2).getCell(1).value, 'CMD-' + new Date().getFullYear() + '-00001');
  assert.equal(orders.getWorksheet('Lignes').getRow(2).getCell(5).value, 'DEMO-022');
  assert.equal((await call('jean', 'GET', '/admin/orders/export')).status, 403);

  // Tarif : on reprend l'export, on change un prix, on ajoute un code-barres, on réimporte.
  const articles = await load('/admin/products/export');
  const ws = articles.getWorksheet('Articles');
  const colOf = (name) => ws.getRow(1).values.indexOf(name);
  let row;
  ws.eachRow((r) => { if (r.getCell(1).value === 'DEMO-003') row = r; });
  row.getCell(colOf('prix_piece')).value = 5.25;
  row.getCell(colOf('ean_piece')).value = 5200000000998; // saisi comme un nombre dans Excel
  const xlsx = Buffer.from(await articles.xlsx.writeBuffer()).toString('base64');
  const imp = await call('admin', 'POST', '/admin/products/import', { xlsx });
  assert.equal(imp.status, 200);
  assert.deepEqual(imp.data.errors, []);
  const scan = (await call('jean', 'GET', '/scan/5200000000998')).data;
  assert.equal(scan.product.ref, 'DEMO-003');
  assert.equal(scan.product.units.find((u) => u.unit === 'piece').baseCents, 525);

  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('Clients').addRows([
    ['Numéro', 'Nom', 'TVA', 'Localité siège', 'Remise'],
    ['', 'Import SA', 'BE 0888.888.888', 'Wavre', 12.5],
    ['C00002', '', '', 'Ixelles', ''],
  ]);
  const ci = await call('admin', 'POST', '/admin/clients/import', { xlsx: Buffer.from(await wb.xlsx.writeBuffer()).toString('base64') });
  assert.deepEqual([ci.data.created, ci.data.updated, ci.data.errors.length], [1, 1, 0]);
  const found = (await call('admin', 'GET', '/clients?q=0888888888')).data.clients[0];
  assert.equal(found.discountPct, 12.5);
  assert.equal((await call('admin', 'GET', '/clients/2')).data.client.hq_city, 'Ixelles');
});

test('identifiants : suppression par un administrateur, commandes conservées', async () => {
  const users = (await call('admin', 'GET', '/admin/users')).data.users;
  const jean = users.find((u) => u.username === 'jean');
  const admin = users.find((u) => u.username === 'admin');
  assert.equal((await call('admin', 'DELETE', `/admin/users/${admin.id}`)).status, 400);
  assert.equal((await call('lea', 'DELETE', `/admin/users/${jean.id}`)).status, 403);
  assert.equal((await call('admin', 'DELETE', `/admin/users/${jean.id}`)).status, 200);
  assert.equal((await call('jean', 'GET', '/orders')).status, 401); // sa session est fermée
  assert.equal((await call('x', 'POST', '/login', { username: 'jean', password: 'jean-password' })).status, 401);
  const orders = (await call('admin', 'GET', '/orders')).data.orders;
  assert.equal(orders.length, 1);
  assert.equal(orders[0].userName, 'Jean');
});

test('implantations : liste au mètre, détail chiffré pour le client, gestion réservée à l\'administrateur', async () => {
  const list = (await call('lea', 'GET', '/implantations')).data.implantations;
  assert.deepEqual(list.map((x) => x.meters), [1, 2, 2, 3]);
  const one = list.find((x) => x.meters === 1);
  const d = (await call('lea', 'GET', `/implantations/${one.id}?client=2`)).data;
  assert.equal(d.lines.length, 5);
  assert.equal(d.unavailable.length, 0);
  assert.equal(d.lines[1].discountPct, 15); // remise du client 2
  assert.equal(d.totalCents, d.lines.reduce((s, l) => s + l.totalCents, 0));

  assert.equal((await call('lea', 'POST', '/admin/implantations', { name: 'x', meters: 1, items: [] })).status, 403);
  const bad = await call('admin', 'POST', '/admin/implantations', { name: 'Test', meters: '1,5', items: [{ ref: 'INCONNU', qty: 1 }] });
  assert.equal(bad.status, 400);
  const made = await call('admin', 'POST', '/admin/implantations', {
    name: 'Test', meters: '1,5', items: [{ ref: 'DEMO-010', qty: 3, unit: 'boite' }, { ref: 'DEMO-010', qty: 2, unit: 'palette' }],
  });
  assert.equal(made.status, 201);
  const t = (await call('lea', 'GET', `/implantations/${made.data.id}`)).data;
  assert.equal(t.implantation.meters, 1.5);
  assert.deepEqual([t.lines.length, t.unavailable.length], [1, 1]); // DEMO-010 n'existe pas en palette
  assert.equal((await call('admin', 'DELETE', `/admin/implantations/${made.data.id}`)).status, 200);
  assert.equal((await call('lea', 'GET', `/implantations/${made.data.id}`)).status, 404);
});

test('conditionnements : avantage affiché et conseil au délégué', async () => {
  const p = (await call('lea', 'GET', '/products/5')).data.product; // pièce 9,80 ; boîte de 10 à -5 %
  assert.equal(p.units.find((u) => u.unit === 'piece').saving, null);
  assert.equal(p.units.find((u) => u.unit === 'boite').saving.label, '-5 %');
  // pourcentage qui ne tombe pas rond : l'écart est donné en euros par pièce
  const odd = (await call('lea', 'GET', '/products/2')).data.product;
  assert.equal(odd.units.find((u) => u.unit === 'boite').saving.label, '-0,81 € par pièce');
  const near = (await call('lea', 'POST', '/quote', { clientId: 3, lines: [{ productId: 5, unit: 'piece', qty: 8 }] })).data.lines[0];
  assert.match(near.hint.text, /Ajoutez 2 pièces pour avoir le prix par boîte \(-5 %\)/);
  assert.deepEqual([near.hint.action.unit, near.hint.action.qty], ['boite', 1]);
  const multiple = (await call('lea', 'POST', '/quote', { clientId: 3, lines: [{ productId: 5, unit: 'piece', qty: 20 }] })).data.lines[0];
  assert.deepEqual([multiple.hint.action.unit, multiple.hint.action.qty], ['boite', 2]);
  const far = (await call('lea', 'POST', '/quote', { clientId: 3, lines: [{ productId: 5, unit: 'piece', qty: 3 }] })).data.lines[0];
  assert.equal(far.hint, null);
});

test('implantation : remise supplémentaire sur les articles du modèle seulement, groupe conservé dans la commande', async () => {
  const plan = (await call('admin', 'GET', '/admin/implantations')).data.implantations.find((x) => x.name === 'Électroportatif');
  const full = (await call('admin', 'GET', `/admin/implantations/${plan.id}`)).data.implantation;
  await call('admin', 'PUT', `/admin/implantations/${plan.id}`, { ...full, extraPct: 5 });
  const lines = [
    { productId: 21, unit: 'carton', qty: 1, implantationId: plan.id }, // dans le modèle
    { productId: 9, unit: 'piece', qty: 1, implantationId: plan.id },   // ajouté par le délégué
    { productId: 21, unit: 'carton', qty: 1 },                          // hors implantation
  ];
  const quote = (await call('lea', 'POST', '/quote', { clientId: 3, lines })).data;
  assert.deepEqual(quote.lines.map((l) => l.extraPct), [5, 0, 0]);
  assert.equal(quote.lines[0].netCents, Math.round(quote.lines[2].netCents * 0.95));
  assert.equal(quote.lines[0].implantationName, 'Électroportatif — 2 m');
  const made = await call('lea', 'POST', '/orders', { clientId: 3, lines: [...lines, { productId: 20, unit: 'carton', qty: 2 }] });
  assert.equal(made.status, 201);
  const saved = (await call('lea', 'GET', `/orders/${made.data.order.id}`)).data.lines;
  assert.deepEqual(saved.map((l) => l.implantationId), [plan.id, plan.id, null, null]);
  assert.equal(made.data.order.province, 'Namur');
});

test('crédit : commande refusée au-delà de la limite ou si le client est en attente', async () => {
  const before = (await call('lea', 'GET', '/clients/3')).data.credit;
  assert.ok(before.outstandingCents > 0);
  const big = [{ productId: 20, unit: 'carton', qty: 3 }];
  await call('admin', 'PUT', '/clients/3', { name: 'Outillage Exemple & Fils', creditLimitCents: before.outstandingCents + 10000 });
  const q1 = (await call('lea', 'POST', '/quote', { clientId: 3, lines: big })).data;
  assert.equal(q1.credit.blocked, true);
  assert.equal(q1.canOrder, false);
  const refused = await call('lea', 'POST', '/orders', { clientId: 3, lines: big });
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /Limite de crédit dépassée/);
  // un délégué ne peut pas lever la limite lui-même
  await call('lea', 'PUT', '/clients/3', { name: 'Outillage Exemple & Fils', creditLimitCents: null, onHold: false });
  assert.equal((await call('lea', 'POST', '/quote', { clientId: 3, lines: big })).data.credit.blocked, true);
  // la commande précédente est payée : la place se libère
  const open = (await call('admin', 'GET', '/orders?client=3')).data.orders[0];
  await call('admin', 'PATCH', `/admin/orders/${open.id}`, { paid: true });
  assert.equal((await call('lea', 'POST', '/quote', { clientId: 3, lines: big })).data.credit.blocked, false);
  await call('admin', 'PUT', '/clients/3', { name: 'Outillage Exemple & Fils', onHold: true });
  assert.match((await call('lea', 'POST', '/orders', { clientId: 3, lines: big })).data.error, /en attente/);
  await call('admin', 'PUT', '/clients/3', { name: 'Outillage Exemple & Fils', onHold: false, creditLimitCents: null });
});

test('facture, rappel, livraison signée', async () => {
  const o = (await call('admin', 'GET', '/orders?client=3')).data.orders[0];
  assert.equal((await call('lea', 'POST', `/admin/orders/${o.id}/invoice`)).status, 403);
  const inv = (await call('admin', 'POST', `/admin/orders/${o.id}/invoice`)).data.order;
  assert.match(inv.invoiceNumber, /^FAC-\d{4}-00001$/);
  assert.ok(inv.dueOn > inv.invoicedOn);
  assert.equal((await call('admin', 'POST', `/admin/orders/${o.id}/invoice`)).data.order.invoiceNumber, inv.invoiceNumber); // pas de second numéro
  assert.equal((await call('admin', 'GET', `/admin/orders/${o.id}/invoice.pdf`)).data.subarray(0, 5).toString(), '%PDF-');
  assert.equal((await call('admin', 'POST', `/admin/orders/${o.id}/reminder`)).status, 400); // déjà payée
  await call('admin', 'PATCH', `/admin/orders/${o.id}`, { paid: false });
  // sans e-mail configuré : le rappel est compté, et on sait qu'il n'est pas parti
  const manual = (await call('admin', 'POST', `/admin/orders/${o.id}/reminder`)).data;
  assert.deepEqual([manual.order.reminders, manual.emailed], [1, false]);
  assert.match(manual.reason, /pas configuré/);
  assert.equal((await call('admin', 'GET', `/admin/orders/${o.id}/reminder.pdf`)).data.subarray(0, 5).toString(), '%PDF-');

  // Livreur : ne prend pas de commande, voit la tournée, fait signer.
  await call('admin', 'POST', '/admin/users', { username: 'luc', name: 'Luc Livreur', password: 'luc-password', role: 'livreur' });
  assert.equal((await call('luc', 'POST', '/login', { username: 'luc', password: 'luc-password' })).status, 200);
  assert.equal((await call('luc', 'GET', '/clients')).status, 403);
  assert.equal((await call('luc', 'POST', '/quote', { clientId: 3, lines: [] })).status, 403);
  assert.equal((await call('luc', 'GET', '/deliveries')).data.deliveries.some((d) => d.id === o.id), false);
  await call('admin', 'PATCH', `/admin/orders/${o.id}`, { status: 'expediee' });
  const round = (await call('luc', 'GET', '/deliveries')).data.deliveries;
  assert.equal(round.find((d) => d.id === o.id).province, 'Namur');
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  assert.equal((await call('luc', 'POST', `/deliveries/${o.id}/proof`, { receivedBy: 'Dominique', signature: '' })).status, 400);
  assert.equal((await call('lea', 'POST', `/deliveries/${o.id}/proof`, { receivedBy: 'x', signature: png })).status, 403);
  assert.equal((await call('luc', 'POST', `/deliveries/${o.id}/proof`, { receivedBy: 'Dominique', signature: png })).status, 201);
  const done = (await call('admin', 'GET', `/orders/${o.id}`)).data;
  assert.equal(done.order.status, 'livree');
  assert.equal(done.hasProof, true);
  assert.equal((await call('admin', 'GET', `/orders/${o.id}/proof`)).data.proof.receivedBy, 'Dominique');
  assert.equal((await call('admin', 'GET', `/orders/${o.id}/delivery.pdf`)).data.subarray(0, 5).toString(), '%PDF-');
});

test('import Excel dans une catégorie choisie', async () => {
  const cat = (await call('admin', 'POST', '/admin/categories', { name: 'Nouveautés' })).data.id;
  const csv = 'ref;nom;categorie;prix\nNV-1;Article nouveau 1;Autre chose;10\nNV-2;Article nouveau 2;;12,5\n';
  const r = (await call('admin', 'POST', '/admin/products/import', { csv, categoryId: cat })).data;
  assert.equal(r.created, 2);
  const list = (await call('admin', 'GET', `/admin/products?category=${cat}`)).data.products;
  assert.deepEqual(list.map((p) => p.ref).sort(), ['NV-1', 'NV-2']);
  assert.equal((await call('admin', 'GET', '/categories')).data.categories.some((c) => c.name === 'Autre chose'), false);
});

test('note de crédit et relevé mensuel du délégué', async () => {
  const o = (await call('admin', 'GET', '/orders?client=3')).data.orders[0]; // facturée plus haut, prise par Léa
  const month = new Date().toISOString().slice(0, 7);
  assert.equal((await call('lea', 'POST', `/admin/orders/${o.id}/credit-note`, { amountCents: 1000 })).status, 403);
  assert.equal((await call('admin', 'POST', `/admin/orders/${o.id}/credit-note`, { amountCents: o.totalCents + 1 })).status, 400);
  const note = await call('admin', 'POST', `/admin/orders/${o.id}/credit-note`, { amountCents: 2500, reason: 'Retour' });
  assert.match(note.data.number, /^NC-\d{4}-00001$/);
  assert.equal((await call('admin', 'GET', `/orders/${o.id}`)).data.creditNotes.length, 1);

  const list = (await call('admin', 'GET', `/admin/statements?month=${month}`)).data.delegates;
  const lea = list.find((d) => d.name === 'Léa');
  assert.equal(lea.invoiceCount, 1);
  assert.equal(lea.invoicesCents, o.totalCents);
  assert.equal(lea.creditsCents, -2500);
  assert.equal(lea.totalCents, o.totalCents - 2500);
  assert.equal(list.find((d) => d.name === 'Jean').invoiceCount, 0); // sa commande n'est pas facturée
  const other = (await call('admin', 'GET', '/admin/statements?month=2020-01')).data.delegates;
  assert.equal(other.find((d) => d.name === 'Léa').totalCents, 0);
  const pdf = await call('admin', 'GET', `/admin/statements/pdf?month=${month}&name=${encodeURIComponent('Léa')}`);
  assert.equal(pdf.data.subarray(0, 5).toString(), '%PDF-');
  assert.equal((await call('lea', 'GET', `/admin/statements?month=${month}`)).status, 403);
});

test('rôle bureau : accès limités aux permissions accordées', async () => {
  await call('admin', 'POST', '/admin/users', { username: 'nina', name: 'Nina Bureau', password: 'nina-password', role: 'bureau', permissions: ['commandes', 'articles'] });
  assert.equal((await call('nina', 'POST', '/login', { username: 'nina', password: 'nina-password' })).status, 200);
  assert.deepEqual((await call('nina', 'GET', '/me')).data.user.permissions, ['commandes', 'articles']);
  assert.equal((await call('nina', 'GET', '/orders')).status, 200);
  assert.equal((await call('nina', 'GET', '/admin/products')).status, 200);
  assert.equal((await call('nina', 'GET', '/admin/statements')).status, 403);   // chiffres des délégués
  assert.equal((await call('nina', 'GET', '/admin/stats')).status, 403);
  assert.equal((await call('nina', 'GET', '/admin/users')).status, 403);
  assert.equal((await call('nina', 'PUT', '/admin/settings', { franco_cents: 1 })).status, 403);
  const o = (await call('admin', 'GET', '/orders')).data.orders[0];
  assert.equal((await call('nina', 'PATCH', `/admin/orders/${o.id}`, { paid: true })).status, 403); // pas d'accès factures
  // sans l'accès « clients », elle ne change pas une remise
  const c = (await call('nina', 'PUT', '/clients/4', { name: 'Matériaux Échantillon', discountPct: 50 })).data.client;
  assert.equal(c.discountPct, 0);
  // un compte « identifiants » ne crée pas de compte bureau ni admin
  await call('admin', 'PUT', `/admin/users/${(await call('admin', 'GET', '/admin/users')).data.users.find((u) => u.username === 'nina').id}`, { role: 'bureau', permissions: ['identifiants'] });
  assert.equal((await call('nina', 'POST', '/admin/users', { username: 'x1', password: 'x1-password', role: 'admin' })).status, 403);
  assert.equal((await call('nina', 'POST', '/admin/users', { username: 'x2', password: 'x2-password', role: 'delegue', commissionPct: 50 })).status, 201);
  assert.equal((await call('admin', 'GET', '/admin/users')).data.users.find((u) => u.username === 'x2').commissionPct, 0);
});

test('prix d\'achat : réservés à l\'accès « achats », jamais envoyés à l\'application', async () => {
  const p = (await call('admin', 'GET', '/admin/products/7')).data.product;
  p.units.find((u) => u.unit === 'piece').costCents = 600;
  await call('admin', 'PUT', '/admin/products/7', p);
  assert.equal((await call('admin', 'GET', '/admin/products/7')).data.product.units.find((u) => u.unit === 'piece').costCents, 600);
  const nina = (await call('admin', 'GET', '/admin/users')).data.users.find((u) => u.username === 'nina');
  await call('admin', 'PUT', `/admin/users/${nina.id}`, { role: 'bureau', permissions: ['articles'] });
  const seen = (await call('nina', 'GET', '/admin/products/7')).data.product;
  assert.equal('costCents' in seen.units[0], false);
  await call('nina', 'PUT', '/admin/products/7', { ...seen, name: seen.name + ' bis' }); // elle modifie la fiche sans effacer le prix d'achat
  assert.equal((await call('admin', 'GET', '/admin/products/7')).data.product.units.find((u) => u.unit === 'piece').costCents, 600);
  const quote = (await call('lea', 'POST', '/quote', { clientId: 4, lines: [{ productId: 7, unit: 'piece', qty: 1 }] })).data;
  assert.equal(JSON.stringify(quote).includes('cost'), false);
  assert.equal(JSON.stringify((await call('lea', 'GET', '/products/7')).data).includes('cost'), false);
});

test('rupture de stock : article signalé et non commandable, jusqu\'à la date de retour', async () => {
  await call('admin', 'POST', '/admin/products/8/stock', { out: true });
  assert.equal((await call('lea', 'GET', '/products/8')).data.product.outOfStock, true);
  const lines = [{ productId: 8, unit: 'boite', qty: 80 }];
  const quote = (await call('lea', 'POST', '/quote', { clientId: 4, lines })).data;
  assert.deepEqual([quote.lines[0].outOfStock, quote.canOrder], [true, false]);
  assert.match((await call('lea', 'POST', '/orders', { clientId: 4, lines })).data.error, /rupture de stock/);
  await call('admin', 'POST', '/admin/products/8/stock', { out: true, backOn: '2020-01-01' }); // date de retour passée
  assert.equal((await call('lea', 'GET', '/products/8')).data.product.outOfStock, false);
  await call('admin', 'POST', '/admin/products/8/stock', { out: false });
});

test('article retiré d\'une commande : total recalculé, délégué informé, non facturé', async () => {
  const made = (await call('lea', 'POST', '/orders', { clientId: 4, lines: [{ productId: 7, unit: 'piece', qty: 60 }, { productId: 20, unit: 'carton', qty: 2 }] })).data.order;
  const before = (await call('lea', 'GET', `/orders/${made.id}`)).data;
  const line = before.lines.find((l) => l.ref === 'DEMO-007');
  assert.equal((await call('lea', 'POST', `/admin/orders/${made.id}/lines/${line.id}/remove`, {})).status, 403);
  const r = (await call('admin', 'POST', `/admin/orders/${made.id}/lines/${line.id}/remove`, { reason: 'Rupture chez le fournisseur' })).data;
  assert.equal(r.order.totalCents, made.totalCents - line.totalCents);
  const after = (await call('lea', 'GET', `/orders/${made.id}`)).data;
  assert.deepEqual([after.order.removedCount, after.lines.find((l) => l.id === line.id).removedReason], [1, 'Rupture chez le fournisseur']);
  assert.ok(after.order.changedAt);
  await call('admin', 'POST', `/admin/orders/${made.id}/invoice`);
  assert.equal((await call('admin', 'POST', `/admin/orders/${made.id}/lines/${line.id}/restore`, {})).status, 400); // facturée
});

test('rappels automatiques par e-mail, tous les N jours après l\'échéance', async () => {
  const mail = require('../server/mail');
  process.env.SMTP_URL = 'json:';
  const o = (await call('admin', 'GET', '/orders?client=4')).data.orders[0];
  const past = (n) => new Date(Date.now() - n * 86400e3).toISOString().slice(0, 10);
  db.q('UPDATE orders SET due_on = ?, reminders = 0, last_reminder_on = ? WHERE id = ?').run(past(20), '', o.id);
  db.q("UPDATE orders SET paid_on = ? WHERE id != ? AND invoice_number != ''").run(past(1), o.id); // les autres factures sont réglées
  await call('admin', 'PUT', '/admin/settings', { reminder_auto: false, reminder_days: 15 });
  assert.equal(await app.locals.runAutoReminders(), 0); // désactivé
  await call('admin', 'PUT', '/admin/settings', { reminder_auto: true });
  assert.equal(await app.locals.runAutoReminders(), 1); // 20 jours de retard >= 15
  const sent = JSON.parse(mail.last.message);
  assert.match(sent.subject, /Rappel de paiement n° 1/);
  assert.equal(sent.to[0].address, 'info@materiaux-echantillon.example');
  assert.deepEqual(sent.attachments.map((a) => a.filename.slice(0, 6)), ['rappel', 'FAC-20']);
  assert.equal(await app.locals.runAutoReminders(), 0); // pas deux fois le même jour
  db.q('UPDATE orders SET last_reminder_on = ? WHERE id = ?').run(past(15), o.id);
  assert.equal(await app.locals.runAutoReminders(), 1); // 15 jours après le premier
  assert.equal((await call('admin', 'GET', `/orders/${o.id}`)).data.order.reminders, 2);
  const manual = (await call('admin', 'POST', `/admin/orders/${o.id}/reminder`)).data;
  assert.equal(manual.emailed, true);
  delete process.env.SMTP_URL;
});

test('statistiques : chiffre d\'affaires, coût d\'achat, commissions, charges et marge', async () => {
  const month = new Date().toISOString().slice(0, 7);
  const lea = (await call('admin', 'GET', '/admin/users')).data.users.find((u) => u.username === 'lea');
  await call('admin', 'PUT', `/admin/users/${lea.id}`, { commissionPct: 4 });
  await call('admin', 'POST', '/admin/charges', { month, label: 'Carburant', amountCents: 12000 });
  const st = (await call('admin', 'GET', `/admin/stats?period=${month}`)).data;
  const d = st.byDelegate.find((x) => x.name === 'Léa');
  assert.equal(d.commissionCents, Math.round(d.revenueCents * 0.04));
  assert.equal(st.revenueCents, st.invoicesCents - st.creditsCents);
  assert.equal(st.costCents, 600 * 60 * 0); // la ligne DEMO-007 (seule avec un prix d'achat) a été retirée
  assert.ok(st.linesWithoutCost > 0);
  assert.equal(st.chargesCents, 12000);
  assert.equal(st.marginCents, st.revenueCents - st.costCents - st.commissionsCents - 12000);
  assert.equal(st.byCategory.reduce((t, c) => t + c.revenueCents, 0), st.invoicesCents);
  const rel = (await call('admin', 'GET', `/admin/statements?month=${month}`)).data.delegates.find((x) => x.name === 'Léa');
  assert.equal(rel.commissionCents, Math.round(rel.totalCents * 0.04));
  assert.equal((await call('admin', 'GET', `/admin/stats?period=${month.slice(0, 4)}`)).data.revenueCents, st.revenueCents);
});

test('facture : communication structurée, QR de virement, logo ; photo d\'article envoyée', async () => {
  const { structuredRef, validIban, epcPayload } = require('../server/payment');
  // clé de contrôle : reste de la division par 97 des 10 premiers chiffres
  const ref = structuredRef('FAC-2026-00012');
  assert.equal(ref.digits.slice(0, 10), '2026000012');
  assert.equal(Number(ref.digits.slice(10)), 2026000012 % 97 || 97);
  assert.match(ref.display, /^\+\+\+\d{3}\/\d{4}\/\d{5}\+\+\+$/);
  assert.notEqual(structuredRef('FAC-2026-00013').digits, ref.digits); // propre à chaque facture
  assert.equal(validIban('BE68 5390 0754 7034'), true);
  assert.equal(epcPayload({ name: 'X', iban: 'BE68 5390 0754 7035', amountCents: 100 }), null); // IBAN faux : pas de QR
  assert.deepEqual(epcPayload({ name: 'Ma société', iban: 'be68 5390 0754 7034', amountCents: 149331, structured: ref.digits }).split('\n'),
    ['BCD', '002', '1', 'SCT', '', 'Ma société', 'BE68539007547034', 'EUR1493.31', '', ref.digits, '']);

  assert.equal((await call('admin', 'PUT', '/admin/settings', { company_iban: 'BE00 1234' })).status, 400);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  assert.equal((await call('admin', 'PUT', '/admin/settings', { company_logo: 'data:text/html;base64,PGI+' })).status, 400);
  assert.equal((await call('admin', 'PUT', '/admin/settings', { company_iban: 'BE68 5390 0754 7034', company_bic: 'GKCCBEBB', company_logo: png })).status, 200);
  const o = (await call('admin', 'GET', '/orders')).data.orders.find((x) => x.invoiceNumber);
  assert.equal(o.structuredRef, structuredRef(o.invoiceNumber).display);
  const plain = (await call('admin', 'GET', `/admin/orders/${o.id}/invoice.pdf`)).data;
  assert.equal(plain.subarray(0, 5).toString(), '%PDF-');
  await call('admin', 'PUT', '/admin/settings', { company_iban: '', company_logo: '' });
  assert.ok(plain.length > (await call('admin', 'GET', `/admin/orders/${o.id}/invoice.pdf`)).data.length + 500); // QR et logo en plus
  assert.equal((await call('admin', 'GET', `/orders?q=${o.invoiceNumber.toLowerCase()}`)).data.orders.length, 1); // recherche par n° de facture

  // photo d'article
  db.uploadDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'up-'));
  const appWithUploads = createApp(db).listen(0);
  const saved = base;
  base = `http://localhost:${appWithUploads.address().port}/api`;
  try {
    assert.equal((await call('lea', 'POST', '/admin/uploads', { dataUrl: png })).status, 403);
    assert.equal((await call('admin', 'POST', '/admin/uploads', { dataUrl: 'data:image/png;base64,QUJD' })).status, 400); // pas un vrai PNG
    const up = await call('admin', 'POST', '/admin/uploads', { dataUrl: png });
    assert.match(up.data.url, /^\/uploads\/[0-9a-f]{24}\.png$/);
    const p = (await call('admin', 'GET', '/admin/products/3')).data.product;
    await call('admin', 'PUT', '/admin/products/3', { ...p, imageUrl: up.data.url });
    assert.equal((await call('lea', 'GET', '/products/3')).data.product.imageUrl, up.data.url);
    const img = await fetch(base.replace('/api', '') + up.data.url);
    assert.equal(img.headers.get('content-type'), 'image/png');
  } finally {
    base = saved;
    appWithUploads.close();
  }
});

test('modèle Excel : une ligne par article, remises par conditionnement, remise maximale, promo, nouveauté', async () => {
  const ExcelJS = require('exceljs');
  const tpl = await call('admin', 'GET', '/admin/products/template');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(tpl.data);
  const head = wb.getWorksheet('Articles').getRow(1).values.slice(1);
  for (const c of ['ref', 'ean_piece', 'qte_carton', 'remise_palette', 'remise_max', 'promo_remise', 'photo', 'nouveau']) assert.ok(head.includes(c), c);
  assert.ok(wb.getWorksheet('Explications').rowCount > 20);

  const csv = 'ref;nom;categorie;prix_piece;ean_piece;qte_boite;remise_boite;ean_boite;qte_palette;prix_palette;remise_max;promo_remise;promo_qte_min;nouveau\n'
    + 'TPL-1;Clé plate 10 mm;Clés modèle;10;5200000001001;10;5;5200000001018;500;4000;20;40;10;oui\n'
    + 'TPL-2;Clé plate 12 mm;Clés modèle;12;;6;;;;;;;;non\n'       // boîte sans prix : ignorée sans erreur
    + 'TPL-3;Clé plate 14 mm;Clés modèle;;;8;10;;;;;;;\n';           // remise sans prix à la pièce : refusée
  const r = (await call('admin', 'POST', '/admin/products/import', { csv })).data;
  assert.equal(r.created, 2); // la ligne en erreur ne crée rien
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /Ligne 4 : remise_boite demande un prix_piece/);
  const id = (await call('admin', 'GET', '/admin/products?q=TPL-1')).data.products[0].id;
  const p = (await call('lea', 'GET', `/products/${id}`)).data.product;
  assert.deepEqual(p.units.map((u) => [u.unit, u.qty, u.baseCents]), [['piece', 1, 1000], ['boite', 10, 9500], ['palette', 500, 400000]]);
  assert.equal(p.units[1].saving.label, '-5 %');
  assert.equal(p.isNew, true);
  assert.equal((await call('lea', 'GET', '/scan/5200000001018')).data.unit, 'boite');
  assert.deepEqual((await call('lea', 'GET', '/products?new=1')).data.products.map((x) => x.ref), ['TPL-1']);
  // promo -40 % dès 10 pièces, mais remise maximale de l'article 20 % : le prix s'arrête au plafond
  const quote = (await call('lea', 'POST', '/quote', { clientId: 4, lines: [{ productId: id, unit: 'piece', qty: 10 }] })).data.lines[0];
  assert.deepEqual([quote.netCents, quote.discountPct, quote.capped], [800, 20, true]);
  // le fichier exporté se réimporte tel quel
  const again = (await call('admin', 'POST', '/admin/products/import', { xlsx: (await call('admin', 'GET', '/admin/products/export')).data.toString('base64') })).data;
  assert.deepEqual(again.errors, []);
  assert.equal((await call('lea', 'GET', `/products/${id}`)).data.product.units[1].baseCents, 9500);
});

test('catégorie désactivée : ses articles disparaissent de l\'application', async () => {
  const cats = (await call('admin', 'GET', '/categories?all=1')).data.categories;
  const cat = cats.find((c) => c.name === 'Clés modèle');
  const id = (await call('admin', 'GET', '/admin/products?q=TPL-2')).data.products[0].id;
  await call('admin', 'PUT', `/admin/categories/${cat.id}`, { name: cat.name, sort: cat.sort, active: false });
  assert.equal((await call('lea', 'GET', '/categories')).data.categories.some((c) => c.id === cat.id), false);
  assert.equal((await call('admin', 'GET', '/categories')).data.categories.some((c) => c.id === cat.id), false); // même pour un administrateur dans l'application
  assert.equal((await call('admin', 'GET', '/categories?all=1')).data.categories.find((c) => c.id === cat.id).active, false);
  assert.equal((await call('lea', 'GET', '/products?q=TPL-2')).data.products.length, 0);
  assert.equal((await call('lea', 'GET', `/products/${id}`)).status, 404);
  assert.equal((await call('lea', 'POST', '/quote', { clientId: 4, lines: [{ productId: id, unit: 'piece', qty: 1 }] })).data.lines.length, 0);
  await call('admin', 'PUT', `/admin/categories/${cat.id}`, { name: cat.name, sort: cat.sort, active: true });
  assert.equal((await call('lea', 'GET', '/products?q=TPL-2')).data.products.length, 1);
});

test('recommandations pour un client et actualités', async () => {
  const rec = (await call('lea', 'GET', '/clients/4/recommendations')).data.recommendations;
  assert.ok(rec.length > 0 && rec.length <= 6);
  assert.match(rec[0].reason, /Déjà commandé \d+ fois/);          // d'abord ses propres habitudes
  assert.ok(rec.some((x) => /autres? clients?/.test(x.reason)));  // complété par les achats des autres
  const first = rec[0].id;
  const without = (await call('lea', 'GET', `/clients/4/recommendations?exclude=${first}`)).data.recommendations;
  assert.equal(without.some((x) => x.id === first), false);      // déjà dans le panier : plus proposé
  assert.equal((await call('luc', 'GET', '/clients/4/recommendations')).status, 403);

  assert.equal((await call('lea', 'POST', '/admin/posts', { kind: 'information', title: 'x' })).status, 403);
  await call('admin', 'POST', '/admin/posts', { kind: 'information', title: 'Fermeture annuelle', body: 'Du 24/12 au 02/01.', date: '2026-12-20' });
  await call('admin', 'POST', '/admin/posts', { kind: 'prochainement', title: 'Nouvelle gamme 40 V', date: '2027-03-01' });
  const hidden = (await call('admin', 'POST', '/admin/posts', { kind: 'prochainement', title: 'Brouillon', active: false })).data.id;
  assert.deepEqual((await call('lea', 'GET', '/posts?kind=information')).data.posts.map((x) => x.title), ['Fermeture annuelle']);
  assert.deepEqual((await call('lea', 'GET', '/posts?kind=prochainement')).data.posts.map((x) => x.title), ['Nouvelle gamme 40 V']);
  assert.equal((await call('admin', 'DELETE', `/admin/posts/${hidden}`)).status, 200);
});
