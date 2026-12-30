# Decouverte et matching

## Decisions du lot

Conserver les deux calculs et leurs poids/filtres, sans les fusionner. L'utilisateur
a autorise explicitement trois corrections techniques : lire correctement les
enums de foi, comparer ville/pays sans appeler les methodes absentes, et traiter
un objectif chaine comme un objectif unique. Les scores/classements peuvent
changer sur les cas touches, pas les criteres ni les poids.

Source : MatchingController/MatchingService/PotentialMatchResource pour discovery,
SwipeController/MatchScoringService et MatchController/UserMatchResource pour
relations. Aucun client modifie, aucun ajout au reste hors existant (page reset seule).

## Decouverte

GET /api/v1/matches et /matches/discover, Bearer et profil propre non soft-delete
requis, sinon 400 Profil non configure. Seul limit reconnu : defaut 20, meta.limit
conserve le type de l'entree query (chaine), count est le nombre retourne.
Support des entiers signes, 0 => [], negatif => derniers scores apres tri comme
Collection.take. Aucun plafond, pagination, filtre geographique ou verified-only
ajoute. Entree scalaire non numerique invalide : 422, pas d'erreur brute.

Exclure soi, cibles soft-delete/inactives et paires blocked dans les deux sens.
Garder pending/accepted/declined. Sexe oppose du gender propre si defini, pas de
substitution par looking_for_gender ni reciprocite. Bornes DOB exactes :
date_of_birth <= aujourd'hui moins min_age annees, >= aujourd'hui moins max_age ;
pas de bucket d'age inclusif corrige silencieusement. Pas de condition d'activite
ou d'age adulte supplementaire sur le membre demandeur.

Scores discovery : interets round(30*Jaccard), denomination egale25/absente15/
differente0, foi identique15/adjacente10/autre0, objectifs round(30*Jaccard), clamp100.
Ordre score decroissant stable sur ordre des candidats fourni par SQL, aucun
tie-break contractuel ajoute. Les interets utilisent la relation pivot comme
les autres API migrees, pas l'attribut JSON legacy qui masquait la relation.

DTO PotentialMatch conserve : id,firstName,lastName,age,bio,favoriteBibleVerse,
matchScore,isVerified,isActive,profileImage,photos[{id,url,isMain}],interests[noms],
location(city),locationFull(trim("city, state")),distance:null,occupation,
denomination,educationLevel,height. Assets APP_URL/storage, pas le disque CDN
utilise par les autres resources. Aucun DOB/coordonnees/genre/traits ajoutes.

## Relations et score persiste

POST matches/like/{profileId}, pass/{profileId}. IDs de profils, pas de users.
Like soi400. Premiere relation pending ; reciproque incoming pending => accepted,
score recalcule et matched_at ; outgoing existant ou autre statut incoming =>
statut conserve, pas de nouveau like. Pass est dirige, cree/met a jour declined
meme sur une relation accepted/blocked (source), pas de bannissement self-pass
invente. Body superLike ignore comme la source, aucun vrai super-like/unlike.

Score persiste : denomination25 si egale non vide sinon0 ; interets20*Jaccard ;
traits15*Jaccard ; foi15 identique/7.5adjacente ; education10 ; marital5 ; intention
5egale/2.5adjacente sur immediately/within-6-months/within-year/few-years/not-sure ;
localisation5 meme ville+pays exacts non vides/2.5meme pays sinon0. Somme tronquee
en entier puis clamp0..100. Aucun calcul de distance ni parsing du libelle brut.

GET matches/my-matches (alias /my-matches), requests, sent, recent, who-liked-me :
UserMatchResource, orientation profile=initiateur/matchedProfile=destinataire
conservee, profils imbriques via le contrat consultation, pas une nouvelle
perspective implicite. Recents : limit10/days7 par defaut, accepted non nul et
matched_at >= borne ; meta valeurs query brutes. Who-liked : liste legacy+meta.count,
aucun faux isPremium : adaptation de l'objet likes/count/isPremium du helper mobile
reste liee au lot abonnements/droits, pas de droit Premium invente ici.

