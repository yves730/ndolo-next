# Restauration de session Bearer

## Portee et preuves

Ce document couvre `GET /api/v1/profile` (Bearer) et les deux branches de
`POST /api/v1/auth/refresh`. La decision utilisateur est d'adapter le backend
au mobile inchange. Le [contrat mobile](mobile-session-contract.md) fait autorite
pour les familles gerees, leurs preuves et leurs durees, avec
[OpenAPI](../contracts/openapi.json), [login/logout](auth-sessions.md) et
[Sanctum](sanctum-compatibility.md). Les anciennes exclusions de preuve corps
ou de migration ne sont plus normatives. Aucune validation runtime du nouveau
contrat, de Laravel ou du mobile publie n'est revendiquee par cette mise a jour.

Sources locales consultees (chemins et lignes de reference lors de la lecture) :

- [Routes Core](../../RaiNdolo/Modules/Core/routes/api.php), lignes 29-37 : groupe `auth:sanctum` et route refresh.
- [Routes Profile](../../RaiNdolo/Modules/Profile/routes/api.php), lignes 20-23 : profil propre protege, distinct de `profiles/{id}`.
- [ProfileController.show](../../RaiNdolo/Modules/Profile/app/Http/Controllers/api/ProfileController.php), lignes 32-56 : proprietaire authentifie, 404 sans profil, relations chargees.
- [ProfileResource](../../RaiNdolo/Modules/Profile/app/Http/Resources/ProfileResource.php), lignes 19-100, notamment 64-79 : champs conditionnels, traits non charges et `url(mainPhoto.path)`.
- [ProfilePhotoResource](../../RaiNdolo/Modules/Profile/app/Http/Resources/ProfilePhotoResource.php), lignes 17-23 : URL et miniature des photos.
- [AuthController.refresh](../../RaiNdolo/Modules/Core/app/Http/Controllers/api/AuthController.php), lignes 387-413 : suppression du jeton courant, emission et enveloppe `data` ; exceptions legacy non reproduites.
- [Projection me du pilote](../src/server/auth/me-profile.ts) et [contrat me](auth-me.md) : champs de base, dates, URL du disque public et exclusions privees.
- [Client Axios mobile](../../Ndolo-Mobile/services/api/client.ts), lignes 20-26 et 45-77 : injection du Bearer stocke et tentative automatique de refresh apres 401.
- [Service auth mobile](../../Ndolo-Mobile/services/auth/authService.ts), lignes 13-34 et 94-108 : login deballe `response.data.data || response.data` ; refresh explicite attend les credentials a la racine.
- [Restauration Redux](../../Ndolo-Mobile/store/slices/authSlice.ts), lignes 138-204 : dispatch profil, reconstruction du compte et nettoyage des tokens sur echec.
- [Service profil mobile](../../Ndolo-Mobile/services/profile/profileService.ts), methode `getProfile`, et [slice profil](../../Ndolo-Mobile/store/slices/profileSlice.ts), thunk `fetchProfile` : lecture du profil propre.

## GET profil propre

`Authorization: Bearer <credential>` est obligatoire. Le corps GET et les
parametres sont ignores : aucun `id`, `user_id` ou autre selecteur fourni par
le client ne permet de lire un autre proprietaire. Ce n'est pas une route de
profil public. La projection n'a besoin ni du DTO utilisateur ni des settings :
ne pas lancer leurs requetes de projection. L'authentification et les ecritures
d'activite restent evidemment liees au compte authentifie.

Le 200 contient exactement `success: true` et `data`. `data` est un profil non
null avec tous les champs de base du profil me et `profileImage`, obligatoire,
chaine ou null. Les relations chargees sont `denomination`, `profession`,
`location`, `interests`, `photos`, `mainPhoto`. `personalityTraits` reste omis.
Les dates, enums, compteurs, coordonnees privees, valeurs nullables et le champ
JSON opaque `relationshipGoals` suivent [me](auth-me.md). Aucun champ prive,
token, proprietaire interne, utilisateur ou abonnement n'est ajoute.

`profileImage` reproduit `url(mainPhoto.path)`, donc `APP_URL/path`, ou null en
absence de photo principale. Les champs `photos[].url` et `thumbnailUrl` restent
construits depuis la base publique du disque, `PUBLIC_STORAGE_URL` ou par defaut
`APP_URL/storage`. Cette incoherence legacy est intentionnelle : ne pas ajouter
`/storage` a `profileImage` et ne pas uniformiser les deux bases. La construction
ne teste pas l'existence des fichiers, ne lit pas les images et ne fait aucun
appel reseau. Les protections existantes contre les chemins incompatibles ne
doivent pas etre contournees.

Le schema [profile-response.schema.json](../contracts/profile-response.schema.json)
est Draft 2020-12, sans `$id` pour garder ses references relatives aux fichiers.
Il compose `auth-me-response.schema.json#/$defs/profileFields` avec la seule
propriete supplementaire `profileImage`, puis ferme `data` par
`unevaluatedProperties: false`. Dans le schema me, `profileFields` porte les
champs et obligations sans `additionalProperties: false` ; `profile` compose ces
champs et ferme le resultat par `unevaluatedProperties: false`. Cela evite le
piege `allOf` sur un objet deja ferme sans dupliquer le profil complet.
Me et login utilisent toujours `profile`, pas `profileFields` : ils doivent
continuer a rejeter `profileImage` et toute propriete supplementaire.
Avec Ajv 2020, enregistrer le schema me via `addSchema` sous l'alias fichier
`auth-me-response.schema.json` pour resoudre la reference externe malgre son
`$id` URN existant. Activer les formats de dates comme pour me.

