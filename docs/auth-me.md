# Contrat prive GET /api/v1/auth/me

## Portee et sources

Le schema [auth-me-response.schema.json](../contracts/auth-me-response.schema.json)
decrit uniquement le corps HTTP 200, en JSON Schema 2020-12, avec l'identifiant
`urn:ndolo:api:v1:auth-me`. Ce contrat est derive des sources, pas d'une execution
de Laravel ni de donnees de production. Les regles ci-dessous distinguent le
contrat actuel de `me` des durcissements explicites de la nouvelle route.

Sources de reference dans `../RaiNdolo/` :

- `Modules/Core/app/Http/Controllers/api/AuthController.php`, methodes `me` et `getSubscriptionSettings`.
- `Modules/Profile/app/Http/Resources/ProfileResource.php`, `ProfilePhotoResource.php`, `InterestResource.php` et `ProfessionResource.php`.
- `Modules/Profile/app/Models/Profile.php`, `ProfilePhoto.php` et `ProfileLocation.php`, pour les casts, relations et accesseurs.
- `Modules/Profile/app/Enums/GenderEnum.php`, `MaritalStatusEnum.php`, `MarriageIntentionEnum.php`, `FaithLevelEnum.php` et `EducationLevelEnum.php`.

## Reponse de succes

La racine contient exactement `success: true` et `data`. `data` contient exactement
`user`, `profile`, `subscription_enabled`, `subscription_alternative_message` et
`available_payment_methods`. Tous ces champs sont obligatoires. Les objets
structures du contrat interdisent les proprietes supplementaires.

`user` contient seulement `id`, `name`, `username`, `email`, `email_verified_at`
et `created_at`. Les trois champs textuels sont des chaines, sans imposer de format
email supplementaire. Un username absent ou null provoque un 503 : la projection
ne le genere pas et ne le remplace pas silencieusement.

`profile: null` est valide pour un compte sans profil. Plusieurs profils candidats
pour un meme compte constituent une ambiguite : reponse 503, pas de choix arbitraire.
Un profil non null contient exactement les champs suivants :

| Groupe | Champs obligatoires |
| --- | --- |
| Identite | `id`, `firstName`, `lastName`, `fullName`, `gender`, `genderLabel` |
| Situation | `maritalStatus`, `maritalStatusLabel`, `marriageIntention`, `marriageIntentionLabel` |
| Informations | `dateOfBirth`, `age`, `height`, `bio`, `favoriteBibleVerse` |
| Foi | `denomination`, `faithLevel`, `faithLevelLabel`, `churchName` |
| Localisation | `location`, `locationDisplay`, `locationPrecise` |
| Parcours | `profession`, `educationLevel`, `educationLevelLabel` |
| Collections | `photos`, `photoCount`, `interests`, `interestCount` |
| Preferences | `lookingForGender`, `lookingForGenderLabel`, `minAgePreference`, `maxAgePreference`, `relationshipGoals` |
| Etat et dates | `isActive`, `isVerified`, `createdAt`, `updatedAt` |

`fullName` reprend la concatenation `first_name + ' ' + last_name`, sans nouvelle
normalisation. `height`, `minAgePreference` et `maxAgePreference` sont des entiers
ou null. `bio`, `favoriteBibleVerse` et `churchName` sont des chaines ou null.
Les valeurs d'enum et leurs labels sont des champs distincts, tous obligatoires
mais nullables. Les valeurs sont limitees aux backing values des enums PHP :

| Champs | Valeurs non nulles |
| --- | --- |
| `gender`, `lookingForGender` | `male`, `female` |
| `maritalStatus` | `single`, `divorced`, `widowed`, `separated` |
| `marriageIntention` | `immediately`, `within-6-months`, `within-year`, `few-years`, `not-sure` |
| `faithLevel` | `new_convert`, `growing_disciple`, `mature`, `leader` |
| `educationLevel` | `primary`, `middle_school`, `high_school`, `vocational`, `bachelor`, `master`, `doctorate`, `other` |

Les labels proviennent de `label()` dans les sources, y compris les labels anglais
de EducationLevelEnum. Le schema accepte une chaine ou null pour chaque label,
sans contrainte semantique entre deux champs. Les casts historiques de genre,
statut marital et intention de mariage peuvent reconnaitre des variantes legacy ;
la sortie reste la backing value canonique, pas le texte brut stocke.

