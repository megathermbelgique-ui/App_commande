import { h, api, eur, frDate, frDay, pctText } from '/shared/ui.js';
import { ean13Svg } from '/shared/ean.js';

const root = document.getElementById('root');
let me = null;
let tab = 'commandes';

const UNITS = [['piece', 'Pièce'], ['boite', 'Boîte'], ['carton', 'Carton'], ['palette', 'Palette']];
const STATUSES = [['recue', 'Reçue'], ['preparation', 'En préparation'], ['expediee', 'Expédiée'], ['livree', 'Livrée'], ['annulee', 'Annulée']];

// Montants : saisie « 12,50 » <-> centimes
const euroIn = (cents) => (cents == null ? '' : (cents / 100).toFixed(2).replace('.', ','));
const euroOut = (text) => {
  const n = Number(String(text).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};
const num = (text) => Number(String(text).replace(',', '.')) || 0;

const f = (label, input) => h('label', { class: 'f' }, label, input);
const text = (value, attrs = {}) => h('input', { type: 'text', value: value ?? '', ...attrs });
const area = (value, rows = 3) => h('textarea', { rows, value: value ?? '' });
const check = (label, checked) => {
  const input = h('input', { type: 'checkbox', checked: !!checked });
  return { input, el: h('label', { class: 'check' }, input, label) };
};
const select = (options, value, attrs = {}) =>
  h('select', attrs, options.map(([v, label]) => h('option', { value: v ?? '', selected: String(v ?? '') === String(value ?? '') }, label)));

function table(headers, rows, emptyText = 'Aucun élément.') {
  return h('div', { class: 'tablewrap' }, h('table', {},
    h('thead', {}, h('tr', {}, headers.map((x) => (typeof x === 'string' ? h('th', {}, x) : h('th', { class: 'num' }, x.num))))),
    h('tbody', {}, rows.length ? rows : h('tr', {}, h('td', { class: 'empty', colspan: headers.length }, emptyText)))));
}

// Fenêtre d'édition. onSave() peut lever une erreur (affichée en bas de la fenêtre).
function modal(title, body, { onSave, saveLabel = 'Enregistrer', extra = [] } = {}) {
  const error = h('span', { class: 'error' });
  const save = onSave ? h('button', { class: 'btn primary', type: 'submit' }, saveLabel) : null;
  const dlg = h('dialog', {},
    h('form', { method: 'dialog', onsubmit: async (e) => {
      e.preventDefault();
      if (!onSave) return dlg.close();
      save.disabled = true;
      error.textContent = '';
      try {
        await onSave();
        dlg.close();
      } catch (err) {
        error.textContent = err.message;
        save.disabled = false;
      }
    } },
      h('div', { class: 'head' }, h('h3', {}, title)),
      h('div', { class: 'body' }, body),
      h('div', { class: 'foot' }, error, extra,
        h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, onSave ? 'Annuler' : 'Fermer'), save)));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  return dlg;
}

const oops = (e) => {
  if (e.status === 401) return login();
  modal('Action impossible', h('p', {}, e.message));
};

// Confirmation intégrée à la page.
function ask(text, okLabel = 'Confirmer') {
  return new Promise((resolve) => {
    let ok = false;
    const dlg = modal('Confirmation', h('p', { style: { whiteSpace: 'pre-line' } }, text), { saveLabel: okLabel, onSave: async () => { ok = true; } });
    dlg.addEventListener('close', () => resolve(ok));
  });
}

// Lit une image choisie sur l'ordinateur (PNG ou JPEG), la réduit si elle est grande, et la renvoie en « data URL ».
// Un PNG reste un PNG (fond transparent conservé), le reste devient un JPEG.
function readImage(file, maxSide) {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpeg)$/.test(file.type)) return reject(new Error('Choisissez une image PNG ou JPEG.'));
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Fichier illisible.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Image illisible.'));
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const cv = document.createElement('canvas');
        cv.width = Math.round(img.width * scale);
        cv.height = Math.round(img.height * scale);
        cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
        resolve(file.type === 'image/png' ? cv.toDataURL('image/png') : cv.toDataURL('image/jpeg', 0.85));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// Question avec un motif à saisir. Renvoie le texte, ou null si la personne annule.
function askText(title, help, initial = '') {
  return new Promise((resolve) => {
    let out = null;
    const input = text(initial, { required: true });
    const dlg = modal(title, [h('p', { class: 'muted' }, help), f('Motif (affiché au délégué et au client)', input)],
      { saveLabel: 'Confirmer', onSave: async () => { out = input.value.trim(); } });
    dlg.addEventListener('close', () => resolve(out));
  });
}

// Lien de téléchargement (PDF, Excel). Dans la page de démonstration, le fichier est fabriqué sur place.
const DEMO = window.__DEMO__;
function fileLink(cls, url, label) {
  if (!DEMO) return h('a', { class: cls, href: url }, label);
  return h('button', { class: cls, type: 'button', onclick: () => DEMO.download(url).catch(oops) }, label);
}

// ---------- Connexion ----------
function login(message = '') {
  me = null;
  const user = text('', { autocomplete: 'username', required: true });
  const pass = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const error = h('p', { class: 'error' }, message);
  root.replaceChildren(h('div', { class: 'login' }, h('form', { onsubmit: async (e) => {
    e.preventDefault();
    try {
      const r = await api('/login', { method: 'POST', body: { username: user.value, password: pass.value } });
      if (!['admin', 'bureau'].includes(r.user.role)) {
        await api('/logout', { method: 'POST' });
        throw new Error("Cette interface est réservée au bureau.");
      }
      me = r.user;
      shell();
    } catch (err) {
      error.textContent = err.message;
    }
  } },
    h('h1', {}, 'Administration des commandes'),
    f("Nom d'utilisateur", user), f('Mot de passe', pass), error,
    h('button', { class: 'btn primary', type: 'submit' }, 'Se connecter'),
    DEMO ? h('p', { class: 'muted' }, 'Démonstration : entrez n\'importe quel nom et mot de passe. Les modifications restent sur cet appareil.') : null)));
}

// ---------- Structure ----------
// Onglet : [libellé, écran, accès nécessaire]
const TABS = {
  commandes: ['Commandes', ordersTab, 'commandes'],
  factures: ['Factures et crédit', invoicesTab, 'factures'],
  releves: ['Relevés délégués', statementsTab, 'chiffres'],
  stats: ['Statistiques', statsTab, 'chiffres'],
  articles: ['Articles et prix', productsTab, 'articles'],
  categories: ['Catégories', categoriesTab, 'articles'],
  clients: ['Clients et remises', clientsTab, 'clients'],
  promos: ['Promos', promosTab, 'articles'],
  implantations: ['Implantations', implantationsTab, 'articles'],
  actualites: ['Actualités', postsTab, 'articles'],
  utilisateurs: ['Identifiants', usersTab, 'identifiants'],
  parametres: ['Paramètres', settingsTab, 'parametres'],
};
const can = (perm) => !!me && me.permissions.includes(perm);
let main;
function shell() {
  main = h('main', {});
  // Les écrans passent parfois « rien » (null) pour un bloc absent : on l'ignore au lieu de l'afficher.
  main.replaceChildren = (...nodes) => Element.prototype.replaceChildren.apply(main, nodes.flat(Infinity).filter((x) => x != null && x !== false));
  const allowed = Object.entries(TABS).filter(([, t]) => can(t[2]));
  if (!allowed.some(([key]) => key === tab)) tab = allowed[0]?.[0];
  const nav = h('nav', {}, allowed.map(([key, [label]]) =>
    h('button', { class: key === tab ? 'on' : '', onclick: () => { tab = key; shell(); } }, label)));
  root.replaceChildren(
    h('header', { class: 'bar' }, h('h1', {}, 'Commandes Bormann'), nav,
      h('div', { class: 'who' }, me.name || me.username,
        h('button', { onclick: async () => { await api('/logout', { method: 'POST' }).catch(() => {}); login(); } }, 'Déconnexion'))),
    main);
  if (!tab) return main.replaceChildren(h('p', { class: 'muted' }, "Aucun accès n'a encore été accordé à ce compte. Adressez-vous à un administrateur."));
  TABS[tab][1]().catch(oops);
}
const reload = () => TABS[tab][1]().catch(oops);

// ---------- Commandes ----------
const orderFilter = { status: 'recue', q: '' };
const ORDER_VIEWS = [['recue', 'Reçues'], ['preparation', 'En préparation'], ['expediee', 'Expédiées'], ['livree', 'Livrées'], ['annulee', 'Annulées'], ['', 'Toutes']];
const payChip = (o) => (!o.invoiceNumber ? h('span', { class: 'muted' }, 'Non facturée')
  : o.paidOn ? h('span', { class: 'chip st-livree' }, 'Payée')
  : o.late ? h('span', { class: 'chip st-annulee' }, `En retard${o.reminders ? ` · ${o.reminders} rappel${o.reminders > 1 ? 's' : ''}` : ''}`)
  : h('span', { class: 'chip st-preparation' }, `À payer le ${frDay(o.dueOn)}`));
async function ordersTab() {
  const params = new URLSearchParams(orderFilter);
  const [{ orders }, all] = await Promise.all([api('/orders?' + params), api('/orders')]);
  const count = (st) => all.orders.filter((o) => !st || o.status === st).length;
  const search = h('input', { type: 'search', placeholder: 'N° de commande, client, délégué…', value: orderFilter.q,
    onchange: () => { orderFilter.q = search.value; reload(); } });
  const row = (o) => h('tr', { class: 'click', onclick: () => orderModal(o.id).catch(oops) },
    h('td', {}, h('b', {}, o.number)),
    h('td', {}, frDate(o.createdAt)),
    h('td', {}, o.client.name, h('div', { class: 'muted' }, [o.client.number, o.client.del_city || o.client.hq_city].filter(Boolean).join(' · '))),
    h('td', {}, o.userName),
    h('td', { class: 'num' }, eur(o.totalCents)),
    h('td', {}, payChip(o)),
    h('td', { onclick: (e) => e.stopPropagation() },
      select(STATUSES, o.status, { onchange: async (e) => {
        await api(`/admin/orders/${o.id}`, { method: 'PATCH', body: { status: e.target.value } }).then(reload, oops);
      } })),
    h('td', { onclick: (e) => e.stopPropagation() },
      fileLink('btn small', `/api/orders/${o.id}/pdf?dl=1`, 'Télécharger')));
  const headers = ['N°', 'Date', 'Client', 'Délégué', { num: 'Total HT' }, 'Paiement', 'Statut', 'PDF'];
  // Commandes à livrer : regroupées par province pour préparer les tournées.
  const byProvince = ['recue', 'preparation', 'expediee'].includes(orderFilter.status);
  const provinces = [...new Set(orders.map((o) => o.province))].sort((a, b) => a.localeCompare(b, 'fr'));
  main.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', {}, 'Commandes'),
      search,
      fileLink('btn', '/api/admin/orders/export?' + params, 'Exporter en Excel'),
      h('button', { class: 'btn', onclick: reload }, 'Actualiser')),
    h('div', { class: 'subtabs' }, ORDER_VIEWS.map(([st, label]) =>
      h('button', { class: st === orderFilter.status ? 'on' : '', onclick: () => { orderFilter.status = st; reload(); } },
        label, h('span', {}, count(st))))),
    ...(byProvince && orders.length
      ? provinces.map((pr) => {
          const list = orders.filter((o) => o.province === pr);
          return h('section', { class: 'province' },
            h('h3', {}, pr, h('span', { class: 'muted' }, ` · ${list.length} commande${list.length > 1 ? 's' : ''} · ${eur(list.reduce((t, o) => t + o.totalCents, 0))} HT`)),
            table(headers, list.map(row)));
        })
      : [table(headers, orders.map(row), 'Aucune commande.')]));
}

