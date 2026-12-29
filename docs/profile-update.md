# Modification du profil propre

## Contrat du lot

Sources : services/profile/profileService.ts, app/(tabs)/profile.tsx et
app/location.tsx du mobile frere ; UpdateProfileRequest et ProfileController
Laravel. Aucun changement mobile. Implementation et preuves locales validees.

PUT /api/v1/profile reste une modification partielle authentifiee par Bearer.
Le profil cible provient uniquement du compte authentifie, jamais du corps.
Succes 200 : success, message et data contenant la projection complete du profil
propre, avec photos, photo principale, interets et traits de personnalite.
GET /profile doit relire les changements ; auth/me conserve son contrat existant.

Champs scalaires : first_name, last_name, gender, date_of_birth, height, bio,
favorite_bible_verse, denomination_id, profession_id, faith_level, church_name,
education_level, marital_status, marriage_intention, looking_for_gender,
min_age_preference, max_age_preference, relationship_goals, location_display.
Relations : interests et personality_traits, tableaux d'IDs distincts existants.
Aliases historiques : education, marriageIntention, favoriteBibleVerse ; alias
personalityTraits accepte pour le service mobile qui ne le traduit pas.
Aliases contradictoires refuses. Pas de conversion generique camelCase/snake_case.

- Champ absent : conserve. Nom/genre/date fournis : non nuls et valides.
- Autres scalaires nullables ; texte facultatif vide/blanc normalise a null.
- Relations absentes ou null : conserve ; [] : vide ; tableau : remplace.
- Noms non blancs : maximum 100 points de code ; bio/verset 1000, eglise 200,
  libelle localisation 500. Date reelle YYYY-MM-DD, age 18 a 100 ans inclus.
- Taille 50 a 250 cm ; ages preferes 18 a 100, ordre valide avec la valeur deja
  stockee meme quand une seule borne est envoyee.
- relationship_goals : chaine ou tableau de chaines (comme register), distinct
  de marriage_intention ; ne pas transformer automatiquement l'un dans l'autre.
- location_display fourni remplace l'affichage et detache l'ancienne localisation
  structuree du profil (sans supprimer/modifier la ligne partagee), precision false.
  Pas de geocodage ni de coordonnees inventees depuis le texte.
- locationId, occupation libre, photos, identites, roles, verification et champs
  inconnus : 422, jamais un succes silencieux. Les ecrans actifs envoient profession_id
  et location_display ; aucun catalogue locationId n'est etabli.

JSON uniquement, corps borne a 64 KiB meme sans Content-Length, avec delai absolu
de lecture de cinq secondes depuis le lot social. Erreurs 400/413/415,
validation 422 avec errors, Bearer invalide 401, profil absent/supprime 404,
indisponibilite technique 503 sans detail interne. Reponses privees non cacheables.
Scalaires, pivots, projection et activite compte/jeton sont dans une transaction.
Verrouillage compte/jeton puis profil ; rollback complet si une etape echoue.
Sur MySQL, cette mutation seule choisit READ COMMITTED : la projection ne doit
pas reutiliser le snapshot anterieur a une attente de verrou d'authentification.
Les lecteurs publics et autres transactions conservent REPEATABLE READ par defaut.

## Persistance et preuves locales

Migration additive 006 du pivot personality_trait_profile (profile_id et
personality_trait_id, cle primaire composee, FK cascade, timestamps nullables).
Les migrations 001-005 ne sont pas modifiees. Application puis relance sur la
recette locale : checksums verifies et rien rejoue ; seed public identique.

- npm run check : lint, typage, 752 tests standards et build de production passes.
- 124 tests de validation et contrats : corps borne en octets, streams, Unicode,
  aliases contradictoires, dates reelles et bornes, cles inconnues/prototype.
- 72 tests d'integration SQLite : PUT puis GET, effacement, omission/null/[],
  refus d'identites/champs prives, references et rollback avec triggers.
- npm run test:mysql : 138 tests passes, dont 36 nouveaux cas profil.
  Concurrence des champs disjoints et bornes d'age ; deux tests avec barriere
  de verrou prouvent que la reponse PUT elle-meme contient les scalaires et
  pivots recemment commis, y compris pour {} avec le meme updated_at.
- npm run test:auth:http : parcours de session historique toujours valide sur
  serveur local reel, y compris redemarrage, refresh paralleles et erreurs.
- npm run test:mobile-contract : trois tests passes. Le nouveau charge le vrai
  profileService et son mapping sans modification du mobile, effectue les edits
  des ecrans, preferences/localisation, relecture SQL, refus 422 et redemarrage.
  AsyncStorage natif est simule ; transport HTTP et MariaDB reels.
- Relecture independante : probleme de snapshot apres attente corrige et
  regression deterministe ajoutee ; aucune autre anomalie concrete relevee.

Ces preuves n'executent ni Laravel ni les ecrans Expo sur appareil. Une alerte
Vite sur expo/tsconfig.base absent peut apparaitre dans le banc de sources mobiles ;
ce banc n'est pas un build Expo. Les reserves SMS, medias orphelins et exploitation
du lot precedent restent valables. CRUD photos et profil public hors de ce lot.

Le lot social ajoute un POST /profile explicite pour le compte authentifie sans
profil : champs first_name,last_name,gender,date_of_birth obligatoires, 409 si
profil deja present meme soft-delete. Validation/persistance partagees avec PUT,
autorisation revalidee apres corps/verrou et avant commit ; voir social-auth.md.
