# Suivi d'evolution

Ce journal est mis a jour aux jalons verifies. Une implementation locale ne
signifie ni une publication Git, ni une parite prouvee avec Laravel/mobile.
Le [plan](migration-plan.md) reste la reference du perimetre global.

## Reference publiee

- Priorite de contrat corrigee : le backend Next.js doit servir les appels du
  mobile existant, sans imposer sa modification. Les decisions plus anciennes
  de refresh Bearer seul decrivent le lot historique, pas la cible courante.

- Commit 645a0b7 : login/logout publies apres 320 tests standards et 47 tests
  MariaDB ; parcours HTTP login -> me -> logout -> 401 valide sur fixtures.

- Commit 911be79 : pilotes des quatre referentiels publics sur SQLite/MySQL,
  migrations et recette dediee. 200 tests locaux et 20 tests MariaDB verifies.
- Serveur local XAMPP : MariaDB 10.11 ; PHP 8.3 disponible. Aucune base de
  production connectee. Parite Laravel en execution et mobile publie non verifiees.
- Sanctum : verificateur et repository testes, sans route protegee a ce stade.

## Lot valide : GET /api/v1/auth/me

### Jalon 1 - Contrat et decisions

- [x] Audit statique du controleur, de ProfileResource, des enums et settings.
- [x] Identification des champs conditionnels : le me actuel ne charge ni
  mainPhoto ni personalityTraits ; ne pas les ajouter silencieusement.
- [x] Collision legacy profiles.interests identifiee : lire la relation pivot
  explicitement, pas l'ancien attribut qui masque la relation Eloquent.
- [x] Migration additive 002 appliquee sur la seule base MySQL de recette ; 001 inchangee.
- [x] Projection utilisateur/profil complete implementee sans champs sensibles.
- [x] Route Bearer implementee avec refus 401 et erreurs techniques 503 generiques.
- [x] Activite token/compte transactionnelle ; rollback sur echec du second update teste en SQLite.
- [x] Tests SQLite/MySQL et controles HTTP termines.

### Jalon 2 - Premiere verification

- 27 tests d'integration auth/me passes sur de vrais fichiers SQLite temporaires.
- Corps complet, profile:null, proprietaires distincts, champs prives exclus,
  erreurs sans activite et rollback verifies. Ces preuves ne couvrent pas encore
  le serveur MySQL ni une execution de Laravel.
- Aucun compte ni token n'a ete ajoute a la recette publique par la migration.

### Jalon 3 - Verification MariaDB

- 35 tests MariaDB passes, dont 15 cas auth/me : reponse complete, comparaison
  SQLite, confidentialite, absence de profil, erreurs et activite transactionnelle.
- Repetition au meme instant validee (FOUND_ROWS), y compris sans changement
  effectif de timestamp ; le compte n'est pas deconnecte a tort.
- Echec force du second update : activite du jeton annulee aussi sur InnoDB.
- Relecture independante effectuee ; le fallback locationDisplay a ete corrige
  pour distinguer une adresse existante vide d'une relation absente.
- Controle HTTP sur serveur de production local encore a terminer.

### Jalon 4 - Resultats finaux verifies

- npm run check : lint, typage, 228 tests et build de production reussis.
- npm run test:mysql : 35 tests MariaDB reussis, dont 15 cas auth/me.
- npm run test:auth:http : serveur reel avec base temporaire ; sans jeton 401,
  jeton synthetique valide 200/schema complet, panne settings 503 sans activite,
  jeton revoque 401. Serveur et base de test nettoyes a la fin.
- Relance migrations : 001 et 002 verifiees puis ignorees. Relance seed public :
  checksum et donnees inchanges. Aucun compte/token dans la recette publique.
- Contrat OpenAPI/schema et README actualises. Le job CI execute aussi le smoke
  HTTP apres build ; son resultat distant n'est pas affirme dans ce journal.
- Publication du lot demandee apres validation ; configuration locale et bases
  de recette exclues du commit. L'identifiant est disponible dans l'historique Git.

### Limites maintenues

Parite Laravel en execution et mobile publie non verifiees. Bearer seulement,
pas de cookies ni evenement PHP TokenAuthenticated emule. Les URL media sont
projetees sans migration de fichiers. A ce jalon me, login/logout/refresh etaient
hors perimetre ; le lot sessions valide plus bas remplace cet etat intermediaire.

### Regles du lot

- Aucun token, mot de passe, OTP ou push token dans la reponse ou les logs.
- Pas de login, reset, refresh ou session cookie improvises dans ce lot.
- Pas d'utilisateur sans profil fictivement transforme en profil : profile:null
  est un cas de succes du contrat Laravel.
- Ne pas cocher la compatibilite mobile complete sur la seule reussite de me.

### Suite apres ce lot

Connexion/deconnexion avec revocation du jeton courant, puis contrat du refresh,
avant inscription/OTP et mutations de profil. Le parcours cible reste : connexion,
me, deconnexion, refus du jeton revoque.

## Lot valide localement : login et logout

