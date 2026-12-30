# Point de reprise - messagerie HTTP

## Etat verifie

Backend Next.js dans ce depot, mobile et Laravel freres inchanges. Contrat cible :
adapter le backend au mobile existant. Dernier lot : envoi texte/prayer/verse,
conversations et historique HTTP. Le matching conserve ses trois corrections : foi,
comparaison ville/pays et objectif chaine. Poids et filtres restent ceux audites.
La consultation conserve ses champs/regles Laravel sans nouveau filtre. Les lots precedents restent valides,
social non branche en UI et suppression locale/off par defaut.

- npm run check : 2441 tests standards, lint, typage et build reussis.
- npm run test:mysql : 326 passes, 1 ignore sur 327 (privilege symlink fichier
  Windows absent). Les tests de jonctions de repertoire passent.
- npm run test:auth:http : passe en relance isolee apres un premier echec technique
  lors d'une invocation concurrente ; cause inconnue, aucun detail brut publie.
- npm run test:mobile-contract : 12 tests avec services mobiles existants,
  stockage natif seul simule. Inscription 201, relecture SQL, redemarrage serveur,
  medias 200 et reconnexion avec le mot de passe du compte cree. Edits de profil,
  preferences et localisation relus en SQL et apres redemarrage du serveur.
  UploadPhoto/deletePhoto sur vrai HTTP multipart, adaptateur natif
  FormData explicite dans Node, JPEG/miniatures, main/reorder, SQL et URL 404.
  Payload de changement, helpers forgot/reset, queue MariaDB/SMTP
  loopback, reconnexion et refus des anciennes preuves/sessions. L'ecran forgot
  reste simule et le reset UI absent, sans execution Expo.
  Payload web de suppression, SQL/jobs/photos verifies, anciens acces,
  refresh et preuve reset refuses, credentials mobiles effaces et autre compte
  toujours utilisable apres restart. Ce n'est pas une recette d'ecran suppression.
  Helpers Google/Apple bodyless refuses avec/sans Bearer, aucun compte
  ou credential invente. Le parcours positif est dans la suite sociale separee.
  getProfileDetails + resolveImageUrl reels, mapping noms/age/lieu/eglise/
  preferences et consultation source sans nouveau filtre. Aucun mobile modifie.
  Trois parcours matching supplementaires : getProfiles/like/pass, likeBack
  reciproque, demandes/accept/decline/recents, blocages, unmatch et restart.
  Le douzieme charge le vrai messagesService inchange en HTTP. Aucun ecran Expo ;
  mismatch auth Redux user.id/profile.id connu, non corrige.
- Regression sociale apres messagerie : 21 passes avec SOCIAL_POSTMAN_TEST=1, dont 2 cas
  Postman effectifs et events request pour les deux membres. JWKS locaux et
  preuves de test signees via jose, pas de connexion reelle Google/Apple.
- Migration 012 appliquee seulement a la recette ; 001-012 et seed public relances :
  checksums identiques, rien rejoue. 001-011 non modifiees ; 012 aussi immutable.
  Aucun utilisateur/message peuple.
- Relecture : READ COMMITTED pour PUT seul evite l'ancien snapshot apres attente
  d'authentification ; tests avec barriere sur reponses/pivots, meme pour {}.
- Relecture photos : equite des reprises apres echec, protection des repertoires
  contre liens/jonctions et enveloppes d'erreur corrigees. Build final sans alerte
  de tracing de tout le workspace. Ce lot photos n'avait pas ajoute de paquet runtime.
- Lot mots de passe : Nodemailer et tsx verrouilles. npm audit sans vulnerabilite
  signalee, pas un audit exhaustif. Horloges apres attente, queue indisponible
  pour tous comptes et lectures JSON bornees en octets/temps verifies.
- Relecture suppression : FK entrantes inter-schema et metadata visible, colonnes
  des catalogues et budgets email partages verifies. Pilote local seulement.
- Relecture sociale : horloge POST profil fraiche apres corps/verrous et avant
  commit, pas de faux profil. Link borne par user et Bearer revalide sous verrou.
  Mode password : social_identity_id doit etre NULL ; suppression refuse une reference
  de famille tierce vers l'identite du compte, avant toute cascade.
- Relecture consultation : projection partagee et DTO prives preserves. Selection
  des grands IDs exacte mais refus de serialisation non JSON-safe en 503 ; limite
  PHP connue, aucun arrondi ou changement de type silencieux.
- Relecture matching : casts marital/intention legacy conserves et entrees des
  deux calculs separees. IDs de route normalises puis lies exactement ; users
  participants verrouilles dans l'ordre numerique avant profils/relations.
  23 cas MariaDB matching, reciproques/repetitions concurrents, rollback outbox,
  expiration/revocation apres attente reelle et suppression sans toucher aux tiers.
- Messagerie : 38 cas coeur MariaDB reels, posts concurrents, expiration apres
  attente de verrou, block/unmatch, rollback outbox et suppression dans les deux ordres.
  Suppression de A sans lien alors que B tient ses profils : SELECT de garde non
  bloquant prouve ; ancien deadlock non reproduit, aucune reproduction revendiquee.
