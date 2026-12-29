# Inscription et verification SMS

## Portee et sources

Contrat dans `contracts/openapi.json`, derive du runtime : `src/server/auth/register-input.ts`, `register.ts`, `otp-input.ts`, `otp.ts`, `otp-handler.ts`, `sms.ts`, `login-rate-limit.ts`, `src/server/registration-photos.ts` et leurs routes. Aucun fichier d'environnement ni dump utilise pour cette documentation. Aucun changement mobile dans ce perimetre.

Les reponses completes de login et d'inscription partagent `components.schemas.AccountCredentials`. La factorisation ne change ni les proprietes, ni les champs obligatoires, ni la sortie existante du login. Le helper `tests/support/api-validator.mjs` traduit les references de composants vers `$defs` avant compilation JSON Schema.

## Inscription

`POST /api/v1/auth/register`, sans authentification, accepte uniquement `application/json` (parametres de type MIME autorises). Lecture bornee a 42 MiB, soit 44040192 octets, y compris sans `Content-Length`. Aucun telechargement d'image distante.

| Champ | Regle |
| --- | --- |
| `email` | Obligatoire, espaces exterieurs retires, email valide, maximum 255 caracteres, unicite en base |
| `password` | Obligatoire, 8 a 1024 points de code Unicode ; politique de hachage runtime egalement applicable |
| `password_confirmation` | Obligatoire, egalite exacte avec `password` |
| `first_name`, `last_name` | Obligatoires, au moins 2 points de code apres trim, maximum 255 points de code avant trim |
| `name` | Facultatif, non blanc et maximum 255 points de code ; sinon combinaison prenom/nom, egalement bornee a 255 |
| `gender` | Obligatoire, `male` ou `female` |
| `date_of_birth` | Obligatoire, vraie date `YYYY-MM-DD`, age de 18 a 100 ans inclus a la date UTC courante |
| `denomination_id`, `profession_id` | Facultatifs, entiers positifs surs JS ; references existantes, denomination non supprimee |
| `faith_level` | `new_convert`, `growing_disciple`, `mature`, `leader` |
| `church_name` | Chaine facultative, maximum 255 |
| `education_level` | `primary`, `middle_school`, `high_school`, `vocational`, `bachelor`, `master`, `doctorate`, `other` |
| `bio`, `location_display` | Chaines facultatives, maximum 500 chacune |
| `looking_for_gender` | Facultatif, `male` ou `female` |
| `min_age_preference`, `max_age_preference` | Entiers facultatifs de 18 a 100, minimum <= maximum si tous deux presents |
| `relationship_goals` | Facultatif, chaine de maximum 500 ou tableau de maximum 10 chaines de maximum 500 |
| `interests` | Facultatif, maximum 10 IDs entiers positifs surs, uniques et existants |
| `height` | Facultatif, entier de 90 a 250 |
| `marital_status` | Facultatif, `single`, `divorced`, `widowed`, `separated` |
| `photos` | Facultatif, maximum 6 objets `{data, is_main?}`, regles ci-dessous |

Les champs inconnus et prives sont retires par la liste blanche, y compris dans les objets photo. Ils ne permettent aucun octroi de role, abonnement, administration ou verification. Les chaines facultatives autres que les noms/mot de passe suivent les limites de longueur du validateur runtime ; ne pas supposer une normalisation Unicode generale.

`phone`, `phone_verification_token` et `verification_token` doivent etre omis. Une valeur autre que `null` ou la chaine vide produit 422, meme avec un recu OTP valide. L'inscription conserve `email_verified_at=NULL` et le profil non verifie. Aucun lien implicite avec un telephone.

Succes HTTP **201**, enveloppe fermee :

```json
{"success":true,"message":"Inscription r\u00e9ussie","data":{"user":"<projection complete>","profile":"<projection complete>","subscription_enabled":false,"subscription_alternative_message":null,"available_payment_methods":[],"token":"<confidentiel>","token_type":"Bearer","refreshToken":"<confidentiel>"}}
```

Cet exemple illustre les noms de proprietes, pas un objet validable : `user` et `profile` sont les DTO complets definis dans `auth-me-response.schema.json`, jamais des chaines en production. La forme exacte est `AccountCredentials`, partagee avec le login, sans duplication d'un second DTO. La casse est `refreshToken`, le succes est a la racine et les credentials restent dans `data`. La session geree utilise le mecanisme existant d'access/refresh ; aucun changement de sortie des API existantes.

Limites partagees d'inscription : 3 tentatives/email et 20 globales par minute, avant hachage. Capacite locale de deux requetes actives ; saturation du hachage ou des photos : 429 avec `Retry-After`.

Les compteurs login/register/OTP ont des cles distinctes. Une reservation ne
purge plus les autres scopes : cela evite une acquisition croisee de verrous
MySQL. Les fenetres se reinitialisent normalement ; les anciennes lignes restent
en base jusqu'a une maintenance de retention, encore a mettre en place.

## Photos et commit

