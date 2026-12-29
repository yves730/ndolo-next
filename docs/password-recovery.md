# Changement et recuperation du mot de passe

## Contrat valide localement

Sources : authService.ts et profile.tsx mobiles, AuthController et validators
Laravel, config/auth.php et config/mail.php. Aucun changement du mobile.

- POST /api/v1/profile/change-password (appel actif mobile) et
  POST /api/v1/auth/change-password (alias Laravel) : Bearer, current_password,
  new_password/new_password_confirmation OU password/password_confirmation.
  Canonical interne : current_password, password, password_confirmation.
  Confirmation obligatoire, aliases contradictoires/cles inconnues refuses.
- POST /api/v1/auth/forgot-password : {email}, public. Reponse 200 identique
  pour compte local connu, inconnu ou social-only : demande prise en compte,
  PAS promesse d'email deja envoye. Aucun token ni lien dans la reponse.
- POST /api/v1/auth/reset-password : {token,password}, public, comme le helper
  mobile. email et password_confirmation facultatifs ; verifies si fournis.
  Le token serveur lie deja le compte et son email ; rien n'est deduit du client.

JSON uniquement, maximum 16 KiB en streaming et lecture totale bornee a cinq
secondes (400 Malformed JSON si expiree, stream annule et capacite liberee).
Mot de passe nouveau 8 a 1024
points de code et politique du hacheur (bcrypt creation <=72 octets). Politique
serveur 8, meme si l'ancien ecran mobile se contente de 6. Mot de passe actuel
non vide borne a 1024 points, sans transformation. Email trim valide max255.
200 {success:true,message}; aucun credential de session en reponse.
400 ancien mot de passe faux ou preuve reset invalide/expiree/deja utilisee ;
401 Bearer invalide ; 422 validation avec errors ; 400 JSON malforme ; 413/415
transport ; 429 quotas/capacite avec Retry-After ; 503 technique generique.
Reponses privees non cacheables, aucune erreur brute ni secret dans les logs.

Changement et reset revoquent TOUTES les sessions Next du compte (meme la courante),
PAT legacy du modele User uniquement et preuves reset ; remember_token efface.
Hash, revocations et consommation sont atomiques, compte verrouille en premier.
Horloge reechantillonnee apres hash et attente de verrou, pour refuser une
preuve ou une session expiree pendant cette attente. Une horloge fixe peut etre
injectee uniquement par les tests internes, jamais par le payload public.
Le mobile ne se deconnecte pas explicitement apres changement : son prochain
acces/refresh est refuse et exige une reconnexion, pas de session maintenue en secret.

## Preuve et file email

Token pr1.UUIDv4.hex64 aleatoire, seul SHA-256 dans auth_password_resets.
Lie au user_id, au hash courant du mot de passe et a l'email courant par leurs
fingerprints SHA-256. Expire apres 60 minutes, borne exacte invalide. Derniere
demande remplace l'ancienne preuve ; un seul reset par compte, usage unique.
Les comptes sans mot de passe local ne recoivent pas de preuve utilisable dans ce lot.
Pas de conversion des anciens tokens broker Laravel sans contrat de transition.

Migration additive 008 : auth_password_resets (id,user_id nullable unique,token_hash,
password_fingerprint,email_fingerprint,expires_at,created_at) et auth_password_mail
(reset_id PK/FK cascade,encrypted_token,attempts,available_at,lease_id,
lease_expires_at,sent_at,created_at). Token de livraison chiffre AES-256-GCM
avec nonce aleatoire et AAD reset_id ; aucune copie brute en base. Efface du job
apres acceptation SMTP. PASSWORD_RESET_ENCRYPTION_KEY = 64 caracteres hex secrets.

forgot valide SMTP, sender, URL et cle de chiffrement AVANT de traiter tout email ;
configuration absente => meme 503 pour tous. Ensuite preuve et job sont ecrits
dans une transaction, sans appel reseau. Les adresses inconnues/social-only
suivent les memes insertions avec user_id=NULL : ce sont des placeholders non
authentifiants, jamais des preuves associees a un compte. Le worker les ignore
sans envoi puis retire leur job et leur ligne. Une panne des tables de queue
renvoie donc 503 pour tous les types de comptes ; aucun email inconnu en clair
n'est stocke dans ces placeholders. Aucune uniformite chronometrique n'est promise.
Panne SMTP ulterieure : demande deja
mise en file, pas de fuite connu/inconnu selon le resultat de livraison.
Quotas partages separes : forgot 20 global/1 par email/minute ; reset 20 global/5
par UUID preuve/minute ; changement 20 global/5 par compte/minute.