### Jalon 1 - Contrats releves

- [x] Audit login/logout, LoginRequest, hashes Laravel et consommation mobile.
- [x] Login revoque tous les jetons personnels du compte ; logout seulement le courant.
- [x] Reponse login = projection me + token/token_type, sans refreshToken.
- [x] Ecarts de securite decides : aucun log de secrets, meme 401 pour compte
  inconnu/mauvais mot de passe, limitation partagee avant verification couteuse.
- [x] Compatibilite bcrypt PHP et Argon2 testee sur entrees synthetiques.
- [x] Migration additive 003 des compteurs appliquee, sans modifier 001/002.
- [x] Emission/revocation transactionnelles testees avec rollback force.
- [x] Parcours login -> me -> logout -> ancien jeton refuse valide.
- [x] Tests MySQL et HTTP, contrats et documentation finalises.

Les champs remember/rememberMe n'introduiront ni cookie ni duree differente,
comme le login manuel source. Aucun statut de compte n'est ajoute implicitement.
Refresh, inscription/OTP et logout-all restent hors de ce lot.

### Jalon 2 - Verifications locales intermediaires

- 53 tests de mots de passe, dont fixtures generees independamment par PHP.
- 320 tests standards et 47 tests MariaDB passes, lint/typage/build valides.
- Rotation simultanee et chevauchement login/me testes avec ordre de verrouillage
  compte puis jeton ; une rotation reussie ne laisse qu'un jeton courant utilisable.
- L'emission echouee ne revoque pas les sessions precedentes. Logout ne supprime
  ni les jetons d'un autre compte ni ceux d'un autre type polymorphe.
- Le budget global compte aussi les refus du budget compte. Aucun email brut
  n'est stocke dans les compteurs ; les SHA-256 restent des pseudonymes, pas une
  anonymisation. Un compte social sans mot de passe local recoit le meme 401.
- Controle HTTP de production local encore a terminer.

### Jalon 3 - Parcours HTTP et resultats finaux

- npm run check : lint, typage, 320 tests standards et build reussis.
- npm run test:mysql : 47 tests MariaDB reussis, dont 12 nouveaux cas de sessions.
- npm run test:auth:http : vraie connexion bcrypt PHP, ancien jeton refuse,
  me complet, logout, replay 401 et limite 429 avec Retry-After. Les donnees de
  test et le serveur sont nettoyes ; aucune connexion de production.
- Les 53 tests de verification de mot de passe ne changent aucun hash existant.
- Relance migrations 001/002/003 : checksums verifies, aucune instruction rejouee.
  Relance seed public : donnees inchangees, aucun utilisateur/jeton peuple.
- Publication du lot sessions demandee apres validation ; les bases et secrets
  locaux restent exclus. L'identifiant est disponible dans l'historique Git.

### Limites et suite

Pas de refresh, OTP, inscription ni logout-all dans ce lot. Aucun nouveau filtre
de role/ban n'est ajoute silencieusement ; la politique de restrictions reste a
qualifier avant production. La limitation par compte peut temporairement bloquer
un compte vise ; les seuils globaux de recette doivent etre calibres avant exposition.
Les hashes et donnees historiques, Laravel en execution et le mobile publie
restent non verifies. Les fixtures de mots de passe sont publiques et synthetiques,
pas des comptes utilisables sur la recette principale.

Prochain lot : contrat de refresh et restauration de session mobile (notamment
GET /profile), avant inscription/OTP et les mutations de profil.

## Lot valide cote backend : profil propre et rotation Bearer

### Jalon 1 - Contrats et decision de compatibilite

- [x] GET /profile releve : profil direct avec profileImage, sans settings/user,
  404 Profil non configure quand aucun profil n'existe. Pas de creation sur GET.
- [x] Refresh releve : Bearer valide obligatoire, rotation du seul jeton courant,
  reponse sous data.token/data.token_type. Aucun refreshToken emis ou accepte seul.
- [x] Incompatibilite mobile confirmee : l'intercepteur 401 envoie un refreshToken
  sans Bearer et attend une reponse racine. Ce flux n'est pas securisable par un
  simple alias serveur ; correction client distincte avant bascule complete.
- [x] Durcissement explicite : la rotation conserve les capacites et l'expiration
  absolue du jeton courant ; pas de promotion vers * ni de prolongation implicite.
- [x] Projection de profil partagee sans requetes settings inutiles.
- [x] Rotation transactionnelle et refus des jetons anciens/expires verifies.
- [x] Parcours de relance avec Bearer stocke, MySQL et HTTP valides.

La restauration actuelle du mobile efface ses credentials sur tout echec de
fetchProfile, meme reseau/503. Le serveur ne masquera pas une panne en profil
fictif ni un compte sans profil en succes ; ce correctif de resilience mobile
reste egalement a traiter avant une validation utilisateur en conditions reelles.

### Jalon 2 - Integration des deux moteurs