async function orderModal(id) {
  const { order: o, lines, hasProof, creditNotes = [] } = await api(`/orders/${id}`);
  const proof = hasProof ? (await api(`/orders/${id}/proof`)).proof : null;
  const c = o.client;
  const hasDel = c.del_address || c.del_city;
  const vat = Math.round((o.totalCents * o.vatPct) / 100);
  // Articles libres d'abord, puis un bloc par implantation.
  const groups = [];
  for (const l of lines) {
    const key = l.implantationId || 0;
    let g = groups.find((x) => x.key === key);
    if (!g) groups.push((g = { key, name: l.implantationName, extra: l.extraPct, lines: [] }));
    if (l.removed) l.totalCents = 0;
    g.lines.push(l);
  }
  groups.sort((x, y) => (y.key === 0) - (x.key === 0));
  const editable = can('commandes') && !o.invoiceNumber && !['livree', 'annulee'].includes(o.status);
  const lineAction = (l, action, body) => async () => {
    if (action === 'remove') {
      const reason = await askText(`Retirer « ${l.name} » de la commande ?`, "L'article ne sera ni livré ni facturé, et n'est pas mis en reliquat. Le délégué le verra dans l'application.", 'Rupture de stock');
      if (reason === null) return;
      body = { reason };
    }
    try {
      const r = await api(`/admin/orders/${o.id}/lines/${l.id}/${action}`, { method: 'POST', body: body || {} });
      dlg.close();
      reload();
      await orderModal(id);
      if (action === 'remove') {
        modal('Article retiré', r.notice?.sent ? h('div', { class: 'notice ok' }, 'Le client a été prévenu par e-mail.')
          : h('div', { class: 'notice' }, h('b', {}, "Le client n'a pas été prévenu par e-mail. "), r.notice?.reason || '', ' Pensez à le prévenir.'));
      }
    } catch (e) {
      oops(e);
    }
  };
  const lineRow = (l) => h('tr', { class: l.removed ? 'removed' : '' },
    h('td', {}, l.ref), h('td', {}, l.name, l.removed ? h('div', { class: 'error' }, `Retiré : ${l.removedReason || 'non livré'}`) : null,
      editable ? h('div', {}, l.removed
        ? h('button', { class: 'btn small', type: 'button', onclick: lineAction(l, 'restore') }, 'Remettre dans la commande')
        : h('button', { class: 'btn small danger', type: 'button', onclick: lineAction(l, 'remove') }, 'Retirer (rupture)')) : null),
    h('td', { class: 'num' }, l.qty),
    h('td', {}, l.unitQty > 1 ? `${l.unitLabel} (${l.unitQty} pcs)` : l.unitLabel),
    h('td', { class: 'num' }, eur(l.netCents)),
    h('td', { class: 'num' }, [l.discountPct ? pctText(l.discountPct) + (l.promo ? ' promo' : '') : '', l.extraPct ? `+ ${pctText(l.extraPct)}` : ''].filter(Boolean).join(' ')),
    h('td', { class: 'num' }, eur(l.totalCents)));
  const rows = groups.flatMap((g) => [
    g.key ? h('tr', { class: 'grouprow' }, h('td', { colspan: 6 }, `Implantation ${g.name}`,
        g.extra ? ` — remise implantation ${pctText(g.extra)}` : ''), h('td', { class: 'num' }, eur(g.lines.reduce((t, l) => t + l.totalCents, 0))))
      : groups.length > 1 ? h('tr', { class: 'grouprow' }, h('td', { colspan: 7 }, 'Autres articles')) : null,
    ...g.lines.map(lineRow)]).filter(Boolean);
  let dlg;
  const gone = lines.filter((l) => l.removed);
  const act = (body, path = `/admin/orders/${o.id}`, method = 'PATCH') => async () => {
    try {
      await api(path, { method, body });
      dlg.close();
      reload();
      orderModal(id).catch(oops);
    } catch (e) {
      oops(e);
    }
  };
  dlg = modal(`Commande ${o.number}`, [
    h('p', { class: 'muted' }, `${frDate(o.createdAt)} · Délégué : ${o.userName} · ${o.province} · `, h('span', { class: `chip st-${o.status}` }, o.statusLabel)),
    h('div', { class: 'cols' },
      h('fieldset', {}, h('legend', {}, 'Client — siège social'), h('div', { class: 'addr' },
        [c.name, c.hq_address, `${c.hq_zip} ${c.hq_city}`.trim(), c.vat && `TVA : ${c.vat}`, c.number && `N° client : ${c.number}`, c.phone, c.email].filter(Boolean).join('\n'))),
      h('fieldset', {}, h('legend', {}, 'Livraison'), h('div', { class: 'addr' },
        [c.name, hasDel ? c.del_address : c.hq_address, (hasDel ? `${c.del_zip} ${c.del_city}` : `${c.hq_zip} ${c.hq_city}`).trim(),
          c.hours && `Horaires : ${c.hours}`, c.manager_name && `Contact : ${c.manager_name} ${c.manager_phone}`].filter(Boolean).join('\n')))),
    table(['Réf.', 'Désignation', { num: 'Qté' }, 'Unité', { num: 'PU HT' }, { num: 'Remise' }, { num: 'Total HT' }], rows),
    h('div', { class: 'totals' },
      h('div', {}, h('span', {}, 'Total HT'), h('span', {}, eur(o.totalCents))),
      h('div', {}, h('span', {}, `TVA ${pctText(o.vatPct)}`), h('span', {}, eur(vat))),
      h('div', { class: 'big' }, h('span', {}, 'Total TTC'), h('span', {}, eur(o.totalCents + vat)))),
    o.note ? h('div', { class: 'notice' }, h('b', {}, 'Remarque : '), o.note) : null,
    h('fieldset', {}, h('legend', {}, 'Facture et paiement'),
      o.invoiceNumber
        ? h('div', { class: 'toolbar', style: { margin: 0 } },
            h('span', {}, h('b', {}, o.invoiceNumber), ` du ${frDay(o.invoicedOn)} · échéance ${frDay(o.dueOn)} · `, payChip(o),
              o.structuredRef ? [h('br'), 'Communication structurée : ', h('b', {}, o.structuredRef)] : null,
              o.lastReminderOn ? ` · dernier rappel le ${frDay(o.lastReminderOn)}` : ''),
            fileLink('btn small', `/api/admin/orders/${o.id}/invoice.pdf?dl=1`, 'Facture PDF'),
            h('button', { class: 'btn small', type: 'button', onclick: () => creditNoteModal(o, () => { dlg.close(); reload(); orderModal(id).catch(oops); }) }, 'Note de crédit…'),
            o.paidOn ? h('button', { class: 'btn small', type: 'button', onclick: act({ paid: false }) }, 'Annuler le paiement')
              : [o.reminders ? fileLink('btn small', `/api/admin/orders/${o.id}/reminder.pdf?dl=1`, 'Lettre de rappel (PDF)') : null,
                 h('button', { class: 'btn small', type: 'button', onclick: () => sendReminder(o, () => { dlg.close(); reload(); orderModal(id).catch(oops); }) }, 'Envoyer un rappel'),
                 h('button', { class: 'btn small primary', type: 'button', onclick: act({ paid: true }) }, 'Marquer payée')])
        : h('div', { class: 'toolbar', style: { margin: 0 } }, h('span', { class: 'muted' }, 'Pas encore facturée.'),
            h('button', { class: 'btn small primary', type: 'button', onclick: act(undefined, `/admin/orders/${o.id}/invoice`, 'POST') }, 'Créer la facture'))),
    creditNotes.length ? h('fieldset', {}, h('legend', {}, 'Notes de crédit'),
      table(['N°', 'Date', 'Motif', { num: 'Montant HT' }], creditNotes.map((n) => h('tr', {},
        h('td', {}, h('b', {}, n.number)), h('td', {}, frDay(n.createdOn)), h('td', {}, n.reason || '—'), h('td', { class: 'num' }, `- ${eur(n.amountCents)}`))))) : null,
    h('fieldset', {}, h('legend', {}, 'Livraison'),
      proof
        ? [h('p', {}, 'Reçu par ', h('b', {}, proof.receivedBy), ` le ${frDate(proof.createdAt)}`, proof.userName ? ` · livreur : ${proof.userName}` : ''),
           h('div', { class: 'proof' },
             h('figure', {}, h('img', { src: proof.signature, alt: 'Signature du réceptionnaire' }), h('figcaption', {}, 'Signature')),
             proof.photo ? h('figure', {}, h('img', { src: proof.photo, alt: 'Photo prise à la livraison' }), h('figcaption', {}, 'Photo de la livraison')) : null)]
        : h('p', { class: 'muted' }, o.status === 'livree' ? 'Livrée, sans signature enregistrée.' : 'Pas encore livrée. Le livreur fera signer le client dans l\'application.'),
      h('div', {}, fileLink('btn small', `/api/orders/${o.id}/delivery.pdf?dl=1`, proof ? 'Bon de livraison signé (PDF)' : 'Bon de livraison (PDF)'))),
  ], { extra: [
    fileLink('btn', `/api/admin/orders/export?id=${o.id}`, 'Excel'),
    fileLink('btn primary', `/api/orders/${o.id}/pdf?dl=1`, 'Bon de commande PDF'),
  ] });
}

