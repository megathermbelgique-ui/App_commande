'use strict';
// Fichier d'articles « une ligne par article » (le modèle Excel) : chaque ligne est dépliée en une ligne par
// conditionnement, le format que l'import sait traiter. Un fichier déjà « une ligne par conditionnement » passe tel quel.
// Code sans dépendance : il sert aussi à la page de démonstration.

// Colonnes du modèle, dans l'ordre : [nom, largeur, explication]
const TEMPLATE_COLUMNS = [
  ['ref', 18, 'Référence de l\'article. Obligatoire. Un article déjà connu (même référence) est mis à jour.'],
  ['code', 10, 'Code article du fournisseur (6 chiffres chez Bormann).'],
  ['nom', 42, 'Nom affiché. Obligatoire pour un nouvel article.'],
  ['categorie', 26, 'Catégorie. Créée si elle n\'existe pas.'],
  ['description', 40, 'Texte libre.'],
  ['caracteristiques', 40, 'Fiche technique : « Nom: valeur | Nom: valeur ».'],
  ['photo', 30, 'Adresse https d\'une photo en ligne. (Une image de l\'ordinateur s\'ajoute dans la fiche de l\'article.)'],
  ['prix_piece', 11, 'Prix de vente HT d\'une pièce.'],
  ['ean_piece', 16, 'Code-barres de la pièce.'],
  ['qte_boite', 10, 'Nombre de pièces dans une boîte. Vide = pas de vente à la boîte.'],
  ['prix_boite', 11, 'Prix HT de la boîte entière. À remplir, OU bien remise_boite.'],
  ['remise_boite', 12, 'Remise en % par rapport au prix à la pièce (ex. 5). Le prix de la boîte est alors calculé.'],
  ['ean_boite', 16, 'Code-barres de la boîte.'],
  ['qte_carton', 10, 'Nombre de pièces dans un carton.'],
  ['prix_carton', 11, 'Prix HT du carton entier, OU bien remise_carton.'],
  ['remise_carton', 12, 'Remise en % par rapport au prix à la pièce.'],
  ['ean_carton', 16, 'Code-barres du carton.'],
  ['qte_palette', 11, 'Nombre de pièces sur une palette.'],
  ['prix_palette', 12, 'Prix HT de la palette entière, OU bien remise_palette.'],
  ['remise_palette', 13, 'Remise en % par rapport au prix à la pièce.'],
  ['ean_palette', 16, 'Code-barres de la palette.'],
  ['remise_max', 11, 'Remise maximale autorisée sur cet article, en %. Aucune remise (client, promo, implantation) ne descend le prix plus bas. Vide = pas de plafond.'],
  ['promo_remise', 12, 'Promo sur cet article : remise en %. Vide = ne rien changer ; 0 = arrêter la promo créée par un import précédent.'],
  ['promo_qte_min', 13, 'Promo : quantité minimum, en pièces (1 si vide).'],
  ['promo_debut', 12, 'Promo : date de début, AAAA-MM-JJ (facultatif).'],
  ['promo_fin', 12, 'Promo : date de fin, AAAA-MM-JJ (facultatif).'],
  ['nouveau', 9, 'oui = l\'article apparaît dans « Nouveautés » ; non = il n\'y apparaît plus.'],
  ['rupture', 9, 'oui = en rupture de stock ; non = disponible.'],
  ['prix_achat_piece', 15, 'Prix d\'achat HT d\'une pièce (visible seulement avec l\'accès aux prix d\'achat).'],
];
const UNITS = ['piece', 'boite', 'carton', 'palette'];
const WIDE_KEYS = ['prix_piece', 'ean_piece', ...UNITS.slice(1).flatMap((u) => [`qte_${u}`, `prix_${u}`, `remise_${u}`, `ean_${u}`])];
const number = (v) => Number(String(v).replace(/[^0-9,.-]/g, '').replace(',', '.'));

function expandRows(rows) {
  const out = [];
  rows.forEach((r, i) => {
    const line = i + 2;
    if (!WIDE_KEYS.some((k) => k in r)) return out.push({ ...r, _line: line });
    const base = { ...r, _line: line };
    if (r.photo && !r.image) base.image = r.photo;
    const piece = r.prix_piece === undefined || r.prix_piece === '' ? null : number(r.prix_piece);
    const units = [];
    if (piece != null || r.ean_piece) units.push({ unite: 'piece', qte: 1, prix: piece == null ? '' : String(piece), ean: r.ean_piece || '', prix_achat: r.prix_achat_piece || '' });
    for (const u of UNITS.slice(1)) {
      const qty = Math.floor(number(r[`qte_${u}`] ?? ''));
      const hasAny = ['qte', 'prix', 'remise', 'ean'].some((k) => (r[`${k}_${u}`] ?? '') !== '');
      if (!hasAny) continue;
      if (!(qty > 1)) { out.push({ ...base, _error: `quantité par ${u} manquante ou invalide (colonne qte_${u}).` }); return; }
      let price = '';
      if ((r[`prix_${u}`] ?? '') !== '') price = String(number(r[`prix_${u}`]));
      else if ((r[`remise_${u}`] ?? '') !== '') {
        const pct = number(r[`remise_${u}`]);
        if (piece == null) { out.push({ ...base, _error: `remise_${u} demande un prix_piece pour calculer le prix.` }); return; }
        if (!(pct >= 0 && pct < 100)) { out.push({ ...base, _error: `remise_${u} invalide.` }); return; }
        price = String(Math.round(piece * qty * (1 - pct / 100) * 100) / 100);
      }
      const cost = (r.prix_achat_piece ?? '') !== '' ? String(Math.round(number(r.prix_achat_piece) * qty * 100) / 100) : '';
      units.push({ unite: u, qte: qty, prix: price, ean: r[`ean_${u}`] || '', prix_achat: cost });
    }
    if (!units.length) units.push({ unite: 'piece', qte: 1, prix: '', ean: '', prix_achat: '' });
    units.forEach((u, k) => out.push({ ...base, ...u, _first: k === 0 }));
  });
  return out;
}

const yes = (v) => (/^(oui|o|yes|y|1|x|vrai)$/i.test(String(v).trim()) ? true : /^(non|n|no|0|faux)$/i.test(String(v).trim()) ? false : null);

module.exports = { TEMPLATE_COLUMNS, expandRows, yes, number };
