# Ndolo Next

Socle Next.js pour le remplacement complet du backend Laravel, du site public
et du backoffice Filament de Ndolo. Migration des API en premier, validation avec
le mobile existant, puis migration des vues et de l'administration.

Le plan de reference est dans [docs/migration-plan.md](docs/migration-plan.md).

La [matrice de compatibilite](docs/api-compatibility.md) recoupe les contrats
Laravel/mobile. Le [pilote professions](docs/professions-pilot.md) dispose d'un
[contrat OpenAPI](contracts/openapi.json) et d'un schema JSON teste sur des
exemples synthetiques. Son endpoint Next.js n'est pas encore implemente.

## Etat initial

- App Router, TypeScript strict, ESLint et Vitest.
- Une page technique non indexable et `GET /api/health`.
- Aucune fonctionnalite metier migree, aucune connexion a la production.
- Aucun ORM, fournisseur d'authentification, stockage ou worker impose.
- Le projet Laravel et le projet mobile ne sont pas modifies par ce socle.

## Prerequis

Node.js 22.12+ dans la branche 22 LTS, ou Node.js 24 LTS. La version locale de
reference figure dans `.node-version`. npm est utilise et les dependances sont
verrouillees dans `package-lock.json`.

```sh
npm ci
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

Aucune variable applicative n'est requise pour demarrer. `.env.example` documente
ce point ; ne pas copier les secrets Laravel dans le depot. Si necessaire,
utiliser `.env.local` (ignore par Git) ou le gestionnaire de secrets de l'hebergeur.
Une variable `NEXT_PUBLIC_` est publique : ne jamais y placer de secret.

La page technique demande aux moteurs de ne pas l'indexer. Ce n'est pas une
protection d'acces ; un environnement de recette doit etre protege par ailleurs.

## Git et livraison

Le depot local est independant des projets historiques. Aucun commit, depot
distant, push ou deploiement n'est necessaire pour utiliser ce socle.
Avant la premiere publication : revoir les fichiers, executer `npm run check`,
choisir le depot distant et autoriser explicitement le commit et le push.

La CI GitHub Actions fournie execute les memes controles sur pull request et push.
Elle ne deploie rien et n'utilise aucun secret de production.