- Sonde PHP independante des erreurs exactes du filtre et oracle Unicode Trim
  Laravel 12.76 executes ; pas de parite applicative HTTP Laravel globale.

Les bases temporaires et leurs fichiers sont nettoyes par les tests. Aucune
base de production ou donnee historique utilisee ; aucune execution UI Expo.

## Estimation backend

**Couverture partielle de la surface API mobile identifiee**, pas un jalon
de preparation production. Le plan initial compte environ 66 appels mobiles et
111 routes historiques, avec stubs et doublons : ce ne sont pas des denominateurs
certifies. Les operations serveur incluent maintenant de nouveaux contrats
(challenge/link/onboarding), pas seulement des appels mobiles existants : ne pas
diviser leur nombre par 66 pour fabriquer un pourcentage de parite. L'ancien ordre
de grandeur d'environ un tiers n'est pas recalcule sans matrice ponderee actualisee.

- Quatre referentiels : professions, interets, traits de personnalite, denominations.
- Cinq operations d'identite/session : login, logout, me, refresh, register.
- Trois operations de challenge : send, resend et verify-phone.
- Lecture et modification du profil propre : GET et PUT /profile.
- Quatre mutations photos : upload, delete, reorder et set-main.
- Trois operations mots de passe : changement (deux alias, compte une fois), forgot et reset.
- Suppression du compte : pilote local au format web, pas un appel mobile actif.
- Social : challenge/login/link et creation de profil explicite (aliases non comptes).
- Consultation d'un autre profil : GET /profiles/{id}, source conservee.
- Decouverte, like/pass, listes de demandes/matchs/recents/likes, accept/decline,
  block/unmatch et outbox durable ; voir matching.md pour les limites.
- Trois routes messagerie : POST /messages, GET /messages/conversations et
  GET /messages/conversation/{matchId} ; voir messaging.md.

Sante et deux chemins medias exclus de ce comptage. Restent notamment
extension de suppression aux domaines futurs, activation sociale reelle,
moderation, read/non-lus et temps reel, livraison de notifications, paiements/abonnements,
communautes/CMS, workers et administration. Les vues web ne sont pas migrees.

## Reserves de mise en production

- Les suppressions metadata enfilent leurs fichiers avant commit ; retry apres
  commit, au plus 24 jobs/flush avec rotation des echecs. Les preuves de commit
  empechent de compenser aveuglement apres un acquittement incertain.
- Reconciliation locale hors ligne ajoutee pour anciens fichiers non references,
  default dry-run ; --apply exige --offline-confirmed APRES arret de TOUS les
  ecrivains. Ce flag atteste une action humaine, ne detecte pas l'arret. Rien
  d'applique aux fichiers de travail reels ; seuls tests isoles en suppression.
- Reprise/supervision des medias en production encore a qualifier ; pas de purge
  live automatique du staging. Ne jamais supprimer sur un vieux snapshot SQL ou
  alors qu'une operation peut encore committer. Droits des repertoires doivent
  interdire leur remplacement par un utilisateur non fiable (limite TOCTOU).
- Volume persistant var/uploads, buffering/timeouts de corps au proxy et quotas
  d'exploitation a qualifier ; deux inscriptions en cours maximum par processus.
- Purge de retention des compteurs a ajouter hors transactions d'admission ;
  pas de purge croisee au milieu d'une reservation (risque d'interblocage).
- SMS reel non configure/teste. Variables requises : SMS_PROVIDER=twilio,
  TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM, OTP_HASH_KEY.
  Fournir les secrets via configuration locale ignoree ou gestionnaire de secrets,
  jamais le chat ni Git. Le code OTP n'est jamais expose dans les reponses/logs.
- welcome_pending ne signifie pas email envoye ; worker a implementer.
- Les resets email ont un worker distinct de bienvenue. Configuration SMTP,
  cle de chiffrement et PASSWORD_RESET_URL requises ; API forgot valide la queue,
  pas un envoi. Runner local/loopback seulement, aucun worker production/cron.
- Placeholders NULL-user pour inconnus/social-only : jamais valides ni envoyes,
  supprimes par le worker. Retention des preuves/jobs expires et dead letters
  a qualifier ; aucune promesse de constant-time ni d'exactly-once SMTP.
- La destination web du lien reste a construire/valider, l'ecran mobile forgot
  est simule et aucun reset UI n'existe. Le changement revoque meme la session
  courante ; les prochains acces exigent une reconnexion, sans deconnexion UI explicite.
- Avant coexistence/bascule, qualifier invalidation des anciennes sessions/cookies
  et preuves du broker Laravel ou desactiver le reset PHP historique. Le lot
  Next ne prouve pas leur revocation. Aucun email externe envoye dans les tests.
- OTP ne cree ni ne verifie un compte. Le payload final mobile email ne contient
  ni telephone ni recu : aucune liaison implicite par IP/dernier numero.
