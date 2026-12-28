# Contrat de session du mobile inchange

## Decision et statut

Decision utilisateur normative : le backend s'adapte au mobile existant, pas
l'inverse. Ce document et [OpenAPI](../contracts/openapi.json) remplacent les
anciennes prescriptions demandant au mobile de changer le protocole de refresh.
Les differences statiques du vieux Laravel restent des observations historiques,
pas la specification du nouveau protocole. Aucun fichier mobile n'est modifie.
Ce contrat est implemente et teste localement. Les preuves serveur et le banc
utilisant les fichiers clients existants sont consignes plus bas ; aucun
deploiement ni validation UI sur telephone n'est revendique.

Sources lues sans fichier d'environnement :

- [client.ts](../../Ndolo-Mobile/services/api/client.ts), lignes 20-26 et 45-77 : le client injecte le Bearer pour les appels ordinaires ; apres 401, `axios.post` hors intercepteur envoie `{refreshToken}` sans Bearer ajoute par cet intercepteur, puis lit `response.data.token` et `response.data.refreshToken`.
- [authService.ts](../../Ndolo-Mobile/services/auth/authService.ts), lignes 13-34 : login utilise exactement `response.data.data || response.data`, puis stocke `authData.token` et `authData.refreshToken`.
- Le meme service, lignes 94-108 : le refresh explicite envoie `{refreshToken}` via `apiClient`, peut donc joindre un ancien Bearer et attend aussi les credentials a la racine.

## Formats HTTP

`POST /api/v1/auth/login` garde son 200 ferme `success`, `message`, `data`.
`data` conserve tous les champs existants : `user`, `profile`,
`subscription_enabled`, `subscription_alternative_message`,
`available_payment_methods`, `token`, `token_type: "Bearer"`, et ajoute
obligatoirement `refreshToken`. Aucun champ de la projection me n'est retire.
Validation, parsing, quotas login et budgets KDF restent ceux de
[auth-sessions.md](auth-sessions.md), sans assouplissement.

`POST /api/v1/auth/refresh` a deux branches exclusives :

| Selection | Preuve exigee | 200 ferme |
| --- | --- | --- |
| Champ JSON `refreshToken` present | Credential de refresh emis par le serveur | Racine `{"token":"123|opaque-secret","refreshToken":"r1.<UUIDv4>.<hex64>","token_type":"Bearer"}` |
| Aucun champ `refreshToken` | Bearer encore valide | `{"success":true,"message":"Token rafra\u00eechi avec succ\u00e8s","data":{"token":"123|opaque-secret","token_type":"Bearer"}}` |

Les exemples sont des gabarits synthetiques, pas des secrets utilisables ;
`<UUIDv4>` et `<hex64>` ne sont pas des valeurs valides. La branche corps n'a
ni `data`, ni `success`, ni `message`. La branche Bearer ne renvoie aucun
`refreshToken` dont le serveur ne connait plus le clair. Les schemas des deux
succes sont fermes et disjoints (`oneOf`).

Un corps non vide doit etre application/json (415 sinon) et borne a 4096 octets
(413 sinon). Le JSON malforme donne 400, pas un fallback Bearer. La presence du
champ, pas sa valeur vraie/fausse, selectionne la branche corps.
Cette preuve fait autorite meme si un Bearer valide, invalide ou expire est
joint par le refresh explicite. Valeur vide, mauvais type, forme malformee,
secret faux, famille inconnue, revoquee ou expiree : 401, jamais de fallback
vers un Bearer valide. Sans champ et sans Bearer valide : 401. Un `accessToken`
n'est pas un alias de preuve ; aucun token d'acces ou credential invente par le
client n'est accepte comme refresh. Aucun corps n'est necessaire au legacy.
Le contrat JSON du corps est ferme et ne declare que `refreshToken` optionnel.

OpenAPI 3.1 ne sait pas declarer un schema de securite standard situe dans le
corps : `security: [{sanctumBearer: []}, {}]` encode les alternatives, avec
description et `x-body-proof` imposant la preuve corps pour la seconde.
`{}` ne signifie jamais un refresh anonyme ; ne pas inventer un faux apiKey
de query/header qui ne correspondrait pas au client.

