'use strict';
const PDFDocument = require('pdfkit');
const qrcode = require('qrcode-generator');
const { structuredRef, epcPayload } = require('./payment');
const { STATUS_LABELS } = require('./db');

const eur = (cents) =>
  // Espaces insécables remplacés : la police standard des PDF ne les connaît pas.
  (cents / 100).toLocaleString('fr-BE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    .replace(/[  ]/g, ' ') + ' €';

const frDate = (iso) => {
  const d = new Date(iso.replace(' ', 'T') + 'Z');
  return d.toLocaleDateString('fr-BE', { timeZone: 'Europe/Brussels' }) +
    ' ' + d.toLocaleTimeString('fr-BE', { timeZone: 'Europe/Brussels', hour: '2-digit', minute: '2-digit' });
};
const frDay = (ymd) => (ymd ? ymd.split('-').reverse().join('/') : '');
const pctText = (n) => String(n).replace('.', ',') + ' %';

// Image « data URL » -> tampon lisible par pdfkit (côté serveur comme dans le navigateur).
function imageBytes(dataUrl) {
  const b64 = String(dataUrl || '').split(',')[1];
  if (!b64) return null;
  if (typeof Buffer !== 'undefined') return Buffer.from(b64, 'base64');
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer;
}

// Logo de la société (PNG ou JPEG enregistré dans les paramètres), en haut à gauche. Renvoie la hauteur occupée.
function drawLogo(doc, settings, x, y, box = [170, 54]) {
  const bytes = imageBytes(settings.company_logo);
  if (!bytes) return 0;
  try {
    doc.image(bytes, x, y, { fit: box });
    return box[1] + 8;
  } catch {
    return 0; // image illisible : le document sort sans logo
  }
}

// Code QR de virement, dessiné en carrés (net à l'impression). Renvoie false s'il ne peut pas être produit.
function drawQr(doc, payload, x, y, size) {
  if (!payload) return false;
  qrcode.stringToBytes = qrcode.stringToBytesFuncs['UTF-8']; // la norme du QR de virement attend de l'UTF-8
  const qr = qrcode(0, 'M');
  qr.addData(payload, 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  const cell = size / (n + 8); // marge blanche de 4 modules autour
  doc.save().rect(x, y, size, size).fill('#fff').fillColor('#000');
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (qr.isDark(r, c)) doc.rect(x + (c + 4) * cell, y + (r + 4) * cell, cell + 0.2, cell + 0.2).fill();
  }
  doc.restore();
  return true;
}

// Écrit un document dans `out` (flux inscriptible).
//   opts.kind : 'commande' (défaut), 'facture' ou 'livraison' (sans prix, avec la preuve de réception)
//   opts.proof : preuve de livraison { received_by, signature, created_at, user_name }
// `Doc` : classe PDFDocument à utiliser (version navigateur dans la page de démonstration).
function orderPdf(order, lines, settings, out, Doc = PDFDocument, opts = {}) {
  const kind = opts.kind || 'commande';
  const title = { commande: 'BON DE COMMANDE', facture: 'FACTURE', livraison: 'BON DE LIVRAISON' }[kind];
  const number = kind === 'facture' ? order.invoice_number : order.number;
  const doc = new Doc({ size: 'A4', margin: 40, info: { Title: `${title} ${number}` } });
  if (out) doc.pipe(out);
  const c = order.client;
  const L = 40;
  const R = 555;

  // En-tête
  const logoH = drawLogo(doc, settings, L, 36);
  doc.font('Helvetica-Bold').fontSize(logoH ? 11 : 16).text(settings.company_name || '', L, 40 + logoH, { width: 250 });
  doc.font('Helvetica').fontSize(9).fillColor('#444');
  const company = [settings.company_address, settings.company_vat && 'TVA : ' + settings.company_vat,
    settings.company_phone, settings.company_email].filter(Boolean).join('\n');
  if (company) doc.text(company, L, doc.y + 2, { width: 250 });
  const headBottom = doc.y;
  doc.fillColor('#000').font('Helvetica-Bold').fontSize(18).text(title, 300, 40, { width: 255, align: 'right' });
  doc.font('Helvetica').fontSize(10);
  const meta = kind === 'facture'
    ? [`N° ${number}`, `Date : ${frDay(order.invoiced_on)}`, `Échéance : ${frDay(order.due_on)}`, `Commande : ${order.number}`]
    : [`N° ${number}`, `Date : ${frDate(order.created_at)}`, `Délégué : ${order.user_name || '-'}`,
      kind === 'livraison' ? null : `Statut : ${STATUS_LABELS[order.status] || order.status}`].filter(Boolean);
  doc.text(meta[0], 300, 64, { width: 255, align: 'right' });
  for (const m of meta.slice(1)) doc.text(m, { width: 255, align: 'right' });

  // Blocs client / livraison
  const top = Math.max(135, headBottom + 16);
  const box = (x, label, rows) => {
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#666').text(label.toUpperCase(), x, top);
    doc.fillColor('#000').font('Helvetica').fontSize(10);
    doc.text(rows.filter(Boolean).join('\n'), x, top + 14, { width: 245 });
    return doc.y;
  };
  const hasDel = c.del_address || c.del_city;
  const y1 = box(L, 'Client — siège social', [
    c.name, c.hq_address, [c.hq_zip, c.hq_city].filter(Boolean).join(' '),
    c.vat && 'TVA : ' + c.vat, c.number && 'N° client : ' + c.number,
    c.phone && 'Tél. : ' + c.phone, c.email,
  ]);
  const y2 = box(310, 'Adresse de livraison', [
    c.name,
    hasDel ? c.del_address : c.hq_address,
    hasDel ? [c.del_zip, c.del_city].filter(Boolean).join(' ') : [c.hq_zip, c.hq_city].filter(Boolean).join(' '),
    c.hours && 'Horaires : ' + c.hours,
    c.manager_name && 'Contact : ' + c.manager_name + (c.manager_phone ? ' — ' + c.manager_phone : ''),
  ]);

  // Tableau des lignes (le bon de livraison n'affiche pas les prix)
  const priced = kind !== 'livraison';
  const cols = priced ? [
    { t: 'Référence', x: L, w: 75 },
    { t: 'Désignation', x: 117, w: 180 },
    { t: 'Qté', x: 299, w: 30, a: 'right' },
    { t: 'Unité', x: 335, w: 70 },
    { t: 'PU HT', x: 405, w: 50, a: 'right' },
    { t: 'Rem.', x: 457, w: 35, a: 'right' },
    { t: 'Total HT', x: 494, w: 61, a: 'right' },
  ] : [
    { t: 'Référence', x: L, w: 95 },
    { t: 'Désignation', x: 137, w: 268 },
    { t: 'Qté', x: 407, w: 40, a: 'right' },
    { t: 'Unité', x: 455, w: 100 },
  ];
  let y = Math.max(y1, y2) + 20;
  const header = () => {
    doc.rect(L, y, R - L, 18).fill('#222');
    doc.fillColor('#fff').font('Helvetica-Bold').fontSize(8.5);
    for (const col of cols) doc.text(col.t, col.x + 3, y + 5, { width: col.w - 6, align: col.a || 'left' });
    doc.fillColor('#000').font('Helvetica').fontSize(9);
    y += 22;
  };
  const room = (h) => {
    if (y + h > 760) {
      doc.addPage();
      y = 40;
      header();
    }
  };
  header();

  // Articles retirés de la commande (rupture) : listés à part, ni livrés ni facturés.
  const removed = lines.filter((l) => l.removed);
  lines = lines.filter((l) => !l.removed);
  // Les articles d'une implantation sont regroupés sous son nom.
  const groups = [];
  for (const l of lines) {
    const key = l.implantation_id || 0;
    let g = groups.find((x) => x.key === key);
    if (!g) groups.push((g = { key, name: l.implantation_name, extra: l.extra_pct, lines: [] }));
    g.lines.push(l);
  }
  groups.sort((a, b) => (a.key === 0) - (b.key === 0));
  let star = false;
  let n = 0;
  for (const g of groups) {
    if (g.key) {
      room(34);
      const sub = g.lines.reduce((s, l) => s + l.total_cents, 0);
      doc.rect(L, y - 2, R - L, 16).fill('#e3e3e3').fillColor('#000').font('Helvetica-Bold');
      doc.text(`Implantation ${g.name}` + (g.extra && priced ? ` — remise implantation ${pctText(g.extra)}` : ''), L + 3, y + 2, { width: 400 });
      if (priced) doc.text(eur(sub), 474, y + 2, { width: 78, align: 'right' });
      doc.font('Helvetica');
      y += 18;
      n = 0;
    } else if (groups.length > 1) {
      room(34);
      doc.rect(L, y - 2, R - L, 16).fill('#e3e3e3').fillColor('#000').font('Helvetica-Bold');
      doc.text('Autres articles', L + 3, y + 2).font('Helvetica');
      y += 18;
      n = 0;
    }
    for (const l of g.lines) {
      const unit = l.unit_qty > 1 ? `${l.unitLabel} (${l.unit_qty} pcs)` : l.unitLabel;
      const rem = [l.discount_pct ? pctText(l.discount_pct) + (l.promo ? '*' : '') : '', l.extra_pct ? '+' + pctText(l.extra_pct) : '']
        .filter(Boolean).join('\n');
      if (l.promo) star = true;
      const cells = priced
        ? [l.ref, l.name, String(l.qty), unit, eur(l.net_cents), rem, eur(l.total_cents)]
        : [l.ref, l.name, String(l.qty), unit];
      const h = Math.max(...cells.map((t, k) => doc.heightOfString(t, { width: cols[k].w - 6 }))) + 6;
      room(h);
      if (n++ % 2) doc.rect(L, y - 2, R - L, h).fill('#f3f3f3').fillColor('#000');
      cells.forEach((t, k) => doc.text(t, cols[k].x + 3, y + 1, { width: cols[k].w - 6, align: cols[k].a || 'left' }));
      y += h;
    }
  }
  doc.moveTo(L, y).lineTo(R, y).strokeColor('#222').stroke();
  if (removed.length && kind !== 'facture') {
    room(30 + removed.length * 14);
    y += 10;
    doc.fillColor('#a12622').font('Helvetica-Bold').fontSize(9).text('ARTICLES RETIRÉS DE LA COMMANDE — NON LIVRÉS, NON FACTURÉS', L, y);
    y += 14;
    doc.font('Helvetica').fontSize(9);
    for (const l of removed) {
      doc.text(`${l.ref} — ${l.name} (${l.qty} × ${l.unitLabel})` + (l.removed_reason ? ` : ${l.removed_reason}` : ''), L + 3, y, { width: R - L - 6 });
      y = doc.y + 2;
    }
    doc.fillColor('#000');
  }

  if (y > 640) {
    doc.addPage();
    y = 40;
  }
  y += 12;
  if (priced) {
    const vat = Math.round((order.total_cents * order.vat_pct) / 100);
    const row = (label, value, bold) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 10);
      doc.text(label, 360, y, { width: 110, align: 'right' });
      doc.text(value, 474, y, { width: 81, align: 'right' });
      y += bold ? 18 : 15;
    };
    row('Total HT', eur(order.total_cents));
    row(`TVA ${pctText(order.vat_pct)}`, eur(vat));
    row(kind === 'facture' ? 'Total à payer' : 'Total TTC', eur(order.total_cents + vat), true);
    if (star) {
      doc.font('Helvetica').fontSize(8).fillColor('#666').text('* remise promotionnelle', L, y);
      y += 14;
    }
  }
  if (kind === 'facture') {
    doc.fillColor('#000').font('Helvetica').fontSize(10);
    // Paiement : communication structurée propre à la facture, et code QR de virement à scanner.
    const ref = structuredRef(number);
    const due = opts.dueCents ?? order.total_cents + Math.round((order.total_cents * order.vat_pct) / 100);
    y += 8;
    const qr = !order.paid_on && drawQr(doc, epcPayload({ name: settings.company_name, iban: settings.company_iban, bic: settings.company_bic,
      amountCents: due, structured: ref?.digits, text: number }), L, y, 92);
    const tx = qr ? L + 104 : L;
    doc.fillColor('#000').font('Helvetica-Bold').fontSize(10).text(order.paid_on ? `Payée le ${frDay(order.paid_on)}.` : `À payer avant le ${frDay(order.due_on)} : ${eur(due)}`, tx, y + 2);
    doc.font('Helvetica').fontSize(10).text([settings.company_iban && `Compte : ${settings.company_iban}` + (settings.company_bic ? `  ·  BIC : ${settings.company_bic}` : ''),
      settings.company_name && `Bénéficiaire : ${settings.company_name}`].filter(Boolean).join('\n'), tx, doc.y + 3, { width: R - tx });
    if (ref) {
      doc.font('Helvetica').text('Communication structurée : ', tx, doc.y + 3, { continued: true }).font('Helvetica-Bold').text(ref.display);
    }
    if (qr) doc.font('Helvetica').fontSize(8).fillColor('#666').text("Scannez ce code avec l'application de votre banque : le virement est prérempli.", tx, doc.y + 4, { width: R - tx });
    doc.fillColor('#000');
    y = Math.max(doc.y, qr ? y + 92 : 0) + 8;
  }
  if (kind === 'livraison') {
    const p = opts.proof;
    doc.fillColor('#666').font('Helvetica-Bold').fontSize(9).text('RÉCEPTION DE LA MARCHANDISE', L, y);
    doc.fillColor('#000').font('Helvetica').fontSize(10);
    if (p) {
      doc.text(`Reçu par : ${p.received_by}\nLe ${frDate(p.created_at)}` + (p.user_name ? `\nLivreur : ${p.user_name}` : ''), L, y + 14, { width: 250 });
      const sig = imageBytes(p.signature);
      if (sig) {
        doc.rect(310, y + 10, 245, 90).strokeColor('#999').stroke();
        try {
          doc.image(sig, 314, y + 14, { fit: [237, 82], align: 'center', valign: 'center' });
        } catch {}
      }
    } else {
      doc.text('Nom :\n\nDate :', L, y + 14);
      doc.rect(310, y + 10, 245, 90).strokeColor('#999').stroke();
      doc.fontSize(8).fillColor('#666').text('Signature', 314, y + 14);
    }
    y += 110;
  }
  if (order.note) {
    doc.fillColor('#666').font('Helvetica-Bold').fontSize(9).text('REMARQUE', L, y + 6);
    doc.fillColor('#000').font('Helvetica').fontSize(10).text(order.note, L, y + 20, { width: R - L });
  }
  doc.end();
  return doc;
}

