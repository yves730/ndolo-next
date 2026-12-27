# Premiere etape de compatibilite Sanctum

## Statut et limites

Verificateur serveur et adaptateur SQLite testes sur des jetons synthetiques uniquement.
Aucune route protegee, connexion, creation/revocation de jeton, session cookie
ou lecture d'utilisateur historique n'est activee dans ce lot. Le module n'est
pas branche aux routes publiques et ne constitue pas une migration de l'auth.
Il ne remplace ni la verification des mots de passe ni les regles metier d'acces.

Verification locale : 58 tests unitaires du verificateur et 27 tests d'integration
SQLite, 149 tests au total,
lint, typage et build de production reussis. Aucun token reel ni acces reseau
d'authentification n'est utilise par ces tests.

Le depot verrouille laravel/sanctum v4.5.0, commit
`a8f7ef1bd5f8b78159effa1ffae851b0dc72cd8b` (composer.lock).
Les fichiers officiels de cette revision ont ete consultes, pas seulement les
commentaires du projet :

- [PersonalAccessToken](https://github.com/laravel/sanctum/blob/a8f7ef1bd5f8b78159effa1ffae851b0dc72cd8b/src/PersonalAccessToken.php)
- [Guard](https://github.com/laravel/sanctum/blob/a8f7ef1bd5f8b78159effa1ffae851b0dc72cd8b/src/Guard.php)
- [HasApiTokens](https://github.com/laravel/sanctum/blob/a8f7ef1bd5f8b78159effa1ffae851b0dc72cd8b/src/HasApiTokens.php)

L'execution PHP et les personnalisations du serveur deploye restent non verifiees.

## Contrat interne du verificateur

`src/server/auth/sanctum.ts` utilise SHA-256 et timingSafeEqual de node:crypto,
sans nouvel algorithme de mot de passe ou de signature.

- Credential recu tel quel, sans le mot Bearer ; extraction HTTP a implementer.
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
- Les exceptions de stockage remontent a l'adaptateur HTTP futur : ne pas
  convertir une panne SQL en fausse erreur d'identifiants.

Les tests unitaires utilisent des repositories en memoire. Les tests d'integration
utilisent des fichiers SQLite temporaires avec users et personal_access_tokens.
Aucune de ces tables n'est ajoutee a la recette publique ; ses profils minimaux
ne peuvent pas servir de schema d'authentification.

## Adaptateur SQLite

`src/server/auth/sanctum-sqlite.ts` ouvre une connexion par appel via la
configuration DB_CONNECTION/DB_DATABASE et une transaction de lecture seule.
Le resultat est toujours une identite interne, jamais une ligne utilisateur.

- Recherche du jeton par ID ou hash avec parametres lies.
- Projection explicite des seuls champs necessaires a la verification.
- CAST des identifiants en texte a la lecture et liaison bigint pour les recherches,
  sans conversion JavaScript Number. Les valeurs au-dela de l'INTEGER SQLite signe
  sont refusees, pas arrondies vers une autre ligne.
- Verification de l'existence du compte par SELECT 1 ; aucune lecture de mot de
  passe, OTP, push token ou profil n'est necessaire.
- Aucune mise en cache persistante de jeton ; une revocation externe est observee
  au prochain appel. Aucun endpoint de revocation n'est encore implemente.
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

## Etapes avant une route protegee

1. Confirmer le schema SQL d'authentification et les types polymorphes effectifs.
2. Fait pour SQLite : adaptateur et tests sur base isolee, sans production.
3. Definir une projection /auth/me sans donnees sensibles et porter son profil/settings.
4. Traiter les sessions web, providers/morph maps et les erreurs HTTP explicitement.
5. Reprendre les effets Sanctum : last_used_at, evenement TokenAuthenticated,
   et users.last_seen_at. Ce verificateur n'ecrit rien et ne les reproduit pas.
6. Tester revocation et logout avec identite du jeton courant, puis reconnexion,
   refresh et anciens binaires. Ne pas confondre ID de compte, profil et jeton.
7. Comparer avec l'execution de Laravel verrouille avant de basculer un client.

Aucun nouveau filtre banni/actif/verifie n'est ajoute silencieusement dans le
verificateur. Les decisions de droits metier restent a documenter et tester.

## Passage futur a MySQL

Le contrat HTTP doit rester identique : routes, methodes, bodies et reponses.
MySQL necessitera un driver/adaptateur et des migrations propres, pas seulement
une autre valeur DB_CONNECTION. Les appels SQL pourront devenir asynchrones ;
cela reste une modification interne, pas une nouvelle API mobile.
Tester dates/fuseaux, collation, contraintes, transactions et IDs BIGINT sous
forme de chaines. Le maximum INTEGER signe SQLite ne doit pas devenir une limite
artificielle d'un futur adaptateur MySQL. Aucun support MySQL n'est actif ici.
