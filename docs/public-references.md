# Referentiels publics SQLite/MySQL

## Portee et contrat

Contrats derives statiquement des sources Laravel, sans parite runtime demontree :
PHP 8.3.37 est maintenant disponible via `C:\xampp\php\php.exe`, mais `vendor`
Laravel reste absent. Les fixtures SQLite/MySQL locales ne confirment ni le
schema ni le contenu de la base deployee. Aucun secret, fichier env, binaire de
base ou dump n'est necessaire a cette analyse.

`contracts/lookup-responses.schema.json` utilise JSON Schema Draft 2020-12 et
`$id: urn:ndolo:api:v1:lookups`. Choisir la definition de reponse par fragment :

| GET public | Definition locale |
| --- | --- |
| `/api/v1/interests` | `#/$defs/interestsResponse` |
| `/api/v1/personality-traits` | `#/$defs/personalityTraitsResponse` |
| `/api/v1/denominations` | `#/$defs/denominationsResponse` |

Chaque succes a exactement la forme `{"success":true,"data":[]}` ; `data`
contient les objets du referentiel, sans pagination ni enveloppe supplementaire.
Toutes les cles declarees sont obligatoires, meme nulles ; aucune cle additionnelle
n'est admise, y compris dans les pratiques et le pivot. Tous les identifiants sont
des entiers positifs surs JavaScript, au plus `9007199254740991`. Les compteurs
sont des entiers positifs ou nuls ; `sort_order` est un entier signe.
Les textes conservent les chaines vides, sans normalisation en `null`.
`founded_year` reste une chaine nullable, pas un entier. `label` et `emoji`
sont des chaines non nulles. Les indicateurs `is_active` sont des booleens.

## Selection et serialisation

- Interets : tri `category`, puis `name`, sans filtre actif, meme si le modele
  propose un scope `active`. Source :
  `../RaiNdolo/Modules/Profile/app/Http/Controllers/api/InterestController.php:15-30`
  et `../RaiNdolo/Modules/Profile/app/Models/Interest.php:55-69`.
- Champs des interets : `id`, `name`, `category`, `icon` nullable et `createdAt`
  nullable. Source :
  `../RaiNdolo/Modules/Profile/app/Http/Resources/InterestResource.php:15-23` ;
  types du modele : `../RaiNdolo/Modules/Profile/app/Models/Interest.php:10-21`.
- Traits : tri `label` ; seuls `id`, `label`, `emoji` sont exposes. Sources :
  `../RaiNdolo/Modules/Profile/app/Http/Controllers/api/PersonalityTraitController.php:15-30`,
  `../RaiNdolo/Modules/Profile/app/Http/Resources/PersonalityTraitResource.php:15-21`
  et `../RaiNdolo/Modules/Profile/app/Models/PersonalityTrait.php:9-16`.
- Denominations : uniquement actives et non supprimees logiquement, tri
  `sort_order`, puis `name`. Sources :
  `../RaiNdolo/Modules/Church/app/Http/Controllers/Api/DenominationController.php:16-26`
  et `../RaiNdolo/Modules/Church/app/Models/Denomination.php:31-33`.
- Les champs de denomination suivent la ressource, avec `display_name = name`.
  Sources : `../RaiNdolo/Modules/Church/app/Http/Resources/DenominationResource.php:15-41`
  et `../RaiNdolo/Modules/Church/app/Models/Denomination.php:126-129`.
- `practices` est la relation brute, pas le texte mentionne dans le PHPDoc de
  `Denomination`. Inclure aussi les pratiques inactives ; leur ordre est non
  specifie. Le contrat retient tous les champs bruts `ChurchPractice` et le pivot
  exact `{denomination_id,church_practice_id}`, sans `deleted_at` ni timestamps
  de pivot. Sources : `../RaiNdolo/Modules/Church/app/Models/Denomination.php:66-69`
  et `../RaiNdolo/Modules/Church/app/Models/ChurchPractice.php:10-42`.
  La serialisation effective du framework pour ces pratiques reste non verifiee.