// Rappel de paiement : envoyé au client par e-mail si l'envoi est configuré, sinon la lettre est à télécharger.
async function sendReminder(o, after) {
  if (!(await ask(`Envoyer un rappel de paiement pour la facture ${o.invoiceNumber} (${o.client.name}) ?`, 'Envoyer le rappel'))) return;
  try {
    const r = await api(`/admin/orders/${o.id}/reminder`, { method: 'POST' });
    after();
    modal(`Rappel n° ${r.order.reminders} enregistré`, [
      r.emailed ? h('div', { class: 'notice ok' }, 'Le rappel est parti par e-mail au client, avec la lettre et la facture en pièces jointes.')
        : h('div', { class: 'notice' }, h('b', {}, "Aucun e-mail n'est parti. "), r.reason, ' Vous pouvez télécharger la lettre et l\'envoyer vous-même.'),
      h('div', {}, fileLink('btn', `/api/admin/orders/${o.id}/reminder.pdf?dl=1`, 'Télécharger la lettre de rappel (PDF)')),
    ]);
  } catch (e) {
    oops(e);
  }
}

function creditNoteModal(o, after) {
  const rest = o.totalCents - (o.creditedCents || 0);
  const amount = text('', { required: true, inputmode: 'decimal', placeholder: `au plus ${euroIn(rest)}` });
  const reason = text('', { placeholder: 'ex. retour de marchandise, erreur de prix' });
  modal(`Note de crédit sur ${o.invoiceNumber}`, [
    h('p', { class: 'muted' }, `Facture de ${eur(o.totalCents)} HT`, o.creditedCents ? `, déjà créditée de ${eur(o.creditedCents)}` : '',
      '. La note de crédit reçoit un numéro à la suite et ne peut plus être supprimée.'),
    h('div', { class: 'grid2' }, f('Montant HT à créditer (€) *', amount), f('Motif', reason)),
  ], { saveLabel: 'Créer la note de crédit', onSave: async () => {
    const cents = euroOut(amount.value);
    if (!cents) throw new Error('Montant invalide.');
    await api(`/admin/orders/${o.id}/credit-note`, { method: 'POST', body: { amountCents: cents, reason: reason.value } });
    after();
  } });
}

// ---------- Relevés mensuels des délégués ----------
let statementMonth = new Date().toISOString().slice(0, 7);
async function statementsTab() {
  const { month, delegates } = await api('/admin/statements?month=' + statementMonth);
  const picker = h('input', { type: 'month', value: month, onchange: () => { if (picker.value) { statementMonth = picker.value; reload(); } } });
  const link = (d, dl) => `/api/admin/statements/pdf?month=${month}&name=${encodeURIComponent(d.name)}${dl ? '&dl=1' : ''}`;
  main.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', {}, 'Relevés mensuels des délégués'), h('label', { class: 'check' }, 'Mois', picker)),
    table(['Délégué', { num: 'Clients facturés' }, { num: 'Factures' }, { num: 'Factures HT' }, { num: 'Notes de crédit HT' }, { num: 'Total HT' }, { num: 'Commission' }, 'Relevé'],
      delegates.map((d) => h('tr', {},
        h('td', {}, h('b', {}, d.name)), h('td', { class: 'num' }, d.clients), h('td', { class: 'num' }, d.invoiceCount),
        h('td', { class: 'num' }, eur(d.invoicesCents)), h('td', { class: 'num' }, d.creditsCents ? eur(d.creditsCents) : '—'),
        h('td', { class: 'num' }, h('b', {}, eur(d.totalCents))),
        h('td', { class: 'num' }, d.commissionPct ? `${eur(d.commissionCents)} (${pctText(d.commissionPct)})` : '—'),
        h('td', {}, fileLink('btn small primary', link(d, true), 'Télécharger le PDF')))), 'Aucun délégué.'),
    h('p', { class: 'muted', style: { marginTop: '12px' } },
      'Le relevé reprend, pour le mois choisi, les factures et les notes de crédit des commandes prises par le délégué, client par client, ',
      'avec le total de chaque client et le total général. Montants hors TVA. Une facture compte dans le mois de sa date de facture, ',
      'une note de crédit dans le mois où elle est créée.'));
}

// ---------- Statistiques : chiffre d'affaires, charges, marge ----------
// Couleurs des parts : ordre fixe, validé pour les daltoniens ; chaque part est aussi nommée et chiffrée dans la légende.
const SERIES = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17'];
const NS = 'http://www.w3.org/2000/svg';
function svg(tag, attrs, ...children) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...children);
  return el;
}
// Camembert avec légende chiffrée. parts : [{ label, value }] ; au-delà de 6 parts, les plus petites sont regroupées.
function pie(title, parts, { note } = {}) {
  let items = parts.filter((x) => x.value > 0).sort((a, b) => (b.fixed || 0) - (a.fixed || 0) || b.value - a.value);
  if (items.length > 6) {
    const rest = items.slice(5);
    items = [...items.slice(0, 5), { label: `Autres (${rest.length})`, value: rest.reduce((t, x) => t + x.value, 0) }];
  }
  const total = items.reduce((t, x) => t + x.value, 0);
  const box = h('figure', { class: 'pie' }, h('figcaption', {}, title));
  if (!total) {
    box.append(h('p', { class: 'muted' }, 'Rien à afficher sur cette période.'));
    return box;
  }
  const R = 90;
  const tip = h('div', { class: 'pietip', hidden: true });
  const g = svg('svg', { viewBox: '-100 -100 200 200', role: 'img', 'aria-label': `${title} : ${items.map((x) => `${x.label} ${Math.round((x.value / total) * 100)} %`).join(', ')}` });
  let angle = -Math.PI / 2;
  items.forEach((x, i) => {
    const share = x.value / total;
    const end = angle + share * 2 * Math.PI;
    const d = share > 0.9999
      ? `M0 ${-R}A${R} ${R} 0 1 1 -0.01 ${-R}Z`
      : `M0 0L${R * Math.cos(angle)} ${R * Math.sin(angle)}A${R} ${R} 0 ${share > 0.5 ? 1 : 0} 1 ${R * Math.cos(end)} ${R * Math.sin(end)}Z`;
    const slice = svg('path', { d, fill: SERIES[i], stroke: '#fff', 'stroke-width': 2, 'stroke-linejoin': 'round', tabindex: 0 });
    const show = () => { tip.hidden = false; tip.replaceChildren(h('b', {}, x.label), ` ${eur(x.value)} · ${pctText(Math.round(share * 1000) / 10)}`); };
    slice.addEventListener('pointerenter', show);
    slice.addEventListener('focus', show);
    slice.addEventListener('pointerleave', () => (tip.hidden = true));
    slice.addEventListener('blur', () => (tip.hidden = true));
    g.append(slice);
    angle = end;
  });
  box.append(h('div', { class: 'piebody' }, h('div', { class: 'piechart' }, g, tip),
    h('table', { class: 'pielegend' }, h('tbody', {}, items.map((x, i) => h('tr', {},
      h('td', {}, h('i', { style: { background: SERIES[i] } })), h('td', {}, x.label),
      h('td', { class: 'num' }, eur(x.value)), h('td', { class: 'num muted' }, pctText(Math.round((x.value / total) * 1000) / 10)))),
      h('tr', { class: 'sum' }, h('td', {}), h('td', {}, 'Total'), h('td', { class: 'num' }, eur(total)), h('td', {}))))));
  if (note) box.append(h('p', { class: 'muted' }, note));
  return box;
}

let statsPeriod = new Date().toISOString().slice(0, 7);
let statsMonth = statsPeriod;
async function statsTab() {
  const st = await api('/admin/stats?period=' + statsPeriod);
  const isYear = st.period.length === 4;
  const year = st.period.slice(0, 4);
  const monthPick = h('input', { type: 'month', value: isYear ? statsMonth : st.period, onchange: () => { if (monthPick.value) { statsPeriod = statsMonth = monthPick.value; reload(); } } });
  const tile = (label, value, sub, cls = '') => h('div', { class: `tile ${cls}` }, h('span', {}, label), h('b', {}, value), sub ? h('small', {}, sub) : null);
  const share = (c) => (st.revenueCents ? ` · ${pctText(Math.round((c / st.revenueCents) * 1000) / 10)} du CA` : '');
  const label = text('', { placeholder: 'ex. Loyer, carburant, salaires' });
  const amount = text('', { inputmode: 'decimal', placeholder: '0,00' });
  const margin = st.withCost ? st.marginCents : null;
  main.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', {}, 'Statistiques'),
      h('div', { class: 'subtabs', style: { margin: 0 } },
        h('button', { class: isYear ? '' : 'on', onclick: () => { statsPeriod = statsMonth; reload(); } }, 'Mois'),
        h('button', { class: isYear ? 'on' : '', onclick: () => { statsPeriod = year; reload(); } }, `Année ${year}`)),
      isYear ? null : h('label', { class: 'check' }, 'Mois', monthPick)),
    h('div', { class: 'tiles' },
      tile("Chiffre d'affaires facturé (HT)", eur(st.revenueCents), st.creditsCents ? `factures ${eur(st.invoicesCents)} − notes de crédit ${eur(st.creditsCents)}` : 'factures de la période'),
      st.withCost ? tile("Coût d'achat des marchandises", eur(st.costCents), share(st.costCents).slice(3)) : null,
      tile('Commissions des délégués', eur(st.commissionsCents), share(st.commissionsCents).slice(3)),
      tile('Autres charges', eur(st.chargesCents), share(st.chargesCents).slice(3)),
      st.withCost ? tile('Marge nette', eur(margin), share(margin).slice(3), margin < 0 ? 'neg' : 'pos') : null),
    st.withCost && st.linesWithoutCost ? h('div', { class: 'notice' }, h('b', {}, `${st.linesWithoutCost} ligne(s) facturée(s) sans prix d'achat `),
      `(${eur(st.revenueWithoutCostCents)} de chiffre) : leur coût est compté à zéro, la marge est donc surestimée. Complétez les prix d'achat dans « Articles et prix ».`) : null,
    h('div', { class: 'pies' },
      st.withCost
        ? pie("Où part le chiffre d'affaires", [
            { label: "Coût d'achat", value: st.costCents, fixed: 5 }, { label: 'Commissions', value: st.commissionsCents, fixed: 4 },
            { label: 'Autres charges', value: st.chargesCents, fixed: 3 }, { label: 'Marge nette', value: Math.max(0, margin), fixed: 2 }],
            { note: margin < 0 ? `Les charges dépassent le chiffre d'affaires de ${eur(-margin)} : la marge, négative, n'apparaît pas dans le camembert.` : '' })
        : pie('Charges', [{ label: 'Commissions', value: st.commissionsCents }, { label: 'Autres charges', value: st.chargesCents }]),
      pie('Détail des charges', [
        ...(st.withCost ? [{ label: "Coût d'achat", value: st.costCents }] : []), { label: 'Commissions', value: st.commissionsCents },
        ...Object.entries(st.charges.reduce((m, c) => ({ ...m, [c.label]: (m[c.label] || 0) + c.amountCents }), {})).map(([k, v]) => ({ label: k, value: v }))]),
      pie("Chiffre d'affaires par délégué", st.byDelegate.map((d) => ({ label: d.name, value: d.revenueCents }))),
      pie("Chiffre d'affaires par catégorie", st.byCategory.map((c) => ({ label: c.name, value: c.revenueCents })),
        { note: 'Avant notes de crédit.' })),
    h('div', { class: 'toolbar', style: { marginTop: '26px' } }, h('h2', {}, 'Commissions par délégué')),
    table(['Délégué', { num: 'Chiffre facturé HT' }, { num: 'Taux' }, { num: 'Commission' }], st.byDelegate.map((d) => h('tr', {},
      h('td', {}, h('b', {}, d.name)), h('td', { class: 'num' }, eur(d.revenueCents)), h('td', { class: 'num' }, d.commissionPct ? pctText(d.commissionPct) : '—'),
      h('td', { class: 'num' }, eur(d.commissionCents)))), 'Aucune facture sur cette période.'),
    h('div', { class: 'toolbar', style: { marginTop: '26px' } }, h('h2', {}, 'Autres charges'),
      isYear ? h('span', { class: 'muted' }, 'Passez en vue « Mois » pour ajouter une charge.') : [label, amount,
        h('button', { class: 'btn primary', onclick: () => api('/admin/charges', { method: 'POST', body: { month: st.period, label: label.value, amountCents: euroOut(amount.value) || 0 } }).then(reload, oops) }, 'Ajouter la charge')]),
    table([...(isYear ? ['Mois'] : []), 'Charge', { num: 'Montant' }, ''], st.charges.map((c) => h('tr', {},
      isYear ? h('td', {}, frDay(c.month)) : null, h('td', {}, c.label), h('td', { class: 'num' }, eur(c.amountCents)),
      h('td', { class: 'num' }, h('button', { class: 'btn small danger', onclick: async () => (await ask(`Supprimer la charge « ${c.label} » ?`, 'Supprimer')) && api(`/admin/charges/${c.id}`, { method: 'DELETE' }).then(reload, oops) }, 'Supprimer')))),
      'Aucune autre charge saisie.'),
    h('p', { class: 'muted', style: { marginTop: '12px' } },
      "Le chiffre d'affaires est celui des factures datées de la période, moins les notes de crédit. Le coût d'achat est celui enregistré sur l'article au moment de la commande. ",
      'La commission de chaque délégué est son taux appliqué à son chiffre facturé net. Montants hors TVA.'));
}

