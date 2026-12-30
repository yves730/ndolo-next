# Recette MySQL locale

## Perimetre et etat

Le pilote public dispose d'un acces SQLite/MySQL commun. Il ne migre ni la base
historique ni les domaines complets profils, eglises ou utilisateurs. Le moteur,
le schema effectif et la configuration de production restent inconnus.
Les contrats des quatre routes publiques restent inchanges ; ajouter MySQL
necessite toutefois un driver, des requetes et des migrations propres.

Environnement local identifie : XAMPP dans `C:\xampp`, serveur
`127.0.0.1:3306`, MariaDB `10.11.19-MariaDB`, utilisateur `root`, mot de passe
vide. Ces identifiants ne sont acceptables qu'en local isole, jamais en production.
PHP `8.3.37` est disponible dans `C:\xampp\php\php.exe`. La sonde PHP independante
du filtre et l'oracle Unicode Trim Laravel 12.76 ont ete executes, sans prouver
une parite HTTP de l'application Laravel complete.
La recette et les tests locaux ont ete executes sur cette instance MariaDB.
Le job CI MySQL 8.4 est ajoute, mais son execution distante reste non verifiee.

## Initialisation

Depuis la racine du projet, demarrer le serveur XAMPP puis executer :

```sh
npm ci
node -e "require('node:fs').copyFileSync('.env.example', '.env.local', require('node:fs').constants.COPYFILE_EXCL)"
npm run db:recipe
npm run db:recipe:references
npm run db:mysql:migrate
npm run db:mysql:recipe
npm run dev
```

La copie exclusive est uniquement pour un `.env.local` absent. S'il existe deja,
ne pas l'ecraser ni relancer la copie : examiner sa configuration localement.
Sous PowerShell, utiliser `npm.cmd` si `npm.ps1` est bloque.
Les deux commandes SQLite doivent preceder le seed MySQL : elles creent puis
etendent `var/recipe.sqlite`, source synthetique obligatoire, sans lire Laravel.

`.env.example` et la configuration locale actuelle ciblent :

```dotenv
DB_CONNECTION=mysql
DB_HOST=127.0.0.1
DB_PORT=3306
DB_DATABASE=ndolo_next_recipe
DB_USERNAME=root
DB_PASSWORD=
```

`scripts/mysql-config.mjs` valide le moteur, le nom de base et le port. Ne pas
definir `DB_URL`, meme vide : cette configuration n'est pas supportee par MySQL.
Les scripts chargent l'environnement via `@next/env`. Des variables de processus
existantes peuvent primer : verifier la cible sans afficher les secrets.

## Migration versionnee

`npm run db:mysql:migrate` execute `scripts/migrate-mysql.mjs` avec le DDL
versionne dans `migrations/mysql/001-reference-pilot.json`, `002-auth-me.json`
puis `003-login-attempts.json` et `004-mobile-refresh-sessions.json`.
La premiere migration deja appliquee n'est pas modifiee ; 002 ajoute le schema
de lecture profil/settings avec colonnes nullables pour les anciennes fixtures.
003 ajoute uniquement les compteurs d'admission login partages et leur index
de nettoyage. Aucun mot de passe, email brut ou jeton n'y est stocke.
004 ajoute les sessions de refresh hashees et leurs liens d'acces, sans modifier
les migrations deja appliquees. Les nouvelles tables ne sont jamais peuplees
par le seed public ; seul un login valide peut creer sa session.

Le runner inclut maintenant les migrations additives 005-012 des lots suivants,
sans modifier 001-011 deja appliquees. 011 cree user_matches et matching_events ;
012 ajoute messages et message_events. 012 a ete appliquee uniquement a la recette
locale, puis 001-012 et seed public relances avec checksums identiques et sans
rejeu. Aucun utilisateur, match, message ou event n'est peuple par le seed public.
012 aussi est maintenant immutable. Voir matching.md et messaging.md.

- Seuls les hosts loopback `127.0.0.1`, `::1`, `localhost` et la base exacte
  `ndolo_next_recipe` sont acceptes par le script.
- Un verrou nomme `ndolo_next_recipe:pilot-v1` serialise migration et seed.
- La base est creee en `utf8mb4`/`utf8mb4_bin` ; une base existante avec un
  charset/collation incompatible est refusee, pas convertie.
- Avant la premiere migration, les tables, vues ou objets inconnus sont refuses,
  meme si leurs tables sont vides.
- `ndolo_migrations` conserve version, checksum et debut/fin d'application.
  Une version connue terminee avec le meme checksum est ignoree au relancement.
  Cela ne constitue pas un audit exhaustif d'une derive manuelle du schema.
