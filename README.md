# Ndolo Next

Socle Next.js pour le remplacement complet du backend Laravel, du site public
et du backoffice Filament de Ndolo. Migration des API en premier, validation avec
le mobile existant, puis migration des vues et de l'administration.

Le plan de reference est dans [docs/migration-plan.md](docs/migration-plan.md).
Le [suivi d'evolution](docs/evolution.md) distingue les travaux en cours des
jalons effectivement verifies.
Les [lots restants](docs/lots-restants.md) regroupent le decoupage previsionnel
API, site et administration, ainsi que la prochaine etape de messagerie.
Le [reste a faire hors existant](docs/reste-a-faire-hors-existant.md) contient
uniquement la page web de reset demandee, sans inventaire d'autres ajouts.

La [matrice de compatibilite](docs/api-compatibility.md) recoupe les contrats
Laravel/mobile. Le [pilote professions](docs/professions-pilot.md) dispose d'un
[contrat OpenAPI](contracts/openapi.json) et d'un schema JSON teste sur des
exemples synthetiques. Son endpoint Next.js lit une base MySQL de recette
separee ; SQLite reste disponible pour les comparaisons differentielles.
La comparaison avec Laravel reste a effectuer.
Les [autres referentiels publics](docs/public-references.md) disposent aussi de
leurs routes sur les deux moteurs : interets, traits de personnalite et denominations.
Le [lot Sanctum](docs/sanctum-compatibility.md) comporte un verificateur et un
adaptateur SQLite/MySQL. [GET /api/v1/auth/me](docs/auth-me.md) est protege par
Bearer et renvoie utilisateur, profil et reglages autorises. Aucun compte ni jeton
n'est peuple dans la recette publique. [Login et logout](docs/auth-sessions.md)
sont implementes. [Profil propre et rotation Bearer](docs/session-restoration.md)
sont aussi disponibles. Le [contrat du mobile inchange](docs/mobile-session-contract.md)
est maintenant la reference : le backend emet le refreshToken attendu et sert
le renouvellement JSON sans Bearer, avec reponse a la racine.
L'[inscription et OTP](docs/registration-otp.md) ajoutent la creation reelle du
compte/profil/photos et des challenges SMS independants. L'envoi SMS reel n'est
pas configure ni valide. Le [point de reprise](docs/reprise.md) recense les
limites avant production et le prochain lot.
La [modification du profil](docs/profile-update.md) persiste les champs partiels,
preferences, libelle localisation, interets et traits via PUT /profile.
La [gestion des photos](docs/profile-photos.md) ajoute upload multipart,
suppression, ordre/principale et file persistante de nettoyage apres commit.
Le [lot mots de passe](docs/password-recovery.md) ajoute changement, demande
de recuperation et reset a usage unique, avec queue email chiffree et worker SMTP.
La [suppression du compte](docs/account-deletion.md) traite le graphe local deja
migre et les medias apres commit ; desactivee par defaut et bloquee en production.
Le [lot social](docs/social-auth.md) verifie les ID tokens Google/Apple, nonces,
identites et liaisons explicites. Les boutons/helpers du mobile restent des
stubs sans preuve ; aucun succes social utilisateur n'est pretendu.
La [consultation des profils](docs/other-profile.md) conserve les champs et regles
Laravel a la demande explicite de l'utilisateur, sans durcissement de confidentialite.
La [decouverte et le matching](docs/matching.md) ajoutent les deux scores distincts,
likes/pass, demandes, matchs et blocages, avec outbox transactionnelle sans envoi.
La [messagerie HTTP](docs/messaging.md) ajoute envoi texte/prayer/verse,
conversations et historique complet, avec marqueurs d'events atomiques sans livraison.
Voir le [guide MySQL local](docs/mysql-migration.md) pour les limites et garde-fous.

## Etat initial

- App Router, TypeScript strict, ESLint et Vitest.
- Une page technique non indexable et `GET /api/health`.
- `GET /api/v1/professions` connecte en lecture seule a MySQL ou SQLite.
- `GET /api/v1/interests`, `/api/v1/personality-traits` et `/api/v1/denominations`
  avec leurs enveloppes et champs propres, pas une liste id/name generique.
- `GET /api/v1/auth/me` avec projection privee complete et activite transactionnelle.
- `POST /api/v1/auth/login` avec hashes PHP compatibles et rotation transactionnelle.
- `POST /api/v1/auth/logout` avec revocation du jeton legacy courant ou de la session mobile courante.
- `GET /api/v1/profile` direct avec mainPhoto/profileImage et sans requetes settings.
- `PUT /api/v1/profile` partiel et transactionnel, avec projection complete et
  personalityTraits coherents entre GET/PUT, sans elargir les DTO d'authentification.
- `POST /api/v1/profile/photos`, `DELETE /api/v1/profile/photos/{id}`,
  `PUT /api/v1/profile/photos/reorder` et `PUT /api/v1/profile/photos/{id}/set-main`.
- `POST /api/v1/profile/change-password` et alias `/api/v1/auth/change-password`.
- `POST /api/v1/auth/forgot-password` accepte une demande en queue ;
  `POST /api/v1/auth/reset-password` consomme une preuve, sans creer de session.
- `DELETE /api/v1/auth/delete-account` avec {password}, pilote local explicite
  ACCOUNT_DELETION_ENABLED=true et garde du schema connu (pas de cascade inconnue).
- `POST /api/v1/auth/social-challenge`, `/social-login`, `/social-link` et aliases
  `/api/v1/auth/google`, `/api/v1/auth/apple` avec preuves OIDC obligatoires.
- `POST /api/v1/profile` cree explicitement un profil completement valide pour
  un compte authentifie sans profil ; GET/PUT ne le creent jamais implicitement.
- `GET /api/v1/profiles/{id}` reprend la consultation authentifiee par ID profil,
  sans ajouter de filtre actif/adulte/match ni retirer de champ du contrat source.
- `GET /api/v1/matches` et `/matches/discover`, swipes like/pass, listes de demandes,
  matchs/recents/likes, accept/decline/block et unmatch conservent les regles source.
  Les trois corrections de foi/localisation/objectifs ont ete autorisees explicitement.
- `POST /api/v1/messages`, `GET /api/v1/messages/conversations` et
  `GET /api/v1/messages/conversation/{matchId}` : pending/accepted conserves,
  sans quota de trois conversations applique ni gate Premium. Medias hors perimetre.
- `POST /api/v1/auth/refresh` accepte le vrai refreshToken serveur dans le corps
  (reponse racine) ou le Bearer legacy sans ce champ (ancienne reponse imbriquee).
- `POST /api/v1/auth/register` cree compte, profil, interets, photos et session.
- `POST /api/v1/auth/send-verification-code`, `/resend-verification-code` et
  `/verify-phone` gerent un challenge anonyme, sans verifier implicitement un compte.
- Medias JPEG locaux servis sous `/storage/profile-photos/{filename}` et son alias legacy.
- Pilote local uniquement, aucune connexion a la production.
- Aucun ORM ni worker impose ; stockage media local et adaptateur SMS Twilio explicites.
- Le projet Laravel et le projet mobile ne sont pas modifies par ce socle.

## Prerequis

Node.js 22.12+ dans la branche 22 LTS, ou Node.js 24 LTS. La version locale de
reference figure dans `.node-version`. npm est utilise et les dependances sont
verrouillees dans `package-lock.json`.

Pour la recette par defaut, demarrer MySQL/MariaDB XAMPP avant les commandes SQL.
Le serveur local identifie est MariaDB 10.11.19 a `127.0.0.1:3306`, compte `root`
sans mot de passe. Cette configuration est exclusivement locale, jamais de production.
PHP 8.3.37 est disponible via `C:\xampp\php\php.exe`. Une sonde PHP independante
du filtre et un oracle Unicode Trim Laravel 12.76 ont ete executes ; cela ne
certifie pas une parite HTTP complete de l'application Laravel.

```sh
npm ci
node -e "require('node:fs').copyFileSync('.env.example', '.env.local', require('node:fs').constants.COPYFILE_EXCL)"
npm run db:recipe
npm run db:recipe:references
npm run db:mysql:migrate
npm run db:mysql:recipe
npm run dev
```

Ouvrir `http://localhost:3000`. Sur Windows, si PowerShell refuse `npm.ps1`,
utiliser `npm.cmd` a la place de `npm` sans changer la politique d'execution.

## Verification

```sh
npm run check
```

Cette commande execute ESLint, TypeScript, les tests puis le build de production.
Les commandes `lint`, `typecheck`, `test` et `build` sont aussi disponibles
separement. `test:watch` lance les tests en continu.

Les tests de contrat locaux valident une forme JSON, pas une API historique en
fonctionnement. Aucune base ou requete production n'est necessaire pour les lancer.
Les tests d'integration creent leurs propres bases SQLite temporaires et les
suppriment ensuite ; ils ne dependent pas du seed de recette. `npm run check`
ne requiert pas de serveur SQL externe.

```sh
npm run test:mysql
```

Cette verification separee requiert le serveur local et les droits de creation
de bases temporaires `ndolo_next_test_*`, nommees de facon unique. Son nettoyage
ne doit supprimer que la base creee par le test, jamais `ndolo_next_recipe`.
Verification locale apres messagerie : 2441 tests standards passes via
`npm run check`, lint, typage et build valides. Suite MariaDB complete : 326 passes,
1 ignore sur 327 (symlink fichier sans privilege Windows), dont 38 cas coeur
messagerie sur MariaDB reel. Les douze tests HTTP optionnels des sources mobiles
inchangees passent, dont le vrai messagesService. Sans UI Expo ; le mismatch
auth Redux user.id/profile.id reste connu et non corrige.
Cela ne prouve pas encore la parite avec Laravel ou le mobile publie.

```sh
npm run build
npm run test:auth:http
```

Ce smoke test lance le serveur sur un port local libre et une base temporaire
`ndolo_next_http_*`. Il verifie login -> profil, redemarrage du serveur et relance
avec le meme Bearer, refresh -> ancien jeton 401 -> profil -> logout -> 401,
panne technique 503 et limitation 429, puis supprime uniquement sa propre base.
Il teste maintenant aussi l'expiration d'acces et plusieurs refresh JSON paralleles.
Aucun identifiant de connexion utilisateur n'est fourni pour la recette publique.

Comme le login Laravel audite, une connexion reussie revoque tous les anciens
jetons personnels de ce compte (donc les autres appareils). Logout ne revoque
que le jeton utilise pour les credentials legacy ; une session mobile geree
ferme tous ses acces lies et son refreshToken. Le login renvoie data.refreshToken,
et le refresh JSON renvoie token/refreshToken/token_type a la racine. Le credential
de refresh est distinct, hashe en DB et stable jusqu'a revocation/expiration pour
supporter les appels concurrents du client actuel. Durees par defaut : acces
15 minutes, session 30 jours absolus sans prolongation implicite. Aucun cookie
n'est emis. La branche Bearer legacy conserve son ancienne enveloppe. Les compteurs
partages limitent les tentatives avant verification couteuse, sans logs de secrets.

```sh
npm run test:mobile-contract
```

Ce test local optionnel charge les fichiers existants du depot frere Ndolo-Mobile,
sans les modifier. Il utilise le vrai HTTP et une base temporaire, avec un faux
adaptateur AsyncStorage natif ; il verifie login, 401 concurrents, refresh explicite,
stockage des deux champs et logout. Un second parcours cree un compte avec le
payload d'onboarding,
relit utilisateur/profil/photos/interets/operation en SQL, redemarre le serveur,
charge les JPEGs et se reconnecte avec le mot de passe persiste. Expo/iOS/Android et les ecrans ne sont pas
executes ni type-checkes. Le depot frere est requis ; la CI de ce seul depot ne
pretend pas verifier un client absent. Axios de test respecte la plage declaree
par le mobile et n'est utilise que comme dependance de developpement.
Le troisieme parcours charge aussi profileService.ts : mapping des edits actifs,
preferences et localisation, refus 422, relecture SQL et persistance apres redemarrage.
Le quatrieme execute uploadPhoto/deletePhoto sur du vrai HTTP multipart :
adaptateur FormData natif {uri,name,type} explicite dans Node, stockage reel,
JPEGs/miniatures, ordre/principale et suppression. Pas d'execution UI Expo.
Le cinquieme utilise le payload de changement et les helpers forgot/reset,
revoque les anciens acces/refreshs, traite la queue via SMTP loopback puis
reconnecte le compte avec le nouveau mot de passe. L'ecran forgot du mobile
reste simule et l'ecran reset absent : ce n'est pas une recette utilisateur.
Le sixieme reprend le payload web de suppression, controle SQL/medias/jobs et
le refus des credentials par le client existant apres redemarrage. Aucun ecran
suppression mobile n'est ajoute. Toute activation de production est bloquee :
graphes futurs, retention/billing et anciennes sessions doivent etre qualifies.
Le septieme refuse les helpers sociaux sans preuve, meme avec un Bearer valide,
sans creer un compte ni remplacer les credentials. Les tests sociaux positifs
sont separes : preuves signees de fixtures, pas un login reel Google/Apple.
Le huitieme charge getProfileDetails et resolveImageUrl existants et verifie le
mapping des champs et les regles de consultation source, sans modification mobile.
Les trois suivants couvrent getProfiles/likeProfile/passProfile, likeBack reciproque,
demandes/accept/decline/recents, blocage et unmatch avec persistance apres restart.
Les erreurs sont celles normalisees par le client existant (statusCode), pas un
nouvel objet Axios invente. Who-liked-me garde sa liste legacy : l'adaptation au
helper likes/count/isPremium reste liee aux droits/abonnements, sans faux Premium.
Le douzieme charge messagesService inchange sur HTTP reel : envoi, conversations
et historique, sans execution de l'UI ni correction de l'identite Redux.

```sh
npm run test:social
```

Suite HTTP opt-in : les vrais endpoints Next et MariaDB temporaires utilisent
des JWKS locaux et des cles ephemeres. Avec SOCIAL_POSTMAN_TEST=1, deux cas
supplementaires executent les mocks Postman locaux et confirment les requetes
des deux membres. Passage complet observe : 21 tests. Aucun serveur/modele
fournisseur substitue en production, pas d'override JWKS dans la configuration
application ; seul un preload de TEST redirige les URLs fixes dans le banc.
La regression sociale apres messagerie repasse les 21 tests, dont les deux cas
Postman effectifs ; cela reste une preuve locale sur JWKS simules.
Client IDs OAuth reels, nonce/callback/SDK, reauth des comptes sans password et
onboarding UI restent a qualifier avant activation. Voir social-auth.md.

`npm run mail:password-resets -- --help` documente le runner email local explicite.
Il exige recette + SMTP loopback et refuse la production ; aucun cron/livraison
externe n'est active. La configuration reelle, la page cible, la retention et la
transition des anciens tokens/cookies Laravel restent a qualifier. Une demande
en queue n'est pas une preuve de livraison email. Voir password-recovery.md.

`npm run media:reconcile` fournit un inventaire dry-run local des anciens medias
non references. Aucune suppression sans `--apply --offline-confirmed`, apres arret
de tous les ecrivains ; ce flag est une attestation manuelle, pas une detection.
Voir les garde-fous et limites dans [profile-photos.md](docs/profile-photos.md).

ESLint 9 est temporairement verrouille : les plugins import/accessibilite/React
de `eslint-config-next` ne declarent pas encore la compatibilite ESLint 10.
npm signale la fin de support de cette branche. Reevaluer ce verrouillage des
que ces plugins supportent ESLint 10, sans ignorer leurs peer dependencies.

```sh
npm run build
npm start
```

`GET /api/health` indique uniquement que le handler HTTP fonctionne. Ce n'est
pas un controle de disponibilite de la base, des paiements ou des workers.
La reponse est volontairement minimale et non cacheable.

## Configuration et securite

`.env.example` documente les variables communes avec Laravel. La commande de
demarrage ci-dessus cree `.env.local` uniquement s'il n'existe pas : ne pas la
relancer pour ecraser une configuration existante. Sur ce workspace, ce fichier
local est deja configure pour la recette. Ne pas copier les secrets Laravel
dans le depot ; utiliser `.env.local` (ignore) ou le gestionnaire de secrets.
Une variable `NEXT_PUBLIC_` est publique : ne jamais y placer de secret.

`npm run db:recipe` cree uniquement `var/recipe.sqlite` avec trois professions
synthetiques. Si le fichier existe, il reste inchange. Il ne s'agit pas d'une
copie de la base Laravel. Le fichier et les journaux SQLite sont ignores par Git.
Les lecteurs SQLite ouvrent ce fichier en lecture seule et refusent de le creer
implicitement. `.env.example` et la configuration locale actuelle selectionnent
`DB_CONNECTION=mysql`, `DB_DATABASE=ndolo_next_recipe` avec les valeurs XAMPP
ci-dessus. Ne pas ecraser un `.env.local` existant pour changer de moteur.

Le runtime commun `src/server/database.ts` utilise `mysql2` et un snapshot
`REPEATABLE READ`, `READ ONLY` pour les lectures publiques. auth/me utilise une
transaction d'ecriture limitee au suivi d'activite apres projection reussie.
Les quatre routes publiques sont asynchrones,
sans changement de contrat HTTP. L'ajout de MySQL exige bien du SQL, un driver
et des migrations, pas seulement une variable de configuration.

Pour SQLite, selectionner explicitement `DB_CONNECTION=sqlite` et
`DB_DATABASE=var/recipe.sqlite`. Le fallback du code sans configuration reste
SQLite avec `database/database.sqlite`, pas le choix de la recette actuelle.
`DB_FOREIGN_KEYS` est actif par defaut (true/false ou 1/0). `better-sqlite3`
reste un module natif exigeant un binaire compatible ou des outils de compilation.
`DB_URL` n'est pas supportee : ne pas la definir. Les autres moteurs sont refuses.
L'ancienne variable DATABASE_SQLITE_PATH n'est plus utilisee.

Une base absente ou invalide produit HTTP 503 sans details internes, jamais
une fausse liste vide. Ne pas pointer ce pilote vers une base de production.
Les scripts MySQL ciblent uniquement la base locale dediee ; aucun DROP ou
deploiement/migration automatique n'est prevu. Le DDL MySQL n'est pas atomique.
Les details de checksum, verrouillage et reprise manuelle sont dans le
[guide MySQL](docs/mysql-migration.md). SSL/TLS et compte a privileges minimaux
restent a qualifier avant production. Le moteur de production est inconnu ;
sessions/cache/queues Laravel ne sont pas migres.

`npm run db:recipe:references` ajoute les referentiels et leurs relations minimales
dans le seul fichier de recette. Il verifie que ce fichier correspond a la recette
synthetique connue avant d'ecrire, puis applique l'extension en transaction. Une
extension deja appliquee n'est pas rejouee. Les tables minimales churches/profiles
ne representent pas une migration de ces domaines ; elles servent aux compteurs.

La page technique demande aux moteurs de ne pas l'indexer. Ce n'est pas une
protection d'acces ; un environnement de recette doit etre protege par ailleurs.

## Git et livraison

Le depot local est independant des projets historiques. Aucun commit, depot
distant, push ou deploiement n'est necessaire pour utiliser ce socle.
Avant la premiere publication : revoir les fichiers, executer `npm run check`,
choisir le depot distant et autoriser explicitement le commit et le push.

La CI GitHub Actions du socle execute les controles sur pull request et push.
Un job MySQL 8.4 est ajoute pour la verification separee ; son execution et ses
resultats restent a confirmer. La CI ne deploie rien et n'utilise aucun secret
de production.
