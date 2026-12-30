# Compatibilite API Laravel / mobile / Next.js

## Portee et niveau de preuve

Comparaison statique du code de `../RaiNdolo` et `../Ndolo-Mobile`.
Aucun appel production, aucun secret ou dump lu. Les tableaux restent l'audit
historique ; depuis, une sonde PHP independante du filtre et un oracle Unicode
Trim Laravel 12.76 ont ete executes, sans parite HTTP applicative globale.
Les comportements deployes et les versions mobiles distribuees restent inconnus.
La matrice est priorisee : ce n'est pas encore l'inventaire exhaustif de toutes
les routes administratives, generees ou internes de Laravel.

Les chemins des tableaux sont relatifs a `/api/v1`, sauf mention contraire.
"Absent" signifie absent des declarations API inspectees, pas une preuve HTTP.
"A confirmer" signifie que le contrat doit etre caracterise en recette.
Un appel present dans un service n'est pas une preuve d'usage dans un build publie.

Attention aux prefixes : les routes racine de `routes/api.php` sont chargees
avec `apiPrefix: 'api/v1'` dans `bootstrap/app.php:9-12`. Les routes des modules
utilisent `api` puis `v1`. Il ne faut ni doubler le prefixe, ni conclure que les
routes OTP racine sont sous `/api/auth` en ignorant le bootstrap.

## Legende et arbitrage

- Aligne : forme compatible dans les sources, encore non validee en HTTP.
- Divergence : methode, chemin, corps ou reponse differents.
- Inacheve : stub, comportement non persiste ou parcours mobile incomplet.
- Declaration : constante ou helper sans preuve d'appel effectif dans cet audit.

Pour chaque divergence, decider avant implementation : ancien contrat a garder,
adaptateur pour les binaires existants, correction mobile ou nouvelle version API.
Ne pas uniformiser globalement les enveloppes JSON de v1. Ne pas reproduire les
defauts de securite ; definir leur correction et leurs tests explicitement.

## Identite

| Appel mobile | Laravel | Etat et action avant migration |
| --- | --- | --- |
| POST /auth/login | Meme chemin, data.token/user/profile | Aligne pour le depliage ; aucun refreshToken emis. Caracteriser champs et revocation multi-appareils. |
| POST /auth/register | Meme chemin, data.token/user/profile | Forme generale alignee ; validation interests/interest_ids et objectifs a reconcilier. OTP a securiser avant portage. |
| POST /auth/refresh avec refreshToken | Bearer Sanctum requis, data.token | Divergence bloquante. L'intercepteur mobile n'envoie pas le Bearer et attend token a la racine. |
| POST /profile/change-password, new_password | POST /auth/change-password, password + confirmation | Chemin/champs divergents. Serveur revoque tous les tokens ; transition de session a tester. |
| POST /auth/forgot-password | Meme chemin, email | Forme alignee ; l'ecran mobile audite simule toutefois le succes. Ne pas confondre service et parcours fonctionnel. |
| POST /auth/reset-password, token/password | Meme chemin, exige aussi email et confirmation | Helper incomplet ; usage non etabli. |
| POST /auth/google ou /auth/apple sans justificatif | POST /auth/social-login, provider/token | Stubs mobiles et chemins divergents. Ne jamais accepter une identite sans preuve fournisseur. |
| POST /auth/send-verification-code, /verify-phone, /resend-verification-code | Memes chemins racine sous /api/v1/auth | Prefixe aligne apres resolution du bootstrap. Le mobile ne conserve pas toutes les metadonnees de verification. |
| POST /auth/logout | Meme chemin protege | A caracteriser avec tokens revoques et requetes en vol. |