- 21 nouveaux tests SQLite passent : profil direct, mainPhoto, independance des
  settings, 404 sans profil, rotation du seul jeton courant, permissions et date
  limite conservees, refus du corps refreshToken seul et rollback de l'emission.
- 25 nouveaux cas MariaDB ajoutes, 72 tests de cette suite passent. Ils couvrent
  notamment la concurrence de rotation et une expiration raccourcie pendant
  l'attente du verrou : la rotation relit la politique courante, pas un vieux snapshot.
- Les anciens tests me/login passent apres extraction de la projection et de
  l'emetteur de jetons. Le schema me reste ferme et refuse profileImage ; le
  schema profile l'exige sans dupliquer tous les champs.
- Aucun schema ni nouvelle famille de credentials n'est ajoute dans ce lot.

### Jalon 3 - Verification finale

- npm run check : lint, typage, 341 tests standards et build reussis.
- npm run test:mysql : 72 tests MariaDB passes, dont les 25 nouveaux cas profil/rotation.
- npm run test:auth:http : login, profil, arret/redemarrage reel du serveur puis
  restauration avec le meme Bearer, rotation, ancien jeton 401, nouveau profil
  200, logout et replay 401. Les cas panne settings et admission 429 restent valides.
- Relecture independante sans anomalie concrete dans le perimetre examine.
- Configuration, bases et comptes historiques non modifies ; aucun fichier du
  mobile modifie. Les bases de tests temporaires sont supprimees a la fin.
- Publication du lot demandee apres validation ; configuration locale et bases
  exclues du commit. L'identifiant est disponible dans l'historique Git.

### Suite et limites

Le parcours backend est valide sur donnees synthetiques, pas sur un binaire
mobile publie. Aligner le parsing de refresh explicite sur data.token et revoir
l'intercepteur 401 sans credential de recuperation fictif ; ne pas effacer la
session sur un echec reseau/503. L'identite utilisateur doit provenir de login/me,
pas de l'ID de profil. Voir session-restoration.md pour les correctifs clients.
Register/OTP restent prevus apres cette validation de session.

## Lot valide : adaptation backend au mobile inchange

### Jalon 1 - Contrat mobile prioritaire

- [x] Login mobile lit data.token et data.refreshToken ; refresh automatique
  envoie {refreshToken} sans Bearer et lit token/refreshToken a la racine.
- [x] Decision : credential de recuperation distinct emis apres vraie connexion,
  stocke uniquement en hash, duree absolue bornee et revocation de session.
- [x] Concurrence client prise en compte sans single-flight : refreshToken stable
  pendant sa session, nouveaux acces recents valides simultanement, tous revoques
  lors de la fermeture de cette session. Aucun token d'acces n'est accepte a sa place.
- [x] Schema additif 004 des sessions et cycle de vie implementes.
- [x] Contrats et tests correspondant aux appels mobiles verifies sans edits mobile.
- [x] Validation MySQL/HTTP et suivi finalises avant publication backend.

Les permissions et l'echeance absolue de la session ne sont pas elargies par un
renouvellement. Les sessions liees au mot de passe precedent sont refusees apres
son changement. Le refresh Bearer historique peut rester disponible en branche
separee, sans servir de contournement a un refreshToken invalide.

### Jalon 2 - Preuve sur le client existant

- Login renvoie data.refreshToken. Le renouvellement JSON sans Bearer renvoie
  les deux credentials a la racine, conformement aux lectures du code mobile.
- Le test optionnel charge les fichiers mobiles existants et passe : login,
  quatre 401 concurrents recuperes, refresh explicite, stockage, redemarrage
  serveur et logout. Aucun fichier mobile n'est modifie ; stockage natif simule,
  transport HTTP et base MariaDB reels. Cela ne vaut pas execution de l'UI Expo.
- Le refreshToken reste stable pour tolerer les reponses paralleles ; les acces
  recents restent valides et le logout de session les revoque tous.
- Relecture independante : les corps non vides de mauvais type sont maintenant
  refuses (415), jamais interpretes comme un fallback Bearer implicite.

### Jalon 3 - Validation et publication du correctif

- npm run check : lint, typage, 360 tests et build reussis. Les initialisations
  SQLite ont ete regroupees en transaction pour supprimer les timeouts de fixtures,
  sans retirer d'assertions. Le passage complet est revenu a environ 16 secondes.
- npm run test:mysql : 80 tests passent sur MariaDB local.
- npm run test:auth:http : parcours HTTP complet et plusieurs renouvellements
  concurrents valides ; session fermee => acces et refresh refuses.
- npm run test:mobile-contract : le code client existant passe contre le vrai
  serveur, stockage natif seul simule. Le depot mobile est reste propre/inchange.
- npm audit apres mise a jour de la dependance Axios de test : aucune vulnerabilite
  signalee. Cette dependance reste dans le backend de test, pas dans le mobile.
- Publication demandee : secrets, bases et configuration opencode exclus ; voir
  l'historique Git pour l'identifiant du commit.

## Prochain lot ouvert : inscription au format mobile