Worker SMTP explicite, pas de livraison dans une transaction SQL. Claim du job
sous verrou avec lease UUID de 60 secondes, cinq essais max, delai exponentiel
de 60 secondes a une heure. Relecture preuve/email/password/expiration avant
envoi. ACK/retry conditionne au lease, pas de corruption d'un nouveau job.
Un timeout SMTP apres acceptation peut produire un doublon du MEME lien au retry,
pas une promesse d'exactly-once. Consommation/resend invalident les anciens liens.

Configuration : MAIL_MAILER=smtp, MAIL_HOST, MAIL_PORT, MAIL_FROM_ADDRESS,
MAIL_ENCRYPTION=tls (STARTTLS obligatoire) ou ssl (TLS direct), credentials
MAIL_USERNAME/MAIL_PASSWORD si necessaires. TLS/certificats jamais desactives.
Exception SMTP sans TLS reservee au loopback de test explicite ; pas de mode log
qui exposerait le secret. Delais connexion/greeting/socket bornes, logs SDK off.
PASSWORD_RESET_URL est une destination de confiance configuree, HTTPS hors
loopback. Token dans le fragment #token=... pour ne pas passer dans les logs GET.
Pas de destination construite depuis Host, Origin ou un champ utilisateur.
Seuls les champs SMTP ci-dessus sont pris en charge, pas les transports log,
MAIL_URL, MAIL_SCHEME ni un transport HTTP fournisseur implicite.

```powershell
npm.cmd run mail:password-resets -- --help
npm.cmd run mail:password-resets -- --limit=20
```

Runner explicite via tsx et la condition react-server pour server-only. Ce runner
est garde pour la recette locale avec SMTP loopback et refuse NODE_ENV=production.
Le service SMTP sait imposer TLS hors loopback, mais aucun cron, hebergement du
worker ni envoi externe n'est configure/valide. Ne pas considerer la queue comme
une livraison si le worker n'est pas execute. Les erreurs permanentes apres cinq
essais et la retention des preuves/jobs expires restent a superviser/qualifier.

## Preuves et limites

L'ecran forgot-password mobile simule un succes sans API et aucun ecran reset
n'existe dans les sources auditees. Les helpers seront testes tels quels ; cela
ne branche pas ces ecrans. La page cible du lien reste un prealable a la livraison
reelle, sans construire le front dans ce lot. SMTP accepte != boite destinataire.
Les anciens cookies/sessions Laravel et tokens de son broker ne sont pas migres
par ces nouvelles tables. Avant coexistence/bascule publique, qualifier leur
invalidation ou desactiver l'ancien reset PHP ; ne pas annoncer une revocation
globale des mecanismes historiques sur la seule preuve Next.

- npm run check : lint, typage, 1144 tests standards et build de production passes.
- Validation : 159 tests input/contrats et 2 tests capacite/deadline du handler.
- 18 cas SQLite et 12 MariaDB de recuperation : expiry/replay/resend, liens
  compte/password/email, confirmations optionnelles, revocations entre comptes
  et types, rollback, courses reset/change/login/refresh et expiration pendant
  hash ou attente du verrou. SMTP absent et queue indisponible : reponses identiques.
- npm run test:mysql : 179 passes, 1 ignore sur 180 (ancien cas de privilege
  symlink fichier Windows absent ; jonctions de repertoire testees).
- 38 tests mail avec Nodemailer et vrai SMTP loopback simule : format du lien,
  enveloppe authentifiee, erreurs/timeouts, leases, retry, ACK obsolete et
  placeholders jamais envoyes. Pas de faux transport JSON/log.
- Deux workers concurrents sur MariaDB + SMTP loopback prennent des jobs
  distincts ; chaque message accepte une fois dans ce scenario. Ce n'est pas
  une preuve d'exactly-once en presence de timeout/reprise.
- npm run test:mobile-contract : 5 parcours passent avec les sources inchangees.
  Le nouveau change le mot de passe avec le payload de l'ecran, prouve les 401
  access/refresh, se reconnecte, appelle les helpers forgot/reset, traite la queue
  sur MariaDB vers SMTP loopback et termine le reset sans email/confirmation
  client, puis refuse replay/anciennes sessions et se reconnecte avec le nouveau.
- npm run test:auth:http : parcours de session historique toujours valide.
- Migration 008 appliquee uniquement a la recette ; relance 001-008 sans effet,
  seed public identique, aucune migration precedente modifiee.
- npm audit : aucune vulnerabilite signalee au moment du controle, pas un audit exhaustif.
- Relecture independante et corrections des horloges, disponibilite de queue,
  deadline des streams et limites Unicode ; pas d'autre anomalie concrete relevee.

Aucun secret reel fourni ni demande dans le chat, aucun mail externe envoye,
aucune execution Laravel ou UI Expo. L'avertissement expo/tsconfig.base du banc
Node ne vaut pas un echec de build mobile : ce banc n'en execute pas.