- Parite Laravel runtime, appareil mobile, CI distante et deploiement non certifies.
- Le reducer mobile peut conserver une ancienne image avatar apres suppression
  avant le prochain GET. La collection serveur est correcte ; pas de redirection
  d'URL supprimee vers une autre photo pour masquer ce defaut client.
- Suppression compte off par defaut (ACCOUNT_DELETION_ENABLED), aucune activation
  production. Garde exacte de toutes les tables/colonnes/FK, incluant references
  entrantes d'autres schemas ; schemas inconnus et medias legacy refuses.
- Pilote MySQL requiert metadata pleinement visible et FK actives. Ne pas accorder
  de droits globaux SELECT/TRIGGER en production pour contourner cette garde.
  DDL de confiance sans modification concurrente jusqu'au commit obligatoire.
- Effacement physique des fichiers apres commit via queue, marqueur UUID/date
  sans identifiant compte en cas d'acquittement incertain. Catalogues et lieux
  partages, OTP anonymes, placeholders non attribues et compteurs email conserves.
- Retention financiere/moderation/messages partages, annulation des abonnements
  externes et ancien Laravel restent a qualifier avant extension/activation.
- Client IDs OAuth publics reels, consentements/SDK nonce/callback/PKCE et parcours
  social UI non configures/valides. Pas de substitution fournisseur en production ;
  les URLs JWKS sont fixes et seul un preload de test isole les requetes locales.
- Comptes purement sociaux sans password : second fournisseur et suppression
  exigent une reauth fournisseur future, pas un bypass password. Mobile actuel
  profile:null/onboarding incomplet : ne pas annoncer une parite UI.
- Arbitrage consultation explicite : ne pas retirer les champs DOB/nom/prefs/
  religion/coordonnees ni ajouter de regle actif/adulte/blocage/profil viewer.
  Le lot conserve le comportement source ; pas de garantie de confidentialite
  nouvelle, ni effacement de ce que le client a deja recu. Voir other-profile.md.
- Who-liked-me garde la liste legacy+meta.count ; le helper mobile attend un objet
  likes/count/isPremium. Adapter avec le lot droits/abonnements, sans inventer Premium.
- UserMatchResource garde profile=initiateur/matchedProfile=destinataire, meme si
  une lecture UI de recents choisit le mauvais cote. Pas de reorientation implicite.
- La contrainte dirigee inclut les soft-delete : re-like meme direction apres
  unmatch peut retourner 503. Aucune restauration ni retention de conversation devinee.
- matching_events marque une notification a livrer, pas un mail/push envoye.
  Livraison, retention, volume du classement sans plafond et quotas restent a qualifier.
- Messagerie : pending/accepted conserves, pas de quota trois conversations ni
  gate Premium ; texte/prayer/verse seulement, image/audio/attachments non vides 422.
  Filtre source garde avec bypass telephone connu et faux positifs larges.
- DTO legacy + MatchResponse conserve l'orientation matching, conv.id chaine ;
  historique complet, page/per_page ignores, aucun auto-read. delivery_status sent
  et trois marqueurs message_events atomiques signifient queue, pas livraison.
  Aucun worker ; repetitions de texte non dedupliquees, pas d'exactly-once.
- JSON partage : 64 KiB/cinq secondes, quatre POST simultanes maximum et 429
  technique, pas un rate limit metier. Online Carbon 3 signe/dates futures garde.
- Suppression pilote refuse 503 avant effets destructifs si messages/events lies ;
  sans messages, parcours inchange. Metadata 012 stricte, aucune cascade partagee.

## Prochain lot

Le [tableau des lots restants](lots-restants.md) centralise le decoupage courant :
environ 11 a 15 lots pour le remplacement complet, dont 7 a 10 API/backend.
Estimation previsionnelle, front et administration inclus, pas une garantie de charge.

La page web de reset seule est consignee dans reste-a-faire-hors-existant.md,
a construire avec le front ; aucun autre manque n'est ajoute a cette liste.

Matching et premier lot messagerie HTTP termines localement. Suite : definir
GET /messages/unread-count et read/delivered, puis typing, temps reel et broadcast
auth. DELETE inbox reste ambigu ; instant Premium, sanctions, moderation et
workers de livraison restent pour d'autres lots. Aucun faux succes de route
absente ni algorithme de retention decide. Voir messaging.md.
La [checklist lecture/non-lus](messaging.md#prochaine-etape-lecture-et-non-lus)
detaille le prochain travail et les criteres de sortie ; cette etape n'est pas commencee.
Toute extension de domaine devra mettre a jour la suppression et ses politiques,
pas simplement contourner la garde du graphe.

Garder user.id et profile.id distincts ; tester acces croises et transactions
sur les deux moteurs. Ne modifier ni le mobile ni les migrations 001-012 deja
appliquees. Les travaux d'exploitation ci-dessus restent des prerequis a toute
exposition publique. Voir matching.md, other-profile.md, social-auth.md et account-deletion.md.