L'audit du parcours normal montre une inscription email qui passe directement
aux questions de profil. Le payload final n'envoie ni telephone, ni OTP, ni preuve
de verification. Le backend peut donc creer un compte email/mot de passe et son
profil sans attribuer phone_verified_at ou email_verified_at. Il ne doit pas
associer le dernier telephone verifie a un compte par IP ou simple rapprochement.

Le contrat a traiter comprend photos en base64 brut, IDs de referentiels,
preferences et relationship_goals parfois absent a cause de l'ordre des mises
a jour du contexte. Les controles serveur de mot de passe/confirmation, age et
references restent obligatoires ; photos/localisation non envoyees ne doivent
pas etre fabriquees. La route register n'etait pas encore exposee a ce jalon.

## Lot valide localement : inscription et OTP

- [x] Payload mobile releve : inscription email, photos base64, champs facultatifs
  conserves, aucune preuve telephone transmise par le parcours normal.
- [x] Route register et stockage des photos implementes ; aucune verification
  email/telephone inventee. Une localisation textuelle reste un libelle, pas des coordonnees.
- [x] Challenge OTP anonyme, HMAC, limites de tentatives/envois et consommation
  a usage unique implementes sans creer ni modifier un utilisateur.
- [x] Adaptateur Twilio en echec explicite si non configure ; pas de faux succes
  ni de code OTP dans les reponses/logs. Acceptance provider != livraison telephone.
- [x] Migration 005, controles complets et parcours HTTP/mobile valides.
- [x] Tests et relecture termines ; lot pret pour la publication demandee.

Premieres preuves : tests medias reels (24), inscription SQLite/MySQL (12/8),
hashs et adaptateur SMS unitaires. Le bord d'expiration OTP a ete corrige : a
dix minutes exactes, le code n'est plus valide. Les tests OTP utilisaient un
transport simule au niveau SDK, aucun SMS reel n'a ete envoye.

L'envoi reel necessite SMS_PROVIDER=twilio, TWILIO_ACCOUNT_SID,
TWILIO_AUTH_TOKEN, TWILIO_FROM et OTP_HASH_KEY (64 chiffres hexadecimaux secrets).
Ces valeurs ne sont ni fournies par le depot ni reclamees dans le chat.

### Verification finale

- npm run check : lint, typage, 556 tests standards et build de production reussis.
- npm run test:mysql : 102 tests MariaDB passes, dont 9 inscription et 13 OTP.
- npm run test:auth:http : login, restauration apres redemarrage, refreshs
  concurrents, logout/replay et erreurs 503/429 verifies sur serveur reel local.
- npm run test:mobile-contract : 2 tests passent avec les sources mobiles
  inchangees. Inscription 201, utilisateur/profil/photos/interets/operation relus
  en SQL, persistance apres redemarrage, JPEGs/miniature/alias 200 et nouvelle
  connexion avec le mot de passe du compte cree. AsyncStorage seul est simule.
- Migrations 001 a 005 : checksums verifies, toutes ignorees a la relance.
  Seed public : checksum source et donnees destination identiques, aucun ajout.
- Relecture independante : suppression de la purge transversale des compteurs
  dans les transactions d'admission, qui pouvait creer un interblocage entre
  login/register/OTP. Regression MySQL concurrente et preservation des autres
  compteurs stale testees. La purge de retention reste a organiser hors requetes.
- npm audit --omit=dev : aucune vulnerabilite signalee. Cela ne vaut pas audit
  de securite complet. Le depot mobile est propre et n'a pas ete modifie.

### Reserves avant production et reprise

- Blocage de mise en production : pas de reconciliation durable des medias
  orphelins apres arret brutal ou commit incertain dont la relecture echoue.
  La compensation normale est testee, mais des fichiers peuvent rester sur disque.
  Ne jamais les supprimer sur une simple absence lue dans un vieux snapshot.
- Volume persistant pour var/uploads, limites/timeouts d'upload au proxy,
  politique de purge des compteurs et configuration SMS reelle restent a qualifier.
- Aucun SMS reel, email de bienvenue, UI Expo ni execution Laravel valides.
  OTP ne cree/verifie pas un compte ; le payload email omet telephone et preuve.
- Estimation indicative backend API : environ 20 %, pas un pourcentage de
  preparation production ni une mesure issue du nombre de tests. Voir reprise.md
  pour le perimetre exact et les travaux restants.
- Prochain lot de developpement : PUT /profile selon les appels mobiles,
  preferences/localisation, puis CRUD des photos. Aucun nouveau lot commence
  apres la publication de cette session.

## Lot valide localement : modification du profil propre

- [x] Appels mobiles actifs releves ; PUT partiel, alias education et localisation
  textuelle confirmes. Aucun changement mobile ; voir profile-update.md.
- [x] Validation et sauvegarde atomique des champs, preferences et relations.
- [x] Migration additive du pivot des traits et projection GET/PUT coherente.
- [x] Tests SQLite/MariaDB, concurrence, rollback et parcours mobile verifies.
- [x] Relecture et documentation finale terminees ; publication demandee par lot.