Tous les statuts utilisent `Cache-Control: private, no-store`. Le 401 reste
`{"message":"Unauthenticated."}` avec `WWW-Authenticate: Bearer`.
Le 503 reste `{"success":false,"message":"Service temporarily unavailable"}`,
sans details ni logs sensibles. Le quota donne 429,
`{"success":false,"message":"Trop de tentatives. Reessayez plus tard."}`,
et `Retry-After` en secondes entieres positives.

## Famille et durees

Une session geree est une famille liee a un owner ID ET au namespace exact
`Modules\Core\Models\User`, avec etat de revocation, echeance absolue, preuve
hashee, empreinte de mot de passe et liens vers ses PATs Sanctum.
Le PAT gere porte le nom `mobile_session`. Un PAT de ce nom sans son lien
(bridge) est refuse : ne jamais le degrader en legacy non gere.

La preuve est strictement de forme canonique minuscule `r1.UUIDv4.hex64` :

```text
^r1\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[0-9a-f]{64}$
```

Le secret hex64 provient de 32 octets aleatoires cryptographiques independants
du secret PAT. Seul son hash SHA-256 est conserve en DB, pas le credential brut,
ni une copie chiffrable pour recuperer le clair. L'UUIDv4 sert de selecteur,
jamais de preuve seul. Le serveur valide le secret sous verrou et ne retourne
le clair recu qu'apres validation et commit. Ne pas deduire une preuve d'un PAT.

| Configuration | Defaut | Effet |
| --- | --- | --- |
| `AUTH_REFRESH_TTL_SECONDS` | `2592000` | Famille valable 30 jours absolus depuis creation |
| `AUTH_ACCESS_TTL_SECONDS` | `900` | Nouvel acces valable au plus 15 minutes |

Les plages admises sont 60..86400 secondes pour l'acces et accessTTL..7776000
secondes pour la session. Une configuration invalide doit echouer
surement avant revocation/emission. L'echeance d'acces est
`min(emission + accessTTL, echeanceFamille)` ; les limites globales Sanctum
restent applicables, jamais contournees. A l'echeance de famille ou d'acces,
le credential concerne est expire. `remember`/`rememberMe` ne changent rien.
Un acces expire ne peut plus authentifier ; la preuve de famille encore valide
permet d'emettre un nouvel acces. Aucun succes ne prolonge la famille, ne
reactive une famille revoquee ou ne remet une expiration a NULL.

La preuve de refresh reste stable jusqu'a revocation/expiration : pas de
rotation de refresh pour masquer la concurrence du client. La branche corps
ne revoque pas les autres acces encore valides de la famille. Plusieurs 401
paralleles sans singleflight peuvent recuperer chacun un acces utilisable,
sans que le dernier retour invalide les precedents. La contrepartie est qu'une
preuve volee reste reutilisable jusqu'a revocation/echeance ; aucune detection
de replay par rotation n'est promise. Duree absolue, quota et revocation sont
des bornes, pas une suppression de ce risque.

Quota partage entre workers pour la branche corps : 30 tentatives reussies
de refresh par session et par fenetre de 60 secondes. Admission et comptage sont
atomiques sous verrou de famille ; seuls les succes commits consomment le quota.
Les echecs et rollback ne consomment pas une emission reussie. Au-dela :
429 avec `Retry-After`, sans nouveau PAT. Ce quota ne remplace pas les quotas
login ni une protection operationnelle contre les requetes invalides.

## Transactions et revocation

Ordre commun de verrouillage : owner/utilisateur d'abord, puis les lignes de
famille et PAT necessaires a l'operation. Revalider les identites owner/modele immuables,
liens, preuves, revocation, echeances et empreinte. Emission et insertion du lien
sont une seule transaction ; ne jamais exposer un PAT avant commit. Une panne
de stockage, un etat incompatible ou une erreur d'emission/lien donne 503 sur
et rollback sans activite ni credential partiel.

