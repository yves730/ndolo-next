# Ndolo Next

Socle Next.js pour le remplacement complet du backend Laravel, du site public
et du backoffice Filament de Ndolo. Migration des API en premier, validation avec
le mobile existant, puis migration des vues et de l'administration.

Le plan de reference est dans [docs/migration-plan.md](docs/migration-plan.md).

La [matrice de compatibilite](docs/api-compatibility.md) recoupe les contrats
Laravel/mobile. Le [pilote professions](docs/professions-pilot.md) dispose d'un
[contrat OpenAPI](contracts/openapi.json) et d'un schema JSON teste sur des
exemples synthetiques. Son endpoint Next.js lit une base SQLite de recette
separee ; la comparaison avec Laravel reste a effectuer.
Les [autres referentiels publics](docs/public-references.md) disposent aussi de
leurs routes SQLite : interets, traits de personnalite et denominations.
Le [lot Sanctum](docs/sanctum-compatibility.md) comporte un verificateur et un
adaptateur SQLite testes sur jetons synthetiques ; aucune route d'authentification
n'est encore exposee. Le schema des tests d'auth est separe de la recette publique.

## Etat initial

- App Router, TypeScript strict, ESLint et Vitest.
- Une page technique non indexable et `GET /api/health`.
- `GET /api/v1/professions` connecte a SQLite en lecture seule.
- `GET /api/v1/interests`, `/api/v1/personality-traits` et `/api/v1/denominations`
  avec leurs enveloppes et champs propres, pas une liste id/name generique.
- Pilote local uniquement, aucune connexion a la production.
- Aucun ORM, fournisseur d'authentification, stockage media ou worker impose.
- Le projet Laravel et le projet mobile ne sont pas modifies par ce socle.

## Prerequis

Node.js 22.12+ dans la branche 22 LTS, ou Node.js 24 LTS. La version locale de
reference figure dans `.node-version`. npm est utilise et les dependances sont
verrouillees dans `package-lock.json`.

```sh
npm ci
node -e "require('node:fs').copyFileSync('.env.example', '.env.local', require('node:fs').constants.COPYFILE_EXCL)"
npm run db:recipe
npm run db:recipe:references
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
suppriment ensuite ; ils ne dependent pas du seed de recette.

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
Le handler ouvre ce fichier en lecture seule et refuse de le creer implicitement.
`DB_CONNECTION` vaut `sqlite` par defaut. `DB_DATABASE` accepte un chemin relatif
au projet ou absolu ; sans valeur, le fichier par defaut est
`database/database.sqlite`, comme dans Laravel mais dans ce nouveau projet.
`.env.example` selectionne explicitement `var/recipe.sqlite` pour la recette.
`DB_FOREIGN_KEYS` est actif par defaut et accepte true/false ou 1/0.
Une autre connexion ou une `DB_URL` non vide est refusee, pas ignoree.
L'ancienne variable de pilote DATABASE_SQLITE_PATH n'est plus utilisee.
Une base absente ou invalide produit HTTP 503 sans details internes, jamais
une fausse liste vide. Ne pas pointer ce pilote vers une base de production.

Le pilote utilise `better-sqlite3`, module natif Node.js. L'installation requiert
un binaire compatible ou les outils de compilation de la plateforme. En deploiement,
monter la base sur un stockage persistant externe au build ; ne pas la traiter
comme un fichier statique de l'application. Le choix de SQLite en production
reste a qualifier avec l'hebergement et la concurrence attendue.

Cette equivalence porte sur moteur, noms de variables, chemin par defaut et
activation des cles etrangeres. Elle ne copie ni la base historique ni les pilotes
PHP. Le delai local d'attente reste explicitement borne a 1000 ms ; journal et
synchronisation ne sont pas forces. Sessions/cache/queues en base Laravel ne
sont pas encore migres. La configuration du serveur deploye reste inconnue.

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

La CI GitHub Actions fournie execute les memes controles sur pull request et push.
Elle ne deploie rien et n'utilise aucun secret de production.
