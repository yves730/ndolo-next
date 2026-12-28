# Suivi d'evolution

Ce journal est mis a jour aux jalons verifies. Une implementation locale ne
signifie ni une publication Git, ni une parite prouvee avec Laravel/mobile.
Le [plan](migration-plan.md) reste la reference du perimetre global.

## Reference publiee

- Commit 911be79 : pilotes des quatre referentiels publics sur SQLite/MySQL,
  migrations et recette dediee. 200 tests locaux et 20 tests MariaDB verifies.
- Serveur local XAMPP : MariaDB 10.11 ; PHP 8.3 disponible. Aucune base de
  production connectee. Parite Laravel en execution et mobile publie non verifiees.
- Sanctum : verificateur et repository testes, sans route protegee a ce stade.

## Lot en cours : GET /api/v1/auth/me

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
projetees sans migration de fichiers. Pas encore de login/logout/refresh.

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
