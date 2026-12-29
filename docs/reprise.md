# Point de reprise - gestion des photos

## Etat verifie

Backend Next.js dans ce depot, mobile et Laravel freres inchanges. Contrat cible :
adapter le backend au mobile existant. Dernier lot : upload multipart, suppression,
ordre/principale photos, preuve de commit et file de nettoyage persistante.
PUT /profile, inscription et sessions precedentes sont conserves.

- npm run check : 927 tests standards, lint, typage et build reussis.
- npm run test:mysql : 167 passes, 1 ignore sur 168 (privilege symlink fichier
  Windows absent). Les tests de jonctions de repertoire passent.
- npm run test:auth:http : serveur local reel, sessions et erreurs verifies.
- npm run test:mobile-contract : 4 tests avec services mobiles existants,
  stockage natif seul simule. Inscription 201, relecture SQL, redemarrage serveur,
  medias 200 et reconnexion avec le mot de passe du compte cree. Edits de profil,
  preferences et localisation relus en SQL et apres redemarrage du serveur.
  Nouveau : uploadPhoto/deletePhoto sur vrai HTTP multipart, adaptateur natif
  FormData explicite dans Node, JPEG/miniatures, main/reorder, SQL et URL 404.
- Migration 007 appliquee a la recette ; 001-007 et seed public relances :
  checksums identiques, rien rejoue. 001-006 non modifiees.
- Relecture : READ COMMITTED pour PUT seul evite l'ancien snapshot apres attente
  d'authentification ; tests avec barriere sur reponses/pivots, meme pour {}.
- Relecture photos : equite des reprises apres echec, protection des repertoires
  contre liens/jonctions et enveloppes d'erreur corrigees. Build final sans alerte
  de tracing de tout le workspace. Pas de nouveaux paquets runtime installes.

Les bases temporaires et leurs fichiers sont nettoyes par les tests. Aucune
base de production ou donnee historique utilisee ; aucune execution UI Expo.

## Estimation backend

**Environ un quart du backend API**, ordre de grandeur fonctionnel, pas un jalon
de preparation production. Le plan initial compte environ 66 appels mobiles et
111 routes historiques, avec stubs et doublons : ce ne sont pas des denominateurs
certifies. Les 18 operations ci-dessous representent approximativement un
quart de la surface mobile recensee, sans prouver une equivalence route a
route ni une ponderation par complexite. Les tests ne sont pas le pourcentage.

- Quatre referentiels : professions, interets, traits de personnalite, denominations.
- Cinq operations d'identite/session : login, logout, me, refresh, register.
- Trois operations de challenge : send, resend et verify-phone.
- Lecture et modification du profil propre : GET et PUT /profile.
- Quatre mutations photos : upload, delete, reorder et set-main.

Sante et deux chemins medias exclus de ce comptage. Restent notamment
profil public/confidentialite, recuperation et changement de mot de passe, comptes sociaux,
matching/moderation, messagerie/temps reel, notifications, paiements/abonnements,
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
- OTP ne cree ni ne verifie un compte. Le payload final mobile email ne contient
  ni telephone ni recu : aucune liaison implicite par IP/dernier numero.
- Parite Laravel runtime, appareil mobile, CI distante et deploiement non certifies.
- Le reducer mobile peut conserver une ancienne image avatar apres suppression
  avant le prochain GET. La collection serveur est correcte ; pas de redirection
  d'URL supprimee vers une autre photo pour masquer ce defaut client.

## Prochain lot

Reprendre les comptes : changement et recuperation du mot de passe selon les
appels effectifs du mobile, chemin profile/change-password notamment. Caracteriser
les contrats et la transition de session avant code ; aucune identite ou preuve
de reset inventee. Comptes sociaux/suppression seront des sous-lots distincts.

Garder user.id et profile.id distincts ; tester acces croises et transactions
sur les deux moteurs. Ne modifier ni le mobile ni les migrations 001-007 deja
appliquees. Les travaux d'exploitation ci-dessus restent des prerequis a toute
exposition publique. Voir profile-photos.md et profile-update.md pour les contrats termines.
