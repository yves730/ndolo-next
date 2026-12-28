# Pilote GET /api/v1/professions

## Statut

Handler Next.js asynchrone implemente avec un acces SQLite/MySQL en lecture seule.
Le contrat de succes est derive des sources Laravel ; la comparaison HTTP avec
Laravel et la recette mobile restent a effectuer. La base de recette contient
uniquement des donnees synthetiques et ne reproduit pas le schema complet Laravel.
Lors du lot SQLite initial, PHP etait indisponible. PHP 8.3.37 est maintenant
present dans `C:\xampp\php\php.exe`, mais `vendor` manque encore : l'execution
Laravel et la parite runtime restent non verifiees. La recette par defaut cible
MySQL local ; voir [initialisation et garde-fous](mysql-migration.md).

Le contrat lisible par les outils est [OpenAPI](../contracts/openapi.json).
Il reference le [schema JSON de reponse](../contracts/professions-response.schema.json),
source unique des contraintes de forme executees par les tests Ajv.

## Preuves dans les sources

| Source relative a RaiNdolo | Constat |
| --- | --- |
| Modules/Profile/app/Providers/RouteServiceProvider.php:46-48 | Prefixe api et groupe middleware api |
| Modules/Profile/routes/api.php:14-17 | GET v1/professions, hors groupe auth:sanctum |
| Modules/Profile/app/Http/Controllers/api/ProfessionController.php:17-21 | Profession::orderBy('name')->get(), collection de resources |
| Modules/Profile/app/Http/Resources/ProfessionResource.php:15-20 | Seulement id et name dans chaque element |
| Modules/Profile/app/Models/Profession.php:8-16 | Modele Eloquent standard ; name modifiable, relation profiles |
| Modules/Profile/database/migrations/2025_12_06_121217_create_professions_table.php:14-17 | ID, nom unique et timestamps ; a comparer au schema effectif |
| bootstrap/app.php:29-32 | Middlewares globaux API |
| app/Http/Middleware/UpdateUserLastSeen.php:19-24 | Peut ecrire last_seen_at si une session authentifiee est resolue |

La collection est attendue sous data selon l'enveloppe par defaut des resources
Laravel. Aucune desactivation de cette enveloppe n'a ete trouvee dans les sources
inspectees. Ce point reste a verifier avec la version Laravel executee.

Cote mobile : `services/professions/professionsService.ts:33-40` lit
`response.data.data` ; `types/entities/Profession.ts:5-9` attend id numerique et
name chaine, avec timestamps optionnels non exposes par la resource Laravel.

## Contrat retenu pour le pilote

- Methode GET, URL /api/v1/professions, acces public sans token requis.
- Pas de body, recherche, pagination, filtre ou parametre documente.
- Succes HTTP 200, Content-Type application/json.
- Objet racine contenant data, tableau complet de paires id/name.
- ID entier positif, identique a l'ID stocke ; jamais regenere selon l'ordre.
- name est une chaine conservee telle quelle, pas traduite ni normalisee au portage.
- Une table vide donne data:[], pas 404 ni null.
- Tri par name en SQL, pas un tri JavaScript ajoute. MySQL utilise `BINARY name`
  pour conserver l'ordre UTF-8 binaire SQLite du pilote.
- Pas de success, meta, timestamps ou champs du profil dans la reponse du pilote.

Le schema impose la forme exacte de la resource pour detecter les derives. Il
ne fixe pas de minLength sur name : le code et la migration ne prouvent pas cette
contrainte pour les lignes existantes. La collation, l'ordre des noms equivalents
et le comportement historique des IDs BIGINT doivent encore etre examines sur le
schema effectif. Le pilote refuse les IDs hors precision sure JavaScript ; le
driver MySQL les lit en chaines avant validation, sans arrondi silencieux.

Exemple synthetique, sans correspondance garantie avec les IDs historiques :

```json
{"data":[{"id":42,"name":"Architecte"},{"id":7,"name":"Ingenieur"},{"id":103,"name":"Medecin"}]}
```

Les schemas ne prouvent ni l'ordre SQL, ni l'unicite en base, ni la conservation
effective des IDs par un adaptateur. Ces garanties demandent des tests d'integration.

## Effets, erreurs et cache