// ---------- Factures et crédit ----------
let invoiceView = 'open';
async function invoicesTab() {
  const [{ orders }, { clients }] = await Promise.all([api('/orders'), api('/admin/credit')]);
  const invoices = orders.filter((o) => o.invoiceNumber && o.status !== 'annulee');
  const views = { open: ['À payer', (o) => !o.paidOn], late: ['En retard', (o) => o.late], paid: ['Payées', (o) => o.paidOn], all: ['Toutes', () => true] };
  const list = invoices.filter(views[invoiceView][1]);
  const toBill = orders.filter((o) => !o.invoiceNumber && o.status !== 'annulee');
  const patch = (o, body) => () => api(`/admin/orders/${o.id}`, { method: 'PATCH', body }).then(reload, oops);
  main.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', {}, 'Factures et crédit')),
    h('div', { class: 'subtabs' }, Object.entries(views).map(([key, [label, test]]) =>
      h('button', { class: key === invoiceView ? 'on' : '', onclick: () => { invoiceView = key; reload(); } }, label, h('span', {}, invoices.filter(test).length)))),
    table(['Facture', 'Date', 'Échéance', 'Client', 'Commande', { num: 'Total TTC' }, 'État', 'Rappels', ''], list.map((o) =>
      h('tr', { class: 'click', onclick: () => orderModal(o.id).catch(oops) },
        h('td', {}, h('b', {}, o.invoiceNumber)), h('td', {}, frDay(o.invoicedOn)), h('td', {}, frDay(o.dueOn)),
        h('td', {}, o.client.name), h('td', {}, o.number), h('td', { class: 'num' }, eur(o.totalTtcCents)), h('td', {}, payChip(o)),
        h('td', {}, o.reminders ? `${o.reminders} · ${frDay(o.lastReminderOn)}` : '—'),
        h('td', { class: 'num', onclick: (e) => e.stopPropagation() },
          fileLink('btn small', `/api/admin/orders/${o.id}/invoice.pdf?dl=1`, 'PDF'), ' ',
          o.paidOn ? null : [h('button', { class: 'btn small', onclick: () => sendReminder(o, reload) }, 'Envoyer un rappel'), ' ',
            h('button', { class: 'btn small primary', onclick: patch(o, { paid: true }) }, 'Payée')]))), 'Aucune facture.'),
    toBill.length ? h('p', { class: 'muted', style: { margin: '12px 0 0' } },
      `${toBill.length} commande${toBill.length > 1 ? 's' : ''} pas encore facturée${toBill.length > 1 ? 's' : ''} : ouvrez la commande et choisissez « Créer la facture ».`) : null,
    h('div', { class: 'toolbar', style: { marginTop: '26px' } }, h('h2', {}, 'Encours par client')),
    table(['Client', { num: 'Encours TTC non payé' }, { num: 'Limite de crédit' }, { num: 'Disponible' }, 'Factures en retard', 'État'], clients.map((c) => {
      const over = c.limitCents != null && c.outstandingCents >= c.limitCents;
      return h('tr', {}, h('td', {}, h('b', {}, c.name), h('div', { class: 'muted' }, c.number)),
        h('td', { class: 'num' }, eur(c.outstandingCents)), h('td', { class: 'num' }, c.limitCents != null ? eur(c.limitCents) : '—'),
        h('td', { class: 'num' }, c.limitCents != null ? eur(Math.max(0, c.limitCents - c.outstandingCents)) : '—'),
        h('td', {}, c.late || '—'),
        h('td', {}, c.onHold ? h('span', { class: 'chip st-annulee' }, 'En attente') : over ? h('span', { class: 'chip st-annulee' }, 'Limite atteinte') : h('span', { class: 'chip st-livree' }, 'Peut commander')));
    }), 'Aucun encours.'),
    h('p', { class: 'muted', style: { marginTop: '12px' } },
      "L'encours compte toutes les commandes non annulées et non payées, TVA comprise. Un client ne peut plus commander si son encours plus la nouvelle commande dépasse sa limite, ",
      'ou s\'il est mis « en attente ». La limite et la mise en attente se règlent dans la fiche du client.'));
}

// ---------- Articles ----------
const productFilter = { q: '', category: '' };
async function productsTab() {
  const [{ products }, { categories }] = await Promise.all([
    api('/admin/products?' + new URLSearchParams(productFilter)), api('/categories?all=1')]);
  const search = h('input', { type: 'search', placeholder: 'Référence, nom, code-barres…', value: productFilter.q,
    onchange: () => { productFilter.q = search.value; reload(); } });
  const file = importInput('/admin/products/import', (r) => [
    `${r.created} article(s) créé(s), ${r.updated} mis à jour.`, r.promos ? ` ${r.promos} promo(s) mise(s) à jour.` : '',
    r.noPrice ? ` ${r.noPrice} ligne(s) sans prix : fiche conservée, pas de tarif.` : '']);
  main.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', {}, 'Articles et prix'), search,
      select([['', 'Toutes les catégories'], ...categories.map((c) => [c.id, c.name])], productFilter.category,
        { onchange: (e) => { productFilter.category = e.target.value; reload(); } }),
      file,
      h('button', { class: 'btn', onclick: importHelp }, 'Format du fichier'),
      fileLink('btn', '/api/admin/products/template', 'Modèle Excel'),
      fileLink('btn', '/api/admin/products/export', 'Exporter en Excel'),
      h('button', { class: 'btn', onclick: () => file.click() }, 'Importer un fichier Excel'),
      h('button', { class: 'btn primary', onclick: () => productModal(null, categories) }, 'Nouvel article')),
    table(['Référence', 'Code', 'Nom', 'Catégorie', { num: 'Prix pièce HT' }, 'État'], products.map((p) =>
      h('tr', { class: 'click' + (p.active ? '' : ' off'), onclick: () => productModal(p.id, categories).catch(oops) },
        h('td', {}, h('b', {}, p.ref)), h('td', {}, p.code), h('td', {}, p.name), h('td', {}, p.category || '—'),
        h('td', { class: 'num' }, p.priceCents != null ? eur(p.priceCents) : h('span', { class: 'chip' }, 'Sans prix')),
        h('td', {}, p.outOfStock ? h('span', { class: 'chip st-annulee' }, p.stockBackOn ? `Rupture jusqu'au ${frDay(p.stockBackOn)}` : 'Rupture') : p.active ? 'Actif' : 'Désactivé'))), 'Aucun article.'),
    products.length >= 300 ? h('p', { class: 'muted' }, 'Affichage limité à 300 articles : affinez la recherche.') : null);
}

// Bouton d'import : fichier Excel (.xlsx) ou CSV, envoyé au serveur puis compte rendu.
function importInput(url, summary, extra = {}) {
  const file = h('input', { type: 'file', accept: '.xlsx,.csv', hidden: true, onchange: async () => {
    const f = file.files[0];
    file.value = '';
    if (!f) return;
    try {
      let body;
      if (/\.csv$/i.test(f.name)) body = { csv: await f.text() };
      else if (/\.xlsx$/i.test(f.name)) {
        const bytes = new Uint8Array(await f.arrayBuffer());
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        body = { xlsx: btoa(bin) };
      } else throw new Error('Format non reconnu : choisissez un fichier .xlsx ou .csv (un ancien .xls doit être réenregistré en .xlsx).');
      const r = await api(url, { method: 'POST', body: { ...body, ...extra } });
      modal('Import terminé', [
        h('div', { class: 'notice ok' }, summary(r)),
        r.errors.length ? h('div', { class: 'notice' }, h('b', {}, `${r.errors.length} ligne(s) ignorée(s) :`), h('pre', {}, r.errors.join('\n'))) : null]);
      reload();
    } catch (e) {
      oops(e);
    }
  } });
  return file;
}

