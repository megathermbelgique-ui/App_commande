# Commandes Bormann

Prise de commandes pour délégués commerciaux :

- **Application mobile** (iPhone / iPad) : connexion, scan de codes-barres, panier avec franco,
  catalogue, commandes passées, clients, promos.
- **Serveur** : reçoit les commandes, calcule tous les prix, stocke les données.
- **Interface PC** (`/admin`) : commandes et export PDF, articles et prix, remises par client,
  promos, utilisateurs, paramètres.

## Démarrer

Il faut [Node.js](https://nodejs.org) 22.13 ou plus récent.

```bash
npm install
ADMIN_PASSWORD="un-mot-de-passe-solide" npm start
```

- Application mobile : `http://localhost:3000/`
- Interface PC : `http://localhost:3000/admin`
- Compte créé au premier démarrage : `admin` + le mot de passe choisi. Sans `ADMIN_PASSWORD`,
  un mot de passe aléatoire est affiché une seule fois dans la console.

Au premier démarrage, la base est remplie avec :

- le **catalogue Bormann Pro** (`catalog/`) : 969 articles tirés de la brochure automne-hiver 2026, avec référence,
  code article, nom et fiche technique en français, et photo pour 807 d'entre eux. La brochure ne contient
  **ni prix ni codes-barres** : ces articles ne sont commandables qu'une fois leur prix saisi (voir plus bas) ;
- des **données de démonstration** : 30 articles fictifs avec prix (catégorie « Démonstration »), 4 clients et 3 promos,
  pour essayer le scan et la commande. `SEED_DEMO=0` pour ne pas les charger, `SEED_CATALOG=0` pour une base sans catalogue.

Les délégués se créent dans l'interface PC, onglet **Utilisateurs**.

| Variable | Rôle | Défaut |
| --- | --- | --- |
| `PORT` | Port d'écoute | `3000` |
| `DATA_DIR` | Dossier de la base de données | `./data` |
| `ADMIN_USER` / `ADMIN_PASSWORD` | Premier compte administrateur | `admin` / aléatoire |
| `SMTP_URL` | Compte d'envoi des e-mails, ex. `smtp://utilisateur:motdepasse@serveur:587` | aucun e-mail envoyé |
| `MAIL_FROM` | Expéditeur des e-mails, ex. `"Ma société <facturation@exemple.be>"` | celui du compte |
| `SEED_DEMO` | `0` pour ne pas charger les données de démonstration | chargées |

## Installer sur iPhone / iPad

L'application est une « web app » installable : une fois ajoutée à l'écran d'accueil, elle s'ouvre
en plein écran avec sa propre icône, sans barre de navigateur.

1. Le serveur doit être joignable **en HTTPS** (obligatoire pour que l'iPhone autorise la caméra).
2. Ouvrir une seule fois l'adresse du serveur dans **Safari**.
3. Bouton Partager → **Sur l'écran d'accueil** → Ajouter.
4. Lancer l'application depuis son icône et se connecter. La session reste ouverte 6 mois.

## Mettre le serveur en ligne

N'importe quel hébergeur qui fait tourner Node.js ou Docker et fournit le HTTPS convient
(serveur dédié / VPS derrière un proxy Caddy ou nginx, ou une plateforme de type Render, Railway, Fly.io).

```bash
docker build -t commandes .
docker run -d -p 3000:3000 -v commandes-data:/data -e ADMIN_PASSWORD="…" commandes
```

Le dossier de données (`/data` dans Docker) doit être **persistant** : il contient toute la base
(`commandes.db`). Le sauvegarder régulièrement.

## Fichiers Excel (interface PC)

Tout passe par des fichiers Excel `.xlsx` (le CSV reste accepté à l'import). La première ligne contient les noms de colonnes.

**Articles** — onglet « Articles et prix » :

1. **Modèle Excel** : télécharge `modele-articles.xlsx` (aussi fourni dans `docs/`), avec deux exemples et une feuille « Explications ».
2. Une ligne par article : fiche (ref, code, nom, categorie, description, caracteristiques, photo), pièce (`prix_piece`,
   `ean_piece`), puis pour la boîte, le carton et la palette la quantité (`qte_boite`…), le prix (`prix_boite`) **ou** la remise
   en % par rapport à la pièce (`remise_boite`), et le code-barres (`ean_boite`).
3. Colonnes par article : `remise_max` (plafond de remise), promo (`promo_remise`, `promo_qte_min`, `promo_debut`, `promo_fin`),
   `nouveau`, `rupture`, `prix_achat_piece`.
4. **Importer un fichier Excel** : seule `ref` est obligatoire ; une cellule vide ne modifie rien.
   **Exporter en Excel** donne les articles actuels dans ce même format.

L'ancien format « une ligne par conditionnement » (colonnes `unite`, `qte`, `prix`, `ean`) reste accepté.

**Clients** — onglet « Clients et remises » : export et import avec les colonnes `numero`, `nom`, `tva`, `adresse_siege`,
`cp_siege`, `localite_siege`, `adresse_livraison`, `cp_livraison`, `localite_livraison`, `horaires`, `telephone`, `email`,
`responsable`, `tel_responsable`, `contact_compta`, `tel_compta`, `email_compta`, `iban`, `remarques`, `remise`.
Un client est reconnu par son numéro, sinon par son numéro de TVA ; une cellule vide ne vide pas la fiche existante.

**Commandes** — onglet « Commandes » : « Exporter en Excel » donne les commandes affichées (filtres compris) dans un classeur
à deux feuilles, « Commandes » (une ligne par commande, avec adresses) et « Lignes » (une ligne par article commandé).
Le bouton « Excel » d'une commande exporte cette commande seule ; le PDF reste disponible.

**Implantations** — onglet « Implantations » : une implantation est l'assortiment type pour un linéaire d'une longueur
donnée (nom, nombre de mètres, liste « référence ; quantité ; unité », collable depuis Excel). Dans l'application, le délégué
choisit le client, entre le nombre de mètres et ajoute toute la liste au panier ; les articles sans prix sont signalés et
laissés de côté. Plusieurs implantations peuvent avoir la même longueur (une par gamme).

**Identifiants** — onglet « Identifiants » : créer, désactiver, changer le mot de passe ou supprimer un identifiant.
Supprimer un délégué conserve ses commandes et ses clients.

## Commandes, livraisons et paiements

- **Commandes par statut** (interface PC) : Reçues, En préparation, Expédiées, Livrées, Annulées. Les commandes à livrer sont
  regroupées par province, d'après le code postal de livraison, pour préparer les tournées.
- **Livreur** : un identifiant de rôle « Livreur » ouvre dans l'application la tournée (commandes en préparation ou expédiées,
  par province). À la réception, il saisit le nom du réceptionnaire, fait signer à l'écran et peut joindre une photo ;
  la commande passe en « Livrée ». Signature et photo se consultent dans la commande, et le bon de livraison PDF reprend la signature.
- **Factures** : « Créer la facture » dans une commande attribue un numéro à la suite et une échéance (délai réglable dans
  Paramètres). L'onglet « Factures et crédit » suit les factures à payer, en retard, payées, et les rappels notés.
- **Paiement d'une facture** : chaque facture porte une communication structurée belge (`+++123/4567/89012+++`) tirée de son
  numéro, et un code QR de virement (norme européenne EPC) que le client scanne avec l'application de sa banque : bénéficiaire,
  compte, montant et communication sont préremplis. Le QR apparaît dès que l'IBAN de la société est saisi dans Paramètres.
- **Logo** : PNG ou JPEG choisi dans Paramètres, imprimé en haut de tous les documents PDF.
- **Notes de crédit** : créées depuis une commande facturée (montant HT, motif), numérotées à la suite. Elles diminuent
  l'encours du client et apparaissent sur le relevé du délégué.
- **Relevés des délégués** : onglet « Relevés délégués ». Pour un mois, un PDF par délégué : son nom, puis client par client
  les factures et notes de crédit du mois, le total du client, et le total général. Montants hors TVA.
- **Limite de crédit** : réglée dans la fiche du client. L'encours compte les commandes non annulées et non payées, TVA comprise.
  Une commande est refusée si l'encours plus cette commande dépasse la limite, ou si le client est mis « en attente ».

- **Rappels de paiement** : bouton « Envoyer un rappel » sur une facture impayée, ou envoi automatique tous les N jours après
  l'échéance (Paramètres). Le rappel part par e-mail au client avec la lettre et la facture en pièces jointes si `SMTP_URL` est
  défini ; sinon il est compté et la lettre PDF est à envoyer soi-même. Sans e-mail configuré, aucun rappel automatique ne part.
- **Rupture de stock** : dans la fiche d'un article, pour une durée indéterminée ou jusqu'à une date de retour. L'article reste
  visible dans l'application mais n'est plus commandable.
- **Retirer un article d'une commande** : dans une commande pas encore facturée, « Retirer (rupture) » avec un motif. L'article
  n'est ni livré, ni facturé, ni mis en reliquat ; le total est recalculé, le délégué le voit dans l'application, et le client
  est prévenu par e-mail si l'envoi est configuré.

## Catalogue dans l'application

- **Catégories** : chacune s'active ou se désactive dans l'onglet « Catégories » ; désactivée, elle disparaît de l'application
  avec ses articles. Un double-clic sur une ligne ouvre ses articles dans « Articles et prix ».
- **Remise maximale** : plafond par article ; aucune remise, seule ou cumulée, ne descend le prix en dessous.
- **Recommandations** : sur l'écran de scan et dans le panier, les articles que le client commande d'habitude et qui ne sont pas
  dans le panier, complétés par les plus commandés chez les autres clients.
- **Nouveautés, Prochainement, Informations** : trois onglets de l'application. Les nouveautés sont les articles cochés
  « Nouveauté » ; les deux autres se rédigent dans l'onglet « Actualités » de l'interface PC.

## Rôles, prix d'achat et statistiques

- **Rôles** : Administrateur (tous les accès), Bureau (interface PC, uniquement les parties cochées dans sa fiche),
  Délégué et Livreur (application). Les accès à cocher : commandes, factures, chiffres des délégués et statistiques, articles,
  prix d'achat et marges, clients, identifiants, paramètres. Seul un administrateur crée les comptes du bureau et règle leurs accès.
- **Photo d'un article** : image PNG ou JPEG choisie sur l'ordinateur (réduite automatiquement et enregistrée dans le dossier
  de données, sous `uploads/`), ou adresse https d'une photo en ligne.
- **Prix d'achat** : par conditionnement, dans la fiche article ou par Excel (colonne `prix_achat`). Visibles seulement avec
  l'accès « prix d'achat et marges » ; ils ne sont jamais envoyés à l'application des délégués.
- **Commissions** : un pourcentage par délégué, appliqué à son chiffre facturé net (factures moins notes de crédit).
- **Statistiques** : par mois ou par année, chiffre d'affaires facturé, coût d'achat, commissions, autres charges saisies à la
  main et marge nette, avec des camemberts (répartition du chiffre, détail des charges, chiffre par délégué et par catégorie).

> Les factures produites ici sont des documents PDF. Elles ne sont pas des factures électroniques structurées (Peppol) :
> à vérifier avec votre comptable avant de les utiliser comme factures officielles.

## Règles de prix

Les prix sont calculés par le serveur ; l'application n'envoie que l'article, le conditionnement et
la quantité. Ils ne se modifient que depuis l'interface PC, par un administrateur.

- Remise appliquée à un client : remise sur l'article, sinon remise sur sa catégorie, sinon remise générale.
- Une promo (quantité minimum en pièces) remplace la remise du client si elle est plus avantageuse ; pas de cumul.
- Implantation : remise supplémentaire propre à chaque implantation, ajoutée à la remise retenue, uniquement sur les
  articles prévus par le modèle et commandés via l'implantation.
- Conditionnements : l'avantage d'une boîte, d'un carton ou d'une palette par rapport à la pièce est affiché en pourcentage
  quand il tombe rond, sinon en euros par pièce. Le délégué est prévenu quand la quantité approche d'un conditionnement plus avantageux.
- Franco : montant général dans **Paramètres**, ou montant propre à un client. L'envoi d'une commande
  sous le franco peut être bloqué ou autorisé (case à cocher dans **Paramètres**).

## Sécurité

- Mots de passe hachés (scrypt), session par cookie `HttpOnly` non lisible par le code de la page.
- Limitation des tentatives de connexion, protection CSRF, en-têtes CSP.
- Un délégué ne voit que ses propres commandes, et les clients qui lui sont attribués ou sans délégué attitré.
- À faire côté hébergement : HTTPS, mot de passe administrateur solide, sauvegardes de la base.

## Développement

```bash
npm test
```

```
server/   API (Express), base SQLite, prix, PDF
public/app/     application mobile
public/admin/   interface PC
public/shared/  utilitaires communs
catalog/        catalogue Bormann Pro (données + photos)
```

## Version d'essai pour Windows

`bash scripts/build-windows.sh` construit `build/windows/commandes-bormann-windows.zip` : un dossier avec `Commandes Bormann.exe`
et un dossier `app`. La personne décompresse, double-clique sur le programme : le serveur démarre sur son PC, l'interface PC
s'ouvre dans le navigateur, et l'application est joignable depuis un téléphone du même Wi-Fi (sans caméra, faute de https).
Identifiants d'essai et mode d'emploi dans `LISEZ-MOI.txt`. Le programme n'est pas signé : Windows affiche un avertissement au premier lancement.

## Démonstrations sans serveur

`node scripts/build-demo.js` construit deux versions autonomes, dont les données restent dans le navigateur :

- `demo/dist/` : l'application mobile. Le scan par caméra y est remplacé par des scans simulés et les commandes ne sont envoyées nulle part.
- `demo/dist-admin/` : l'interface PC, avec cinq commandes d'exemple. PDF et fichiers Excel sont fabriqués dans le navigateur.

Les deux démonstrations sont indépendantes : une commande passée dans l'une n'apparaît pas dans l'autre.
