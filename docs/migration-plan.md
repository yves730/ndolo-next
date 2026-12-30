# Plan de migration Ndolo vers Next.js

## Objectif et statut

Objectif confirme : remplacer completement Laravel/PHP, Inertia et Filament.
Les API partagees avec le mobile sont migrees et validees avant les vues.
La coexistence Laravel/Next.js est temporaire et sert la securite de la bascule.
Le mobile reste un consommateur ; sa reecriture n'est pas incluse.

Ce document separe l'analyse statique, les decisions proposees et les preuves
d'execution. Le socle initial ne constitue ni une migration d'API metier ni une
preuve de compatibilite mobile. Actualiser les statuts apres chaque lot accepte.

## Sources de l'audit

Backend analyse : `../RaiNdolo/`. Client analyse : `../Ndolo-Mobile/`.
Les chemins ci-dessous sont relatifs a ces projets et les lignes decrivent
l'etat audite ; elles pourront evoluer. Le dossier `../ndoloWeb/__MACOSX/`
n'est pas une source applicative exploitable.

Audit statique uniquement : aucun acces production, test applicatif historique,
import de dump, ouverture de secrets ou execution de migrations. Les versions
publiees du mobile et le schema de production ne sont pas encore verifies.

## Etat des lieux verifie

| Surface | Constat statique | Consequence |
| --- | --- | --- |
| Backend | Laravel 12.76, huit modules metier | Extraire les comportements, pas seulement les routes |
| Front public | React 19.1, Inertia 2, Tailwind 3 | JSX et styles largement reutilisables |
| Site | Trois templates, cinq URL principales | Chantier plus petit que le backend et l'admin |
| Administration | Filament 3.3, 21 ressources, 75 routes d'ecran hors plugins | Reconstruire formulaires et workflows, pas seulement les listes |
| API | Environ 111 routes distinctes reconstituees | Inclut doublons dedupliques et scaffolding, pas 111 fonctions abouties |
| Mobile | Environ 66 couples methode/chemin appeles dans le code | Inclut services dormants et stubs ; usage reel a qualifier |
| Auth | Jetons personnels Sanctum | Compatibilite des sessions a etablir avant bascule protegee |
| Asynchrone | Jobs PHP, scheduler, observers, broadcasts | Remplacement par workers durables, pas par requetes longues |
| Livraison | Workflow FTP, sans build/test frontend visible | Remplacer la chaine de livraison pour un runtime Node |
| Tests historiques | Exemples racine et quelques tests matching modulaires | Construire un filet de caracterisation |

References : `README.md:3-24`, `bootstrap/app.php:9-20`,
`Modules/Profile/routes/api.php:14-90`, `package.json`, `composer.lock`,
`.github/workflows/main.yml`, `phpunit.xml:7-31` dans RaiNdolo.

## Contrats a reconcilier avant portage

| Parcours | Attente mobile | Backend audite |
| --- | --- | --- |
| Refresh | JSON refreshToken, token racine | Bearer Sanctum requis, data.token |
| Lecture message | POST messages/{id}/read | PATCH messages/{id}/read |
| Permission de message | POST messages/can-message | GET messages/can-message/{profileId} |
| Message instantane | recipientId, message | receiver_profile_id, content |
| Notifications | Tableau direct | Enveloppe avec pagination Laravel |
| Mot de passe | profile/change-password, new_password | auth/change-password, password |
| Like | matched, matchId a la racine | data.status, data.is_match |
| Profil | PUT partiel, preferences incluses | Certains champs relevent de routes specialisees |

References serveur : `Modules/Core/app/Http/Controllers/api/AuthController.php:387-405`,
`Modules/Profile/routes/api.php:63-90`, `Modules/Profile/app/Http/Resources/`.
References mobile : `services/api/client.ts:45-89`, `services/chat/instantMessageService.ts`,
`services/notification/notificationService.ts`, `services/profile/profileService.ts`.

Pour chaque divergence, documenter le comportement observe sur une instance
isolee, les clients concernes, le contrat retenu, l'adaptateur eventuel et les
tests. Ne pas rendre une API permissive pour satisfaire un stub mobile.
Les anciennes versions doivent conserver les contrats utiles ; les nouveaux
contrats incompatibles exigent une version ou un plan de mise a jour explicite.

## Risques prioritaires

