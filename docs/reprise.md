# Point de reprise - modification du profil

## Etat verifie

Backend Next.js dans ce depot, mobile et Laravel freres inchanges. Contrat cible :
adapter le backend au mobile existant. Dernier lot : PUT /profile partiel,
preferences, localisation textuelle et pivots interets/traits. L'inscription
email, les JPEG/miniatures et les challenges OTP du lot precedent sont conserves.

- npm run check : 752 tests standards, lint, typage et build reussis.
- npm run test:mysql : 138 tests reussis sur MariaDB local.
- npm run test:auth:http : serveur local reel, sessions et erreurs verifies.
- npm run test:mobile-contract : 3 tests avec services mobiles existants,
  stockage natif seul simule. Inscription 201, relecture SQL, redemarrage serveur,
  medias 200 et reconnexion avec le mot de passe du compte cree. Edits de profil,
  preferences et localisation relus en SQL et apres redemarrage du serveur.
- Migration 006 appliquee a la recette ; 001-006 et seed public relances :
  checksums identiques, rien rejoue. 001-005 non modifiees.
- Relecture : READ COMMITTED pour PUT seul evite l'ancien snapshot apres attente
  d'authentification ; tests avec barriere sur reponses/pivots, meme pour {}.

Les bases temporaires et leurs fichiers sont nettoyes par les tests. Aucune
base de production ou donnee historique utilisee ; aucune execution UI Expo.

## Estimation backend

**Environ 20 % du backend API**, ordre de grandeur fonctionnel, pas un jalon
de preparation production. Le plan initial compte environ 66 appels mobiles et
111 routes historiques, avec stubs et doublons : ce ne sont pas des denominateurs
certifies. Les 14 operations ci-dessous representent approximativement un
cinquieme de la surface mobile recensee, sans prouver une equivalence route a
route ni une ponderation par complexite. Les tests ne sont pas le pourcentage.

- Quatre referentiels : professions, interets, traits de personnalite, denominations.
- Cinq operations d'identite/session : login, logout, me, refresh, register.
- Trois operations de challenge : send, resend et verify-phone.
- Lecture et modification du profil propre : GET et PUT /profile.

Sante et deux chemins medias exclus de ce comptage. Restent notamment CRUD photos,
profil public/confidentialite, recuperation et changement de mot de passe, comptes sociaux,
matching/moderation, messagerie/temps reel, notifications, paiements/abonnements,
communautes/CMS, workers et administration. Les vues web ne sont pas migrees.

## Reserves de mise en production

- Reconciliation durable des medias apres crash ou commit incertain non resolu :
  des fichiers peuvent rester orphelins. Compensation normale testee uniquement.
  Bloquant avant production ; ne jamais supprimer sur un vieux snapshot SQL ou
  alors qu'une operation peut encore committer.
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

## Prochain lot

Reprendre le CRUD des photos : upload multipart du mobile existant, ordre/photo
principale, suppression et compensation. Caracteriser les reponses avant code,
notamment le mobile qui prend photos[0] pour l'image nouvellement ajoutee.
Resoudre aussi la reconciliation durable apres crash avant toute exposition publique.

Garder user.id et profile.id distincts ; tester acces croises et transactions
sur les deux moteurs. Ne modifier ni le mobile ni les migrations 001-006 deja
appliquees. Les travaux d'exploitation ci-dessus restent des prerequis a toute
exposition publique. Voir profile-update.md pour les regles de validation du lot termine.
