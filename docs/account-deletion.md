# Suppression du compte propre

## Contrat valide localement

Source : DELETE /api/v1/auth/delete-account de RaiNdolo et la page historique
resources/js/pages/Account/RequestDeletion.tsx : uniquement {password}.
Pas d'appel suppression dans le mobile audite, aucun changement de client.
Pas de nouveau formulaire, motif ou confirmation invente dans le payload.

Bearer et mot de passe local courant requis ; cible derivee du Bearer uniquement.
JSON strict, password non vide borne a 1024 points de code, corps 16 KiB/cinq secondes.
Succes 200 {success:true,message}, sans identite ni credentials. Mauvais password
ou compte sans password local : 422. Bearer invalide/expire/revoque : 401, meme
apres attente de verrou. Transport 400/413/415, quota/capacite 429, panne sure 503.
Retry avec ancien Bearer apres suppression : 401, pas de succes anonyme fabrique.

Activation ACCOUNT_DELETION_ENABLED=true, desactivee par defaut. MySQL loopback
sur recette/bases de test uniquement ; SQLite de developpement reconnu. Garde
de tables/colonnes/FK/triggers : tout graphe non pris en charge est refuse.
Un futur domaine exige de revoir l'orchestration avant activation. Aucune politique
financiere, de moderation, de legal hold ou de messages partages n'est inventee.
Les colonnes de toutes les tables admises, catalogues/bookkeeping compris, sont
controlees. Les FK entrantes d'autres schemas sont aussi recherchees et refusees.
La session MySQL doit avoir foreign_key_checks=1. La metadata doit etre pleinement
visible : le pilote exige SELECT/TRIGGER globaux directs pour l'inspection locale.
Ne jamais accorder ces droits a un compte de production pour contourner la garde.
NODE_ENV=production est refuse, sauf serveur de test HTTP sur la base temporaire
loopback ndolo_next_http_<pid>_<hex>. Recette nominale/test/SQLite production refuses.
Les DDL doivent rester de confiance et ne pas changer jusqu'au commit ; la garde
n'est pas un verrou global de schema ni une procedure d'effacement production.

## Transaction

Verifier password avant la transaction, puis verrou compte, nouvelle verification
du Bearer avec horloge fraiche et du hash courant. READ COMMITTED MySQL ; pas de
wrapper exigeant de garder compte/jeton apres son callback.

- Capturer tous les profils propres, meme soft-delete, et originaux/miniatures.
  Refuser tout chemin legacy non gere ; seuls les UUID locaux sont pris en charge.
- Enfiler les fichiers dans profile_photo_cleanup, sans effacement disque avant commit.
- Supprimer pivots interets/traits, photos et profils par leurs vrais IDs, sans
  laisser les profils orphelins via le FK user SET NULL de la recette.
- Retirer familles refresh/liens, PAT User uniquement, preuves reset/mails lies,
  marqueurs welcome et operations photo de ce compte.
- Retirer uniquement les compteurs de sujet user/proof propres ; conserver les globaux
  et ceux d'autres comptes. Les compteurs par email sont tous conserves : leur
  normalisation peut les partager entre comptes et requetes en cours. Seuls les
  sujets user/proof exclusifs sont retires ; purge temporelle a qualifier.
  Aucune attribution d'OTP anonyme ou placeholder NULL-user.
- Supprimer user ; inserer preuve UUID/created_at sans user_id/email/hash/identite
  dans auth_account_deletions (migration additive 009).

Catalogues et localisations partagees conserves ; associations au compte retirees.
Commit incertain : lecture courante verrouillee du marqueur, pas de nettoyage si
absent ou relecture impossible. Presence => succes et nettoyage apres commit.
Une panne disque laisse un job de retry ; succes logique ne signifie pas effacement
des sauvegardes, CDN, copies appareil ou services tiers.

## Preuves et limites

Schema historique plus large, factures/abonnements/moderation/messages non migres :
refus ferme, aucune cascade destructive improvisee. Annulation d'abonnement externe
et delais de retention restent a qualifier, pas assimiles a une suppression SQL.
Cookies/broker/jobs Laravel et medias legacy hors perimetre. Un email deja en
livraison peut arriver mais sa preuve doit devenir inutilisable.