| Priorite | Risque | Action exigee |
| --- | --- | --- |
| Bloquant | Preuve OTP insuffisamment liee a la finalisation d'inscription | Reconcevoir le lien de verification et tester les refus |
| Bloquant | Logs d'auth pouvant contenir secrets ou donnees personnelles | Supprimer les logs sensibles, politique de redaction |
| Bloquant | Profil public utilisant une resource trop riche | DTO public distinct et regles de visibilite |
| Bloquant | Polling Stripe et webhook peuvent desynchroniser paiement et abonnement | Une commande idempotente et transactionnelle |
| Elevee | Observers Laravel non declenches par une ecriture Node | Catalogue des effets et transfert explicite |
| Elevee | Ambiguite user/profile/match/message | Types et fixtures avec IDs differents |
| Elevee | Signalements sans persistance et quotas divergents | Decisions metier explicites et tests d'autorisation |
| Elevee | Migrations ne certifiant pas le schema deploye | Inventaire DDL effectif avant choix ORM |
| Elevee | Echec profil au demarrage mobile effacant les jetons | Eviter interruption, tester restauration et erreurs transitoires |

References : `Modules/Core/app/Http/Controllers/api/AuthController.php:53-75,252-254`,
`Modules/Profile/app/Http/Controllers/api/ProfileController.php:63-72`,
`Modules/Profile/app/Http/Resources/ProfileResource.php:30-58`,
`Modules/Subscription/app/Http/Controllers/Api/SubscriptionController.php:144-154`,
`Modules/Subscription/app/Http/Controllers/Api/StripeWebhookController.php:99-113`,
et mobile `store/slices/authSlice.ts:138-198`.

Ces constats ne sont pas une recette d'exploitation et n'ont pas ete testes
sur la production. Ne pas reproduire une faille au nom de la parite.

## Architecture cible

La recette locale selectionne maintenant MySQL via `.env.example` et `.env.local`
non versionne : DB_CONNECTION=mysql, DB_DATABASE=ndolo_next_recipe, serveur
XAMPP loopback. SQLite reste disponible pour les tests differentiels avec
DB_DATABASE=var/recipe.sqlite et DB_FOREIGN_KEYS actif par defaut. Le fallback
sans configuration reste sqlite/database/database.sqlite dans le nouveau projet.
DB_URL et les moteurs autres que SQLite/MySQL ne sont pas supportes. Le depot Laravel fournit bien
DB_CONNECTION=sqlite dans .env.example:23 ; aucun .env reel, cache config ou fichier
SQLite historique n'est disponible localement pour confirmer le deploiement.
Il n'y a pas de copie automatique des secrets, sessions, caches ou queues PHP.

Le [lot MySQL local](mysql-migration.md) ajoute mysql2, des migrations versionnees
et un acces asynchrone commun en lecture seule, sans modifier les contrats des
quatre routes publiques. Migration et seed sont limites a ndolo_next_recipe sur
loopback ; DDL non atomique, checksum et verrou, aucune suppression automatique.
Le seed copie huit tables synthetiques depuis SQLite, pas les users/tokens.
Profils, eglises et utilisateurs restent des schemas minimaux de fixtures.
MariaDB 10.11.19 est identifie dans XAMPP ; sa recette live reste a verifier.
PHP 8.3.37 est disponible dans C:\xampp\php\php.exe, mais vendor manque encore
et aucune parite runtime Laravel n'est demontree. Le moteur de production reste
inconnu ; ce choix de recette ne decide pas une bascule de production.

Monolithe modulaire TypeScript. Next.js App Router porte l'API HTTP et les vues.
Les services metier sont independants de React et des objets Request/Response.
Les workers et le scheduler sont des processus durables distincts, sans PHP a terme.

```text
Mobile + site + administration
             |
   Domaine historique / reverse proxy
             |
   Next.js Route Handlers /api/v1
             |
      Services metier
             |
   Base existante + stockage durable
             |
    Outbox / file de taches
             |
 Workers + scheduler + publication temps reel
```

- Garder le domaine et le prefixe API historiques pour les binaires deja diffuses.
- Utiliser Route Handlers, pas Server Actions, comme contrat public mobile.
- Runtime Node.js au depart ; pas de migration Edge simultanee.
- Conserver initialement moteur, IDs, precision monetaire et URL des medias.
- Choisir l'ORM seulement apres inspection du schema effectif et des types polymorphes.
- Conserver Bearer mobile ; les cookies web ne le remplacent pas.
- Verifier autorisations et droits Premium cote serveur, au niveau de la ressource.
- Exclure les donnees personnelles de tout cache partage.
- Garder initialement le protocole Echo/Pusher et ses noms d'evenements.
- Maintenir base64 d'inscription et multipart photos[] pendant la compatibilite.
- Publier les effets durables apres commit, via outbox lorsque necessaire.
- Utiliser les SDK etablis pour mots de passe, identites et signatures fournisseurs.
- Ne pas copier les secrets dans le code ou une variable NEXT_PUBLIC_.