Chaque `photos[].data` est du base64 brut canonique, sans URI `data:`, espaces ou URL : maximum 6990508 caracteres, longueur multiple de quatre, maximum 5242880 octets decodes. Sharp verifie le decodage JPEG/PNG/GIF/WebP et une limite de 40 millions de pixels. Rotation et re-encodage JPEG, sans conservation des metadonnees source ; image principale dans 1920x1920, miniature 400x400. Au plus un `is_main=true` ; sinon la premiere photo devient principale. Un tableau vide ou l'absence de photos est valide.

Les fichiers sont prepares dans un staging propre a la requete. Les noms finaux sont generes par UUIDv4 ; publication exclusive avant le commit de la transaction qui cree user, profil, interets, metadonnees photo, session et marqueur d'operation. Une erreur nettoie uniquement les fichiers crees par cette operation. En cas d'acquittement de commit incertain, lecture de `auth_registration_operations` : si le marqueur existe, conserver les fichiers et retourner le resultat connu ; si la verification elle-meme echoue, conserver les fichiers par prudence et retourner 503. Ne jamais supprimer les fichiers d'un compte deja commis.

La relecture utilise un verrou courant (`FOR UPDATE` sur MySQL) pour attendre
la resolution de la transaction initiale. **Reserve avant mise en production :**
pas encore de reprise automatique qualifiee apres arret brutal du processus ou
echec de cette relecture. Des fichiers staging/finals peuvent rester orphelins
jusqu'a une maintenance hors ligne.
Le marqueur transactionnel seul ne permet pas de retrouver une operation annulee.
La compensation normale testee ne couvre pas ce scenario. Le lot photos ajoute
maintenant un rapprochement local conservateur des anciens fichiers non references,
avec dry-run et confirmation d'arret de TOUS les ecrivains ; voir profile-photos.md.
Cela ne constitue pas une reprise live automatique ni une procedure production
validee. Ne jamais purger pendant une operation encore active/incertaine.

`var/uploads` doit etre un volume persistant partage selon le deploiement ;
`PUBLIC_STORAGE_URL` change une URL, sans copier les JPEGs vers un fournisseur.
L'alias `/profile-photos/{filename}` sert le meme contenu pour `profileImage`.
Les deux slots d'inscription sont reserves avant lecture du corps ; buffering,
timeout d'upload et limites de connexion au proxy restent a valider avant exposition.

`welcome_pending=1` est un marqueur persistant, **pas un email envoye**. Le worker d'envoi reste a implementer ; aucune livraison de bienvenue n'est revendiquee.

`GET /storage/profile-photos/{filename}` est sans authentification. Seuls `<UUIDv4>.jpg` et `<UUIDv4>-thumb.jpg` en minuscules sont recevables. La base doit referencer ce chemin dans `profile_photos.path` ou `thumbnail_path`. Ce controle d'existence **n'est pas une ACL** et ne controle ni proprietaire ni visibilite du profil.

- 200 : `Content-Type: image/jpeg`, lecture bornee a 16 MiB, verification des bornes JPEG.
- 404 : nom invalide/inconnu ou metadonnee absente, corps vide.
- 503 : fichier reference absent, corrompu ou indisponible, ou base indisponible ; `{"message":"Service temporarily unavailable"}`.
- Toutes ces reponses : `Cache-Control: private, no-store` et `X-Content-Type-Options: nosniff`.

## OTP independant

Routes publiques, JSON seulement, lecture bornee a 4096 octets :

| Route POST | Entree |
| --- | --- |
| `/api/v1/auth/send-verification-code` | `{phone}` |
| `/api/v1/auth/resend-verification-code` | `{phone}` |
| `/api/v1/auth/verify-phone` | `{phone, code}` avec code chaine de six chiffres ASCII |

Le telephone doit commencer par `+` apres trim, etre valide selon `libphonenumber-js`, sans extension, puis est canonicalise E.164. Pas de pays par defaut, pas de recherche d'un compte inconnu ou existant.

Send/resend repondent 200 uniquement apres acceptation du fournisseur :

```json
{"success":true,"message":"Code de verification pris en charge.","data":{"phone":"<E.164>","expires_in_minutes":10,"code":null}}
```

Aucun OTP brut dans les reponses, logs, documents ou sorties locales. Le code n'existe en clair que temporairement pour etre transmis au port SMS. Code aleatoire de six chiffres, expiration dix minutes, maximum cinq erreurs. Send et resend partagent un cooldown de 60 secondes, maximum cinq envois par heure et telephone, plus compteurs en base de 20/minute global et 1/minute/telephone. Les reservations de quota peuvent etre consommees meme si un traitement ulterieur echoue. Resend remplace le challenge et invalide le recu precedent.

`OTP_HASH_KEY` est obligatoire : exactement 64 caracteres hexadecimaux, utilisee pour HMAC-SHA256 liant telephone, nonce et code avec separateurs. Seul le hash du code est persiste. Verification transactionnelle : une erreur incremente le compteur, un succes consomme le code et produit un recu `pv1.UUID.hex64` dont seul le SHA-256 est persiste, valide cinq minutes.