### Resultats verifies

- PUT /profile persiste les edits actifs du mobile, preferences et libelle
  localisation ; absent conserve, null efface un scalaire nullable, [] vide un pivot.
  Les interets/traits null restent inchanges, comme la semantique source.
- Retour complet du profil propre avec personalityTraits et profileImage ;
  auth/me, login et register gardent leurs contrats fermes sans ces ajouts.
- Aucun champ prive/identite/photo accepte par PUT. locationId et occupation
  libre sont refuses plutot que sauvegardes fictivement. Le mobile actif utilise
  profession_id et location_display ; aucun geocodage n'est invente.
- Migration 006 appliquee sur la recette uniquement. Relance 001-006 : checksums
  identiques, toutes ignorees ; seed public identique. 001-005 immuables.
- npm run check : lint, typage, 752 tests standards et build reussis.
- npm run test:mysql : 138 tests passes, dont 36 cas de mutation de profil.
- npm run test:auth:http : parcours de session HTTP reel toujours valide.
- npm run test:mobile-contract : 3 parcours passent avec les sources inchangees.
  Le nouveau prouve edits, preferences/localisation, refus 422, SQL, concurrence
  de champs disjoints et persistance apres redemarrage.
- Relecture independante : ancien snapshot MySQL apres attente de verrou corrige
  via READ COMMITTED pour la mutation seule. Reponses et pivots frais prouves
  avec une barriere deterministe, meme pour une mutation sans changement.
- Bases et fichiers de tests nettoyes, aucun acces production ni changement mobile.

Prochain lot : CRUD des photos (multipart, ordre/photo principale, suppression
et compensation). Les blocages de production du lot inscription/OTP restent
ouverts ; ce lot n'annonce ni livraison SMS ni recette UI Expo.

## Lot valide localement : gestion des photos

- [x] Contrat mobile/Laravel releve ; nouveaux uploads en tete de reponse,
  aliases camel/snake et mutations atomiques documentes dans profile-photos.md.
- [x] Upload multipart borne, suppression, ordre et principale implementes.
- [x] Preuve de commit et file persistante de nettoyage, reprise testee.
- [x] SQLite/MariaDB, concurrence et parcours HTTP/mobile verifies.
- [x] Relecture et documentation terminees ; lot pret a publier.

### Resultats verifies

- Quatre mutations propres : POST photos, DELETE photo, PUT reorder et set-main.
  Reponse complete camelCase avec aliases legacy ; upload nouvel ajout en tete
  uniquement dans la reponse, ordre persiste conserve.
- JPEG/PNG/WebP 400-4000 pixels et 5 MiB, corps 31 MiB borne meme en streaming,
  vraie verification des pixels, retrait des metadonnees, JPEG et miniature.
- Limite six verifiee sous verrou, principale unique, promotion apres suppression,
  ordre contigu et permutation complete ; erreurs et rollback sans succes partiel.
- Migration 007 : preuve de commit et file de nettoyage. Suppression physique
  apres commit, echecs retentes sans bloquer les jobs suivants. Protection des
  chemins references, noms generes uniquement, gardes anti-liens/jonctions.
- npm run check : lint/typage, 927 tests standards et build reussis. Le build
  final n'emet plus d'alerte de tracing de tout le workspace pour les gardes disque.
- npm run test:mysql : 167 passes, 1 ignore (privilege symlink fichier Windows).
  Concurrence de quota, principale, ordre/suppression et lecture courante verifies.
- npm run test:mobile-contract : 4 parcours passent ; nouvel upload/delete par
  sources mobiles existantes, adaptation FormData natif seulement dans le banc,
  vrai multipart/SQL/JPEGs, main/reorder, redemarrage et URL supprimees 404.
- npm run test:auth:http : parcours de sessions historique valide.
- Application 007 et relance 001-007 : checksums verifies, rien rejoue ; seed
  public identique. Migrations 001-006 et mobile non modifies.
- Reconciliation hors ligne conservatrice ajoutee/testee sur fixtures isolees,
  dry-run par defaut. Aucun --apply sur les uploads de travail reels. Le script
  n'est pas un worker production ni une preuve automatique d'arret des ecrivains.

Prochain lot : comptes, changement et recuperation du mot de passe selon les
appels mobiles. Reprises/supervision de stockage en production et cache avatar
mobile restent a qualifier ; voir profile-photos.md et reprise.md.

## Lot valide localement : changement et recuperation du mot de passe

- [x] Contrats mobiles/Laravel et limites UI releves ; voir password-recovery.md.
- [x] Changement/reset atomiques, preuves a usage unique et revocations.
- [x] File email chiffree, worker SMTP et reprise sans enumeration de compte par les reponses normales.
- [x] Validation, SQL, concurrence et helpers mobiles verifies.
- [x] Relecture et documentation terminees ; lot pret a publier.

### Resultats verifies

- Changement via /profile/change-password et alias /auth/change-password,
  normalisation des champs mobiles ; forgot/reset compatibles avec les helpers.