function importHelp() {
  modal('Format du fichier (Excel ou CSV)', [
    h('p', {}, 'Le plus simple : téléchargez le ', h('b', {}, 'Modèle Excel'), ' (deux exemples et une feuille « Explications »), remplissez-le, puis « Importer un fichier Excel ». ',
      '« Exporter en Excel » donne vos articles actuels dans ce même format, prêt à être corrigé et réimporté.'),
    h('p', {}, h('b', {}, 'Une ligne par article. '), 'Seule la colonne ', h('b', {}, 'ref'), ' est obligatoire ; une cellule vide ne modifie pas ce qui est déjà enregistré.'),
    h('ul', {},
      h('li', {}, h('b', {}, 'Fiche'), ' : ref, code, nom, categorie, description, caracteristiques, photo (adresse https)'),
      h('li', {}, h('b', {}, 'Pièce'), ' : prix_piece, ean_piece'),
      h('li', {}, h('b', {}, 'Boîte, carton, palette'), ' : qte_boite, puis prix_boite ', h('i', {}, 'ou'), ' remise_boite (en % du prix à la pièce), ean_boite — de même pour carton et palette'),
      h('li', {}, h('b', {}, 'Remise maximale'), ' : remise_max, le plafond de remise de l\'article'),
      h('li', {}, h('b', {}, 'Promo'), ' : promo_remise, promo_qte_min, promo_debut, promo_fin'),
      h('li', {}, h('b', {}, 'État'), ' : nouveau (oui/non), rupture (oui/non)'),
      can('achats') ? h('li', {}, h('b', {}, "Prix d'achat"), ' : prix_achat_piece') : null),
    h('p', { class: 'muted' }, "L'ancien format « une ligne par conditionnement » (colonnes unite, qte, prix, ean) reste accepté. Un fichier CSV avec ces mêmes noms de colonnes fonctionne aussi."),
  ], { extra: [fileLink('btn primary', '/api/admin/products/template', 'Télécharger le modèle Excel')] });
}

async function productModal(id, categories) {
  const p = id ? (await api(`/admin/products/${id}`)).product : { specs: [], units: [{ unit: 'piece', qty: 1, priceCents: 0, ean: '' }], active: true };
  const ref = text(p.ref, { required: true });
  const name = text(p.name, { required: true });
  const code = text(p.code, { placeholder: 'Code fournisseur' });
  const cat = select([['', '— Aucune —'], ...categories.map((c) => [c.id, c.name])], p.categoryId);
  const desc = area(p.description, 3);
  const specs = area(p.specs.map(([k, v]) => (v ? `${k}: ${v}` : k)).join('\n'), 6);
  const image = text(p.imageUrl, { placeholder: 'https://…' });
  const photoPreview = h('div', { class: 'photopreview' });
  const drawPhoto = () => photoPreview.replaceChildren(image.value
    ? h('img', { src: image.value, alt: 'Photo de l\'article', onerror: () => photoPreview.replaceChildren(h('span', { class: 'muted' }, 'Aperçu indisponible')) })
    : h('span', { class: 'muted' }, 'Pas de photo'));
  image.addEventListener('change', drawPhoto);
  const photoFile = h('input', { type: 'file', accept: 'image/png,image/jpeg', hidden: true, onchange: async () => {
    const file = photoFile.files[0];
    photoFile.value = '';
    if (!file) return;
    try {
      const { url } = await api('/admin/uploads', { method: 'POST', body: { dataUrl: await readImage(file, 1000) } });
      image.value = url;
      drawPhoto();
    } catch (e) {
      oops(e);
    }
  } });
  drawPhoto();
  const active = check('Article actif (visible dans l\'application)', p.active);
  const rows = UNITS.map(([unit, label]) => {
    const u = p.units.find((x) => x.unit === unit);
    const on = h('input', { type: 'checkbox', checked: !!u });
    const qty = h('input', { type: 'number', min: 1, value: u ? u.qty : unit === 'piece' ? 1 : '', disabled: unit === 'piece' });
    const price = text(u ? euroIn(u.priceCents) : '', { inputmode: 'decimal', placeholder: '0,00' });
    const ean = text(u?.ean, { placeholder: 'Code-barres' });
    const cost = text(u?.costCents != null ? euroIn(u.costCents) : '', { inputmode: 'decimal', placeholder: '0,00' });
    return { unit, label, on, qty, price, ean, cost, save: h('span', { class: 'unitsave' }), margin: h('span', { class: 'unitsave' }) };
  });
  // Écart de prix par pièce entre un conditionnement et la pièce : « -5 % » si le pourcentage tombe rond, sinon en euros.
  const drawSaves = () => {
    const base = rows.find((r) => r.on.checked && euroOut(r.price.value) > 0);
    const basePiece = base ? euroOut(base.price.value) / (Number(base.qty.value) || 1) : 0;
    for (const r of rows) {
      const cents = euroOut(r.price.value);
      const n = Number(r.qty.value) || 1;
      r.save.textContent = '';
      if (!r.on.checked || r === base || !basePiece || !cents || n <= (Number(base.qty.value) || 1)) continue;
      const pct = (1 - cents / n / basePiece) * 100;
      const diff = Math.round(basePiece - cents / n);
      if (pct < 0.05) { r.save.textContent = pct < -0.05 ? 'plus cher à la pièce' : ''; continue; }
      r.save.textContent = Math.abs(pct - Math.round(pct)) < 0.05 ? `-${Math.round(pct)} %` : `-${eur(diff)} par pièce`;
    }
  };
  // Marge du conditionnement, d'après le prix d'achat (visible avec l'accès « achats »).
  const drawMargins = () => {
    for (const r of rows) {
      const sell = euroOut(r.price.value);
      const buy = r.cost.value.trim() === '' ? null : euroOut(r.cost.value);
      r.margin.textContent = r.on.checked && sell && buy != null ? `${eur(sell - buy)} · ${pctText(Math.round((1 - buy / sell) * 1000) / 10)}` : '';
      r.margin.style.color = sell && buy != null && buy > sell ? 'var(--err)' : '';
    }
  };
  for (const r of rows) for (const el of [r.on, r.qty, r.price, r.cost]) el.addEventListener('input', () => { drawSaves(); drawMargins(); });
  drawSaves();
  drawMargins();
  const stockOut = check('En rupture de stock (ne peut plus être commandé)', p.stockOut);
  const isNew = check('Nouveauté (apparaît dans l\'onglet « Nouveautés » de l\'application)', p.isNew);
  const maxDisc = text(p.maxDiscountPct != null ? String(p.maxDiscountPct).replace('.', ',') : '', { inputmode: 'decimal', placeholder: 'Pas de plafond' });
  const stockBack = h('input', { type: 'date', value: p.stockBackOn || '' });
  const barcodes = h('div', { class: 'barcodes' });
  const drawBarcodes = () => barcodes.replaceChildren(...rows.filter((r) => r.on.checked).map((r) => {
    const svg = ean13Svg(r.ean.value.trim());
    return svg ? h('figure', {}, svg, h('figcaption', {}, r.label)) : null;
  }).filter(Boolean));
  drawBarcodes();
  modal(id ? `Article ${p.ref}` : 'Nouvel article', [
    h('div', { class: 'grid3' }, f('Référence *', ref), f('Code article', code), f('Catégorie', cat)),
    h('fieldset', {}, h('legend', {}, 'Photo'),
      h('div', { class: 'photorow' }, photoPreview,
        h('div', { class: 'grow' },
          h('div', { class: 'toolbar', style: { margin: 0 } }, photoFile,
            h('button', { class: 'btn', type: 'button', onclick: () => photoFile.click() }, 'Choisir une image (PNG ou JPEG)…'),
            h('button', { class: 'btn danger', type: 'button', onclick: () => { image.value = ''; drawPhoto(); } }, 'Retirer la photo')),
          f('ou adresse https d\'une photo en ligne', image)))),
    f('Nom *', name),
    f('Description', desc),
    f('Fiche technique — une caractéristique par ligne, « Nom: valeur » (une ligne sans « : » devient un sous-titre)', specs),
    h('fieldset', {}, h('legend', {}, 'Conditionnements et prix HT'),
      h('table', { class: 'units' },
        h('thead', {}, h('tr', {}, ['', 'Conditionnement', 'Nombre de pièces', 'Prix de vente HT (€)', 'Avantage', ...(can('achats') ? ["Prix d'achat HT (€)", 'Marge'] : []), 'Code-barres (EAN)'].map((x) => h('th', {}, x)))),
        h('tbody', {}, rows.map((r) => h('tr', {}, h('td', {}, r.on), h('td', {}, r.label), h('td', {}, r.qty), h('td', {}, r.price), h('td', {}, r.save),
          can('achats') ? [h('td', {}, r.cost), h('td', {}, r.margin)] : null,
          h('td', {}, r.ean))))),
      h('div', {}, h('button', { class: 'btn small', type: 'button', onclick: drawBarcodes }, 'Afficher les codes-barres')),
      barcodes,
      h('p', { class: 'muted' }, 'Les codes-barres EAN-13 valides s\'affichent ici : vous pouvez les scanner à l\'écran avec l\'application pour tester.')),
    h('fieldset', {}, h('legend', {}, 'Remise maximale et nouveauté'),
      h('div', { class: 'grid3' }, f('Remise maximale sur cet article (%)', maxDisc)),
      h('p', { class: 'muted' }, "Aucune remise (client, promo, implantation), seule ou cumulée, ne descend le prix sous ce plafond. Vide : pas de plafond."),
      isNew.el),
    h('fieldset', {}, h('legend', {}, 'Stock'), stockOut.el,
      h('div', { class: 'grid3' }, f('Retour prévu le (vide = durée indéterminée)', stockBack)),
      h('p', { class: 'muted' }, "En rupture, l'article reste visible dans l'application avec la mention « Rupture de stock », mais ne peut plus être ajouté au panier. À la date de retour, il redevient commandable tout seul.")),
    active.el,
  ], { onSave: async () => {
    const units = rows.filter((r) => r.on.checked).map((r) => {
      const priceCents = euroOut(r.price.value);
      if (priceCents == null || r.price.value.trim() === '') throw new Error(`Prix invalide pour « ${r.label} ».`);
      return { unit: r.unit, qty: Number(r.qty.value) || 1, priceCents, ean: r.ean.value.trim(),
        ...(can('achats') ? { costCents: r.cost.value.trim() === '' ? null : euroOut(r.cost.value) } : {}) };
    });
    const body = { ref: ref.value, code: code.value, name: name.value, categoryId: cat.value || null, description: desc.value, imageUrl: image.value,
      active: active.input.checked, units, stockOut: stockOut.input.checked, stockBackOn: stockBack.value,
      isNew: isNew.input.checked, maxDiscountPct: maxDisc.value.trim() === '' ? null : num(maxDisc.value),
      specs: specs.value.split('\n').map((l) => l.split(/:(.*)/s).slice(0, 2).map((x) => (x || '').trim())).filter((s) => s[0]).map((s) => [s[0], s[1] || '']) };
    await api(id ? `/admin/products/${id}` : '/admin/products', { method: id ? 'PUT' : 'POST', body });
    reload();
  } });
}

