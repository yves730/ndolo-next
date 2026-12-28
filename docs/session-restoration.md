# Restauration de session Bearer

## Portee et preuves

Ce lot definit `GET /api/v1/profile` et `POST /api/v1/auth/refresh`, tous deux
proteges par le Bearer Sanctum existant. Il complete les contrats
[me](auth-me.md), [login/logout](auth-sessions.md) et
[Sanctum](sanctum-compatibility.md), sans nouvelle famille de credentials ni
migration de schema DB. Les anciennes exclusions de refresh dans ces documents
decrivent leur lot precedent. Les resultats locaux sont consignes plus bas ; ni
execution Laravel ni validation du mobile publie ne sont revendiquees.

Sources locales consultees (chemins et lignes de reference lors de la lecture) :

- [Routes Core](../../RaiNdolo/Modules/Core/routes/api.php), lignes 29-37 : groupe `auth:sanctum` et route refresh.
- [Routes Profile](../../RaiNdolo/Modules/Profile/routes/api.php), lignes 20-23 : profil propre protege, distinct de `profiles/{id}`.
- [ProfileController.show](../../RaiNdolo/Modules/Profile/app/Http/Controllers/api/ProfileController.php), lignes 32-56 : proprietaire authentifie, 404 sans profil, relations chargees.
- [ProfileResource](../../RaiNdolo/Modules/Profile/app/Http/Resources/ProfileResource.php), lignes 19-100, notamment 64-79 : champs conditionnels, traits non charges et `url(mainPhoto.path)`.
- [ProfilePhotoResource](../../RaiNdolo/Modules/Profile/app/Http/Resources/ProfilePhotoResource.php), lignes 17-23 : URL et miniature des photos.
- [AuthController.refresh](../../RaiNdolo/Modules/Core/app/Http/Controllers/api/AuthController.php), lignes 387-413 : suppression du jeton courant, emission et enveloppe `data` ; exceptions legacy non reproduites.
- [Projection me du pilote](../src/server/auth/me-profile.ts) et [contrat me](auth-me.md) : champs de base, dates, URL du disque public et exclusions privees.
- [Client Axios mobile](../../Ndolo-Mobile/services/api/client.ts), lignes 20-26 et 45-77 : injection du Bearer stocke et tentative automatique de refresh apres 401.
- [Service auth mobile](../../Ndolo-Mobile/services/auth/authService.ts), lignes 94-108 : refresh explicite et lecture actuelle du token au mauvais niveau.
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
| Refresh 200 | `{"success":true,"message":"Token rafra\u00eechi avec succ\u00e8s","data":{"token":"123|opaque-secret","token_type":"Bearer"}}` |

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

Le seul moyen d'authentification est un Bearer encore valide. Un Bearer absent,
malforme, invalide, expire ou revoque donne le 401 standard. Un `refreshToken`
dans le corps n'authentifie jamais. Le corps n'est ni requis ni parse ; meme un
corps non JSON est ignore si le Bearer est valide. Aucun cookie, OTP, login ou
register supplementaire n'est implemente automatiquement par ce lot.

Le succes ferme la racine a `success`, `message`, `data` et ferme `data` aux deux
seuls champs `token` et `token_type: "Bearer"`. Le token est `id|secret` avec un
identifiant decimal et un secret opaque non vide, sans longueur fixe ni format
CRC impose. Il n'y a ni alias `token` a la racine, ni `refreshToken` a aucun
niveau, ni DTO utilisateur/profil/settings. Ne jamais journaliser le credential.

La rotation suit les garanties suivantes :

1. Observer l'identite via le verifier Sanctum existant, ouvrir la transaction et prendre les verrous dans l'ordre utilisateur puis token, comme les autres operations de session.
2. Revalider sous ces verrous le token toujours courant, son secret, sa validite, son proprietaire et son namespace de modele immuables. Une verification faite avant les verrous ne suffit pas contre une revocation/rotation concurrente.
3. Supprimer uniquement le token authentifie et inserer son remplacement dans la meme transaction. Ne toucher ni aux tokens des autres appareils du meme compte, ni aux autres proprietaires ou modeles.
4. Conserver les capacites/abilities d'origine et la valeur absolue `expires_at`, y compris NULL si elle etait deja NULL. Decision de securite recommandee retenue par ce lot : ne pas escalader vers `['*']` et ne pas effacer une expiration finie, contrairement a une emission legacy avec valeurs par defaut. La politique globale d'expiration existante continue de s'appliquer ; refresh ne ressuscite jamais un token expire.
5. Ne renvoyer le nouveau credential qu'apres commit. Toute erreur d'emission, suppression, insertion ou stockage impose rollback et 503 sur, sans mutation ni activite partielle. L'ancien reste utilisable sous sa validite inchangee, sauf expiration naturelle ou revocation concurrente independante.

Une rotation reussie rend l'ancien token inutilisable. Deux refresh concurrents
du meme token ne doivent pas tous deux emettre un credential valide. Cette
operation reutilise les tables existantes ; aucune migration DB, nouveau secret
de recuperation ou famille de refresh credentials n'est requise.

## Mobile : ecarts a corriger

