# Connexions sociales Google et Apple

## Contrat valide localement

Sources Laravel : AuthController.socialLogin et Modules/Core/routes/api.php.
Sources mobiles : authService.ts, login/register.tsx et authSlice.ts. Boutons
commentes et helpers sans arguments/proof : aucune connexion sociale utilisable
dans ces sources. Aucun changement mobile ni ajout dans la liste hors existant,
qui reste limitee a la page reset demandee.

Protocole ID token OIDC explicite, pas d'access token opaque Socialite. Facebook
n'est pas pris en charge dans ce lot Google/Apple :
- POST /auth/social-challenge {provider:"google"|"apple"} : 200
  {success:true,data:{challenge_id,nonce,expires_in:300}}. Nonce aleatoire 32 octets
  encode hex, seul SHA-256 persiste. Expiration cinq minutes, usage unique.
- POST /auth/social-login {provider,id_token,challenge_id}. Alias token pour
  id_token accepte si identique, jamais un access token non verifie.
- POST /auth/google et /auth/apple : memes champs sans provider obligatoire,
  fournisseur fixe par route, provider contradictoire refuse. Retour auth a la
  racine pour le parsing des helpers mobiles ; route generique conserve data.
- POST /auth/social-link : Bearer + {provider,id_token,challenge_id,current_password}.
  Liaison explicite apres preuve fournisseur ET password local courant.

Succes login 201 nouveau compte / 200 existant ; authMe et paire token/refreshToken
existants, plus is_new_user. Nouveau compte : email verifie du fournisseur requis,
password="" (sentinelle non locale deja refusee par login/reset password), nom
d'affichage fournisseur ou libelle generique, username unique, profile:null.
Aucun genre, date de naissance, verification de profil ou avatar telecharge invente.
POST /profile complete explicitement l'onboarding authentifie : first_name,
last_name, gender et date_of_birth requis, validation du PUT partagee, pas de
creation implicite sur GET/PUT, photos via l'upload multipart existant apres cela.

Lookup par (provider,sub) exclusivement. Si email d'un nouveau subject correspond
a un compte existant : 409 ACCOUNT_LINK_REQUIRED, aucun ecrasement ni association
automatique meme avec un Bearer opportunement joint a la route publique. Une
identite deja liee ailleurs ou un autre subject deja lie au meme provider du
compte : 409. Liaison reussie : message seul, pas de session remplacee.
Email/name manquants acceptes seulement pour une identite deja connue. Ne pas
mettre a jour l'email local depuis les claims d'une connexion ulterieure.

## Verification et session

jose etabli, RS256 uniquement, issuer et JWKS fixes, aud dans GOOGLE_CLIENT_IDS
ou APPLE_CLIENT_IDS (listes publiques configurees), azp autorise si present et
obligatoire pour plusieurs audiences. exp/iat/sub/nonce requis ; expiry stricte,
pas d'iat futur ni preuve de plus de dix minutes. Nonce claim OIDC = valeur nonce
du challenge transmise au fournisseur, pas une valeur client substituable.
Signature et claims verifies avant transaction ; apres verrous, expiration et
challenge/provider/nonce/consommation recontroles avec horloge fraiche.

JWKS publics sans Authorization, URLs fixes, jamais jku/x5u/URL du client.
Requetes et corps bornes, timeout cinq secondes, pas de redirection ; cache et
rotation de cles via la bibliotheque. Aucune desactivation TLS. Config absente
ou fournisseur indisponible : 503 ; preuve invalide : 401 generique sans detail.
JSON 16 KiB/cinq secondes, validation 422, conflit 409, quotas/capacite 429,
reponses privees non cacheables, aucun token fournisseur/challenge en logs.
Quotas/minute partages : challenge 20 globaux/5 par provider, login 20/5 par
challenge_id, link 20/5 par user authentifie. Quatre requetes actives maximum
dans le handler social. Les budgets ne sont pas des compteurs par IP inventes.

Migration additive 010 : auth_social_identities(id,provider,subject,user_id,
created_at), uniques (provider,subject) et (user_id,provider), FK user CASCADE ;
auth_social_challenges(id,provider,nonce_hash,expires_at,consumed_at,created_at).
auth_refresh_sessions ajoute auth_method default password et social_identity_id
nullable FK identite CASCADE. Session sociale autorisee seulement si cette
identite existe et appartient au user ; fingerprint du password courant conserve,
y compris sentinelle vide seulement en mode social. Mode password inchange.

Login social revoque les anciennes sessions/PAT User comme le login normal.
Refresh/logout restent identiques au client, changement de password invalide
aussi le fingerprint social. Suppression compte doit inclure les identites et
sa garde de schema doit connaitre 010 ; aucun challenge anonyme attribue par IP.
Verrous compte puis challenge puis identite ; reseau JWKS hors transaction SQL.

