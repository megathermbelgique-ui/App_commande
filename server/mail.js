'use strict';
// Envoi d'e-mails (rappels de paiement, avis au client). Configuré par variables d'environnement :
//   SMTP_URL   smtp://utilisateur:motdepasse@serveur:587   (ou smtps://… pour le port 465)
//   MAIL_FROM  "Ma société <facturation@exemple.be>"
// Sans SMTP_URL, rien n'est envoyé : l'application le signale au lieu d'échouer.
const nodemailer = require('nodemailer');

let transport = null;
const configured = () => !!process.env.SMTP_URL;

function getTransport() {
  if (!configured()) return null;
  // « json: » : transport de test, qui fabrique le message sans l'envoyer.
  transport ??= process.env.SMTP_URL === 'json:' ? nodemailer.createTransport({ jsonTransport: true })
    : nodemailer.createTransport(process.env.SMTP_URL);
  return transport;
}

// Renvoie { sent: true } ou { sent: false, reason } — ne lève jamais d'erreur.
async function send({ to, subject, text, attachments }) {
  const t = getTransport();
  if (!t) return { sent: false, reason: "L'envoi d'e-mails n'est pas configuré sur le serveur." };
  if (!to) return { sent: false, reason: "Le client n'a pas d'adresse e-mail." };
  try {
    const info = await t.sendMail({ from: process.env.MAIL_FROM || undefined, to, subject, text, attachments });
    module.exports.last = info; // utile aux tests
    return { sent: true };
  } catch (e) {
    return { sent: false, reason: `Échec de l'envoi : ${e.message}` };
  }
}

module.exports = { configured, send, last: null };