`denomination` et `profession` valent null ou un objet contenant seulement `id`
et `name`. `location` vaut null ou contient seulement `city` (chaine), `state`
(chaine ou null), `country` (chaine), `latitude` et `longitude` (nombres ou null).
`locationDisplay` est une chaine calculee depuis l'adresse, avec le texte de repli
Laravel en absence de localisation. `locationPrecise` est toujours un booleen.

Chaque photo contient exactement `id`, `url`, `thumbnailUrl`, `isMain`, `order`
et `createdAt`. Les URL restent des chaines, la miniature peut etre null,
`isMain` est booleen et `order` entier. Chaque interet contient exactement les
cinq champs actuels de InterestResource : `id`, `name`, `category`, `icon` et
`createdAt`. `name` et `category` sont des chaines ; `icon` est une chaine ou null.
Les compteurs sont des entiers positifs ou nuls ; les collections peuvent etre vides.

Le cast Laravel `relationship_goals => array` decode du JSON sans valider la forme
ou les elements. `relationshipGoals` accepte donc toute valeur JSON (schema
booleen `true`), y compris objet, scalaire et null, pas seulement un tableau de
chaines. Un JSON stocke malforme provoque un 503, jamais une valeur de remplacement.
Cette zone opaque est la seule exception a la fermeture des objets structures :
elle ne sert pas a etaler des colonnes privees.

## Relations et exclusions

`me` charge exactement `denomination`, `profession`, `location`, `interests` et
`photos`. Les relations absentes donnent null ou une collection vide selon leur
cardinalite. `personalityTraits` et `mainPhoto` ne sont pas chargees : les champs
`personalityTraits` et `profileImage` sont omis, pas ajoutes avec une valeur null.

La projection repare la collision legacy entre l'attribut `profiles.interests`
et la relation Eloquent `interests` : elle lit explicitement la relation via le
pivot `interest_profile` et les lignes `interests`. Elle ne reutilise pas le texte
JSON legacy a la place de InterestResource.

Aucun champ de completion, statistique, premium ou abonnement utilisateur n'est
ajoute. Aucun token, hash, mot de passe, OTP, push token, champ de provider,
identifiant de proprietaire interne ou ligne SQL complete n'est expose, y compris
dans les objets imbriques. Il n'y a ni `token` ni `token_type` dans `me`.

## Identifiants et dates

Tous les identifiants publics sont des nombres JSON entiers dans l'intervalle
`1..9007199254740991` (`Number.MAX_SAFE_INTEGER`). Une valeur hors intervalle est
refusee avec 503 plutot qu'arrondie. Les identifiants internes Sanctum restent
des chaines decimales ; cette politique publique ne modifie pas leur verification.

Les timestamps sont au format UTC a six decimales, par exemple
`2026-12-28T12:34:56.123456Z`. `email_verified_at`, `user.created_at`,
`profile.createdAt`, `profile.updatedAt` et les dates des photos/interets peuvent
etre null. Les dates SQL sans fuseau sont interpretees en UTC : c'est une hypothese
explicite de compatibilite, pas une detection du fuseau historique.

`dateOfBirth` est une date valide non nulle serialisee a minuit UTC, par exemple
`1990-05-20T00:00:00.000000Z`. `age` est un entier superieur ou egal a zero.
Une naissance absente, invalide ou future provoque 503 : durcissement de securite
explicite par rapport au parsing permissif de Carbon, sans normalisation silencieuse
des dates impossibles. Le schema fixe la forme ; la projection doit aussi controler
la validite calendaire et la comparaison avec l'horloge. Les validateurs JSON Schema
doivent activer la verification de `format: date-time` pour verifier les dates.

## Settings et stockage public

La lecture est limitee aux sept cles suivantes :

| Cle | Defaut si la cle manque |
| --- | --- |
| `subscription.enabled` | `false` |
| `subscription.alternative_message` | Message exact ci-dessous |
| `payment.stripe_enabled` | `true` |
| `payment.paypal_enabled` | `false` |
| `payment.flutterwave_enabled` | `false` |
| `payment.cinetpay_enabled` | `false` |
| `payment.maviance_enabled` | `false` |

Message source exact, ecrit en JSON ASCII avec echappements Unicode (le texte
decode conserve les accents Laravel) :