// ---------- Catégories ----------
async function categoriesTab() {
  const { categories } = await api('/categories?all=1');
  const name = text('', { placeholder: 'Nouvelle catégorie' });
  main.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', {}, 'Catégories'), name,
      h('button', { class: 'btn primary', onclick: async () => {
        await api('/admin/categories', { method: 'POST', body: { name: name.value, sort: categories.length } }).then(reload, oops);
      } }, 'Ajouter')),
    table(['Nom', 'Ordre d\'affichage', { num: 'Articles' }, "Visible dans l'application", ''], categories.map((c) => {
      const n = text(c.name);
      const s = h('input', { type: 'number', value: c.sort, style: { width: '90px' } });
      const catFile = importInput('/admin/products/import', (r) => `${r.created} article(s) créé(s), ${r.updated} mis à jour, tous rangés dans « ${c.name} ».`, { categoryId: c.id });
      const save = (active) => api(`/admin/categories/${c.id}`, { method: 'PUT', body: { name: n.value, sort: Number(s.value), active } }).then(reload, oops);
      const on = h('input', { type: 'checkbox', checked: c.active, 'aria-label': `Catégorie ${c.name} visible dans l'application`, onchange: () => save(on.checked) });
      const show = () => { productFilter.category = String(c.id); productFilter.q = ''; tab = 'articles'; shell(); };
      // Double-clic sur la ligne (hors champs et boutons) : ouvre les articles de cette catégorie.
      return h('tr', { class: 'dbl' + (c.active ? '' : ' off'), title: 'Double-cliquez pour voir les articles de cette catégorie',
        ondblclick: (e) => { if (!e.target.closest('input, button, label')) show(); } },
        h('td', {}, n), h('td', {}, s), h('td', { class: 'num' }, c.count),
        h('td', {}, h('label', { class: 'check' }, on, c.active ? 'Activée' : 'Désactivée')),
        h('td', { class: 'num' },
          h('button', { class: 'btn small', onclick: show }, 'Voir les articles'), ' ',
          catFile, h('button', { class: 'btn small', title: 'Tous les articles du fichier seront rangés dans cette catégorie', onclick: () => catFile.click() }, 'Importer un Excel ici'), ' ',
          h('button', { class: 'btn small', onclick: () => save(on.checked) }, 'Enregistrer'), ' ',
          h('button', { class: 'btn small danger', disabled: c.count > 0, title: c.count ? 'Catégorie non vide' : '',
            onclick: async () => (await ask(`Supprimer la catégorie « ${c.name} » ?`, 'Supprimer')) && api(`/admin/categories/${c.id}`, { method: 'DELETE' }).then(reload, oops) }, 'Supprimer')));
    })),
    h('p', { class: 'muted', style: { marginTop: '12px' } },
      "Double-cliquez sur une ligne pour ouvrir ses articles dans « Articles et prix ». Une catégorie désactivée disparaît de l'application avec tous ses articles ; ",
      'ils restent enregistrés et reviennent dès qu\'elle est réactivée.'));
}

// ---------- Clients ----------
let clientQuery = '';
async function clientsTab() {
  const [{ clients }, { users }] = await Promise.all([api('/clients?q=' + encodeURIComponent(clientQuery)), api('/admin/users')]);
  const search = h('input', { type: 'search', placeholder: 'Nom, TVA, n° client, ville…', value: clientQuery, onchange: () => { clientQuery = search.value; reload(); } });
  const clientFile = importInput('/admin/clients/import', (r) => `${r.created} client(s) créé(s), ${r.updated} mis à jour.`);
  const userName = (id) => users.find((u) => u.id === id)?.name || users.find((u) => u.id === id)?.username || 'Tous';
  main.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', {}, 'Clients et remises'), search,
      clientFile,
      fileLink('btn', '/api/admin/clients/export', 'Exporter en Excel'),
      h('button', { class: 'btn', onclick: () => clientFile.click() }, 'Importer un fichier Excel'),
      h('button', { class: 'btn primary', onclick: () => clientModal(null, users).catch(oops) }, 'Nouveau client')),
    table(['N°', 'Nom', 'TVA', 'Localité', 'Délégué', { num: 'Remise générale' }, 'État'], clients.map((c) =>
      h('tr', { class: 'click' + (c.active ? '' : ' off'), onclick: () => clientModal(c.id, users).catch(oops) },
        h('td', {}, c.number), h('td', {}, h('b', {}, c.name)), h('td', {}, c.vat), h('td', {}, `${c.hq_zip} ${c.hq_city}`),
        h('td', {}, userName(c.delegateId)), h('td', { class: 'num' }, pctText(c.discountPct)), h('td', {}, c.active ? 'Actif' : 'Désactivé'))),
      'Aucun client.'));
}

async function clientModal(id, users) {
  const [data, { categories }] = await Promise.all([id ? api(`/clients/${id}`) : { client: { active: true, discountPct: 0 }, discounts: [] }, api('/categories?all=1')]);
  const c = data.client;
  const inp = {};
  const t = (key, label, attrs) => f(label, (inp[key] = text(c[key], attrs)));
  const ta = (key, label, rows) => f(label, (inp[key] = area(c[key], rows)));
  const discount = text(String(c.discountPct ?? 0).replace('.', ','), { inputmode: 'decimal' });
  const franco = text(euroIn(c.francoCents), { inputmode: 'decimal', placeholder: 'Franco général' });
  const limit = text(euroIn(c.creditLimitCents), { inputmode: 'decimal', placeholder: 'Pas de limite' });
  const hold = check('Client en attente : plus aucune commande possible', c.onHold);
  const delegate = select([['', 'Tous les délégués'], ...users.filter((u) => u.active).map((u) => [u.id, u.name || u.username])], c.delegateId);
  const active = check('Client actif', c.active);
  const list = h('tbody', {});
  const lines = [];
  const addLine = (d = { kind: 'category', pct: '' }) => {
    const line = {};
    line.kind = select([['category', 'Catégorie'], ['product', 'Article']], d.kind, { onchange: () => draw() });
    line.cat = select(categories.map((x) => [x.id, x.name]), d.kind === 'category' ? d.targetId : '');
    line.ref = text(d.kind === 'product' ? (d.label || '').split(' — ')[0] : '', { placeholder: 'Référence article' });
    line.pct = text(d.pct === '' ? '' : String(d.pct).replace('.', ','), { inputmode: 'decimal', placeholder: '%' });
    line.target = h('td', {});
    line.row = h('tr', {}, h('td', {}, line.kind), line.target, h('td', {}, line.pct),
      h('td', {}, h('button', { class: 'btn small danger', type: 'button', onclick: () => { lines.splice(lines.indexOf(line), 1); line.row.remove(); } }, 'Retirer')));
    const draw = () => line.target.replaceChildren(line.kind.value === 'category' ? line.cat : line.ref);
    draw();
    lines.push(line);
    list.append(line.row);
  };
  (data.discounts || []).forEach(addLine);
  modal(id ? c.name : 'Nouveau client', [
    h('div', { class: 'grid3' }, t('name', 'Nom de la société *', { required: true }), t('vat', 'Numéro de TVA'), t('number', 'Numéro client', { placeholder: 'Automatique si vide' })),
    h('div', { class: 'cols' },
      h('fieldset', {}, h('legend', {}, 'Siège social'), t('hq_address', 'Rue et numéro'), h('div', { class: 'grid2' }, t('hq_zip', 'Code postal'), t('hq_city', 'Localité'))),
      h('fieldset', {}, h('legend', {}, 'Livraison (vide = siège social)'), t('del_address', 'Rue et numéro'), h('div', { class: 'grid2' }, t('del_zip', 'Code postal'), t('del_city', 'Localité')))),
    h('div', { class: 'grid3' }, t('phone', 'Téléphone'), t('email', 'E-mail'), t('hours', 'Horaires du magasin')),
    h('div', { class: 'grid2' }, t('manager_name', 'Gérant / responsable'), t('manager_phone', 'Téléphone du responsable')),
    h('div', { class: 'grid4' }, t('accounting_name', 'Contact comptabilité'), t('accounting_phone', 'Tél. comptabilité'), t('accounting_email', 'E-mail comptabilité'), t('iban', 'Compte bancaire (IBAN)')),
    ta('notes', 'Informations complémentaires', 2),
    h('fieldset', {}, h('legend', {}, 'Conditions commerciales'),
      h('div', { class: 'grid3' }, f('Remise générale (%)', discount), f('Franco spécifique (€ HT)', franco), f('Délégué attitré', delegate)),
      h('div', { class: 'grid3' }, f('Limite de crédit (€ TTC)', limit),
        f('Encours actuel (TTC, non payé)', text(data.credit ? euroIn(data.credit.outstandingCents) : '0,00', { disabled: true })), h('div', { style: { alignSelf: 'end', paddingBottom: '8px' } }, hold.el)),
      h('p', { class: 'muted' }, 'Remises particulières : la remise sur un article prime sur celle de sa catégorie, qui prime sur la remise générale.'),
      h('table', { class: 'units' }, h('thead', {}, h('tr', {}, ['Type', 'Catégorie / article', 'Remise (%)', ''].map((x) => h('th', {}, x)))), list),
      h('div', {}, h('button', { class: 'btn small', type: 'button', onclick: () => addLine() }, 'Ajouter une remise particulière'))),
    active.el,
  ], { onSave: async () => {
    const body = Object.fromEntries(Object.entries(inp).map(([k, el]) => [k, el.value]));
    body.discountPct = num(discount.value);
    body.francoCents = franco.value.trim() === '' ? null : euroOut(franco.value);
    body.delegateId = delegate.value || null;
    body.creditLimitCents = limit.value.trim() === '' ? null : euroOut(limit.value);
    body.onHold = hold.input.checked;
    body.active = active.input.checked;
    body.discounts = lines.map((l) => (l.kind.value === 'category'
      ? { kind: 'category', targetId: Number(l.cat.value), pct: num(l.pct.value) }
      : { kind: 'product', ref: l.ref.value.trim(), pct: num(l.pct.value) }));
    await api(id ? `/clients/${id}` : '/clients', { method: id ? 'PUT' : 'POST', body });
    reload();
  } });
}