- Login : verifier le mot de passe avec les budgets existants, reverifier son hash sous verrou, projeter le DTO entier, revoquer toutes les anciennes familles ET tous les PATs du meme owner/modele, puis creer la nouvelle famille et son acces lie atomiquement. Ne toucher aucun autre owner ou modele.
- Refresh corps : verifier la famille sous verrou et emettre/lier un acces sans supprimer les acces freres valides. Un rollback ne doit pas detruire la preuve ni les acces existants.
- Refresh Bearer seul : exiger un acces encore valide, remplacer seulement ce PAT, conserver ses abilities et son `expires_at` absolu explicite (NULL seulement si deja NULL en legacy non gere). S'il est gere, conserver son attachement et respecter l'echeance de famille. Ne pas renvoyer de preuve de refresh inconnue en clair.
- Logout gere : fermer la famille courante et revoquer tous ses PATs lies et sa preuve. Preserver les autres sessions independantes du meme owner ainsi que les autres owners/modeles. Login reste volontairement plus large, conforme a la source.
- Logout legacy non gere : supprimer seulement le PAT courant, avec controles owner/modele sous verrou. Un `mobile_session` orphelin n'accede pas a cette branche.

Stocker dans la famille `SHA256(hashMotDePasseUtilisateurStocke)` ; ce n'est ni
le mot de passe brut ni un nouveau KDF. Toute modification de ce hash invalide
la famille et tous ses acces, y compris pour me/profil/logout/refresh Bearer.
La preuve corps ne peut pas recuperer une famille invalidee par mot de passe.
Hash de mot de passe non vide malforme, non supporte ou hors budget, donnees
incompatibles et erreurs natives restent des 503 surs, pas des 401 de mauvais
mot de passe. Aucun contournement par comparaison en clair ni log d'erreur
contenant hash, secret, SQL ou payload prive.

## Securite et preuve attendue

TLS est obligatoire en production. Un stockage client de type SecureStorage
serait une defense locale ; le backend ne peut pas convertir l'AsyncStorage
existant en stockage securise. Les logs de payloads/credentials visibles dans
la source mobile ne sont pas un comportement a reproduire cote serveur et ne
sont pas corriges par ce lot. Ne jamais journaliser de valeurs brutes de
credentials, mots de passe, hashes ou payloads prives.

La verification couvre le protocole natif exact : login et stockage
des deux credentials, expiration acces, refresh JSON sans Bearer puis avec
Bearer expire, reprise profil/me, concurrence, quota/Retry-After, isolation,
rollback, logout et changement de mot de passe. Tester aussi preuve invalide
avec Bearer valide (401), absence de bridge `mobile_session`, absence de
prolongation, schemas fermes et branche legacy imbriquee.

Un test HTTP utilisant le protocole natif ne prouve pas toute l'UI telephone.
La reconstruction d'identite profil/compte, le nettoyage des tokens lors d'une
panne reseau/503 et les parcours offline sont des limites applicatives
independantes que le transport serveur ne peut pas resoudre. Ne pas annoncer
leur correction, mais ne pas exiger une modification mobile pour le protocole
serveur desormais defini ici. Aucune compatibilite UI complete n'est promise.

## Verification locale

Les tests serveur couvrent le cycle de vie sur SQLite et MariaDB : stockage
hashe seulement, expiration absolue, revocation, changement de mot de passe,
isolation, concurrence et rollback. Le smoke HTTP utilise un vrai Next.js de
production local et une base temporaire, pas des reponses simulees.

Le test optionnel test:mobile-contract charge authService.ts et client.ts depuis
le depot mobile existant. Le login, quatre GET/profil concurrents sur acces
expire, l'intercepteur 401, le refresh explicite, le redemarrage serveur et le
logout sont executes sans modifier ces fichiers. Seul AsyncStorage est remplace
par un adaptateur memoire strict pour Node. Les logs prives du client sont
interceptes par le banc de test ; ce n'est pas une correction de ses logs natifs.
Le SDK Expo n'etant pas installe dans ce banc, les avertissements de resolution
tsconfig Expo ne valent pas une verification de compilation ou d'UI mobile.

Aucune donnee ni aucun compte historique n'est importe. Les anciens writers
Laravel/admin qui revoquent seulement des PATs doivent etre coordonnes avant
coexistence : ils ne connaissent pas automatiquement les nouvelles familles.
Logout/login et changement de mot de passe sont pris en compte par ce backend ;
les autres flux de revocation seront adaptes au fur et a mesure de leur migration.

Resultats finaux observes : 360 tests standards, 80 tests MariaDB, lint, typage
et build reussis. Le banc local des sources mobiles inchangees passe egalement,
ainsi que le smoke HTTP serveur. Ces preuves restent distinctes d'une execution
complete sur telephone ou d'un import des utilisateurs historiques.