- Un checksum divergent, un historique inconnu ou un DDL partiel exige une
  inspection manuelle. Aucun DROP, recreation ou reparation automatique.

Le DDL MySQL provoque des commits implicites : la migration n'est **pas atomique**.
L'intention est inscrite avant les instructions DDL ; une interruption laisse
un marqueur incomplet (`applied_at` nul). En cas de `PARTIAL DDL`, arreter les
relances, examiner le journal et le schema dedie, puis decider explicitement la
reprise. Ne pas supprimer le marqueur pour faire croire a une migration vierge.

Le schema contient IDs `BIGINT UNSIGNED`, dates `DATETIME(6)`, index et cles
etrangeres du pilote. `profiles`, `churches` et `users` sont des fixtures
minimales, **pas des migrations metier completes**. Les tables d'authentification
existent pour les integrations synthetiques ; aucun utilisateur ni jeton n'est
ajoute par le seed public. Le polymorphisme des tokens n'impose pas de FK users.

## Copie des fixtures

`npm run db:mysql:recipe` execute `scripts/create-mysql-recipe.mjs`. Sa source
est exclusivement `var/recipe.sqlite`, ouverte en lecture seule avec fichier
existant obligatoire. Il controle tables/colonnes, marqueur de recette et
identite des professions, puis lit seulement les projections explicites de :

`professions`, `interests`, `personality_traits`, `denominations`,
`church_practices`, `denomination_practices`, `churches`, `profiles`.

Ce n'est ni un import de dump ni un outil d'import de donnees reelles.
Les IDs et relations sont conserves. La destination doit avoir la migration
connue terminee, sans objets inconnus. Au premier seed, toutes les tables de
donnees, y compris `users` et `personal_access_tokens`, doivent etre vides.
Une destination non vide sans marqueur est refusee, jamais ecrasee ou tronquee.

Les huit tables sont inserees dans une seule transaction InnoDB avec le marqueur
`ndolo_recipe_seeds`. Au relancement, checksum de source et contenu destination
sont compares avant de sauter le seed. Toute divergence exige une revue, pas un
reseed destructif. Les utilisateurs et tokens ne sont ni lus dans la source ni
peuples dans la destination. Apres une perte de connexion pendant un commit,
examiner l'etat avant de relancer ; ne pas presumer que rien n'a ete ecrit.

## Lectures et compatibilite

`src/server/database.ts` expose des lectures asynchrones communes. SQLite reste
disponible avec `DB_CONNECTION=sqlite`, `DB_DATABASE=var/recipe.sqlite` et
`DB_FOREIGN_KEYS=true` ; son ouverture ne cree jamais implicitement de fichier.
MySQL utilise `mysql2`, parametres lies, `dateStrings`, `supportBigNumbers` et
`bigNumberStrings`, fuseau UTC et session `time_zone='+00:00'`. Chaque lecture
commune utilise un snapshot `REPEATABLE READ`, `READ ONLY` pour garder relations
et compteurs coherents. Aucun handler ne migre ou ne peuple la base.

Les tris textuels MySQL utilisent explicitement `BINARY` pour conserver l'ordre
UTF-8 binaire du pilote SQLite, au lieu d'heriter de la collation generale
insensible a la casse du serveur XAMPP. Cela ne certifie pas la collation de
production. Les IDs publics restent des nombres entiers surs JavaScript ; les
valeurs trop grandes sont refusees, pas arrondies. Les IDs Sanctum restent des
chaines et acceptent la plage unsigned MySQL, sans imposer sa limite a SQLite.

`auth/sanctum-database.ts` branche le verificateur sur les deux moteurs.
`auth/sanctum-sqlite.ts` reste une reference de parite SQLite. Le service
[auth/me](auth-me.md) ajoute une projection privee et les updates d'activite
dans une transaction READ WRITE distincte, avec verrou sur le jeton. Les autres
lectures restent READ ONLY. Login/logout sont exposes et utilisent leurs
transactions atomiques propres. La rotation Bearer est implementee sans nouveau
schema : un seul jeton remplace, permissions et expiration absolue conservees.

## Verification

```sh
npm run check
npm run test:mysql
npm run test:auth:http
npm run db:mysql:migrate
npm run db:mysql:recipe
```

`check` conserve les controles par defaut sans serveur externe. `test:mysql`
est une suite separee sur serveur reel local : bases temporaires uniques
`ndolo_next_test_*`, droits CREATE/DROP requis pour ces seules bases, nettoyage
limite a la base creee par chaque test. Ne jamais lui faire nettoyer la recette
ou une base historique. Les relances migration/seed doivent verifier les
checksums sans ecraser de donnees.

