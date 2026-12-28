# Premiere etape de compatibilite Sanctum

## Statut et limites

Le verificateur et l'adaptateur commun SQLite/MySQL sont maintenant utilises
par [GET /api/v1/auth/me](auth-me.md), premiere route protegee par Bearer.
Le lot [login/logout](auth-sessions.md) fournit maintenant connexion, emission et
revocation du jeton courant. La rotation Bearer est maintenant implementee ;
les sessions cookies restent hors perimetre.
Aucune donnee historique ou de production n'est lue.

Les verifications locales comportent 341 tests standards et 72 tests MariaDB,
ainsi qu'un smoke HTTP 200/401/503 sur un serveur de production local avec base
temporaire. Aucun jeton reel n'est utilise. La parite Laravel/mobile et le
resultat distant de CI MySQL 8.4 ne sont pas encore confirmes.

Le depot verrouille laravel/sanctum v4.5.0, commit
`a8f7ef1bd5f8b78159effa1ffae851b0dc72cd8b` (composer.lock).
Les fichiers officiels de cette revision ont ete consultes, pas seulement les
commentaires du projet :

- [PersonalAccessToken](https://github.com/laravel/sanctum/blob/a8f7ef1bd5f8b78159effa1ffae851b0dc72cd8b/src/PersonalAccessToken.php)
- [Guard](https://github.com/laravel/sanctum/blob/a8f7ef1bd5f8b78159effa1ffae851b0dc72cd8b/src/Guard.php)
- [HasApiTokens](https://github.com/laravel/sanctum/blob/a8f7ef1bd5f8b78159effa1ffae851b0dc72cd8b/src/HasApiTokens.php)

PHP 8.3.37 est disponible via `C:\xampp\php\php.exe`, mais `vendor` Laravel
reste absent. L'execution Laravel et les personnalisations du serveur deploye
restent non verifiees.

## Contrat interne du verificateur

`src/server/auth/sanctum.ts` utilise SHA-256 et timingSafeEqual de node:crypto,
sans nouvel algorithme de mot de passe ou de signature.

- Credential recu tel quel par le verificateur ; la route me extrait un unique Bearer.
- Forme id|secret : recherche par ID decimal, hash de tout ce qui suit le premier |.
- Forme sans | : recherche par hash, comme findToken dans Sanctum 4.5.
- Les prefixes du secret ne sont ni retires ni normalises.
- Hash stocke hexadecimal minuscule de 64 caracteres ; pas de retour de hash ou secret.
- Identifiants conserves comme chaines decimales pour eviter les pertes BIGINT.
- Propriete limitee au modele Modules\\Core\\Models\\User, namespace du depot.
- Owner existant exige ; pas de resolution dynamique de classe depuis la base.
- expires_at applique ; limite globale optionnelle, desactivee par defaut comme
  config/sanctum.php:50. Une date d'expiration exactement egale a l'horloge est
  acceptee ; la limite d'age globale est stricte, selon le Guard inspecte.
- Dates sans fuseau interpretees en UTC, precision microseconde conservee.
- Capacites separees de l'authentification : * ou correspondance exacte.
- abilities null donne une liste vide, sans permission. JSON invalide ou valeurs
  non textuelles sont refuses. Ce durcissement est explicite : le Guard original
  ne valide pas les capacites avant de reconnaitre une identite.
- Le resultat interne contient seulement tokenId, userId, abilities.
- Les exceptions de stockage remontent a l'adaptateur HTTP : ne pas
  convertir une panne SQL en fausse erreur d'identifiants.

Les tests unitaires utilisent des repositories en memoire. Les tests d'integration
utilisent des fichiers SQLite temporaires avec users et personal_access_tokens.
Ces tests SQLite ne peuplent pas la recette publique. La migration MySQL cree
des tables users/tokens minimales mais le seed public ne les peuple pas ;
ses profils minimaux ne peuvent pas servir de schema d'authentification.

## Adaptateur SQLite

`src/server/auth/sanctum-sqlite.ts` ouvre une connexion par appel via la
configuration DB_CONNECTION/DB_DATABASE SQLite et une transaction de lecture seule.
Il est conserve pour la parite avec le nouvel adaptateur commun ; il ne lit pas
une configuration MySQL comme si elle etait SQLite.
Le resultat est toujours une identite interne, jamais une ligne utilisateur.

- Recherche du jeton par ID ou hash avec parametres lies.
- Projection explicite des seuls champs necessaires a la verification.
- CAST des identifiants en texte a la lecture et liaison bigint pour les recherches,
  sans conversion JavaScript Number. Les valeurs au-dela de l'INTEGER SQLite signe
  sont refusees, pas arrondies vers une autre ligne.
- Verification de l'existence du compte par SELECT 1 ; aucune lecture de mot de
passe, OTP, push token ou profil n'est necessaire pour verifier un Bearer existant.
- Aucune mise en cache persistante de jeton ; une revocation externe est observee
  au prochain appel. Le service logout est maintenant un appelant distinct en ecriture.
- Aucun changement de last_used_at, updated_at ou last_seen_at. Ces effets du
  Guard Laravel restent un jalon distinct avant la compatibilite HTTP complete.
- Une base absente n'est pas creee. Une table manquante, un type de colonne
  incompatible ou une panne SQL remontent comme erreurs de stockage, pas comme
  un token invalide. L'adaptateur HTTP devra faire la distinction 401/indisponibilite.

Les tests d'integration couvrent le hash et la recherche sans prefixe ID, IDs
longs, expirations, capacites, owner absent/type different, replay apres suppression
externe du jeton, absence de fuite de champs et absence d'ecriture d'activite.
Le schema de test est minimal et synthetique : ce n'est pas une migration complete
des utilisateurs. Les donnees historiques et l'execution Laravel restent non verifiees.

## Sources applicatives et ecarts existants

- `../RaiNdolo/database/migrations/2025_09_15_181821_create_personal_access_tokens_table.php:14-22` :
  token unique, polymorphisme owner, capacites, expiration et dates d'utilisation.
- `../RaiNdolo/Modules/Core/app/Models/User.php:63-103` : HasApiTokens ; seuls
  password et remember_token sont masques par defaut. Ne pas etaler une ligne SQL
  complete dans une reponse JSON.
- `../RaiNdolo/Modules/Core/app/Http/Controllers/api/AuthController.php:353-373` :
  /auth/me projette explicitement six champs utilisateur, profil et settings.
- `../Ndolo-Mobile/services/api/client.ts:45-75` : refreshToken et format de
  reponse incompatibles avec la rotation Sanctum actuelle. Rien ici ne pretend
  corriger ce contrat ou emettre un refresh token.

## Jalons d'authentification

1. Confirmer le schema SQL d'authentification et les types polymorphes effectifs.
2. Fait sur SQLite/MariaDB : adaptateur et tests isoles, sans production.
3. Fait : projection /auth/me sans donnees sensibles avec profil/settings complets.
4. Traiter les sessions web, providers/morph maps et les erreurs HTTP explicitement.
5. Fait pour me : last_used_at et users.last_seen_at transactionnels. Le
   verificateur seul reste sans ecriture ; evenement TokenAuthenticated non emule.
6. Fait sur fixtures : login, me/profile, rotation Bearer, logout et refus du jeton
   revoque. L'intercepteur et les anciens binaires restent a valider. Ne pas
   confondre ID de compte, profil et jeton.
7. Comparer avec l'execution de Laravel verrouille avant de basculer un client.

Aucun nouveau filtre banni/actif/verifie n'est ajoute silencieusement dans le
verificateur. Les decisions de droits metier restent a documenter et tester.

## Adaptateur commun SQLite/MySQL

Le contrat HTTP doit rester identique : routes, methodes, bodies et reponses.
MySQL exige un driver/adaptateur et des migrations propres, pas seulement une
autre valeur DB_CONNECTION. `auth/sanctum-database.ts` utilise maintenant
`database.ts` avec des appels asynchrones sur les deux moteurs : snapshot commun
en lecture seule, projections explicites et verification de l'existence du owner.
Il ne lit ni mot de passe ni profil et ne met a jour aucun champ d'activite.
Le service me reutilise cette verification sur sa transaction d'ecriture,
verrouille le compte puis le jeton et projette les donnees avant les deux updates
d'activite. Cet ordre est commun au login et au logout pour eviter les inversions.

Les IDs sont lus et conserves comme chaines : maximum signe SQLite
`9223372036854775807`, maximum unsigned MySQL `18446744073709551615`.
Le driver mysql2 garde BIGINT et dates en chaines, avec fuseau UTC et transaction
`REPEATABLE READ`, `READ ONLY`. Les erreurs SQL restent des erreurs de stockage,
pas des identifiants invalides. Le service me utilise READ WRITE pour l'activite,
sans transformer les quatre referentiels publics en transactions d'ecriture.

Voir le [guide MySQL](mysql-migration.md) : schema local uniquement, users/tokens
non peuples, profils/eglises/users minimaux et non migres integralement.
La suite `test:mysql` utilise des bases temporaires uniques `ndolo_next_test_*`
et ne doit nettoyer que ses propres bases. Dates/fuseaux, collation, contraintes,
revocation et IDs longs ont ete testes sur MariaDB local. La CI MySQL 8.4 reste
a confirmer. Cette integration ne valide pas encore les tokens historiques,
les sessions cookies ni tous les effets du Guard Laravel. Voir evolution.md.

La rotation ne cree pas de credential de recuperation distinct. Elle exige un
Bearer valide, preserve abilities/expires_at du courant et ne touche pas les
autres appareils. C'est un durcissement explicite par rapport aux valeurs par
defaut legacy. Le service ne peut pas ressusciter un token expire. Voir le
[contrat de restauration](session-restoration.md) pour le statut du mobile.