// ---------- Promos ----------
async function promosTab() {
  const { promos } = await api('/admin/promos');
  main.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', {}, 'Promos'), h('button', { class: 'btn primary', onclick: () => promoModal(null) }, 'Nouvelle promo')),
    table(['Titre', 'Article', { num: 'Qté min. (pièces)' }, { num: 'Remise' }, 'Validité', 'État'], promos.map((p) =>
      h('tr', { class: 'click' + (p.active ? '' : ' off'), onclick: () => promoModal(p) },
        h('td', {}, h('b', {}, p.title)), h('td', {}, `${p.ref} — ${p.productName}`), h('td', { class: 'num' }, p.minQty),
        h('td', { class: 'num' }, pctText(p.discountPct)),
        h('td', {}, [p.startsOn && `du ${frDay(p.startsOn)}`, p.endsOn && `au ${frDay(p.endsOn)}`].filter(Boolean).join(' ') || 'Sans limite'),
        h('td', {}, p.active ? 'Active' : 'Désactivée'))), 'Aucune promo.'));
}
function promoModal(p) {
  const d = p || { active: true, minQty: 1 };
  const title = text(d.title, { required: true });
  const ref = text(d.ref, { required: true, placeholder: 'Référence exacte' });
  const desc = area(d.description, 2);
  const min = h('input', { type: 'number', min: 1, value: d.minQty });
  const pct = text(d.discountPct != null ? String(d.discountPct).replace('.', ',') : '', { inputmode: 'decimal', required: true });
  const from = h('input', { type: 'date', value: d.startsOn || '' });
  const to = h('input', { type: 'date', value: d.endsOn || '' });
  const active = check('Promo active', d.active);
  modal(p ? 'Modifier la promo' : 'Nouvelle promo', [
    h('div', { class: 'grid2' }, f('Titre *', title), f('Référence de l\'article *', ref)),
    f('Description', desc),
    h('div', { class: 'grid4' }, f('Quantité minimum (pièces)', min), f('Remise (%)', pct), f('Début', from), f('Fin', to)),
    h('p', { class: 'muted' }, 'La promo remplace la remise du client quand elle est plus avantageuse ; les deux ne se cumulent pas.'),
    active.el,
  ], {
    onSave: async () => {
      const body = { title: title.value, ref: ref.value.trim(), description: desc.value, minQty: Number(min.value), discountPct: num(pct.value),
        startsOn: from.value, endsOn: to.value, active: active.input.checked };
      await api(p ? `/admin/promos/${p.id}` : '/admin/promos', { method: p ? 'PUT' : 'POST', body });
      reload();
    },
    extra: p ? [h('button', { class: 'btn danger', type: 'button', onclick: async (e) => {
      const dlg = e.target.closest('dialog');
      if (!(await ask('Supprimer cette promo ?', 'Supprimer'))) return;
      await api(`/admin/promos/${p.id}`, { method: 'DELETE' }).catch(oops);
      dlg.close();
      reload();
    } }, 'Supprimer')] : [],
  });
}

// ---------- Actualités : « Prochainement » et « Informations » de l'application ----------
const POST_KINDS = [['prochainement', 'Prochainement'], ['information', 'Informations']];
async function postsTab() {
  const [{ posts }, { products }] = await Promise.all([api('/admin/posts'), api('/products?new=1')]);
  main.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', {}, 'Actualités de l\'application'),
      h('button', { class: 'btn primary', onclick: () => postModal(null) }, 'Nouvelle actualité')),
    POST_KINDS.map(([kind, label]) => [h('h3', { style: { margin: '18px 0 8px' } }, label),
      table(['Titre', 'Date', 'Texte', 'État'], posts.filter((p) => p.kind === kind).map((p) =>
        h('tr', { class: 'click' + (p.active ? '' : ' off'), onclick: () => postModal(p) },
          h('td', {}, h('b', {}, p.title)), h('td', {}, p.date ? frDay(p.date) : '—'), h('td', { class: 'muted' }, p.body.slice(0, 90)),
          h('td', {}, p.active ? 'Publiée' : 'Masquée'))), 'Rien pour le moment.')]),
    h('h3', { style: { margin: '18px 0 8px' } }, `Nouveautés (${products.length})`),
    h('p', { class: 'muted' }, "L'onglet « Nouveautés » de l'application liste les articles cochés « Nouveauté » dans leur fiche (ou « nouveau = oui » dans le fichier Excel). ",
      products.length ? `Actuellement : ${products.slice(0, 8).map((p) => p.ref).join(', ')}${products.length > 8 ? '…' : ''}.` : 'Aucun article ne l\'est pour le moment.'));
}
function postModal(p) {
  const d = p || { kind: 'information', active: true, date: new Date().toISOString().slice(0, 10) };
  const kind = select(POST_KINDS, d.kind);
  const title = text(d.title, { required: true });
  const body = area(d.body, 6);
  const date = h('input', { type: 'date', value: d.date || '' });
  const image = text(d.imageUrl, { placeholder: 'https://… ou image choisie ci-dessous' });
  const active = check('Publiée dans l\'application', d.active);
  const file = h('input', { type: 'file', accept: 'image/png,image/jpeg', hidden: true, onchange: async () => {
    const f0 = file.files[0];
    file.value = '';
    if (!f0) return;
    try {
      image.value = (await api('/admin/uploads', { method: 'POST', body: { dataUrl: await readImage(f0, 1200) } })).url;
    } catch (e) {
      oops(e);
    }
  } });
  modal(p ? 'Modifier l\'actualité' : 'Nouvelle actualité', [
    h('div', { class: 'grid3' }, f('Onglet', kind), f('Date (annoncée, ou du message)', date)),
    f('Titre *', title), f('Texte', body),
    h('div', { class: 'toolbar', style: { margin: 0 } }, file, h('button', { class: 'btn', type: 'button', onclick: () => file.click() }, 'Choisir une image (PNG ou JPEG)…')),
    f('Image', image),
    active.el,
  ], {
    onSave: async () => {
      await api(p ? `/admin/posts/${p.id}` : '/admin/posts', { method: p ? 'PUT' : 'POST',
        body: { kind: kind.value, title: title.value, body: body.value, date: date.value, imageUrl: image.value, active: active.input.checked } });
      reload();
    },
    extra: p ? [h('button', { class: 'btn danger', type: 'button', onclick: async (e) => {
      const dlg = e.target.closest('dialog');
      if (!(await ask('Supprimer cette actualité ?', 'Supprimer'))) return;
      await api(`/admin/posts/${p.id}`, { method: 'DELETE' }).catch(oops);
      dlg.close();
      reload();
    } }, 'Supprimer')] : [],
  });
}

// ---------- Implantations ----------
const metersText = (m) => String(m).replace('.', ',') + ' m';
async function implantationsTab() {
  const { implantations } = await api('/admin/implantations');
  main.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', {}, 'Implantations'),
      h('button', { class: 'btn primary', onclick: () => implantationModal(null).catch(oops) }, 'Nouvelle implantation')),
    table(['Nom', { num: 'Longueur' }, { num: 'Références' }, { num: 'Remise suppl.' }, 'État'], implantations.map((m) =>
      h('tr', { class: 'click' + (m.active ? '' : ' off'), onclick: () => implantationModal(m.id).catch(oops) },
        h('td', {}, h('b', {}, m.name)), h('td', { class: 'num' }, metersText(m.meters)), h('td', { class: 'num' }, m.count), h('td', { class: 'num' }, m.extraPct ? pctText(m.extraPct) : '—'),
        h('td', {}, m.active ? 'Active' : 'Désactivée'))), 'Aucune implantation.'),
    h('p', { class: 'muted', style: { marginTop: '12px' } },
      "Une implantation est l'assortiment type pour un linéaire d'une longueur donnée. Dans l'application, le délégué entre le nombre de mètres ",
      'et retrouve la liste correspondante, qu\'il ajoute au panier en une fois. Plusieurs implantations peuvent avoir la même longueur (une par gamme).'));
}
async function implantationModal(id) {
  const m = id ? (await api(`/admin/implantations/${id}`)).implantation : { active: true, items: [] };
  const name = text(m.name, { required: true, placeholder: 'ex. Outillage à main' });
  const len = text(m.meters != null ? String(m.meters).replace('.', ',') : '', { required: true, inputmode: 'decimal', placeholder: 'ex. 2' });
  const extra = text(m.extraPct ? String(m.extraPct).replace('.', ',') : '', { inputmode: 'decimal', placeholder: '0' });
  const items = area(m.items.map((i) => [i.ref, i.qty, i.unit].join(' ; ')).join('\n'), 14);
  const active = check('Implantation active (visible dans l\'application)', m.active);
  const units = { '': 'piece', piece: 'piece', pieces: 'piece', pc: 'piece', pce: 'piece', boite: 'boite', boites: 'boite', carton: 'carton', cartons: 'carton', palette: 'palette', palettes: 'palette' };
  const plain = (v) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  modal(id ? `Implantation ${m.name} — ${metersText(m.meters)}` : 'Nouvelle implantation', [
    h('div', { class: 'grid3' }, f('Nom *', name), f('Longueur du linéaire (mètres) *', len), f('Remise supplémentaire (%)', extra)),
    h('p', { class: 'muted' }, 'La remise supplémentaire s\'ajoute à la remise du client, uniquement sur les articles de cette liste commandés via l\'implantation.'),
    f('Articles — un par ligne : référence ; quantité ; unité', items),
    h('p', { class: 'muted' }, 'Unité : piece (par défaut), boite, carton ou palette. Vous pouvez coller directement trois colonnes copiées depuis Excel. ',
      'Le code article à 6 chiffres est accepté à la place de la référence.'),
    id && m.items.length ? h('details', {}, h('summary', {}, `Voir les ${m.items.length} articles avec leur nom`),
      table(['Référence', 'Nom', { num: 'Qté' }, 'Unité'], m.items.map((i) => h('tr', {}, h('td', {}, i.ref), h('td', {}, i.name), h('td', { class: 'num' }, i.qty), h('td', {}, i.unit))))) : null,
    active.el,
  ], {
    onSave: async () => {
      const list = [];
      items.value.split('\n').forEach((line, i) => {
        const parts = line.split(/[;\t]/).map((x) => x.trim());
        if (!parts[0]) return;
        const unit = units[plain(parts[2] || '')];
        if (!unit) throw new Error(`Ligne ${i + 1} : unité inconnue « ${parts[2]} ».`);
        const qty = parts[1] === undefined || parts[1] === '' ? 1 : Number(parts[1].replace(',', '.'));
        if (!(qty >= 1) || !Number.isInteger(qty)) throw new Error(`Ligne ${i + 1} : quantité invalide « ${parts[1]} ».`);
        list.push({ ref: parts[0], qty, unit });
      });
      if (!list.length) throw new Error('Ajoutez au moins un article.');
      await api(id ? `/admin/implantations/${id}` : '/admin/implantations', { method: id ? 'PUT' : 'POST',
        body: { name: name.value, meters: num(len.value), extraPct: num(extra.value), active: active.input.checked, items: list } });
      reload();
    },
    extra: id ? [h('button', { class: 'btn danger', type: 'button', onclick: async (e) => {
      const dlg = e.target.closest('dialog');
      if (!(await ask(`Supprimer l'implantation « ${m.name} — ${metersText(m.meters)} » ?`, 'Supprimer'))) return;
      await api(`/admin/implantations/${id}`, { method: 'DELETE' }).catch(oops);
      dlg.close();
      reload();
    } }, 'Supprimer')] : [],
  });
}