Apres initialisation, controler aussi les GET anonymes `/api/v1/professions`,
`/api/v1/interests`, `/api/v1/personality-traits`, `/api/v1/denominations` :
schemas et enveloppes inchanges, IDs, tris accentues, dates UTC/microsecondes,
pivots et compteurs. Comparer avec SQLite sur les memes fixtures et verifier
le 503 generique/no-store en cas d'indisponibilite.

Resultats historiques du socle (chiffres conserves) :

- npm run check : lint, typage, 341 tests sans serveur externe et build reussis.
- npm run test:mysql : 72 tests sur MariaDB reel reussis, avec base temporaire
  distincte creee et supprimee par la suite de tests.
- Les quatre reponses completes comparees a SQLite sur les memes fixtures sont
  identiques (ordre des pratiques compare sans contrainte, comme le contrat).
- Types numeriques, casse/accents, espaces, emoji, nulls, dates a six chiffres,
  soft deletes et compteurs verifies. Pas de renumerotation des IDs.
- Snapshots et refus d'ecriture en transaction READ ONLY verifies sur MariaDB.
- Sanctum : recherche par ID/hash, plage BIGINT unsigned entiere, expiration,
  capacites, owner et revocation verifies sur les tables MySQL temporaires.
- Serveur Next.js de production local : GET 200/schema valide et POST 405 pour
  chacune des quatre routes publiques. Meme Cache-Control: no-store.
- Migration relancee : checksum valide, aucune instruction DDL rejouee.
- Seed relance : source et destination identiques, aucune ligne ecrasee.
- Migration 002 appliquee puis relancee : 001 et 002 conservees sans rejeu.
- Smoke HTTP auth/me sur serveur de production local : 200 authentifie complet,
  401 anonyme/revoque, 503 technique sans trace d'activite. Base de test supprimee.
- Le smoke inclut maintenant login bcrypt PHP -> me -> logout -> 401, ainsi que
  la limite de tentatives 429/Retry-After ; aucun credential reel n'est employe.
- Relance 003 : checksum verifie, pas de rejeu. Rotation concurrente, ordre des
  verrous compte/jeton et admission concurrente ont ete testes sur MariaDB.
- Profil et refresh : controle HTTP de restauration apres redemarrage du serveur.
- Le backend sert maintenant le parsing/intercepteur mobile inchange grace a un
  vrai refreshToken serveur et la reponse racine. Aucun fichier mobile modifie.

Ce sont des preuves sur donnees synthetiques locales, pas un test du mobile
publie ni de Laravel en execution. MySQL 8.4 n'a pas ete lance sur cette machine ;
la CI ajoutee devra fournir cette preuve complementaire apres publication.

### Verification courante apres messagerie

- npm run check : 2441 tests standards passes, lint, typage et build reussis.
- Suite MySQL complete : 326 passes, 1 ignore sur 327 (symlink Windows), dont
  38 cas coeur messagerie MariaDB reel, posts concurrents et expiration apres
  attente reelle de verrou, block/unmatch, rollback outbox et suppression dans
  les deux ordres. Garde SELECT simple non bloquante pour A sans lien pendant
  verrou des profils de B ; ancien deadlock non reproduit.
- Migration 012 appliquee seulement a la recette ; relance 001-012 et seed
  verifies identiques, aucun utilisateur/message peuple, aucune migration reecrite.
- message_events contient trois marqueurs atomiques avec le message, sans worker
  ni livraison. Garde de suppression metadata 012 stricte : 503 avant effets
  destructifs si contenu/events partages lies, aucune cascade partagee ajoutee.

Les bases temporaires de tests ne sont ni la recette ni la production. Les
resultats auth HTTP et la regression sociale encore a confirmer sont dans reprise.md.

## Secrets et production

`.env.local`, `var/`, fichiers SQLite et journaux, dumps SQL, cles et logs sont
ignores par Git. Les donnees du serveur MySQL restent hors du depot ; ne pas
exporter de dump dans les sources. Aucun secret sous `NEXT_PUBLIC_`.
Le compte root vide XAMPP ne doit jamais etre deploye. SSL/TLS, compte runtime
a privileges minimaux, compte de migration distinct, sauvegarde/restauration,
DDL effectif et rollback restent a qualifier. Les garde-fous des scripts sont
locaux ; ce ne sont pas un dispositif de securisation du runtime en production.
Il n'y a pas de migration automatique au build, demarrage ou deploiement.

References locales : `scripts/mysql-config.mjs`, `scripts/migrate-mysql.mjs`,
`scripts/create-mysql-recipe.mjs`, `migrations/mysql/001-reference-pilot.json`,
`src/server/database.ts`, `vitest.mysql.config.ts`, `.env.example`, `.gitignore`.
Voir aussi le [plan de migration](migration-plan.md) et les
[referentiels publics](public-references.md).