La restauration source lit le Bearer persiste puis dispatch `fetchProfile()` ;
le service effectue `GET /profile`, et l'intercepteur Axios ajoute le Bearer
stocke. Ce chemin est la motivation du endpoint, pas la preuve qu'un binaire
mobile publie a ete valide.

L'intercepteur automatique apres 401 utilise `axios.post` hors du client
intercepte, envoie seulement `{refreshToken}` avec les headers de configuration,
et attend `token` a la racine. Ce protocole ne correspond pas au contrat protege
par Bearer ; un Bearer deja invalide ne peut de toute facon pas autoriser refresh.
Le rendre public ou accepter le corps comme credential serait un changement de
modele de securite, pas une correction backend compatible et sure. Cet ecart ne
peut donc pas etre resolu proprement par le seul backend de ce lot.

Le service explicite `authService.refreshToken()` passe par le client qui peut
injecter le Bearer valide, mais lit lui aussi `response.data.token` au lieu de
`response.data.data.token`. Il doit parser l'enveloppe imbriquee et stocker le
nouveau token ; le backend ne doit pas ajouter d'alias pour masquer cette erreur.

Correctifs clients concrets encore en attente, hors des fichiers de ce lot :

1. Aligner le refresh explicite sur le Bearer courant valide et le parsing `response.data.data.token` / `token_type`, sans dependance a un `refreshToken` inexistant.
2. Revoir l'automatisme 401 : ne pas tenter une recuperation par corps sur une route Bearer ni boucler les retries. Une vraie recuperation apres expiration exige un protocole distinct explicitement concu et valide ; sinon demander une reconnexion.
3. Ne pas reconstruire `User.id` depuis `profileResult.id` : c'est l'ID de profil, pas l'ID utilisateur. Utiliser `GET /auth/me` ou l'identite utilisateur fiable du login ; ne pas inventer un email vide ou confondre `isActive` et verification du compte.
4. Distinguer 401, profil absent 404, 503 et panne reseau dans la restauration. Le code actuel efface les credentials pour tout echec de chargement profil, notamment panne transitoire ; conserver la session sur 503/reseau et proposer un retry, traiter le 404 comme profil a configurer.
5. Eviter les logs de tokens et de payloads prives, puis valider sur un runtime mobile reel le stockage apres rotation, la relance, la reconnexion et les erreurs transitoires.

## Verification et preuves

Le parcours backend cible est login -> profil avec Bearer stocke -> refresh ->
ancien Bearer 401 -> profil/me avec le nouveau -> logout -> nouveau Bearer 401.
Il demontre le parcours backend uniquement, pas une session mobile publiee.
Les controles de contrat ci-dessous restent distincts d'une validation du client.

- Compiler les schemas Draft 2020-12 avec l'alias externe me ; accepter les profils complets avec `profileImage` chaine/null, rejeter sa suppression, les traits et les champs supplementaires. Me/login doivent toujours refuser `profileImage`.
- Verifier les enveloppes fermees refresh, les messages exacts, les headers cache sur tous les statuts et `WWW-Authenticate` sur 401 ; rejeter alias racine, refresh token et champs data supplementaires.
- Tester profil absent 404 sans data ni activite, panne 503 sans activite et selection d'un autre proprietaire impossible via corps ou parametres ; verifier l'absence de requetes utilisateur/settings pour la projection.
- Comparer `profileImage` APP_URL/path aux URL photos du disque public, y compris une base publique personnalisee ; aucune verification de fichier ou requete reseau.
- Tester Bearer absent/malforme/invalide/expire/revoque meme avec un corps refreshToken ; verifier qu'un corps quelconque n'affecte pas un Bearer valide.
- Verifier isolation owner/modele/autre appareil, conservation exacte abilities/expiration absolue, revalidation sous verrous utilisateur puis token, rotation concurrente et rollback d'emission laissant l'ancien credential valide.
- Executer les validations locales appropriees SQLite/MySQL et HTTP avec donnees synthetiques, puis separer leurs preuves des tests Laravel et mobile restant a realiser.

Resultats locaux verifies :

- 341 tests standards et 72 tests MariaDB passes ; lint, typage et build reussis.
- 21 nouveaux tests SQLite et 25 nouveaux cas MariaDB pour profil/rotation.
- Les profils de deux proprietaires distincts restent isoles, y compris avec
  des IDs arbitraires dans la query string ; profileImage est specifique au bon endpoint.
- La rotation preserve capacites et date limite ; emission echouee => ancien
  jeton conserve, rotations concurrentes => un seul gagnant. Une date raccourcie
  pendant l'attente du verrou est relue par SELECT FOR UPDATE, pas depuis un
  ancien snapshot de transaction.
- Le smoke HTTP redemarre reellement le serveur Next.js et retrouve le profil
  avec le Bearer conserve, sans cookie/session en memoire. Rotation/profil/logout
  et leurs refus sont verifies sur une base MySQL temporaire puis nettoyee.

Le redemarrage verifie est celui du serveur de test. Il ne prouve pas la relance
d'une application Expo/iOS/Android ni son comportement pendant une panne reseau.
Aucun code du mobile n'est modifie dans ce lot. Les correctifs listes plus haut
doivent etre valides avant d'annoncer une compatibilite mobile complete.
