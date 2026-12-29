# Photos du profil propre

## Contrat valide localement

Sources : profileService.ts, profileSlice.ts et ecran profile.tsx du mobile,
ProfileController, ProfilePhotoService et UpdateProfilePhotosRequest Laravel.
Aucun changement mobile. Tous les endpoints sont Bearer et ciblent uniquement
le profil du compte authentifie, sans profil cree implicitement.

- POST /api/v1/profile/photos : multipart/form-data, champs photos[] repetes,
  1 a 6 fichiers, 5 MiB chacun, 31 MiB maximum de corps meme sans Content-Length.
  JPEG/PNG/WebP reels, dimensions brutes 400 a 4000 par axe, noms ignores.
  Meme pipeline JPEG/miniature que register ; register conserve son contrat distinct.
  Six photos au total, quota verifie sous verrou du compte/profil. Aucun succes
  partiel : tous les fichiers sont acceptes et publies, ou la mutation est annulee.
- DELETE /api/v1/profile/photos/{id} : ID photo, inconnu/etranger => meme 404.
  Renumerotation contigue ; si principale supprimee, premiere restante promue.
- PUT /api/v1/profile/photos/reorder : JSON {photo_ids:[...]}, permutation complete
  d'IDs distincts propres, maximum 6 ; liste invalide => 422, aucun changement.
  L'ordre ne change pas la photo principale.
- PUT /api/v1/profile/photos/{id}/set-main : sans corps ; ID propre requis,
  selection atomique d'une seule principale, ordre conserve.

Succes 200 {success:true,message,data:{photos:[...],photo_count:N}}.
Chaque photo expose id,url,thumbnailUrl,isMain,order,createdAt, plus les aliases
legacy thumbnail_url et is_main. Aucun chemin physique ni donnee privee.
Upload : collection complete avec nouveaux ajouts en tete (ordre des fichiers),
puis anciennes photos dans l'ordre canonique. Le mobile prend photos[0] pour
l'ajout ; cela ne reordonne pas les enregistrements. Autres mutations : ordre
canonique. GET /profile conserve son DTO camelCase et l'ordre persiste.

Premiere photo d'un profil vide principale ; ajouts suivants conservent la
principale. Le bouton avatar mobile appelle le meme upload que le bouton ajout :
ne pas inventer un remplacement de principale implicite depuis ce meme payload.
Le reducer mobile de suppression ignore la collection renvoyee et peut conserver
une ancienne profileImage en memoire ; le serveur ne redirigera pas un fichier
supprime vers une autre photo pour masquer ce probleme client.

401 sans Bearer valable, 404 profil/photo absent, 400 corps malforme,
413 corps trop gros, 415 mauvais MIME, 422 fichier/liste/quota invalide,
429 capacite locale, 503 panne generique. Reponses privees non cacheables.
Upload borne a deux requetes actives par processus avant lecture du corps.

## Persistance

Verrous compte/jeton puis profil ; READ COMMITTED pour les projections actuelles,
comme PUT /profile. Ordres contigus et au plus une principale, une si non vide.
Les mutations mettent aussi updated_at du profil et l'activite dans la transaction.

Migration additive 007 : profile_photo_operations, preuve de commit par UUID ;
profile_photo_cleanup, file de suppression par chemin local genere avec
last_attempted_at nullable pour faire progresser les reprises. Upload publie
les fichiers apres insertion des metadonnees et avant commit. Sur acquittement
incertain, relecture courante verrouillee du marqueur : conserve si commis,
compense si absent, conserve et 503 si la verification elle-meme echoue.
DELETE retire les metadonnees et enfile les chemins dans la meme transaction,
puis essaie le nettoyage apres commit. Echec disque : job conserve, suppression
logique reussie et URL non referencee 404. Ne jamais effacer avant commit.
Les reprises sont bornees a 24 jobs par flush et les echecs/references persistantes
sont repousses dans l'ordre de traitement pour ne pas bloquer les jobs suivants.
Les anciens chemins non generes par ce stockage sont ignores, pas effaces.