References : backend `bootstrap/app.php:9-12`, `routes/api.php:20-43`,
`Modules/Core/routes/api.php`, `Modules/Core/app/Http/Controllers/api/AuthController.php:387-405,488-532,545-551`,
`Modules/Core/app/Http/Requests/Api/ResetPasswordRequest.php:25-29` ; mobile
`services/auth/authService.ts`, `services/api/client.ts:45-89`,
`services/verification/verificationService.ts`, `app/(tabs)/profile.tsx:1046-1068`.

## Referentiels et profils

| Appel mobile | Laravel | Etat et action avant migration |
| --- | --- | --- |
| GET /professions, attend data[] avec id/name | Collection ProfessionResource, tri SQL par name | Pilote choisi. Contrat detaille dans professions-pilot.md. IDs de secours mobiles non fiables comme donnees serveur. |
| GET /interests, /denominations, /personality-traits | Routes publiques avec success:true/data | Implementees sur SQLite de recette avec champs propres ; comparaison Laravel encore requise. Voir public-references.md. |
| GET /profile | data.ProfileResource | Forme generale alignee ; champs/relations a verifier, notamment personalityTraits. |
| GET /profiles/{id} | Meme resource que profil personnel | Corriger confidentialite/visibilite, pas seulement reproduire la resource privee. |
| PUT /profile, corps partiel | UpdateProfileRequest + endpoints specialises | Certains champs preferences/localisation ignores par cette validation. Ne pas annoncer un succes pour une modification perdue. |
| updatePreferences via PUT /profile | PUT /profile/preferences | looking_for_gender/relationship_goals hors validation generale ; tableau vs chaine a reconcilier. |
| updateLocation via PUT /profile | PUT /profile/location | locationId/location_display ne correspondent pas aux coordonnees/adresse/is_precise attendus par l'endpoint specialise. |
| POST /profile/photos, multipart photos[] | Meme entree ; reponse de toutes les photos | Mobile prend photos[0] pour la nouvelle photo. snake_case/camelCase et ordre a decider, sans supposer qu'il s'agit du dernier upload. |
| Photos d'inscription JSON base64 | Branche distincte de register | Maintenir provisoirement ce protocole, avec controles serveur reels ; pas seulement multipart. |
| DELETE /profile/photos/{id} | Meme chemin, photo rattachee au profil | Verifier fichiers/miniatures et reponse sous concurrence. |

References : backend `Modules/Profile/routes/api.php:14-42`,
`Modules/Profile/app/Http/Controllers/api/ProfileController.php`,
`Modules/Profile/app/Http/Requests/Api/UpdateProfileRequest.php`,
`Modules/Profile/app/Http/Requests/Api/UpdatePreferencesRequest.php`,
`Modules/Profile/app/Http/Requests/Api/UpdateLocationRequest.php` ; mobile
`services/profile/profileService.ts`, `services/professions/professionsService.ts`,
`contexts/RegistrationContext.tsx`.

## Matching, messages et notifications