const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

// Relevé mensuel d'un délégué : pour chaque client, ses factures et notes de crédit, le total du client,
// puis le total général. Montants hors TVA.
function statementPdf(data, settings, out, Doc = PDFDocument) {
  const [year, month] = data.month.split('-');
  const period = `${MONTHS[Number(month) - 1]} ${year}`;
  const doc = new Doc({ size: 'A4', margin: 40, info: { Title: `Relevé ${period} — ${data.delegate}` } });
  if (out) doc.pipe(out);
  const L = 40;
  const R = 555;
  let y = 40;
  doc.font('Helvetica-Bold').fontSize(16).fillColor('#000').text(data.delegate, L, y, { width: 300 });
  doc.font('Helvetica').fontSize(10).fillColor('#444').text('Délégué', L, y + 20);
  doc.fillColor('#000').font('Helvetica-Bold').fontSize(14).text('RELEVÉ DE FACTURATION', 300, y, { width: 255, align: 'right' });
  doc.font('Helvetica').fontSize(11).text(period.charAt(0).toUpperCase() + period.slice(1), 300, y + 19, { width: 255, align: 'right' });
  doc.fontSize(9).fillColor('#666').text(settings.company_name || '', 300, y + 35, { width: 255, align: 'right' });
  y = 100;
  if (imageBytes(settings.company_logo)) {
    try {
      doc.image(imageBytes(settings.company_logo), 425, 96, { fit: [130, 40], align: 'right' });
      y = 150;
    } catch {}
  }
  const room = (h) => {
    if (y + h > 780) {
      doc.addPage();
      y = 40;
    }
  };
  const cols = [[L + 14, 110], [164, 70], [240, 200], [445, 110]];
  if (!data.clients.length) {
    doc.fillColor('#000').fontSize(11).text('Aucune facture ni note de crédit sur cette période.', L, y);
    y += 30;
  }
  data.clients.forEach((c, i) => {
    room(60);
    doc.rect(L, y, R - L, 20).fill('#222');
    doc.fillColor('#fff').font('Helvetica-Bold').fontSize(10)
      .text(`${i + 1}. ${c.name}` + (c.number ? `  —  n° client ${c.number}` : ''), L + 6, y + 6, { width: R - L - 12 });
    y += 24;
    doc.fillColor('#666').font('Helvetica-Bold').fontSize(8);
    ['N° du document', 'Date', 'Détail', 'Montant HT'].forEach((t, k) =>
      doc.text(t.toUpperCase(), cols[k][0], y, { width: cols[k][1], align: k === 3 ? 'right' : 'left' }));
    y += 13;
    for (const r of c.rows) {
      const detail = r.type === 'facture' ? `Facture — commande ${r.orderNumber}`
        : `Note de crédit sur ${r.orderNumber}` + (r.reason ? ` — ${r.reason}` : '');
      doc.font('Helvetica').fontSize(9.5);
      const h = Math.max(13, doc.heightOfString(detail, { width: cols[2][1] }) + 3);
      room(h + 20);
      doc.fillColor(r.type === 'credit' ? '#a12622' : '#000');
      doc.text(r.number, cols[0][0], y, { width: cols[0][1] });
      doc.text(frDay(r.date), cols[1][0], y, { width: cols[1][1] });
      doc.text(detail, cols[2][0], y, { width: cols[2][1] });
      doc.text(eur(r.amountCents), cols[3][0], y, { width: cols[3][1], align: 'right' });
      y += h;
    }
    doc.moveTo(350, y + 1).lineTo(R, y + 1).strokeColor('#999').stroke();
    doc.fillColor('#000').font('Helvetica-Bold').fontSize(10);
    doc.text(`Total ${c.name}`, L + 14, y + 6, { width: 400 });
    doc.text(eur(c.totalCents), cols[3][0], y + 6, { width: cols[3][1], align: 'right' });
    y += 34;
  });
  room(80);
  doc.rect(L, y, R - L, 62).fill('#f0f0f0');
  const line = (label, value, dy, bold) => {
    doc.fillColor('#000').font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 12 : 10);
    doc.text(label, L + 10, y + dy, { width: 350 });
    doc.text(value, cols[3][0], y + dy, { width: cols[3][1], align: 'right' });
  };
  line(`Factures (${data.invoiceCount})`, eur(data.invoicesCents), 8);
  line('Notes de crédit', eur(data.creditsCents), 23);
  line(`Total de tous les clients — ${period}`, eur(data.totalCents), 41, true);
  if (data.commissionPct) {
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#000');
    doc.text(`Commission (${pctText(data.commissionPct)} du total)`, L + 10, y + 72, { width: 350 });
    doc.text(eur(data.commissionCents), cols[3][0], y + 72, { width: cols[3][1], align: 'right' });
  }
  doc.font('Helvetica').fontSize(8).fillColor('#666').text('Montants hors TVA.', L, y + (data.commissionPct ? 92 : 70));
  doc.end();
  return doc;
}

