'use strict';
// Paiement d'une facture : communication structurée belge et code QR de virement.

// Communication structurée (+++123/4567/89012+++) : 10 chiffres tirés du numéro de facture
// (année + numéro d'ordre), suivis de 2 chiffres de contrôle (reste de la division par 97 ; 97 si le reste est 0).
function structuredRef(invoiceNumber) {
  const m = /(\d{4})\D+(\d+)\s*$/.exec(String(invoiceNumber || ''));
  if (!m) return null;
  const base = m[1] + m[2].slice(-6).padStart(6, '0');
  const check = String(Number(BigInt(base) % 97n) || 97).padStart(2, '0');
  const digits = base + check;
  return { digits, display: `+++${digits.slice(0, 3)}/${digits.slice(3, 7)}/${digits.slice(7)}+++` };
}

const cleanIban = (iban) => String(iban || '').replace(/\s+/g, '').toUpperCase();
// Contrôle d'un IBAN (clé modulo 97).
function validIban(iban) {
  const s = cleanIban(iban);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  const moved = (s.slice(4) + s.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  return BigInt(moved) % 97n === 1n;
}

// Contenu d'un code QR de virement européen (norme EPC, « SEPA Credit Transfer ») : le client le scanne
// avec l'application de sa banque, qui préremplit bénéficiaire, compte, montant et communication.
function epcPayload({ name, iban, bic, amountCents, structured, text }) {
  if (!validIban(iban) || !name || !(amountCents > 0) || amountCents > 99999999999) return null;
  return ['BCD', '002', '1', 'SCT', String(bic || '').replace(/\s+/g, '').toUpperCase(), String(name).slice(0, 70), cleanIban(iban),
    `EUR${(amountCents / 100).toFixed(2)}`, '', structured || '', structured ? '' : String(text || '').slice(0, 140)].join('\n');
}

module.exports = { structuredRef, validIban, epcPayload };
