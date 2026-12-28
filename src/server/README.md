# Couche serveur

Les futurs services metier resident ici, sans dependance a React ou aux objets HTTP Next.js.

Les Route Handlers de `src/app/api/` valident les entrees, authentifient l'appelant,
appellent ces services et serialisent les reponses selon le contrat decide.
Les autorisations sur les ressources restent obligatoires dans les operations metier.

Creer les domaines au moment de leur implementation, pas des modules vides a l'avance.
Les workers reutiliseront les services appropries sans executer un serveur Next.js.
Ne pas importer cette couche dans des Client Components ; utiliser `server-only`
dans les futurs modules d'acces aux secrets ou a la base.

`professions.ts` lit la base de recette SQLite/MySQL en lecture seule.
`public-references.ts` porte les trois autres referentiels et leur serialisation.
`database.ts` expose les lectures asynchrones communes ; `sqlite.ts` conserve
l'ouverture SQLite et l'adaptateur historique. MySQL utilise mysql2 avec
`dateStrings`, `supportBigNumbers`, `bigNumberStrings`, fuseau UTC et snapshot
`REPEATABLE READ`, `READ ONLY` pour des comptes et relations coherents.
Les requetes selectionnent les champs necessaires sans SELECT *.
Le tri textuel MySQL explicite `BINARY` conserve l'ordre UTF-8 SQLite malgre
la collation generale du serveur XAMPP. Les quatre handlers publics attendent
les services asynchrones sans changer les contrats HTTP.
Le handler n'initialise ni schema ni donnees. Les scripts de recette sont separes.
Ni ORM, ni queue, ni session cookie ne sont configures a ce stade.
Leur choix depend du schema effectif et de la strategie de compatibilite Sanctum.

`auth/sanctum.ts` verifie les jetons personnels sans dependance SQL.
`auth/sanctum-sqlite.ts` branche le verificateur aux tables tokens/users en lecture
seule, sans retourner de donnees privees ni effectuer les effets d'activite du
Guard Laravel. Il reste une reference de parite pour `auth/sanctum-database.ts`,
le nouvel adaptateur commun aux deux moteurs. IDs Sanctum conserves en chaines,
avec bornes propres a chaque moteur, sans lecture des mots de passe.
`auth/me.ts` utilise l'adaptateur dans une transaction d'ecriture avec verrou
du jeton. Il appelle `auth/me-profile.ts` puis met a jour les deux champs
d'activite ; toutes les ecritures sont annulees si la projection echoue.
GET /api/v1/auth/me est la premiere route protegee. `auth/sessions.ts` ajoute le
login et le logout : verification native des hashes, projection reutilisee,
rotation atomique et revocation du jeton courant. `auth/login-rate-limit.ts`
reserve les quotas partages avant le travail couteux. Les ecritures de sessions
gardent le meme ordre compte puis jeton ; aucun mot de passe n'est journalise.

`auth/authenticated.ts` partage la transaction d'authentification et d'activite
entre me et le profil propre. `auth/me-profile.ts` partage seulement la projection
du profil, sans imposer les settings/user a GET /profile. L'inclusion mainPhoto
est specifique a ce dernier endpoint. `auth/token-issuer.ts` est l'emetteur commun
a login et refresh ; ce dernier fournit la politique du jeton remplace plutot
que des valeurs par defaut plus permissives. Aucun secret n'est journalise.

La recette par defaut cible MySQL local `ndolo_next_recipe`. Les migrations et
seeds restent des scripts explicites hors runtime, limites au loopback ; le DDL
n'est pas atomique et aucun DROP/reseed destructif n'est automatique. Les fixtures
profiles/churches/users sont minimales, pas des migrations metier completes ;
aucun user/token n'est peuple par le seed public.
Voir [le guide MySQL](../../docs/mysql-migration.md) pour l'initialisation SQLite
prealable, les checksums, les secrets et la verification MySQL separee en attente.