// Lettre de rappel de paiement. info : { level, dueCents, daysLate }
function reminderPdf(order, settings, out, Doc = PDFDocument, info = {}) {
  const doc = new Doc({ size: 'A4', margin: 50, info: { Title: `Rappel ${order.invoice_number}` } });
  if (out) doc.pipe(out);
  const c = order.client;
  const logoH = drawLogo(doc, settings, 50, 40);
  doc.font('Helvetica-Bold').fontSize(logoH ? 11 : 15).text(settings.company_name || '', 50, 50 + logoH, { width: 250 });
  doc.font('Helvetica').fontSize(9).fillColor('#444').text(
    [settings.company_address, settings.company_vat && 'TVA : ' + settings.company_vat, settings.company_phone, settings.company_email].filter(Boolean).join('\n'), 50, doc.y + 2, { width: 250 });
  doc.fillColor('#000').fontSize(11).text(
    [c.name, c.accounting_name && `À l'attention de ${c.accounting_name}`, c.hq_address, [c.hq_zip, c.hq_city].filter(Boolean).join(' ')].filter(Boolean).join('\n'), 330, 130, { width: 215 });
  doc.font('Helvetica-Bold').fontSize(14).text(`RAPPEL DE PAIEMENT${info.level > 1 ? ` N° ${info.level}` : ''}`, 50, 230);
  doc.font('Helvetica').fontSize(11).text(`Le ${frDay(new Date().toISOString().slice(0, 10))}`, 50, 250);
  doc.text(
    `Madame, Monsieur,\n\nSauf erreur de notre part, la facture ci-dessous reste impayée à ce jour`
    + (info.daysLate ? `, ${info.daysLate} jour${info.daysLate > 1 ? 's' : ''} après son échéance` : '') + '.', 50, 290, { width: 495 });
  let y = doc.y + 18;
  doc.rect(50, y, 495, 20).fill('#222');
  doc.fillColor('#fff').font('Helvetica-Bold').fontSize(9);
  [['FACTURE', 56, 130], ['DATE', 190, 90], ['ÉCHÉANCE', 285, 90], ['RESTE DÛ (TVA COMPRISE)', 380, 159]].forEach(([t, x, w], k) =>
    doc.text(t, x, y + 6, { width: w, align: k === 3 ? 'right' : 'left' }));
  y += 26;
  doc.fillColor('#000').font('Helvetica').fontSize(11);
  doc.text(order.invoice_number, 56, y, { width: 130 }).text(frDay(order.invoiced_on), 190, y, { width: 90 }).text(frDay(order.due_on), 285, y, { width: 90 });
  doc.font('Helvetica-Bold').text(eur(info.dueCents ?? 0), 380, y, { width: 159, align: 'right' });
  doc.font('Helvetica').text(
    `Nous vous remercions de bien vouloir régler ce montant dans les meilleurs délais`
    + (settings.company_iban ? `, sur le compte ${settings.company_iban}` : '') + `, en mentionnant la communication ${structuredRef(order.invoice_number)?.display || order.invoice_number}.`
    + `\n\nSi votre paiement a croisé ce courrier, veuillez ne pas en tenir compte.\n\nVeuillez agréer, Madame, Monsieur, nos salutations distinguées.\n\n${settings.company_name || ''}`,
    50, y + 40, { width: 495 });
  const qy = doc.y + 18;
  if (qy < 690 && drawQr(doc, epcPayload({ name: settings.company_name, iban: settings.company_iban, bic: settings.company_bic,
    amountCents: info.dueCents, structured: structuredRef(order.invoice_number)?.digits, text: order.invoice_number }), 50, qy, 92)) {
    doc.fontSize(9).fillColor('#666').text("Scannez ce code avec l'application de votre banque : le virement est prérempli.", 154, qy + 36, { width: 300 });
  }
  doc.end();
  return doc;
}

module.exports = { orderPdf, statementPdf, reminderPdf };