## Statuts et activite

Tous les statuts des deux routes portent `Cache-Control: private, no-store`.
Les messages exacts ci-dessous sont du JSON ASCII ; les echappements Unicode
conservent les accents une fois le JSON decode.

| Route / statut | Corps exact |
| --- | --- |
| Profil 200 | `{"success":true,"data":{...}}` |
| Profil 404 | `{"success":false,"message":"Profil non configur\u00e9"}` |
| Les deux 401 | `{"message":"Unauthenticated."}` |
| Les deux 503 | `{"success":false,"message":"Service temporarily unavailable"}` |
| Refresh Bearer seul 200 | `{"success":true,"message":"Token rafra\u00eechi avec succ\u00e8s","data":{"token":"123|opaque-secret","token_type":"Bearer"}}` |
| Refresh corps 200 | Racine fermee `token`, `refreshToken`, `token_type: "Bearer"`, sans `data` |
| Refresh gere 429 | `{"success":false,"message":"Trop de tentatives. Reessayez plus tard."}`, avec `Retry-After` entier positif |

Le token de l'exemple est synthetique. Le 404 n'a pas de champ `data` : contrairement
a me, un profil absent ne donne pas un succes avec `profile: null`. Un profil
ambigu, une projection impossible ou un stockage indisponible donne le 503 sur
`ReferenceUnavailable`, sans exception, SQL, details internes ou donnees privees.
Le 401 porte aussi `WWW-Authenticate: Bearer`.

Une lecture profil reussie et les mises a jour `last_used_at` / `last_seen_at`
sont atomiques apres revalidation de l'identite sous verrou. Aucun 401, 404 ou
503 ne laisse d'activite ecrite ; rollback si une ecriture echoue. Cette politique
est coherente avec me mais differe volontairement du Guard/middleware Laravel
qui peut suivre toute authentification, meme si le controleur echoue ensuite.

## POST refresh

Le champ `refreshToken` present selectionne exclusivement la preuve corps,
meme avec un Bearer expire ou valide joint. Le 200 est a la racine comme
l'attendent les deux chemins mobiles. Une preuve invalide donne 401 sans
fallback Bearer. Sans ce champ, seul un Bearer valide autorise la branche
legacy imbriquee. Aucun acces, alias `accessToken` ou secret non emis par le
serveur ne constitue une preuve de refresh. Les deux schemas 200 sont fermes.

La famille geree dure 30 jours absolus par defaut
(`AUTH_REFRESH_TTL_SECONDS=2592000`) ; chaque nouvel acces dure au plus
15 minutes (`AUTH_ACCESS_TTL_SECONDS=900`), clippe a l'echeance de famille.
La preuve stricte `r1.UUIDv4.hex64` reste stable, hashee seulement en DB.
Pas de rotation de refresh, de prolongation au succes ou de reactivation.
Le refresh corps ne supprime pas les acces freres encore valides : les 401
paralleles sans singleflight sont recuperables dans la limite partagee de
30 succes par session et par 60 secondes, puis 429/Retry-After.
Le risque de reutilisation d'une preuve volee jusqu'a revocation/echeance est
explicite ; TLS production et absence de logs bruts sont obligatoires.

Toutes les operations verrouillent owner/utilisateur avant famille/session
puis PAT, revalident l'identite et emettent/lient atomiquement avant retour.
La branche Bearer seule remplace seulement le PAT courant et conserve
abilities, expiration absolue explicite et attachement gere le cas echeant.
Elle ne peut pas retourner une preuve inconnue en clair. Un PAT nomme
`mobile_session` sans bridge est refuse et non traite comme legacy.
L'empreinte `SHA256(hashMotDePasseStocke)` invalide famille et acces apres
changement de mot de passe. Malformation de hash ou stockage incompatible
reste un 503 sur sans details/logs, pas une erreur de mot de passe 401.
Voir le contrat mobile pour les garanties completes et les configurations.

## Verification a effectuer

- Valider schemas profil/me/login et `oneOf` refresh fermes, champ refresh login requis, headers cache/401/429 et absence de donnees privees.
- Tester profil absent 404 sans activite, panne 503 sans activite, isolation du proprietaire et absence de requetes de projection user/settings ; preserver les deux bases URL et l'absence d'appels reseau/fichiers.
- Executer le protocole mobile natif : login, acces expire, refresh JSON sans Bearer puis avec Bearer expire, profil/me avec acces recupere ; une preuve invalide avec Bearer valide doit donner 401.
- Verifier famille expiree/revoquee/invalidee par mot de passe, bridge manquant, credentials malformes, concurrence sans suppression des acces freres, quota atomique et aucune prolongation.
- Verifier rotation Bearer-only imbriquee, conservation abilities/echeance/attachement, isolation owner/modele/session et rollback d'emission/lien sur SQLite/MySQL.
- Tester login revoquant les anciennes familles/PATs, logout gere fermant seulement la famille courante et logout legacy supprimant seulement le PAT courant.

Ces controles restent a verifier par le parent ; aucun nouveau resultat de test
n'est annonce ici. Un parcours API au protocole natif ou un redemarrage serveur
ne prouve pas une relance Expo/iOS/Android ni toute l'UI. La reconstruction
d'identite compte/profil et le nettoyage lors d'une panne offline/503 sont des
limites applicatives distinctes, pas des raisons d'exiger une modification du
mobile pour le contrat wire desormais adapte. Le backend ne peut pas corriger
le stockage AsyncStorage ou les logs locaux du telephone. Aucun fichier mobile
n'est modifie et aucune compatibilite UI complete n'est revendiquee.