Les Server Components utiliseront directement les services metier locaux lorsque
pertinent, sans appel HTTP a leur propre API. Les Server Actions resteront une
option interne aux vues, avec les memes controles d'autorisation.

## Regles de coexistence et de retour arriere

Un domaine a un seul proprietaire actif des ecritures et effets externes.
Une API facade qui relaie Laravel ne signifie pas que le domaine est migre.
Partager la base ne declenche pas les observers Eloquent depuis Next.js.

- Router progressivement par groupe d'endpoints ; conserver methode, body et headers utiles.
- Ne jamais rejouer une mutation ou un paiement sur les deux backends.
- Comparer en shadow seulement les lectures confirmees sans effets de bord.
- Employer des migrations additives compatibles avec les deux runtimes.
- Mettre Filament en lecture seule pour un domaine transfere, ou le faire appeler son proprietaire.
- Drainer les anciens jobs PHP ; Node ne peut pas consommer leur serialisation native.
- Une seule autorite active pour webhooks, renouvellements et envois de notifications.
- Tester le transfert inverse de responsabilite avant la bascule.
- Ne pas restaurer une ancienne base en effacant les paiements/messages survenus depuis.
- Retarder suppressions de colonnes et contraintes incompatibles jusqu'apres la fenetre de rollback.

## Lots et criteres de passage

Les lots 0-9 ci-dessous sont les grands domaines du plan initial, pas le nombre
de lots d'implementation encore ouverts. Le [suivi des lots restants](lots-restants.md)
donne l'etat courant et le decoupage previsionnel apres les livraisons verifiees.

### Lot 0 - Reference et contrats

Croiser inventaire serveur et appels mobile. Distinguer fonctions utilisees,
routes generees, stubs et besoins administratifs. Identifier les builds publies.
Produire OpenAPI, collection de tests et exemples anonymises. Recenser
observers, events, mails, jobs, cron et settings necessaires a chaque commande.

Sortie : chaque parcours critique a un contrat decide, un proprietaire et un test.

### Lot 1 - Socle et pilote en lecture seule

Initialiser Next.js et les controles locaux/CI. Identifier hebergement, schema
DDL effectif, contraintes, collations et configuration runtime, sans secrets.
Installer une base de recette a donnees synthetiques et un routage reversible.
Porter les referentiels en lecture seule comme premier pilote apres leurs contrats.
Etablir en parallele compatibilite des hashes et jetons Sanctum, sans imposer JWT.

Sortie : build et deploiement reproductibles, pilote compatible, rollback teste.
L'endpoint de sante initial ne valide que le serveur HTTP, pas la base.

### Lot 2 - Identite et sessions

Connexion, inscription/OTP, recuperation de mot de passe, comptes sociaux,
revocation et suppression. Revoir throttling, erreurs et logs. Tester les
jetons emis avant migration et les refresh concurrents. Documenter toute
reconnexion imposee ; elle ne doit pas etre une consequence accidentelle.

Sortie : anciennes sessions compatibles ou transition explicitement acceptee,
tests de refus et de permissions valides. Aucune route protegee bascule avant ce jalon.

### Lot 3 - Profils et medias

Profil prive/public, preferences, localisation et confidentialite. PUT partiel
sans effacement des champs absents. Deux protocoles photo maintenus ; limites,
miniatures, ordre et photo principale coherents meme sous concurrence.
Stockage partage durable et URL historiques preservees.

Sortie : parite mobile, refus d'acces croises et nettoyage des objets testes.

### Lot 4 - Matching et moderation

Caracteriser les deux algorithmes actuels avant toute convergence. Likes
reciproques transactionnels, demandes, blocages, signalements persistants et
restrictions. Clarifier les droits et quotas au lieu de copier les divergences.

Sortie : tests de likes concurrents, blocages et classement de reference acceptes.

### Lot 5 - Messages et notifications

REST, canaux prives Echo/Pusher, lecture/livraison, typing, non-lus, push, mails
et rappels differes. Qualifier les retries des vieux clients, sans exiger une
cle d'idempotence qu'ils n'envoient pas. Les clients suivants pourront en envoyer.
Ne pas traiter une URI locale de telephone comme un media accessible au serveur.

Sortie : tests multi-comptes, reconnexion, doublons, quotas et jobs en retard.

### Lot 6 - Abonnements et paiements

Plans, droits Premium, providers effectivement utilises, verification de webhook,
renouvellements, annulations et remboursements. Configuration absente = refus,
pas contournement de verification. Inbox unique par evenement/fournisseur et
attribution de droits unique par transaction. Valider montant, devise et reference.
Une meme commande traite polling, webhook et rapprochement. Pas d'appel
fournisseur lent sous transaction SQL longue. Tests uniquement sandbox/mocks autorises.

