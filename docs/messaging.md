# Messagerie HTTP - lot valide localement

## Statut

Apres l'audit du lot matching publie (1ce7a35), trois routes sont implementees
et verifiees localement : POST /api/v1/messages, GET /api/v1/messages/conversations
et GET /api/v1/messages/conversation/{matchId}. Migration 012 appliquee seulement
a la recette locale. L'utilisateur a confirme de conserver les regles source :
pending/accepted, aucun quota de trois conversations applique ni gate Premium.
Le mobile et Laravel restent inchanges. La page reset seule reste dans la liste
reste-a-faire-hors-existant.md.

## Lot implemente

Conversations et messages texte HTTP sur des matchs existants. Temps reel,
typing, push/emails/rappels, initiation instantanee Premium, uploads image/audio,
signalements et refonte des droits restent separes. L'envoi texte implique de
porter les controles de contenu existants, pas de les ignorer provisoirement.

Decision recue : conserver les droits source. Contrats et persistance testes sur
SQLite/MariaDB et avec le service mobile inchange ; aucun deploiement de production.

### Perimetre fige pour ce lot

- GET /messages/conversations : conserver la selection/ordre et les champs legacy,
  ajouter les champs MatchResponse consommes par le mobile, sans modifier les routes
  matching publiees. Les pending avec message peuvent encore apparaitre aussi dans
  requests, comme source ; pas de deduplication de regle inventee.
- GET /messages/conversation/{matchId} : historique source complet chronologique,
  query page/per_page ignoree comme source, sans marquer les messages lus. Statuts
  declined/blocked consultables aux participants, match archive/absent/intrus : 403.
- POST /messages : texte, prayer et verse seulement dans ce lot ; 1..2000 caracteres,
  filtre source conserve. Medias/attachments non vides : refus explicite 422, pas de
  fausse livraison d'un fichier local. Sender issu du Bearer, destinataire exact
  et match pending/accepted revalides sous verrous. Aucun nouveau quota ou cooldown.
- Reponse 201 : message explicite en snake_case sans relations SQL/user brutes,
  et data{id,content,is_blocked,created_at} source. Outbox broadcast/notification/
  reminder a 15 min inscrits atomiquement avec le message ; sent signifie queue, jamais
  livre/recu. Aucun worker reseau active. Deux messages identiques restent deux
  envois, sans fausse deduplication par texte ou garantie exactly-once.
- Badge/read, typing/temps reel, initiation Premium et DELETE inbox ambigu sont
  reportes aux lots suivants ; aucune route manquante retourne un faux succes.
- Migration additive 012. Suppression pilote autorisee sans donnees messages liees,
  mais refuse avant toute cascade si du contenu/evenement message serait affecte.
  Pas de politique d'effacement du contenu partage decidee implicitement.

## Contrats releves

| Surface | Laravel source | Mobile consomme | Consequence |
| --- | --- | --- | --- |
| GET /messages/conversations | ConversationResource : id match, user partenaire, lastMessage, timestamp affiche | data[] MatchResponse avec profile/matchedProfile et statuts | Adapter le backend au DTO reel, pas seulement reutiliser la resource Laravel |
| GET /messages/conversation/{matchId} | success/messages[], ordre created_at croissant, pas de pagination effective | page=1/per_page=50, accepte messages racine | Ne pas tronquer silencieusement a 50 ; aucun chargement suivant actif trouve |
| POST /messages | match_id, receiver_profile_id, content, message_type ; sender derive du Bearer | Memes champs, IDs chaines ; reponse de succes ignoree | Valider le couple de participants sans faire confiance au receiver fourni |
| Read individuel | PATCH /messages/{message}/read, destinataire seulement | Wrapper POST declare mais pas d'appel actif trouve | Alias possible a cadrer ; GET historique ne marque pas lu dans la source |
| GET /messages/unread-count | Pas de route trouvee | Polling actif, data dictionnaire matchId -> nombre | Nouveau contrat necessaire, pas substituer le quota de conversations |
| Suppression dans inbox | Pas de DELETE /messages/{id} trouve ; unmatch existe | DELETE /messages/{id} avec un ID de match | Sens a decider avant implementation, pas supprimer un message par cet ID |

Recent matches et demandes sont deja servis par le lot matching. L'identifiant
de conversation actif est user_matches.id, pas users.id ni profiles.id. Les
participants sont profiles.id ; l'acteur se resout via profiles.user_id. Le mobile
compare parfois auth.user.id a un ID profil : ce mismatch login/restauration
reste un defaut connu non corrige, sans changer le namespace des IDs backend
pour masquer le probleme. La liste conserve les champs legacy et ajoute le DTO
mobile MatchResponse sans reorienter profile/matchedProfile ; conv.id racine est
une chaine. Fallback photo coherent, tri avec messages.id qualifie pour eviter
un ordre lexical accidentel. L'online source Carbon 3 signe conserve aussi le
comportement online des dates futures.