- npm run check : lint, typage, 1377 tests standards et build de production reussis.
- 68 cas input/contrats et 146 gardes de schema, dont metadata partielle, FK
  entrantes, colonnes de tables preservees, triggers, enforcement FK et production.
- 19 cas SQLite et 12 MariaDB : suppression complete du graphe pris en charge,
  profils soft-delete, proprietaires/types distincts, medias partages, email
  casse differente, rollback apres chaque etape et acquittement incertain.
- npm run test:mysql : 191 passes et 1 ignore sur 192. L'ancien test symlink
  fichier exige un privilege Windows absent ; les jonctions sont testees.
- Une base temporaire secondaire avec FK entrante ON DELETE CASCADE est creee
  par le test : refus 503 et conservation des deux graphes prouves, puis seule
  cette base possedee par le test est retiree.
- Courses login/refresh/reset/upload contre suppression, expiration pendant
  attente et email reset deja en cours de livraison couverts. La suppression
  invalide la preuve meme si le message finit par arriver.
- npm run test:mobile-contract : 6 parcours passes. Le dernier reproduit le
  payload web avec Bearer, relit SQL, verifie mails en attente retires et URLs
  photos/miniatures 404, puis le client mobile existant refuse acces/refresh,
  vide ses credentials et reste refuse apres redemarrage. Un autre compte reste
  utilisable. Il n'y a pas d'ecran suppression mobile execute ou ajoute.
- npm run test:auth:http : parcours historique valide. Migration 009 appliquee
  seulement a la recette ; relance 001-009 et seed identiques, rien rejoue.
- Relecture independante : FK entrantes/visibilite, colonnes des tables preservees
  et conservation des compteurs email corrigees. Driver accepte exactement 1
  numerique ou "1" pour foreign_key_checks, pas une coercition permissive.

Aucun compte ni fichier de production efface. Les suppressions de tests ciblent
des bases/fichiers synthetiques possedes par les fixtures. Localisations et
catalogues partages, budgets email restent presents selon le perimetre explicite.
Les politiques financieres/moderation, l'annulation externe, la retention et
les vieux cookies/broker/jobs Laravel restent des gates avant une activation reelle.

Depuis le lot social, la garde connait aussi 010 et retire les identites liees
au compte, familles sociales et compteur social-link par user. Les challenges
sociaux anonymes restent hors attribution implicite. Un compte sans password
local exige toujours une future reauth fournisseur pour se supprimer : aucun
contournement de la verification password n'est introduit.

Depuis le lot matching, la garde connait aussi 011 : events et relations dans
les deux directions (archives incluses) sont retires avant les profils. Les
paires et events sans lien avec le compte restent presents. Rollback, FK et course
reelle matching/suppression sont verifies sur SQLite/MariaDB ; cela n'active ni
la suppression en production ni une politique de retention des futurs messages.

## Extension messagerie 012

La garde connait maintenant strictement la metadata de messages/message_events
de 012, sans autoriser une nouvelle cascade du contenu partage. Si des messages
ou events lies au compte/profils/matchs propres seraient affectes, elle refuse
503 avant tout effet destructif. Le parcours sans messages reste inchange.
ACCOUNT_DELETION_ENABLED reste off par defaut et la production bloquee ; aucun
algorithme de retention/effacement du contenu partage n'est decide dans ce lot.

Les regressions SQLite/MariaDB couvrent les deux ordres envoi/suppression et le
rollback outbox. Sur MariaDB reel, supprimer A sans lien pendant que B tient ses
profils prouve le SELECT simple de garde non bloquant. L'ancien deadlock n'a pas
ete reproduit : ne pas annoncer sa reproduction ni une correction ainsi demontree.
Suite MySQL complete du lot : 326 passes, 1 ignore sur 327, dont 38 cas coeur
messagerie. Les chiffres precedents restent ceux des jalons historiques.