```json
"La version premium arrive tr\u00e8s bient\u00f4t ! Profitez de l'application gratuitement pour l'instant."
```

La conversion booleenne PHP est preservee : notamment la chaine `"false"` est
vraie, tandis que `"0"` est fausse. Ce n'est pas un parseur de booleens textuels.
Le defaut s'applique a une cle absente, pas a une panne du stockage des settings :
une panne provoque 503, sans basculer silencieusement en offre gratuite.
`subscription_alternative_message` est une chaine ou null. Sans cles configurees,
`subscription_enabled` vaut false et seuls les paiements Stripe sont disponibles.
La liste est unique, limitee a `stripe`, `paypal`, `flutterwave`, `cinetpay`,
`maviance`, dans cet ordre source apres filtrage des methodes desactivees.

Les URL des photos suivent la base publique du disque Laravel, normalement
`APP_URL` avec `/storage`. `PUBLIC_STORAGE_URL` peut remplacer cette base publique.
La projection construit les URL depuis les chemins stockes sans telecharger,
sonder ou verifier l'existence des fichiers. Aucune nouvelle lecture de fichier
photo ni requete reseau n'est necessaire pour produire `me`.

## Authentification et erreurs

La nouvelle route accepte uniquement `Authorization: Bearer <credential>`.
L'authentification par session cookie Laravel n'est pas reproduite et aucune
garantie de compatibilite de session cookie n'est donnee.

| Statut | Corps exact |
| --- | --- |
| 401 | `{"message":"Unauthenticated."}` |
| 503 | `{"success":false,"message":"Service temporarily unavailable"}` |

Un credential absent, invalide, expire ou revoque donne 401. Une panne de stockage,
une projection impossible ou des donnees incompatibles donnent 503, pas une fausse
erreur d'identifiants. Aucune exception brute, trace, requete SQL ou information
privee n'est renvoyee. Ces erreurs generiques remplacent volontairement le 500
Laravel qui exposait le message d'exception ; elles ne font pas partie du schema 200.
Les reponses portent `Cache-Control: private, no-store`.

Une projection reussie met a jour `personal_access_tokens.last_used_at` et
`users.last_seen_at` dans une transaction commune. L'identite immuable issue de
la verification doit etre revalidee sous verrou du jeton avant ces ecritures,
sans accepter un autre proprietaire ou une autre identite de jeton. Les ecritures
ne sont validees que si la projection reussit ; un 401 ou 503 ne doit laisser
aucune activite enregistree, y compris si une ecriture echoue et impose un rollback.

Sanctum emet l'evenement `TokenAuthenticated`. Aucun handler applicatif n'a ete
decouvert dans les sources inspectees ; cet evenement n'est pas emule. Les deux
ecritures d'activite ne constituent pas une reproduction complete du Guard Laravel.

## Confidentialite et migration

Cette reponse est privee et concerne le propre compte authentifie. Elle conserve
les coordonnees de sa localisation meme si `locationPrecise` vaut false, comme
la ressource source. Une future route de profil public doit definir une projection
distincte et restreindre ces coordonnees ; ce contrat ne doit pas y etre reutilise
tel quel.

La migration `002` de ce lot est additive et limitee au schema minimal necessaire
a cette lecture. Elle n'est pas une migration complete des ecritures de profil,
ni une autorisation d'importer ou d'utiliser des donnees de production. Les
contraintes et parcours d'ecriture historiques restent un chantier distinct.

## Verification

Verification locale : 228 tests standards (dont 28 cas auth/me SQLite), 35 tests
MariaDB (dont 15 cas auth/me), lint, typage et build reussis. Le script
`npm run test:auth:http`, apres build, verifie un vrai serveur Next.js avec une
base temporaire, y compris succes 200, absence/revocation 401 et panne technique
503 sans activite. Les donnees et jetons sont uniquement synthetiques.

La migration 001 conserve son checksum ; 002 ajoute le schema de lecture du
profil/settings. Les relances sont idempotentes. Aucun utilisateur ni token
n'est ajoute au seed public : les fixtures d'authentification restent dans les
bases de test temporaires. Voir [le journal](evolution.md) pour les jalons.

Les comparaisons Laravel en fonctionnement, session cookie et mobile publie
restent non verifiees. Le lot [login/logout](auth-sessions.md) ajoute maintenant
la connexion et la revocation ; ce seul endpoint me n'emet pas de credentials.