POST matches/{matchId}/accept : destinataire seulement, pending->accepted,
accepted idempotent, autresstatuts400 ; score existant conserve (source).
Decline : destinataire seulement, statusdeclined sans nouveau gate. Block :
participant seulement, blocked ; DELETE matches/{matchId} : participant,
soft-delete (pas d'effacement de conversation historique devine). Intrus403,
absent/soft-delete404. Listes propres uniquement, jamais relations d'un tiers.
Like ajoute matched:boolean et matchId:string a la racine sans retirer data
legacy pour les deux helpers mobiles qui lisent ces aliases. Pas de changement
de l'orientation des profils des autres resources ni suppression de champs.

## Transactions et persistance

Migration additive 011 : user_matches dirige unique(profile_id,matched_profile_id),
FK profilsCASCADE, status pending/accepted/declined/blocked, match_score nullable,
message/matched_at/deleted_at nullable, timestamps et indexes ; outbox
matching_events(idUUID,event_type,match_id,sender_profile_id,recipient_user_id,
created_at,processed_at nullable), FKcascade, unique(type,match,recipient).
Marqueur de livraison future uniquement : aucun push/email envoye dans ce lot.
Like notifie le destinataire, acceptance le premier liker, pas les deux par defaut.

Les mutations verrouillent les users participants par ID croissant AVANT les
profils et relations ; revalidation du Bearer/clock apres attentes et avant commit.
Les lectures verrouillent seulement le compte acteur. Aucune action destructive
en callback de wrapper gardant un token qui aurait ete supprime. Actor activity
transactionnelle, aucun last_seen du partenaire modifie. Aucun appel reseau SQL.
La suppression locale doit retirer relations/events des deux directions, garde
connait 011, sans toucher aux autres paires. Messages/paiements futurs restent gates.

La contrainte unique historique inclut les soft-delete : re-like meme direction
apres archivage peut encore echouer. Pas de restauration/cascade de messages ou
nouvelle semantique unmatch inventee. Donnees invalides/technique =>503 generique,
jamais de faux succes, pas de details SQL ni logs de profils.

Les IDs de route avec zeros initiaux sont normalises avant la validation exacte
de plage moteur, sans conversion numerique avec perte. Les IDs internes restent
canoniques et les IDs numeriques des DTO bornes aux entiers JSON surs du socle.
Les casts marital/intention legacy (vide, espaces/casse, libelles francais) restent
compatibles. Chaque calcul ne charge/valide que ses entrees : pas de validation
marital/intention/traits/lieu pendant le classement discovery, ni d'objectifs
pendant le score persiste. Les champs du DTO choisi restent valides separement.

## Verification locale

- npm run check : 2117 tests standards, lint, typage et build reussis.
- npm run test:mysql : 272 passes, 1 ignore sur 273 (symlink fichier Windows).
  Dont 23 tests matching sur MariaDB reel, pas un adaptateur supprimant FOR UPDATE.
- npm run test:mobile-contract : 11 parcours HTTP passes, dont trois nouveaux
  avec getProfiles/likeProfile/passProfile, likeBack et les helpers de demandes.
- npm run test:auth:http : parcours sessions et erreurs repasse sur serveur reel.
- Suite sociale/Postman : 21 passes, dont les deux mocks JWKS locaux effectifs.
- Migration 011 appliquee uniquement a ndolo_next_recipe ; relance 001-011 et seed
  public verifies sans rejeu ni modification des migrations 001-010.
- Relecture independante et corrections de compatibilite legacy terminees.

Vecteurs independants des deux scores et frontieres, SQLite/MySQL, proprietaires
distincts/rolepair/score, DTO et requetes query, reciproques concurrents,
rollback/outbox, blocks/discovery, suppression et expiration/revocation acteur
apres attente reelle de verrou sont couverts.
HTTP avec getProfiles/likeProfile/likeBack mobiles existants ; orientation legacy
et cache/shuffle/reapparition client non modifies. Pas de vrais emails/push,
pas de build Expo ou parite Laravel en execution revendiques.
Le classement garde la lecture sans plafond de la source : volumetrie, charge et
quotas d'exploitation restent a qualifier avant exposition publique. Aucun droit
Premium ni worker de livraison n'est introduit ; Postman non initialise/deconnecte,
aucune publication de workspace.