- Proofs pr1 hash-only, lies a password/email/user, expirees exactement a 60 min,
  usage unique. Nouvelles demandes remplacent les anciennes ; changement/reset
  revoquent sessions Next, refreshs et PAT User du seul compte atomiquement.
- Outbox chiffree, leases et retry SMTP ; API confirme la queue, pas l'envoi.
  Placeholders NULL-user pour inconnus/social afin d'exercer les memes ecritures
  et d'echouer aussi en 503 si la queue est absente ; aucun envoi pour ces lignes.
- Relecture : horloges reechantillonnees apres attente/hash ; expiration sous
  verrou testee. Lecture JSON bornee a 16 KiB et cinq secondes, capacite liberee
  apres timeout ; limites Unicode alignees au contrat.
- npm run check : lint, typage, 1144 tests standards et build passes.
- npm run test:mysql : 179 passes, 1 ignore (ancien cas symlink fichier Windows).
  Deux workers concurrents testes avec MariaDB et SMTP local reel simule.
- npm run test:mobile-contract : 5 parcours passes, dont changement/reconnexion,
  helpers forgot/reset, queue MariaDB + SMTP loopback, refus replay/access/refresh.
- npm run test:auth:http : parcours historique valide. npm audit : 0 vulnerabilite
  signalee. Migration 008 et relance 001-008/seed verifies sur la recette seulement.
- Aucun fichier mobile ni migration 001-007 modifie ; aucun email externe envoye.

### Reserves et suite

L'ecran forgot reste simule et aucun ecran reset n'existe dans le mobile audite.
Le runner email est local/loopback, pas un worker production deploye. Destination
web de confiance, SMTP reel, retention et supervision restent a qualifier. La
revocation des anciens cookies/broker Laravel n'est pas prouvee par ce lot Next.
Prochain lot propose : suppression du compte, puis connexions sociales avec
preuves fournisseurs valides ; ne jamais authentifier les stubs sans preuve.

## Complement demande hors existant

Seule la page web de reset accessible depuis l'email est ajoutee a
[reste-a-faire-hors-existant.md](reste-a-faire-hors-existant.md), pour le lot front.
Aucun inventaire des autres fonctionnalites absentes n'est ajoute a cette liste.

## Lot valide localement : suppression du compte

- [x] Contrat web historique et risques de cascades releves ; voir account-deletion.md.
- [x] Activation/garde de schema et suppression du graphe connu implementees.
- [x] Medias apres commit, revocations, rollback et concurrence verifies.
- [x] Relecture et suivi final termines ; lot pret a publier.

### Resultats verifies

- DELETE /auth/delete-account reprend {password} du web historique, Bearer propre,
  password local courant, aucun motif/confirmation invente ni cible dans le corps.
- Effacement atomique compte/profils meme soft-delete/pivots/photos/auth/proofs/jobs
  dans le graphe connu, marqueur UUID sans identifiant compte pour commit incertain,
  fichiers enfiles avant commit puis nettoyes apres. Partages/catalogues preserves.
- Default off ACCOUNT_DELETION_ENABLED ; inconnus schemas/tables/colonnes/FK/triggers
  et legacy medias refuses. FK entrantes inter-schema detectees. Visibilite des
  metadonnees + FK actives requises ; ne pas elever les privileges production.
- Compteurs par user/proof exclusifs retires, tous budgets email/globaux conserves
  car les sujets normalises peuvent etre partages ou demandes en cours.
- npm run check : lint, typage, 1377 tests standards et build reussis.
- npm run test:mysql : 191 passes, 1 ignore (ancien symlink fichier Windows).
- npm run test:mobile-contract : 6 parcours passent ; payload web puis verification
  SQL/medias/jobs, credentials mobiles refuses/effaces, restart et autre compte valide.
- npm run test:auth:http : parcours historique valide. 009 appliquee a la recette,
  relance 001-009 et seed identiques. Migrations 001-008 et mobile inchanges.
- Relecture independante et corrections sur les cascades entrantes, colonnes des
  tables preservees, visibilite et compteurs partages ; aucun compte reel efface.

La suppression reste un pilote local garde, pas un effacement production complet.
Le prochain lot reste les connexions sociales avec des justificatifs verifiables ;
aucune authentification des stubs sans preuve. La page reset seule reste dans
le reste a faire hors existant pour le front, sans autre ajout a cette liste.

## Lot valide localement : connexions sociales

- [x] Audit des stubs mobiles, contrat Laravel et discovery Google/Apple ; voir social-auth.md.
- [x] Nonces/proofs verifies, identites et liaison explicite, sessions sociales.
- [x] Onboarding authentifie explicite et garde de suppression adaptee.
- [x] Tests signatures/JWKS, SQL/concurrence et API HTTP verifies.
- [x] Relecture et documentation terminees ; lot pret a publier.

### Resultats et limites

- OIDC RS256 via jose et URLs JWKS fixes ; issuer/aud/azp/exp/iat/sub/nonce
  verifies. Nonce serveur cinq minutes, hash seul, consommation atomique.