- `churches_count` et `profiles_count` comptent les relations non supprimees,
  sans filtre actif. `total_members` est leur somme, pas un effectif de fideles.
  `active_churches_count` ajoute le filtre actif ; `verified_churches_count`
  ajoute seulement le filtre verifie, sans exiger actif. Sources :
  `../RaiNdolo/Modules/Church/app/Models/Denomination.php:55-64,90-113`,
  `../RaiNdolo/Modules/Church/app/Models/Church.php:35-37,84-92`
  et `../RaiNdolo/Modules/Profile/app/Models/Profile.php:56-58`.

Les dates suivent la definition reutilisable `timestamp` : `null` ou chaine UTC
`YYYY-MM-DDTHH:mm:ss.ffffffZ`, exactement six chiffres de microsecondes.
La serialisation commune suppose UTC pour les valeurs sans fuseau et
complete les fractions a six chiffres. MySQL conserve les dates comme chaines
avec `dateStrings` et une session UTC. C'est une hypothese de normalisation,
pas une verification du fuseau Laravel ni de sa serialisation brute. Les
ressources appellent `toISOString()` pour les dates explicites :
`../RaiNdolo/Modules/Profile/app/Http/Resources/InterestResource.php:22` et
`../RaiNdolo/Modules/Church/app/Http/Resources/DenominationResource.php:39-40`.

## Implementation locale

Les handlers Next rendent le corps de succes exact et appliquent
`Cache-Control: no-store`. En indisponibilite, ils retournent HTTP 503 et
exactement `{"success":false,"message":"Service temporarily unavailable"}`,
sans detail interne. Cette divergence est volontaire : les controllers Laravel
des interets et traits retournent HTTP 500 avec le message d'exception dans
`error` (sources citees ci-dessus, lignes 25-30). Le controller des denominations
ne definit pas de gestion d'erreur locale.

La cible d'extension SQLite reste `var/recipe.sqlite`, via
`npm run db:recipe:references`. Le script verifie l'identite de la recette connue
avant d'ajouter les tables et fixtures dans une transaction. Il refuse un fichier
inconnu, ignore DB_DATABASE/DB_URL et ne rejoue pas une extension deja appliquee.
Les trois professions existantes restent intactes. Les tables minimales churches
et profiles ne servent qu'aux compteurs synthetiques, pas aux futures API protegees.

La recette actuelle utilise ensuite `npm run db:mysql:migrate` et
`npm run db:mysql:recipe` pour la seule base locale `ndolo_next_recipe`.
Les huit tables publiques sont copiees avec IDs conserves ; users et tokens ne
sont pas peuples. Voir le [guide MySQL](mysql-migration.md) pour les controles de
checksum, refus des donnees inconnues/non vides et limites du DDL non atomique.

Les lecteurs asynchrones utilisent `src/server/database.ts` : transaction SQLite
en lecture seule ou snapshot MySQL `REPEATABLE READ`, `READ ONLY` pour eviter des
comptes et pratiques issus de vues differentes de la base. Les tris textuels MySQL
emploient `BINARY` pour conserver l'ordre UTF-8 SQLite, sans heriter de la collation
generale XAMPP. Aucun contrat HTTP n'est change. Les dates impossibles
sont refusees, pas normalisees silencieusement (exemple : 30 fevrier).

## Verification et suite

Les tests utilisent de vrais fichiers SQLite temporaires. Ils couvrent forme des
schemas, tris, filtres, nulls, microsecondes, emoji, pratiques/pivot, comptes de
relations supprimees, succes vide, acces lecture seule et erreurs de stockage.
Observations historiques du lot SQLite, pas validation du nouveau lot MySQL :
L'extension de recette a ete executee puis relancee sans changement. Les appels
HTTP sur le serveur de production local ont renvoye 200 et des schemas valides
pour les trois routes ; le pilote professions est reste inchange.

Pour l'etat courant, executer `npm run check` sans serveur externe, puis
`npm run test:mysql` sur bases locales temporaires uniques `ndolo_next_test_*`.
Les resultats MySQL/MariaDB restent a consigner ; la CI MySQL 8.4 est prevue.

Cela ne prouve ni la parite HTTP Laravel, ni un fonctionnement sur un mobile
publie. Etapes suivantes : restaurer les dependances vendor en recette, comparaison des
memes fixtures (notamment dates/pratiques brutes), puis validation des jetons Sanctum
avant toute migration des routes protegees. Ne pas connecter directement une
base historique au pilote pour contourner cette validation.