// ---------- Utilisateurs ----------
const ROLE_NAMES = { admin: 'Administrateur', bureau: 'Bureau', livreur: 'Livreur', delegue: 'Délégué' };
let PERMISSION_NAMES = {};
async function usersTab() {
  const { users, permissions } = await api('/admin/users');
  PERMISSION_NAMES = permissions;
  main.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', {}, 'Identifiants'), h('button', { class: 'btn primary', onclick: () => userModal(null) }, 'Nouvel identifiant')),
    table(["Nom d'utilisateur", 'Nom', 'Rôle', 'Accès', { num: 'Commission' }, 'État'], users.map((u) =>
      h('tr', { class: 'click' + (u.active ? '' : ' off'), onclick: () => userModal(u) },
        h('td', {}, h('b', {}, u.username)), h('td', {}, u.name), h('td', {}, ROLE_NAMES[u.role] || u.role),
        h('td', { class: 'muted' }, u.role === 'admin' ? 'Tous' : u.role === 'bureau' ? (u.permissions.map((k) => permissions[k].split(',')[0]).join(' · ') || 'Aucun') : 'Application'),
        h('td', { class: 'num' }, u.commissionPct ? pctText(u.commissionPct) : '—'),
        h('td', {}, u.active ? 'Actif' : 'Désactivé')))),
    h('p', { class: 'muted', style: { marginTop: '12px' } },
      "Délégués et livreurs utilisent l'application. Un compte « Bureau » accède à cette interface, uniquement aux parties cochées dans sa fiche. ",
      "L'administrateur a tous les accès ; lui seul crée les comptes du bureau, règle leurs accès et les commissions."));
}
function userModal(u) {
  const admin = me.role === 'admin';
  const username = text(u?.username, { required: true, disabled: !!u });
  const name = text(u?.name);
  const roles = [['delegue', 'Délégué (prise de commandes)'], ['livreur', 'Livreur (tournée et signatures)'],
    ...(admin ? [['bureau', 'Bureau (interface PC, accès choisis)'], ['admin', 'Administrateur (tous les accès)']] : [])];
  const role = select(roles, u?.role || 'delegue', { onchange: () => draw() });
  const pass = h('input', { type: 'password', autocomplete: 'new-password', required: !u, minlength: 8, placeholder: u ? 'Laisser vide pour ne pas changer' : '8 caractères minimum' });
  const active = check('Compte actif', u ? u.active : true);
  const commission = text(u?.commissionPct ? String(u.commissionPct).replace('.', ',') : '', { inputmode: 'decimal', placeholder: '0' });
  const perms = Object.entries(PERMISSION_NAMES).map(([key, label]) => ({ key, ...check(label, u?.role === 'bureau' && u.permissions.includes(key)) }));
  const permBox = h('fieldset', {}, h('legend', {}, 'Accès accordés dans l\'interface PC'), perms.map((x) => x.el));
  const commBox = f('Commission sur le chiffre facturé (%)', commission);
  const draw = () => { permBox.hidden = role.value !== 'bureau'; commBox.hidden = !admin || role.value !== 'delegue'; };
  draw();
  modal(u ? `Identifiant ${u.username}` : 'Nouvel identifiant', [
    h('div', { class: 'grid2' }, f("Nom d'utilisateur *", username), f('Nom complet', name)),
    h('div', { class: 'grid2' }, f('Rôle', role), f(u ? 'Nouveau mot de passe' : 'Mot de passe *', pass)),
    permBox, commBox,
    u ? active.el : null,
  ], { onSave: async () => {
    const body = { username: username.value, name: name.value, role: role.value, active: active.input.checked,
      permissions: perms.filter((x) => x.input.checked).map((x) => x.key), commissionPct: role.value === 'delegue' ? num(commission.value) : 0 };
    if (pass.value) body.password = pass.value;
    await api(u ? `/admin/users/${u.id}` : '/admin/users', { method: u ? 'PUT' : 'POST', body });
    reload();
  }, extra: u && u.id !== me.id ? [h('button', { class: 'btn danger', type: 'button', onclick: async (e) => {
    const dlg = e.target.closest('dialog');
    if (!(await ask(`Supprimer définitivement l'identifiant « ${u.username} » ?\nSes commandes et ses clients sont conservés.`, 'Supprimer'))) return;
    try {
      await api(`/admin/users/${u.id}`, { method: 'DELETE' });
      dlg.close();
      reload();
    } catch (err) {
      oops(err);
    }
  } }, 'Supprimer cet identifiant')] : [] });
}

// ---------- Paramètres ----------
async function settingsTab() {
  const { settings: s, mailConfigured } = await api('/admin/settings');
  const remAuto = check('Envoyer les rappels automatiquement par e-mail', s.reminder_auto === '1');
  const remDays = h('input', { type: 'number', min: 1, value: s.reminder_days ?? 15 });
  const franco = text(euroIn(Number(s.franco_cents)), { inputmode: 'decimal' });
  const blocking = check('Empêcher l\'envoi d\'une commande tant que le franco n\'est pas atteint', s.franco_blocking === '1');
  const vat = text(String(s.vat_pct).replace('.', ','), { inputmode: 'decimal' });
  const days = h('input', { type: 'number', min: 0, value: s.payment_days ?? 30 });
  let logo = s.company_logo || '';
  const logoBox = h('div', { class: 'photopreview logo' });
  const drawLogo = () => logoBox.replaceChildren(logo ? h('img', { src: logo, alt: 'Logo de la société' }) : h('span', { class: 'muted' }, 'Pas de logo'));
  const logoFile = h('input', { type: 'file', accept: 'image/png,image/jpeg', hidden: true, onchange: async () => {
    const file = logoFile.files[0];
    logoFile.value = '';
    if (!file) return;
    try {
      logo = await readImage(file, 600);
      drawLogo();
      status.textContent = 'Logo choisi : pensez à enregistrer.';
    } catch (e) {
      oops(e);
    }
  } });
  drawLogo();
  const company = { company_bic: text(s.company_bic, { placeholder: 'ex. GKCCBEBB' }), company_iban: text(s.company_iban, { placeholder: 'BE00 0000 0000 0000' }), company_name: text(s.company_name), company_address: area(s.company_address, 3), company_vat: text(s.company_vat),
    company_phone: text(s.company_phone), company_email: text(s.company_email) };
  const status = h('span', { class: 'muted' });
  main.replaceChildren(
    h('div', { class: 'toolbar' }, h('h2', {}, 'Paramètres')),
    h('form', { class: 'panel', onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api('/admin/settings', { method: 'PUT', body: { franco_cents: euroOut(franco.value) ?? 0, franco_blocking: blocking.input.checked,
          company_logo: logo, vat_pct: num(vat.value), payment_days: Number(days.value), reminder_auto: remAuto.input.checked, reminder_days: Number(remDays.value), ...Object.fromEntries(Object.entries(company).map(([k, el]) => [k, el.value])) } });
        status.textContent = 'Enregistré.';
      } catch (err) {
        oops(err);
      }
    } },
      h('fieldset', {}, h('legend', {}, 'Commandes'),
        h('div', { class: 'grid3' }, f('Franco général (€ HT)', franco), f('Taux de TVA (%)', vat), f('Délai de paiement des factures (jours)', days)), blocking.el),
      h('fieldset', {}, h('legend', {}, 'Rappels de paiement'),
        remAuto.el,
        h('div', { class: 'grid3' }, f('Délai entre deux rappels (jours)', remDays)),
        h('p', { class: 'muted' }, "Automatique : un premier rappel part ce nombre de jours après l'échéance de la facture, puis un autre à chaque fois que ce délai s'écoule, ",
          "jusqu'au paiement. Le bouton « Envoyer un rappel » reste disponible à tout moment."),
        mailConfigured ? h('div', { class: 'notice ok' }, "L'envoi d'e-mails est configuré sur le serveur.")
          : h('div', { class: 'notice' }, h('b', {}, "L'envoi d'e-mails n'est pas configuré sur le serveur : "),
            "aucun rappel automatique ne part. Le bouton manuel enregistre le rappel et fournit la lettre PDF à envoyer vous-même. ",
            'La configuration (compte e-mail d\'envoi) se fait à l\'installation du serveur.')),
      h('fieldset', {}, h('legend', {}, 'Votre société (en-tête des documents PDF)'),
        f('Nom', company.company_name), f('Adresse', company.company_address),
        h('div', { class: 'grid3' }, f('N° de TVA', company.company_vat), f('Téléphone', company.company_phone), f('E-mail', company.company_email)),
        h('div', { class: 'grid2' }, f('Compte bancaire (IBAN)', company.company_iban), f('BIC de la banque (facultatif)', company.company_bic)),
        h('p', { class: 'muted' }, 'Avec un IBAN valide, chaque facture porte un code QR de virement et sa communication structurée (+++…+++).'),
        h('div', { class: 'photorow' }, logoBox, h('div', { class: 'grow' },
          h('div', { class: 'toolbar', style: { margin: 0 } }, logoFile,
            h('button', { class: 'btn', type: 'button', onclick: () => logoFile.click() }, 'Choisir un logo (PNG ou JPEG)…'),
            h('button', { class: 'btn danger', type: 'button', onclick: () => { logo = ''; drawLogo(); } }, 'Retirer le logo')),
          h('p', { class: 'muted' }, 'Le logo apparaît en haut des bons de commande, factures, bons de livraison, rappels et relevés.')))),
      h('div', { class: 'toolbar', style: { margin: 0 } }, h('button', { class: 'btn primary', type: 'submit' }, 'Enregistrer'), status)));
}

// ---------- Démarrage ----------
(async () => {
  try {
    const { user } = await api('/me');
    if (['admin', 'bureau'].includes(user?.role)) {
      me = user;
      return shell();
    }
    login(user ? 'Cette interface est réservée au bureau.' : '');
  } catch (e) {
    login(e.message);
  }
})();