Sortie : doublons, desordre, panne intermediaire, remboursement partiel et
reconciliation valides. Toute integration inachevee est traitee explicitement.

### Jalon API - Autorisation de migrer les vues

- Contrats du perimetre migre passes et divergences resolues/documentees.
- Parcours critiques valides avec les versions mobiles concernees.
- Sessions, autorisations et donnees sensibles verifies entre comptes distincts.
- Droits Premium, paiements, files, rappels et cron coherents.
- Seuils d'erreurs/latences fixes a partir d'une mesure de reference puis respectes.
- Retour arriere repete et observation couvrant les taches differees pertinentes.

Des reponses HTTP 200 ou des tests unitaires seuls ne prouvent pas ce jalon.

### Lot 7 - Site public

Accueil, pages legales/CMS, suppression de compte et etats systeme. Garder JSX,
classes et rendu initial ; aucune refonte graphique simultanee. Server Components
par defaut, ilots clients pour interactions. Metadata, langues, sitemap, statuts
404/503, redirections et invalidation CMS explicites. Les URL historiques restent
la reference ; ne pas introduire /fr ou un basePath sans decision documentee.

Sortie : parite responsive, visuelle, accessibilite et SEO acceptee.

### Lot 8 - Administration

Pilote CMS : tables, filtres, formulaires bilingues, editeur riche, publication et
permissions. Puis referentiels, communautes/prieres, utilisateurs/profils,
moderation, messages/matchs et operations financieres. Completer settings,
dashboard, audit et remplacement utile des plugins Filament.
Les 75 routes d'ecran ne sont pas 75 designs uniques ; mutualiser sans creer
un framework CRUD generique avant d'avoir les vrais besoins.

Sortie : actions et actions groupees controlees serveur, effets metier identiques
aux API et recette des roles. Aucune ecriture directe contournant les services.

### Lot 9 - Retrait PHP

Verifier qu'aucun trafic, job, cron, webhook, media ou operation administrative
ne depend encore de Laravel. Retirer les processus, puis le code et les secrets
inutiles. Les suppressions irreversibles attendent la fin de la fenetre de rollback.

Sortie : fonctionnement complet sans processus PHP, sauvegarde et restauration
testees, documentation d'exploitation et responsabilites a jour.

## Strategie de tests

| Niveau | Preuve attendue |
| --- | --- |
| Unitaires | Regles, mapping, permissions et transitions |
| Contrat | Methodes, statuts, enveloppes, types, dates, montants, erreurs |
| Integration SQL | Contraintes, transactions, concurrence sur le moteur cible |
| Fournisseurs simules | Timeouts, erreurs, doublons, reprise sans appel reel |
| Sandbox paiement | Verification officielle et cycle de vie fournisseur |
| Mobile | Builds concernes, restauration, parcours et temps reel sur appareils |
| E2E web/admin | Roles, formulaires, workflows, responsive et accessibilite |
| Exploitation | Deploiement, drainage, panne de dependance et rollback |

Les fixtures doivent notamment distinguer user.id et profile.id. Les tests ne
doivent jamais utiliser les identifiants de production. Quand un lot integrera
un fournisseur, ajouter sa simulation avant de tester les erreurs externes.

## Decisions encore ouvertes

| Decision | Position initiale | Preuve avant validation |
| --- | --- | --- |
| Hebergement | Non connu ; serveur Node ou conteneurs requis | Inventaire acces/capacites et essai de deploiement |
| Base/ORM | Conserver le moteur existant ; ORM non choisi | Schema DDL, contraintes, driver et tests |
| Pilote local | MySQL local dedie via mysql2 ; SQLite conserve pour comparaison | MariaDB local verifie ; CI MySQL 8.4, parite Laravel et moteur deploye encore a confirmer |
| Sessions | Compatibilite Sanctum, pas de remplacement arbitraire | Tests tokens/hashes existants sur fixtures |
| Queue/stockage | Durables et partageables ; fournisseurs non choisis | Contraintes hebergement, reprise et cout |
| Admin | Remplacement complet progressif | Inventaire des usages/plugins reellement necessaires |
| Mobile distribue | Versions inconnues | Commits/builds et parcours de reference |
| CMS/langues | Conserver URLs et FR/EN | Decider slugs arbitraires, fallback et cache |
| Paiements | Migrer ceux reellement exploites | Inventaire contrats/comptes et sandbox |

Pas de chiffrage ferme avant qualification du schema, des usages et des integrations.