## Regles source et contradictions

- Envoi ordinaire autorise sur match pending OU accepted, pas seulement accepted.
  Declined/blocked refuses pour l'envoi ordinaire ; sender authentifie, pas de self.
- Limite gratuite de trois partenaires avec au moins un message dans chaque sens,
  sans fenetre temporelle. Le calcul existe, mais POST /messages ne l'applique pas.
  can-message est donc un avis contradictoire avec le comportement d'envoi.
- Premium depend des champs caches et/ou d'un abonnement actif. Aucun droit
  Premium fictif a introduire avant migration du domaine abonnements.
- Liste : matchs accepted, plus pending avec dernier message visible ; historique
  accessible aux participants meme sur declined/blocked. Unmatch masque le match
  et son historique par scope, mais conserve les messages. Read/delivered ne
  verifient que le destinataire du message, pas l'etat du match.
- Comptages non-lus divergents : liste peut compter des messages bloques, helper
  global les exclut. Aucune regle de nouveau badge par match approuvee ici.
- Envoi ordinaire rejette le contenu filtre ; chemin instantane peut persister un
  remplacement bloque. Sanctions enregistrees non appliquees uniformement aux
  endpoints. Ne pas supprimer le filtre ni inventer une politique unifiee.
- Reponse d'envoi brute susceptible de serialiser des relations user/profil :
  definir un DTO explicite, jamais renvoyer secrets/OTP/push ou objets SQL complets.

## Limites du mobile inchange

- Image/audio : URI locale dans content JSON, pas d'upload des octets. Des chemins
  audio fictifs existent aussi. Le serveur ne peut pas lire un fichier du telephone
  par cette URI ; aucune promesse de media fonctionnel avec une simple insertion.
- Envoi optimise avec ID Date.now, reponse serveur ignoree, retries sans cle client.
  Impossible de promettre exactement-un-envoi ou reconciliation parfaite en
  dedupliquant simplement le texte (deux messages identiques peuvent etre voulus).
- Ouverture historique ne fait pas de read HTTP actif ; clearUnreadCount est Redux
  local. Ne pas ajouter implicitement des writes de lecture dans GET historique.
- Queue locale globale et retry avec receiver de l'ecran courant : controler le
  destinataire exact du match cote serveur, meme pour une requete authentifiee.
- Echo prive chat.{matchId}, listeners message/typing/message-read ; constantes
  MessageSent/MessageRead/UserTyping differentes. Namespace/auth du client Pusher
  injecte a verifier avant de choisir les noms de diffusion. Aucun test reseau fait.

## Schema et suppression avant extension

Pas de table conversations dans les migrations source. messages reference deux
profils (CASCADE) et match_id nullable (SET NULL), avec content, message_type,
attachments JSON nullable, is_read/is_blocked, delivery_status, read_at,
delivered_at, timestamps et soft-delete. Aucun idempotency key, origine instantanee
ou identite de bloqueur existants. Source ne certifie pas le DDL deploye.

Migration additive 012 : messages et message_events, sans modifier 001-011.
012 est maintenant appliquee et immutable aussi. Trois marqueurs broadcast,
notification et reminder a 15 minutes sont atomiques avec l'envoi : aucun worker,
transport ou acquittement de reception. delivery_status=sent ne signifie pas recu.
La garde de suppression controle strictement la metadata 012 et refuse 503 avant
tout effet destructif si messages/events partages propres seraient affectes.
Le parcours sans messages reste autorise ; aucune nouvelle cascade du contenu
partage ni politique de retention decidee. Pilote off par defaut, production bloquee.

## Arbitrages ouverts

1. Decision prise : pending/accepted et quota seulement consultatif conserves.
2. DTO liste, roles/IDs et ordre adaptes dans ce lot, sans changer les DTO matching.
3. Badge/read et suppression inbox : definir le contrat manquant explicitement,
   sans effet de lecture ou suppression definitive invente.
4. Retention/suppression du contenu partage et effets de blocage/unmatch : qualifier
   avant d'etendre l'effacement pilote aux messages.

## Verification locale du lot

- npm run check : 2441 tests standards passes, lint, typage et build Next valides.
- Suite MySQL complete : 326 passes, 1 ignore sur 327 (symlink Windows), dont
  38 cas coeur messagerie MariaDB reel : posts concurrents, expiration apres
  attente de verrou, block/unmatch, rollback outbox et suppression dans les deux ordres.
- Suppression de A sans lien pendant que B verrouille ses profils : garde en
  SELECT simple non bloquante prouvee. Le test ne reproduit pas volontairement
  l'ancien cycle de verrouillage potentiel ni une erreur moteur 1213.