Le controleur ne fait qu'une lecture mais le middleware global peut mettre a
jour l'activite utilisateur. Les premiers appels de comparaison se feront sans
session ni Bearer pour eviter de dupliquer cet effet pendant un shadow.
Ne pas affirmer qu'un GET est sans effets sur toute la chaine HTTP.

Le contrat des erreurs Laravel n'est pas encore caracterise. Le pilote choisit
explicitement 503 avec {message:"Service temporarily unavailable"} pour une base
absente, invalide ou incompatible. Ce n'est pas une affirmation de parite Laravel.
Les logs restent generiques sans chemin, exception SQL ou donnees. Succes et
erreurs portent Cache-Control: no-store ; aucun TTL historique n'est affirme.

## Attention au fallback mobile

Le service mobile renvoie une liste locale avec IDs 1 a 16 en cas d'erreur HTTP.
Cette liste n'est pas un seed de la base historique. Elle peut masquer une route
cassee et ses IDs peuvent viser d'autres professions dans le serveur.

Ne pas importer cette liste comme donnees de reference. La recette doit
inspecter la vraie reponse reseau et comparer les IDs, pas seulement constater
que le selecteur mobile contient des valeurs. Traiter separement la correction
du fallback et les anciens binaires qui continueront a l'utiliser.

## Tests locaux et limites

`tests/contracts/professions.test.ts` compile le schema Draft 2020-12 avec Ajv.
Il verifie exemples synthetiques, liste vide, types, enveloppe et absence de
champs inattendus. Il verifie aussi le lien entre OpenAPI et le schema.

Ces tests n'appellent aucun serveur et ne prouvent pas une migration d'endpoint.
`tests/professions.integration.test.ts` appelle le vrai handler avec des fichiers
SQLite temporaires : ID/noms conserves, ordre SQL, accents, table vide et pannes.
Les entiers hors precision JavaScript sont refuses plutot que renumerotes ou arrondis.
La collection Postman correspondante pourra etre ajoutee lors de la recette HTTP ;
aucune initialisation de compte/workspace ou publication distante n'est requise
pour valider localement ce contrat.

## Sequence de mise en oeuvre suivante

1. Confirmer le moteur et le schema effectifs (DDL seulement). Le pilote SQLite
   ne prouve pas que l'instance Laravel deployee utilise effectivement SQLite.
2. Lancer `npm run db:recipe`, `npm run db:recipe:references`, puis
   `npm run db:mysql:migrate` et `npm run db:mysql:recipe` avant `npm run dev`.
   La copie des fixtures vers `ndolo_next_recipe` conserve les IDs.
3. Installer les dependances Laravel manquantes en environnement isole sur les memes fixtures.
4. Comparer statut, Content-Type, body exact, noms accentues, ordre, IDs discontinus,
   liste vide et panne SQL. Respecter les memes regles de collation.
5. Verifier l'acces anonyme, puis documenter le traitement de last_seen_at.
6. Valider la reponse reseau du mobile avant toute bascule du domaine public.

Ne pas cocher "premier referentiel migre" dans le plan avant ces preuves.

## Observations historiques SQLite

- Les controles et integrations du lot initial portaient sur SQLite, pas MySQL.
- Serveur Next.js de production local : GET anonyme /api/v1/professions = 200,
  reponse des trois lignes de recette conforme, IDs 42/7/103 conserves.
- Deuxieme serveur local avec fichier inexistant : 503 generique, no-store,
  aucun fichier SQLite cree par le handler.
- Deuxieme execution de db:recipe : fichier existant laisse inchange.
- var/recipe.sqlite confirme ignore par Git.

Ces observations portent sur les fixtures du pilote Next.js, pas sur la base
historique. Parite Laravel, collation historique, versions mobiles distribuees
et effets d'activite ne sont pas encore valides.

Pour le nouveau lot, executer `npm run check` (sans serveur externe) et
`npm run test:mysql` (serveur local reel, bases uniques `ndolo_next_test_*`
nettoyees uniquement par leurs tests). La comparaison des quatre reponses sur
SQLite/MariaDB est maintenant validee sur fixtures. Les resultats du lot courant
sont dans evolution.md ; CI distante et parite Laravel/mobile restent a confirmer.