Succes verify 200 :

```json
{"success":true,"message":"Numero de telephone verifie.","data":{"phone":"<E.164>","phone_verified":true,"verification_token":"<pv1.UUID.hex64 confidentiel>","next_step":"onboarding_step"}}
```

Code faux, inconnu, expire, deja utilise ou compteur epuise : meme 422 ferme `{"success":false,"message":"Code invalide ou expire."}`. Une entree mal formee a ses erreurs de champs distinctes. Aucun `User` n'est cree ou modifie par OTP ; `phone_verified` decrit le challenge uniquement. Ce recu n'est ni un access token ni un justificatif accepte a l'inscription.

Le payload mobile final omet telephone et preuve ; le parcours email normal saute OTP. Cette separation explique que compte/email/profil restent non verifies meme apres un succes OTP. Une liaison optionnelle future exigerait un contrat explicite et une consommation du recu lie au telephone ; ne jamais deduire le dernier telephone d'une IP, d'une session implicite ou du dernier challenge.

## Enveloppes d'erreur

Toutes les reponses JSON de ces routes portent `Cache-Control: private, no-store`. Aucun detail SQL, chemin disque, secret ou erreur fournisseur n'est expose.

| Statut | Corps exact ou forme |
| --- | --- |
| 400 | `{"message":"Malformed JSON"}` |
| 413 | `{"message":"Request body too large"}` |
| 415 | `{"message":"Content-Type must be application/json"}` |
| 422 inscription | `{"message":"Les donn\u00e9es fournies sont invalides.","errors":{"<champ>":["<message>"]}}` ; aucun `success` |
| 422 OTP, corps non objet | `{"message":"Les donnees fournies sont invalides."}` |
| 422 telephone invalide | `{"message":"Numero de telephone invalide.","errors":{"phone":["Un numero international valide est requis."]}}` |
| 422 code non conforme | `{"message":"Un code a six chiffres est requis.","errors":{"code":["Code invalide."]}}` |
| 422 challenge refuse | `{"success":false,"message":"Code invalide ou expire."}` |
| 429 quota/capacite | `{"success":false,"message":"Trop de tentatives. Reessayez plus tard."}` |
| 429 capacite requetes inscription | `{"success":false,"message":"Reessayez plus tard."}` |
| 503 inscription/OTP | `{"success":false,"message":"Service temporarily unavailable"}` |

Les 429 portent `Retry-After`, secondes entieres positives ; saturation locale : une seconde. Les erreurs 422 peuvent porter plusieurs champs. L'enveloppe 503 media est distincte, sans `success`.

## Fournisseur et exploitation

Adaptateur du SDK officiel `twilio` deja present : `client.messages.create`, timeout cinq secondes, sans retry automatique et logs SDK silencieux. Configuration requise, noms seulement : `SMS_PROVIDER=twilio`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM`, `OTP_HASH_KEY`. `TWILIO_FROM` doit etre un numero international avec `+`. Aucun secret a fournir dans le chat ; utiliser le gestionnaire de secrets du deploiement.

Aucune integration Twilio adaptee n'a ete retenue via Orbit ; source selectionnee : SDK officiel et documentation [Twilio Message Resource](https://www.twilio.com/docs/messaging/api/message-resource). Pas de requete externe necessaire pour cette implementation. L'acceptation API fournisseur ne prouve pas la livraison sur le telephone, meme si le marqueur interne se nomme `delivered_at`.

Sans configuration reelle valide ou en cas d'echec SMS : 503, jamais un 200 simule. Les credentials reels n'ont pas ete fournis : l'envoi reel reste bloque/non valide. Les tests du port SDK avec mocks ne sont ni un appel HTTP reel a Twilio ni une preuve de reception sur mobile. Aucune livraison SMS ou recette de l'UI mobile n'est revendiquee.

La migration `migrations/mysql/005-registration-otp.json` est additive ; les migrations 001 a 004 restent immuables. Elle ajoute les structures OTP et le marqueur d'operation d'inscription. Appliquer la migration avant d'utiliser ces routes ; une base absente/incompatible doit echouer avec l'enveloppe 503 sure, pas avec un faux succes.

## Preuves locales

- npm run check : lint/typage/build et 556 tests standards reussis.
- npm run test:mysql : 102 tests passes sur MariaDB local (dont 9 register, 13 OTP).
- npm run test:auth:http : serveur reel local, sessions, redemarrage, erreurs et quotas.
- npm run test:mobile-contract : 2 parcours utilisant les sources mobiles sans
  modification, dont inscription, relecture SQL et reconnexion du compte cree.
  Les photos et donnees sont encore utilisables apres redemarrage du serveur.
- Relance migrations 001-005 et seed public : checksums identiques, rien rejoue.

Les tests SQLite/MySQL OTP remplacent la frontiere SMS. La recette mobile email
ne passe pas par un envoi SMS. Ces preuves restent separees d'une comparaison
Laravel en execution, d'un build Expo et d'une livraison SMS reelle.