Une commande de maintenance locale conservatrice traite les fichiers finaux UUID
non references de plus de 24 heures et le staging ancien valide. Elle exige
l'arret de TOUS les ecrivains pour appliquer les suppressions. Aucun scan live
automatique du staging ; noms inconnus et liens conserves, pas de nettoyage externe.
Les tests isolent leur base ET leur racine disque ; aucun balayage applique a
var/uploads reel. La procedure de production et sa planification restent a qualifier.

```powershell
npm.cmd run media:reconcile
# Apres arret de TOUS les ecrivains et verification du dry-run uniquement :
npm.cmd run media:reconcile -- --apply --offline-confirmed
```

Defaut : inventaire dry-run, sans suppression. --offline-confirmed est une
attestation de l'operateur, PAS une detection automatique d'arret des serveurs.
Le script refuse la production : base loopback ndolo_next_recipe uniquement,
hors exception de test liee au PID parent et a une configuration explicite.
Les lectures SQL sont verrouillees/courantes ; toute reference metadata protege
le fichier, meme si le profil est soft-delete. Staging : repertoire et tous ses
enfants doivent etre anciens, reguliers, aux noms generes attendus, sans lien
ni sous-repertoire. Les pannes interrompent avec une erreur generique ; les
reprises sont idempotentes. La reconciliation n'est pas un rollback de fichiers.

Les ancetres var/uploads/.staging et profile-photos sont verifies avant les
operations disque, liens/jonctions refuses. Le stockage doit appartenir a un
compte de confiance : ces verifications ne sont pas atomiques face a un attaquant
local pouvant remplacer les repertoires pendant les appels asynchrones.
Les gardes de volume runtime sont exclues du tracing des assets de build, pour
ne pas embarquer le repertoire de travail dans le livrable.

## Preuves locales

- npm run check : lint, typage, 927 tests standards et build reussis.
- npm run test:mysql : 167 passes et 1 ignore sur 168 cas. Le cas ignore necessite
  le privilege Windows de creation d'un lien symbolique fichier ; les jonctions
  de repertoires sont testees. Aucun cas ignore silencieusement.
- Nouvelles suites : 127 cas input/contrats, 16 nettoyage, 17 gardes disque,
  15 mutations SQLite et 8 MariaDB. Quota derniere place, principale simultanee,
  reorder/delete, attente de verrou, rollback et commit incertain verifies.
- Reconciliation : 21 cas MariaDB passent dans des racines et bases temporaires,
  plus le cas symlink ignore ci-dessus. Dry-run, references, ages, reprise,
  staging douteux et refus de configuration dangereux sont couverts.
- npm run test:mobile-contract : 4 parcours passent. Le nouveau execute le vrai
  uploadPhoto/deletePhoto du mobile, avec un adaptateur explicite FormData natif
  {uri,name,type} vers Blob dans Node. HTTP multipart, SQL, JPEG/miniatures 200,
  main/reorder, redemarrage, acces croise 404 et URL supprimees 404 verifies.
- npm run test:auth:http : parcours de session historique toujours valide.
- Migration 007 appliquee puis relance sans effet ; 001-006 inchangees, seed public
  identique. Aucune donnee de production ni changement du mobile.
- Relecture independante : equite des reprises, gardes de repertoires et erreurs
  de contrat corrigees puis relues ; assertion de test adaptee a last_attempted_at.
  Setup SQLite regroupe en transaction pour supprimer un timeout de fixture,
  sans augmenter les delais ni retirer d'assertions.

Pas de build Expo, d'execution du reducer/ecran sur appareil ni de parite Laravel
en fonctionnement revendiques. Le cache avatar mobile apres suppression reste
une limite connue du client ; un GET recharge le bon etat serveur. SMS reel,
volume durable, droits locaux, supervision/planification des nettoyages et
procedure de production restent a qualifier avant exposition publique.