| Appel mobile | Laravel | Etat et action avant migration |
| --- | --- | --- |
| GET /matches/discover?limit | Meme chemin, data[]/meta | Forme generale alignee. Classement et filtres a caracteriser sans changement silencieux. |
| POST /matches/like/{id}, attend matched/matchId | data.status/is_match, pas matchId | Divergence de reponse ; decider le DTO compatible. |
| Super-like via meme route, superLike:true | Pas de traitement specifique repere | Helper a qualifier, pas une fonctionnalite serveur prouvee. |
| GET /my-matches | GET /matches/my-matches | Constante declaree, chemin divergent ; ne pas compter comme appel actif prouve. |
| GET /matches/who-liked-me | data tableau et meta | Mobile attend data.likes/count/isPremium. Revoir aussi controle Premium. |
| GET /messages/conversations | Collection de ConversationResource | Mobile declare MatchResponse[] sans conversion : DTO divergents. |
| GET /messages | Pas de GET collection declare | Helper a qualifier ; ne pas inventer son comportement. |
| GET /messages/conversation/{id}?page/per_page | Meme route, messages racine, pas de pagination appliquee | Conserver le parsing ancien ou adapter explicitement ; pas de curseur impose a v1. |
| POST /messages/{id}/read | PATCH /messages/{id}/read | Verbe divergent ; helper a qualifier. |
| GET /messages/unread-count | Pas de route declaree | Appel repere dans layout mobile. Le compteur notifications n'est pas un substitut. |
| DELETE /messages/{id} | Pas de route ; DELETE /matches/{matchId} existe | Ecran transmet un ID de match. Decider suppression/unmatch sans confondre les ressources. |
| POST /messages/instant, recipientId/message | receiver_profile_id/content, retourne message/match | Payload et reponse divergents ; attentes conversationId/messageId a reconcilier. |
| POST /messages/can-message, recipientId | GET /messages/can-message/{profileId} | Methode/chemin et champs de decision divergents. |
| GET /messages/conversations/count | GET /conversations/count | Constante seulement ; chemin divergent. |
| GET /notifications, tableau direct | success/data avec pagination imbriquee | Divergence de depliage certaine dans les services. |
| POST /notifications/{id}/read et /mark-all-read | PATCH memes chemins | Helpers divergents ; usage a qualifier. |
| DELETE /notifications/{id} | Pas de route declaree | Helper non garanti. |
| POST /notifications/token, token | Meme entree | Aligne en forme ; enregistrement avant login et multi-appareils a tester. |

References : backend `Modules/Profile/routes/api.php:44-90`,
`Modules/Profile/app/Http/Controllers/api/MessageController.php`,
`Modules/Profile/app/Http/Controllers/api/SwipeController.php`,
`Modules/Profile/app/Http/Controllers/api/NotificationController.php`,
`Modules/Profile/app/Http/Resources/ConversationResource.php` ; mobile
`services/messages/messagesService.ts`, `services/matches/discoverService.ts`,
`services/matches/likesService.ts`, `services/chat/instantMessageService.ts`,
`services/notification/notificationService.ts`, `app/(tabs)/_layout.tsx`.

## Configuration, paiements et moderation

| Appel mobile | Laravel | Etat et action avant migration |
| --- | --- | --- |
| GET /app-config | success/data, indicateurs abonnement/paiements | Forme alignee ; ne jamais exposer les settings secrets. |
| GET /subscription/plans | Route presente | Deux DTO mobiles contradictoires pour features et id. Choisir une compatibilite testee, pas une interface TypeScript arbitraire. |
| GET /subscription/current | Resume has_subscription/plan_name/features/expires_at | Mobile attend objet abonnement avec plan ou null ; divergence. |
| GET /transactions | Pas de route declaree | Historique a concevoir apres caracterisation des donnees financieres. |
| Stripe config/create-payment-intent/payment-status | Memes chemins | Config: data.publishableKey vs publishable_key racine. Creation: subscription_plan_id vs plan_id. Enveloppes a reconcilier. |
| PayPal /payments/paypal/... | Routes sous /subscription/paypal/... | Chemins, plan_id/subscription_plan_id et order_id/token/subscription_id divergents. |
| Flutterwave /payments/flutterwave/... | Memes chemins principaux | Config data.publicKey ; creation subscription_plan_id ; verification exige tx_ref, pas transaction_id. |
| POST /subscription/cancel ; PUT /subscription/update | Pas de routes declarees correspondantes | Helpers non garantis ; annulation appelee dans ecran manage. |
| POST /reports/message | POST /messages/{message}/report existe | Chemin, description/details, raisons et reponse divergents ; persistance serveur inachevee. |
| POST /reports/user ; POST /users/{userId}/block | Absents ; blocage disponible par matchId | Ne pas convertir implicitement userId/profileId/matchId. |