- Suite HTTP sources mobiles inchangees : 12 passes, dont messagesService reel.
  Aucun ecran Expo ; mismatch auth Redux user.id/profile.id toujours ouvert.
- Sonde PHP independante executee pour les erreurs exactes du filtre de contenu,
  et oracle Unicode Trim Laravel 12.76 execute. Pas de parite HTTP Laravel globale.
  Filtre source preserve, y compris bypass connu de normalisation des chiffres
  telephoniques et faux positifs larges ; aucune correction de regle implicite.
- Lecture JSON partagee extraite de profile-input : 64 KiB, cinq secondes ;
  quatre POST simultanes maximum, 429 technique, pas un quota metier.
- 012 appliquee seulement a la recette ; relance 001-012/checksums et seed
  identiques, aucun utilisateur/message peuple, migrations 001-011 inchangees.
- Regression sociale de ce lot repassee : 21 tests, dont deux cas Postman et
  requetes observees pour les deux membres JWKS locaux, pas les fournisseurs reels.

## Lots suivants

Definir GET /messages/unread-count et read/delivered, puis typing, temps reel et
broadcast auth. DELETE inbox reste ambigu ; instant Premium, sanctions et workers
de moderation/livraison restent hors lot. Aucune route stub de succes ni algorithme
de retention invente. Aucun ajout a la liste hors existant, reservee au reset web.

### Prochaine etape lecture et non-lus

Statut : a cadrer, pas commence. Le lot texte HTTP est clos ; les elements suivants
ne sont ni implementes ni couverts par ses 2441 tests comme nouvelles fonctions.

- [ ] Recouper read/delivered Laravel avec les appels et declarations mobiles ;
  figer methodes, aliases, IDs, enveloppes et erreurs avant implementation.
- [ ] Definir le compteur GET /messages/unread-count attendu en data{matchId:nombre}.
  Arbitrer explicitement les cas bloques, archives et messages sans match ; ne pas
  choisir silencieusement entre les comptages contradictoires identifies dans l'audit.
- [ ] Porter les transitions read/delivered du destinataire et leur idempotence,
  sans accuser reception au simple commit d'envoi ni ajouter un auto-read au GET.
- [ ] Verifier autorisations entre trois comptes, IDs user/profil/message distincts,
  etats de match conserves, expiration du Bearer et courses SQL.
- [ ] Tester les vrais services mobiles quand appeles ; distinguer wrapper declare,
  appel actif et UI. L'ouverture actuelle du chat n'appelle pas le read HTTP.
- [ ] Mettre a jour contrats, suppression/outbox si necessaire et documentation,
  puis publier seulement apres tests SQLite/MariaDB et HTTP.

Criteres de sortie : compteurs numeriques coherents avec le contrat decide,
transitions sans double effet et aucun write de lecture cache dans l'historique.
Pas d'activation implicite d'un worker ou d'une diffusion temps reel.

Ensuite seulement : typing, broadcast auth, canaux prives Echo/Pusher, noms et
types d'evenements, reconnexion et gestion des doublons. Le [tableau global des
lots restants](lots-restants.md) replace ces deux etapes dans la migration complete.

## Sources locales

- RaiNdolo/Modules/Profile/routes/api.php:63-81.
- RaiNdolo/Modules/Profile/app/Http/Controllers/api/MessageController.php:50-90,
  127-267,392-518 ; Http/Requests/StoreMessageRequest.php et SendInstantMessageRequest.php.
- RaiNdolo/Modules/Profile/app/Http/Resources/ConversationResource.php:21-62.
- RaiNdolo/Modules/Profile/app/Models/Message.php:57-93,209-239,296-325.
- RaiNdolo/Modules/Profile/app/Services/ConversationLimitService.php:13-139
  et InstantMessageService.php:17-125 ; Modules/Core/app/Models/User.php:209-228.
- RaiNdolo/Modules/Moderation/app/Services/ContentFilterService.php et RestrictionService.php.
- RaiNdolo/database/migrations/2024_01_01_000001_create_christian_dating_tables.php:126-143
  et 2026_01_09_131900_add_delivery_tracking_to_messages_table.php.
- Ndolo-Mobile/services/messages/messagesService.ts:82-98,148-283 ; services/api/client.ts:81-89.
- Ndolo-Mobile/app/(tabs)/matches.tsx:71-87,104-110,165-179 ; app/(tabs)/_layout.tsx:14-49.
- Ndolo-Mobile/app/chat/conversation.tsx:332-384,424-522,686-763,872-999.
- Ndolo-Mobile/services/messages/messageQueueService.ts et services/chat/instantMessageService.ts.

Ces chemins sont relatifs au workspace parent, pas des liens vers un serveur.