## Sources fournisseurs et limites

Discovery officielle lue : https://accounts.google.com/.well-known/openid-configuration
et https://appleid.apple.com/.well-known/openid-configuration. JWKS Google
https://www.googleapis.com/oauth2/v3/certs ; Apple https://appleid.apple.com/auth/keys.
Orbit search/integrate confirme le JWKS Google, adequation partielle. Sa mention
generique de Bearer de collection ne s'applique pas aux cles publiques ; ne pas
envoyer le justificatif utilisateur a ce GET. Aucun provider mock tiers n'est
substitue en production, aucune cle de signature fournisseur n'est possedee.

Clients OAuth reels/consentements/SDK nonce/callback/PKCE et UI sociale restent
a qualifier. Les helpers sans proof doivent echouer, jamais creer une identite
depuis un email, un nom ou un token applicatif. POST /profile est un contrat
d'onboarding backend explicite, pas un parcours mobile deja branche.
Tests locaux : cles RSA ephemeres de fixtures via jose, JWKS HTTP simules,
transport isole par preload de TEST uniquement, pas d'override JWKS dans l'app.
Pas d'authentification reelle Google/Apple ou de build Expo revendiques.

Les comptes purement sociaux sans password local ne peuvent pas encore lier un
second fournisseur ni utiliser la suppression exigeant un password : un contrat
de reauthentification fournisseur est necessaire avant activation utilisateur.
Le mobile actuel ne redirige pas correctement tous les cas profile:null vers
l'onboarding. Ces limites ne sont pas masquees par un profil invente, ni ajoutees
a la liste hors existant limitee a la page reset.

## Preuves locales

- npm run check : lint, typage, 1597 tests standards et build reussis.
- npm run test:mysql : 205 passes, 1 ignore sur 206 (ancien cas symlink fichier
  Windows, privilege absent ; jonctions de repertoires testees).
- 86 tests fournisseurs : signatures jose et JWT reels avec cles ephemeres,
  issuer/aud/azp/claims, cles tournantes, cache, redirects, corps/timeout JWKS.
- 45 tests input/contrats, 18 sessions sociales, 16 transactions SQLite et
  8 MariaDB sociales : nonces, replay, collisions, liaison explicite, rollback,
  unicite concurrente et expirations provider/Bearer apres verrou.
- 44 cas creation de profil SQLite et 3 MariaDB : champs requis, conflit sans
  resurrection et autorisation fraiche apres lecture du corps et verrous.
  Le parseur profil conserve 64 KiB et ajoute cinq secondes absolues. GET/PUT
  conservent leurs contrats ; la correction d'horloge concerne le nouveau POST.
- npm run test:mobile-contract : 7 parcours passent avec les sources inchangees.
  Le nouveau refuse les helpers sociaux sans proof, avec ET sans Bearer existant,
  sans creation de compte ni remplacement des credentials. Pas de succes OAuth
  depuis ces helpers qui ne savent pas fournir de justificatif.
- Suite sociale dediee : 21 tests HTTP passes, dont 2 simulations Postman
  executees. API Next production locale, MySQL temporaire, JWKS HTTP et cles
  de test ; nouvelles/anciennes identites Google et Apple, deux enveloppes,
  refresh, POST onboarding, link, collisions, nonce/replay et panne fournisseur.
- Les simulations Postman ont servi les cles publiques au VRAI verificateur de
  l'API. Events request observes pour les deux membres ; aucun token envoye au
  JWKS. Recherche de mocks proprietaires/Context Graph sautee car CLI deconnecte.
- npm run test:auth:http : parcours de session historique toujours valide.
- Migration 010 appliquee a la recette ; relance 001-010 et seed identiques,
  migrations precedentes et depot mobile inchanges. npm audit : 0 vulnerabilite
  signalee au controle, pas un audit exhaustif.
- Relecture independante : horloge POST onboarding corrigee apres corps/verrous
  et avant commit ; quotas link par user, verification Bearer finale sous verrou.
  Mode password exige social_identity_id=NULL. La suppression refuse toute
  reference d'une famille tierce a une identite du compte avant les cascades,
  meme si cette famille est deja invalide ; aucune donnee de pair n'est effacee.

```powershell
npm.cmd run test:social
# Active les deux tests CLI Postman optionnels dans cette session uniquement :
$env:SOCIAL_POSTMAN_TEST = "1"
npm.cmd run test:social
Remove-Item Env:SOCIAL_POSTMAN_TEST
```

Sans le flag, les deux tests Postman sont explicitement ignores ; les 19 autres
tests sociaux tournent. Le passage complet avec flag a valide 21/21. Aucun init,
push cloud ou deploiement Postman ; uniquement mocks locaux et globals publics
ephemeres dans un repertoire temporaire supprime. La redirection JWKS est dans
un preload de TEST ajoute au processus fixture, pas une option de production.