- Pas de liaison par email : collision 409 puis liaison explicite avec Bearer,
  password local et nouvelle preuve. Identites uniques par fournisseur/subject.
- Sessions sociales liees a une identite vivante et au fingerprint du password,
  y compris sentinelle vide en mode social seulement. Refresh/logout existants
  conserves ; suppression locale et sa garde mises a jour pour 010.
- Nouveau compte sans profil fictif : profile:null et POST /profile explicite
  pour informations obligatoires, aucun profil verifie par simple social-login.
- npm run check : lint/typage, 1597 tests standards et build reussis.
- npm run test:mysql : 205 passes, 1 ignore (ancien symlink fichier Windows).
- Suite HTTP sociale complete : 21 tests passes, dont 2 simulations Postman
  reelles du verificateur pour Google/Apple, events request controles.
- npm run test:mobile-contract : 7 parcours passes ; nouveau test NEGATIF des
  helpers sans proof avec/sans Bearer. Aucun mobile modifie ni succes OAuth UI.
- npm run test:auth:http, migration 010 et relance 001-010/seed verifies. Audit
  npm sans vulnerabilite signalee. Relecture/expiration POST onboarding corrigee.
- Clients OAuth reels, SDK/consentements/nonce et UI sociale non configures ni
  valides. Reauth sociale pour lier/supprimer les comptes sans password local
  encore a qualifier avant activation. Aucun JWT de vrai utilisateur utilise.
- Garde data ajoutee contre les cascades d'identites vers des familles de pairs,
  rejet d'une identite inattendue sur un mode password ; regressions SQLite/MySQL.

Prochain lot : profils publics et confidentialite. La liste hors existant reste
strictement limitee a la page web de reset demandee, sans autres ajouts.

## Lot valide localement : consultation des profils

- [x] Audit et arbitrage utilisateur : fonctionnement/champs/visibilite existants
  conserves sans nouvelle restriction ; voir other-profile.md.
- [x] GET /profiles/{id} et projection de consultation implementes.
- [x] Contrats, SQLite/MariaDB et getProfileDetails mobile verifies.
- [x] Relecture et documentation finale terminees ; lot pret a publier.

### Resultats et arbitrage conserve

- GET /profiles/{id} cible bien le profil, pas son user. Contrat source conserve :
  noms, DOB/age, coordonnees meme precision false, religion/eglise, preferences,
  statuts/timestamps et mainPhoto. Pas de personalityTraits non charge par Laravel.
- L'utilisateur a explicitement refuse une modification des champs/regles :
  pas de filtre actif/adulte/match/blocage/viewer sans profil ajoute. Soft-delete
  et absent restent 404. Ce lot n'annonce pas un renforcement de confidentialite.
- Projection partagee sans modifier les DTO prives/auth ; pas de nouvelle
  exposition du fallback brut location_display utilise dans l'edition privee.
- npm run check : lint, typage, 1640 tests standards et build reussis.
- npm run test:mysql : 248 passes, 1 ignore (ancien cas symlink fichier Windows).
- npm run test:mobile-contract : 8 parcours passes, getProfileDetails/resolveImageUrl
  reels charges sans modification du mobile. Cas de visibilite source verifies.
- npm run test:auth:http et suite sociale/Postman (21) repasses. Aucune migration.
- Relecture : limite technique des IDs de DTO hors entier sur JS reste documentee
  et testee en refus 503 sans arrondi ; pas de support BIGINT de reponse revendique.

Prochain lot : decouverte et matching. Aucun nouvel ajout dans la liste hors
existant, toujours limitee a la page reset demandee.

## Lot valide localement : decouverte et matching

- [x] Deux algorithmes/filtres/consommateurs releves, corrections techniques
  de foi/localisation/objectifs autorisees par l'utilisateur ; voir matching.md.
- [x] Decouverte, swipes et gestion des relations implementes.
- [x] Persistance/outbox et garde de suppression adaptees.
- [x] Contrats, calculs, SQL/concurrence et services mobiles verifies.
- [x] Relecture et suivi final termines ; publication demandee apres validation.

### Preuves et limites

- npm run check : lint, typage, 2117 tests standards et build reussis.
- npm run test:mysql : 272 passes, 1 ignore sur 273 (symlink fichier Windows).
  Les 23 cas matching couvrent reciproques/repetitions concurrents, vrais verrous,
  expiration/revocation, echec outbox et suppression avec autre paire preservee.
- npm run test:mobile-contract : 11 parcours passes ; trois nouveaux chargent
  discovery, likeBack et demandes/accept/decline/recents du mobile inchange.
- npm run test:auth:http et suite sociale/Postman (21) repasses.
- 011 appliquee seulement a la recette ; 001-011 et seed relances, checksums
  identiques et rien rejoue. 001-010 restent immuables.