References : backend `Modules/Subscription/routes/api.php`,
`Modules/Subscription/app/Http/Controllers/Api/SubscriptionController.php`,
`Modules/Subscription/app/Services/UserSubscriptionService.php`,
`Modules/Profile/app/Http/Controllers/api/MessageController.php:351-364`,
`Modules/Moderation/routes/api.php` ; mobile `services/payments/`,
`services/subscriptions/subscriptionService.ts`, `services/subscription/subscriptionService.ts`,
`services/messages/reportService.ts` et `services/config/configService.ts`.

## Etat courant et prochaines preuves

Les tableaux ci-dessus comparent les sources historiques Laravel/mobile ; le
contrat cible Next.js est celui du mobile inchange. Login emet maintenant
data.token et data.refreshToken. Refresh JSON sans Bearer valide une preuve
serveur distincte puis renvoie token/refreshToken/token_type a la racine.
L'ancienne branche Bearer sans ce champ conserve l'enveloppe imbriquee.

Ce n'est pas un alias non authentifie : sessions en DB, secret hashe, duree
absolue, revocation, controle du mot de passe et quota encadrent ce protocole.
Les appels paralleles du client sont supportes sans le modifier. Le test local
charge ses fichiers existants ; ce n'est pas une execution complete de l'UI.
Voir mobile-session-contract.md, auth-sessions.md et evolution.md.

1. Fait : contrat professions, handler SQLite et tests locaux de succes/pannes.
2. A faire : confirmer le schema DDL et la collation historiques sans donnees privees.
3. A faire : execution Laravel isolee pour statuts, headers, erreurs et ordre SQL.
4. A faire : comparaison HTTP Laravel/Next.js sur les memes fixtures, puis recette mobile.
5. Fait localement : referentiels, sessions, restauration et inscription au format mobile sur SQLite/MySQL. Deux parcours executent les services mobiles inchanges en HTTP, sans recette UI sur appareil.

Inscription : compte/profil/interets/photos et session reellement persistes,
reconnexion et lecture des medias apres redemarrage verifiees. OTP reste un
challenge independant, jamais une verification implicite du compte email.
SMS reel et recuperation durable des medias orphelins non valides/termines ;
voir registration-otp.md et reprise.md. Mutations PUT /profile implementees et
testees selon les appels mobiles : preferences et libelle localisation reellement
persistes, interets/traits synchronises et GET/PUT coherents. Aucun champ absent
n'est efface ; locationId non caracterise et occupation libre refusent 422.
Trois parcours executent les sources mobiles, dont les edits de profil apres
redemarrage, sans build Expo. Voir profile-update.md.

CRUD photos implemente et teste : multipart borne, nouvel ajout en tete de
reponse pour uploadPhoto(), aliases camel/snake, suppression propre, permutation
complete et principale atomique. Quatrieme parcours avec les services mobiles,
FormData natif adapte dans Node, JPEGs et SQL reels, redemarrage et refus croises.
Le reducer mobile peut garder une ancienne image avatar apres suppression avant
le prochain GET ; le serveur ne masque pas ce defaut par une redirection de l'URL
supprimee. Voir profile-photos.md.

Mots de passe : alias serveur /profile/change-password et new_password pris en
charge sans changer le mobile. Reset accepte {token,password}, compte lie par
la preuve, email/confirmation verifies seulement si fournis. Changement/reset
revoquent toutes les sessions Next du compte, sans credentials de remplacement.
Forgot confirme une queue chiffree et ne renvoie aucune preuve. Cinquieme parcours
avec helpers existants et SMTP loopback ; ecran forgot simule/reset absent restent
non branches, aucun mail externe valide. Voir password-recovery.md pour les
limites SMTP, deploiement du worker et coexistence avec le broker/cookies Laravel.

Suppression : DELETE /auth/delete-account reprend le payload web {password},
avec Bearer et reauthentification, sans cible ni confirmation inventees. Pilote
local off par defaut, graphe strict connu, medias apres commit et revocation
prouves en HTTP/SQL. Une dependance ou colonne inconnue refuse l'effacement ;
pas de politique financiere ou de legal hold improvisee. Pas d'appel suppression
dans le mobile audite ; le test emploie ses services pour verifier les refus
apres suppression, pas un ecran absent. Voir account-deletion.md.

