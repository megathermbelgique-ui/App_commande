// Point d'entrée embarqué dans l'exécutable : il passe la main au lanceur du dossier « app » posé à côté.
const path = require('node:path');
const { createRequire } = require('node:module');
const app = path.join(path.dirname(process.execPath), 'app');
try {
  createRequire(path.join(app, 'launcher.js'))('./launcher.js');
} catch (e) {
  console.error('Le dossier "app" doit rester a cote du programme.\n' + e.message);
  process.stdin.resume();
}
