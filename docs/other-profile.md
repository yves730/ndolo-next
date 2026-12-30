# Consultation d'un profil - parite existante

## Decision utilisateur

L'utilisateur a demande explicitement de conserver le fonctionnement actuel,
sans modifier ni les champs ni les regles d'acces. Ce lot migre la consultation,
il ne constitue PAS un renforcement de confidentialite ni une nouvelle politique.
Aucun ajout dans reste-a-faire-hors-existant.md, qui reste limite a la page reset.

Sources : RaiNdolo ProfileController.getProfile, ProfileResource, Profile et
ProfileLocation ; Ndolo-Mobile discoverService.getProfileDetails et ses ecrans.

## Contrat

GET /api/v1/profiles/{id}, Bearer requis. L'id est profiles.id, jamais users.id.
Succes 200 {success:true,data:<ProfileResource>}. Champs camelCase existants
conserves, notamment lastName/fullName, dateOfBirth/age, religion/eglise,
preferences d'age/objectifs, localisation avec latitude/longitude et locationPrecise,
photos/interets, statut et timestamps. Pas d'email, user_id, compte imbrique,
hash ou credentials ajoutes. profileImage suit APP_URL comme la source ; les
photos suivent le disque public. personalityTraits absent : cette relation
n'est pas chargee par le controleur Laravel de consultation.

Authentification seulement : aucun profil actif/majeur requis pour le membre qui
consulte. Pas de filtre actif/adulte/compatibilite/blocage ajoute a la cible :
les profils inactifs et les ages valides legacy restent consultables par ID.
Le profil soft-delete ou absent reste 404 generique {success:false,message:
"Profil introuvable"}. Self via cette URL garde la forme de consultation, pas
les enrichissements particuliers de GET /profile. Aucune nouvelle regle de match.

Le locationDisplay de consultation reste l'accesseur Laravel : adresse du
catalogue structure si relation presente, sinon "Non specifiee". Le fallback
location_display brut ajoute pour l'edition privee ne doit pas devenir une
nouvelle exposition dans cette route. Les vues privees/auth restent inchangees.

ID decimal positif, normalisation des zeros initiaux, precision conservee jusqu'au
driver ; hors plage du moteur/format invalide => 404, pas de confusion avec user.
Limite technique du socle Next conservee : les IDs du DTO sont des nombres JSON
entiers surs JS. Un profil stocke au-dela de 9007199254740991 est bien selectionne
sans arrondi mais sa serialisation est refusee avec 503. Ce n'est PAS un support
BIGINT complet de bout en bout, contrairement au nombre entier PHP sur le fil.
Aucun nouveau type string ni arrondi silencieux n'est introduit. Le cas positif
d'une telle ligne et de sa voisine arrondie est teste comme refus technique.
401 sans credential valide, 503 technique generique sans details SQL/disque.
Reponses privees non cacheables. Aucune ecriture du profil/cible, uniquement
suivi d'activite du compte/jeton qui consulte, transactionnel et rollback si refus.

## Portee et preuves locales

Projection commune sans duplication globale de ProfileResource, deux selections
explicites par owner et par profil. GET /profile et auth/me conservent leur DTO.
Aucune migration ni nouveau champ de confidentialite, aucun ecran mobile modifie.
Pas de migration du matching, stats, toggle-active ou location/privacy dans ce
lot borne a l'appel details effectivement utilise ; ils restent dans leurs lots.

- npm run check : lint, typage, 1640 tests standards et build reussis.
- npm run test:mysql : 248 passes, 1 ignore sur 249 (ancien test de symlink
  fichier Windows ; privilege absent, jonctions de repertoires testees).
- 43 tests SQLite et 43 MariaDB nouveaux : corps complet et champs conserves,
  inactif/mineur/viewer sans profil, cible orpheline complete, soft-delete/absent,
  distinction profile/user, nulls/collections, id exact et cas stocke non JSON-safe,
  erreurs generiques/rollback et expiration du credential apres attente de verrou.
- GET /profile et auth/me avant/apres restent identiques, traits et fallback
  prive conserves. Aucun champ issu du compte user ou d'une relation non chargee
  n'est ajoute a la consultation. Pas de mise a jour du compte/profil cible.
- npm run test:mobile-contract : 8 parcours passes avec les sources inchangees.
  getProfileDetails et resolveImageUrl reels charges : noms, age, lieu, profession,
  education, eglise, photos/interets et ageRange fonctionnent. Inactif/mineur et
  viewer sans profil restent admis, soft-delete reste refuse, fallback historique
  du lieu garde sans exporter un nouveau libelle brut prive.
- npm run test:auth:http : parcours de session historique valide. Suite sociale
  complete avec Postman reexecutee : 21 tests passes, preuves de fixtures seulement.
- Relecture independante : pas d'autre regression concrete relevee ; limite
  connue des grands IDs JSON explicitement documentee et testee, pas masquee
  comme une parite PHP complete. Aucune comparaison Laravel en execution effectuee.
- Aucune migration, dependance ou modification mobile. Pas de nouveau filtre
  de visibilite, aucun appel production ni ecran Expo execute.

Le modal mobile peut conserver les donnees initiales si fetch echoue : le serveur
ne retire pas les donnees deja presentes sur appareil. Matching/messages/notifs
devront reutiliser les contrats approuves quand leurs lots seront traites.