Social : POST /auth/social-login et aliases /auth/google|apple avec challenge
serveur et ID token OIDC obligatoires. Generic data imbrique, aliases racine
pour les futurs appels compatibles aux lectures des helpers. L'ancien token
Socialite opaque n'est pas silencieusement accepte. Lookup provider/sub, collision
email refusee sans liaison explicite et password local ; aucun profil fictif.
POST /profile permet l'onboarding explicite d'un compte sans profil. Tests HTTP
positifs via JWKS de fixtures et Postman ; helpers mobiles sans arguments refuses,
boutons commentes et front non branche. Ni authentification fournisseur reelle
ni reauth sociale passwordless pour suppression/second provider validees.
Voir social-auth.md. Suite : profils publics/confidentialite.

Consultation /profiles/{id} migree avec arbitrage explicite : conserver les
champs et regles actuels. DOB, nom, preferences, religion et coordonnees restent
dans le DTO source ; pas de filtre de cible inactive/majeure ou profil du viewer
ajoute. Seuls absents/soft-delete sont 404 comme le controleur. Pas de confusion
profile.id/user.id, aucun changement des DTO own/auth. L'adapter mobile reel
getProfileDetails est teste. Ce n'est pas une correction globale de confidentialite.
Les IDs numeriques JSON restent bornes au socle Next ; grands IDs stockes sont
refuses sans arrondi, limite de parite PHP documentee dans other-profile.md.
Decouverte/matching : les deux baremes et filtres source sont conserves, avec les
trois corrections techniques explicitement autorisees. Likes/pass, demandes,
matchs/recents, accept/decline/block et unmatch sont servis ; matched/matchId
racine sont ajoutes sans supprimer data legacy. Trois parcours HTTP supplementaires
chargent les vrais services mobiles. Who-liked-me conserve sa liste legacy,
pas un faux objet Premium. Orientation des profils et unicite archivee gardees,
notifications en outbox seulement. Voir matching.md ; messagerie/temps reel ensuite.

Messagerie HTTP maintenant implementee localement : POST /messages,
GET /messages/conversations et GET /messages/conversation/{matchId}. Envoi
pending/accepted sans quota trois conversations applique ni gate Premium, sur
instruction de conserver les regles. Texte/prayer/verse seulement ; medias et
attachments non vides 422. Filtre source et erreurs exactes verifies par sonde
PHP, Unicode Trim par oracle Laravel 12.76 ; bypass telephone connu et faux
positifs larges conserves, pas de parite HTTP Laravel globale.

Liste legacy enrichie du MatchResponse mobile sans changer son orientation,
conv.id racine chaine. Historique complet, page/per_page ignores comme source,
aucun auto-read. Online Carbon 3 signe/dates futures et fallback photo preserves ;
tri messages.id qualifie. Repetitions de texte non dedupliquees, pas d'exactly-once.
messages/message_events (012) gardent trois marqueurs atomiques broadcast,
notification et reminder a 15 minutes : sent signifie queue, pas recu/livre.
Aucun worker reseau. Le douzieme test HTTP charge le vrai messagesService
inchange, sans UI Expo ni correction du mismatch auth Redux user.id/profile.id.

GET unread-count et read/delivered restent a definir, puis typing/temps reel et
broadcast auth. DELETE inbox ambigu, instant Premium, sanctions/moderation et
livraison sont hors lot, sans faux succes ni politique de retention inventee.
La suppression pilote refuse 503 avant effets destructifs en presence de messages
ou events partages lies ; aucun effacement par cascade ajoute. Voir messaging.md.

Ne pas deduire d'un test de schema que Laravel ou Next.js sert deja cet endpoint.
