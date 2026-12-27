# Couche serveur

Les futurs services metier resident ici, sans dependance a React ou aux objets HTTP Next.js.

Les Route Handlers de `src/app/api/` valident les entrees, authentifient l'appelant,
appellent ces services et serialisent les reponses selon le contrat decide.
Les autorisations sur les ressources restent obligatoires dans les operations metier.

Creer les domaines au moment de leur implementation, pas des modules vides a l'avance.
Les workers reutiliseront les services appropries sans executer un serveur Next.js.
Ne pas importer cette couche dans des Client Components ; utiliser `server-only`
dans les futurs modules d'acces aux secrets ou a la base.

`professions.ts` lit la base SQLite de recette via better-sqlite3, en lecture seule.
`public-references.ts` porte les trois autres referentiels et leur serialisation.
`sqlite.ts` gere la connexion et une transaction de lecture pour des comptes et
relations coherents. Les requetes selectionnent les champs necessaires sans SELECT *.
Le handler n'initialise ni schema ni donnees. Les scripts de recette sont separes.
Ni ORM, ni queue, ni session ou route d'authentification ne sont configures a ce stade.
Leur choix depend du schema effectif et de la strategie de compatibilite Sanctum.

`auth/sanctum.ts` verifie les jetons personnels sans dependance SQL.
`auth/sanctum-sqlite.ts` branche le verificateur aux tables tokens/users en lecture
seule, sans retourner de donnees privees ni effectuer les effets d'activite du
Guard Laravel. Aucune route protegee ne l'utilise encore.
