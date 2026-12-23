'use strict';
// Lanceur de la version d'essai pour Windows : démarre le serveur sur ce PC, affiche les adresses à ouvrir
// et ouvre l'interface PC dans le navigateur. Les données sont gardées dans le dossier « donnees » à côté du programme.
process.removeAllListeners('warning');
const path = require('node:path');
const os = require('node:os');
const { exec } = require('node:child_process');

const home = path.dirname(process.execPath);
process.env.DATA_DIR ||= path.join(home, 'donnees');
// Compte d'essai : identifiants fixes, indiqués dans LISEZ-MOI.txt (à changer dans l'onglet Identifiants).
process.env.ADMIN_USER ||= 'admin';
process.env.ADMIN_PASSWORD ||= 'Bormann-2026';

const line = '='.repeat(66);
function waitAndExit(code) {
  console.log('\nAppuyez sur Entree pour fermer cette fenêtre.');
  process.stdin.resume();
  process.stdin.once('data', () => process.exit(code));
}

require('./server/index.js').start({ quiet: true }).then(({ port, created }) => {
  const lan = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log(line);
  console.log('  COMMANDES BORMANN - version d\'essai');
  console.log(line);
  console.log('\n  Le programme tourne. Laissez cette fenetre ouverte pendant l\'essai.\n');
  console.log(`  Interface PC (bureau)      : http://localhost:${port}/admin`);
  console.log(`  Application (delegues)     : http://localhost:${port}/`);
  if (lan.length) {
    console.log('\n  Depuis un telephone ou une tablette sur le meme Wi-Fi :');
    for (const ip of lan) console.log(`      http://${ip}:${port}/`);
  }
  console.log('\n  Identifiant : admin        Mot de passe : ' + process.env.ADMIN_PASSWORD);
  if (!created) console.log('  (si vous avez change le mot de passe, utilisez le votre)');
  console.log('\n  Pour arreter : fermez cette fenetre.');
  console.log(line);
  if (process.platform === 'win32' && !process.env.NO_BROWSER) exec(`start "" "http://localhost:${port}/admin"`);
}).catch((e) => {
  console.error('\nLe programme n\'a pas pu demarrer : ' + e.message);
  waitAndExit(1);
});
process.on('uncaughtException', (e) => {
  console.error('\nErreur : ' + e.message);
  waitAndExit(1);
});