## Suivi d'avancement

- [x] Objectif de remplacement complet confirme.
- [x] Audit statique backend, mobile et interfaces realise.
- [x] Plan et structure initiale du projet crees.
- [x] Matrice de compatibilite priorisee redigee depuis les sources.
- [x] Contrat de succes professions et tests synthetiques ajoutes.
- [x] Handler professions connecte a SQLite de recette et tests d'integration ajoutes.
- [x] Interets, traits de personnalite et denominations implementes sur SQLite synthetique.
- [x] Verification des jetons Sanctum commencee sur fixtures isolees, sans route protegee.
- [x] Adaptateur Sanctum SQLite teste sur tables d'authentification temporaires.
- [x] Migration MySQL/MariaDB des pilotes publics et adaptateur Sanctum commun testes localement.
- [x] Acces SQLite/MySQL commun et scripts de migration/seed locaux ajoutes, sans changement HTTP.
- [x] Verification du lot referentiels sur MariaDB local consignee.
- [ ] Resultat distant du job CI MySQL 8.4 confirme.
- [x] GET auth/me et activite Sanctum valides localement sur fixtures (voir evolution.md).
- [x] Login/logout et parcours de session verifies sur SQLite/MariaDB et HTTP synthetique.
- [x] Backend aligne au protocole refresh du mobile inchange, teste avec ses sources existantes.
- [x] GET profile et rotation Bearer atomique verifies sur fixtures et apres redemarrage serveur.
- [x] Inscription email du mobile inchange persistee, photos JPEG et reconnexion verifiees sur serveur reel local.
- [x] Challenges OTP anonymes, quotas et consommation testes sur SQLite/MariaDB avec SMS simule.
- [x] PUT profile partiel, preferences/localisation et pivots interets/traits verifies sur SQLite/MariaDB et sources mobiles inchangees.
- [x] Upload/suppression/ordre/principale photos et file durable de nettoyage verifies sur SQLite/MariaDB et HTTP multipart mobile.
- [x] Reconciliation locale hors ligne des anciens medias testee sur fixtures isolees, dry-run par defaut.
- [x] Changement/reset et revocations atomiques Next, queue chiffree et SMTP loopback verifies avec les helpers mobiles inchanges.
- [x] Suppression authentifiee du graphe pilote, garde de schema et medias apres commit verifies sur SQLite/MariaDB/HTTP ; production desactivee.
- [x] Backend OIDC Google/Apple, nonces/identites/liaison explicite et sessions sociales verifies avec JWKS locaux et Postman ; pas de login fournisseur reel.
- [x] POST profil authentifie sans donnees fictives, obligatoire avant les medias pour un nouveau compte social sans profil.
- [x] Consultation GET profiles/{id} migree/testee avec getProfileDetails mobile, champs et visibilite source conserves sur instruction utilisateur.
- [x] Decouverte/matching valides localement : deux scores, swipes, demandes, blocages/unmatch et outbox, sans livraison ni moderation complete.
- [x] Premier lot messagerie HTTP valide localement : POST messages, GET conversations/historique, texte/prayer/verse, migration 012 et garde de suppression ; read/non-lus, temps reel et workers restent hors lot.
- [ ] Ajout front demande, absent des sources : page web reset accessible depuis l'email (seul element de reste-a-faire-hors-existant.md).
- [ ] Ecrans forgot/reset branches, destination du lien et livraison email/worker production valides ; transition du broker/cookies Laravel qualifiee.
- [ ] SMS reel, bienvenue asynchrone et reconciliation durable des medias apres crash valides avant production.
- [ ] Parcours complet sur appareil/Expo et gestion des pannes reseau verifies (aucune modification mobile imposee).
- [ ] Contrats historiques valides sur environnement isole.
- [ ] Schema effectif et hebergement identifies.
- [ ] Premier referentiel migre et compare.
- [ ] Strategie Sanctum complete validee avec Laravel et versions mobiles concernees.
- [ ] Jalon API atteint.
- [ ] Site public migre.
- [ ] Administration et workers remplaces.
- [ ] Laravel retire apres fenetre de retour arriere.

Les resultats des verifications du socle initial sont a distinguer de cette
checklist metier ; ils ne valident aucune API historique.

## References Next.js

- [Backend for Frontend](https://nextjs.org/docs/app/guides/backend-for-frontend)
- [Route Handlers](https://nextjs.org/docs/app/api-reference/file-conventions/route)
- [Self Hosting](https://nextjs.org/docs/app/guides/self-hosting)
- [Authentication](https://nextjs.org/docs/app/guides/authentication)

Reverifier les options exactes avec la version Next.js verrouillee du projet.
