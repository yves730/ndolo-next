# Pilote GET /api/v1/professions

## Statut

Contrat de succes derive des sources, pas encore observe en HTTP.
Le handler Next.js metier n'est pas implemente. Aucun tableau statique de
professions n'est expose en remplacement de la base. Pas de connexion SQL,
de requete Laravel ou de comparaison mobile live effectuee dans ce lot.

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
- Tri par name en SQL selon la collation de la base, pas un tri JavaScript ajoute.
- Pas de success, meta, timestamps ou champs du profil dans la reponse du pilote.

Le schema impose la forme exacte de la resource pour detecter les derives. Il
ne fixe pas de minLength sur name : le code et la migration ne prouvent pas cette
contrainte pour les lignes existantes. La collation, l'ordre des noms equivalents
et le comportement des IDs BIGINT au-dela des entiers surs JavaScript doivent
etre examines sur le schema et les fixtures avant implementation SQL.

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

Le contrat des erreurs (statut, body et headers en panne SQL) n'est pas encore
caracterise : OpenAPI ne decrit ici que le succes. Ne pas inventer une parite
422/500/503 ni transformer une panne en 200 avec data:[]. Ne pas exposer une
exception SQL ou un secret au client. Le choix de cache sera explicite lors
de l'implementation ; aucun TTL historique n'est affirme dans ce contrat.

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
La collection Postman correspondante pourra etre ajoutee lors de la recette HTTP ;
aucune initialisation de compte/workspace ou publication distante n'est requise
pour valider localement ce contrat.

## Sequence de mise en oeuvre suivante

1. Identifier moteur et schema effectifs (DDL seulement), puis choisir le driver.
2. Creer une base isolee et des fixtures explicites sans utilisateurs reels.
3. Executer Laravel et Next.js sur cette reference sans effets externes.
4. Implementer le handler et la requete SQL sans renumerotation ou liste de secours.
5. Comparer statut, Content-Type, body exact, noms accentues, ordre, IDs discontinus,
   liste vide et panne SQL. Respecter les memes regles de collation.
6. Verifier l'acces anonyme, puis documenter le traitement de last_seen_at.
7. Valider la reponse reseau du mobile avant toute bascule du domaine public.

Ne pas cocher "premier referentiel migre" dans le plan avant ces preuves.