- Relecture : casts legacy marital/intention preserves, chargement separe des
  entrees des deux scores, zeros initiaux normalises sans perte de precision.
  Fixture Sanctum minimale isolee du graphe metier, sans desactiver les FK.
- Like garde data.status/is_match et ajoute seulement matched/matchId racine ;
  pass garde sa reponse simple, pas de projection privee inutile pour un swipe.
- Who-liked reste une liste legacy ; pas de isPremium invente. Orientation des
  profils preservee, re-like archive encore en conflit unique, aucun envoi push/mail.
- La page reset seule reste dans reste-a-faire-hors-existant.md. Ni mobile,
  donnees historiques, production ni regles metier supplementaires modifies.

## Cadrage historique : messagerie HTTP

- [x] Audit statique croise Laravel/mobile : conversations, historique, envoi,
  read/unread, droits, medias, effets durables et temps reel. Voir messaging.md.
- [ ] Confirmer droits pending/accepted et quota source consultatif avant code.
- [ ] Figer DTO mobile, badge/read, suppression inbox et retention partagee.
- [ ] Implementer le lot borne puis valider contrats, SQL et services mobiles.

Aucun endpoint ou schema messagerie ajoute. Les medias locaux ne sont pas des
uploads ; aucune diffusion temps reel ni notification declaree fonctionnelle.

## Lot valide localement : messagerie HTTP

Le cadrage precedent decrit l'etat avant implementation, pas l'etat courant.

- [x] Decision utilisateur : conserver pending/accepted, sans quota de trois
  conversations applique ni gate Premium.
- [x] POST /messages, GET /messages/conversations et
  GET /messages/conversation/{matchId} implementes ; voir messaging.md.
- [x] Texte/prayer/verse uniquement, image/audio/attachments non vides refuses 422.
- [x] DTO liste legacy + MatchResponse, orientation matching et conv.id chaine
  preserves ; historique complet, page/per_page ignores et aucun auto-read.
- [x] Migration additive 012 messages/message_events et garde de suppression stricte.

### Preuves et limites

- npm run check : 2441 tests standards passes, lint, typage et build reussis.
- Suite MySQL complete : 326 passes, 1 ignore sur 327 (symlink Windows), dont
  38 cas coeur messagerie reels : posts concurrents, expiration apres attente,
  block/unmatch, rollback outbox et suppression dans les deux ordres.
- Suppression de A sans lien pendant verrou des profils de B : SELECT de garde
  non bloquant prouve. Ancien deadlock non reproduit, pas de preuve inverse inventee.
- Suite HTTP services mobiles inchanges : 12 passes, dont messagesService reel.
  Pas d'UI Expo ; mismatch auth Redux user.id/profile.id connu et non corrige.
- Sonde PHP independante des erreurs exactes du filtre et oracle Unicode Trim
  Laravel 12.76 executes. Filtre source conserve avec bypass telephone connu et
  faux positifs larges ; aucune parite HTTP Laravel globale revendiquee.
- JSON partage extrait de profile-input, 64 KiB/cinq secondes ; quatre POST
  simultanes maximum, 429 technique sans quota metier. Fallback photo coherent,
  messages.id qualifie pour le tri et online Carbon 3 signe/dates futures preserves.
- Trois marqueurs broadcast/notification/reminder a 15 minutes atomiques avec
  le message. sent signifie queue, pas recu ; aucun worker/livraison. Texte repete
  non deduplique, aucune garantie exactly-once.
- 012 appliquee seulement a la recette ; 001-012/checksums et seed identiques a
  la relance, aucun utilisateur/message peuple. 001-011 inchanges, 012 immutable aussi.
- Suppression off par defaut/production bloquee : 503 avant effets destructifs
  si messages/events partages lies ; sans messages, parcours inchange. Metadata
  012 controlee strictement, aucune cascade ni retention partagee inventee.
- Regression sociale de ce lot repassee : 21 tests passes, dont deux cas Postman.
  Les deux membres JWKS locaux ont ete effectivement appeles, pas les fournisseurs reels.
  Resultat et reserve de la relance auth HTTP consignes une fois dans reprise.md.

Suite : contrat non-lus/read/delivered, puis typing/temps reel/broadcast auth.
DELETE inbox ambigu, instant Premium, sanctions/moderation et workers restent
hors lot ; aucune route stub de succes. Seule la page reset reste dans la liste
hors existant, sans modification de ce fichier. Publication Git apres validation,
aucun deploiement de production effectue.

## Suivi apres messagerie HTTP

- Recapitulatif central ajoute dans lots-restants.md : estimation de 11 a 15 lots
  restants, dont 7 a 10 API/backend, site et administration inclus dans le total.
  Le passage de 12-16 a 11-15 retire le lot texte HTTP termine ; ce n'est pas un
  audit exhaustif ni une garantie du decoupage final.
- Prochaine etape lecture/non-lus/delivered detaillee en checklist dans messaging.md,
  puis typing/temps reel. Aucun nouveau endpoint commence par cette mise a jour.
- reste-a-faire-hors-existant.md reste limite a la page reset, sans autres ajouts.
