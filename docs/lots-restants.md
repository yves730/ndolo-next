# Lots restants - suivi global

## Reference

Etat au 2026-12-30, apres le lot messagerie texte HTTP publie dans 117eea5.
Le bilan detaille et les preuves sont dans [evolution.md](evolution.md) et le
point de reprise dans [reprise.md](reprise.md).

L'estimation precedente de 12 a 16 lots incluait deja le site et l'administration.
Le premier lot messagerie etant termine, il reste **environ 11 a 15 lots**, dont
**7 a 10 lots API/backend**. C'est un decoupage previsionnel, pas un inventaire
exhaustif valide ni une garantie de charge : les audits peuvent faire scinder ou
regrouper un lot. Un commit, une route et un grand lot du plan initial ne sont pas
des unites equivalentes. Aucun pourcentage de preparation production n'en decoule.

## Termine Recemment

| Perimetre | Etat | Reference |
| --- | --- | --- |
| Decouverte et matching | Valide localement et publie | 1ce7a35, [matching.md](matching.md) |
| Messagerie texte HTTP : envoi, conversations, historique | Valide localement et publie | 117eea5, [messaging.md](messaging.md) |

Les domaines plus anciens sont listes dans [migration-plan.md](migration-plan.md).
Valide localement ne signifie pas deploye ni compatible avec tous les appareils.

## Reste A Migrer

L'ordre est indicatif apres les deux prochaines etapes messagerie ; les dependances
de droits, moderation et livraison seront recoupees avant chaque implementation.

| Ordre | Perimetre restant | Lots estimes | Etat |
| --- | --- | --- | --- |
| 1 | Messagerie : lecture, non-lus et accuses de livraison | 1 | Prochaine etape, contrat a figer |
| 2 | Messagerie : typing, canaux prives, authentification et temps reel | 1 | Apres lecture/non-lus |
| 3 | Notifications, push, emails, rappels et workers de livraison | 1 a 2 | A migrer et qualifier |
| 4 | Abonnements, droits Premium, paiements et rapprochement | 2 a 3 | A auditer ; inclut les contrats Premium et instantanes reportes |
| 5 | Signalements, sanctions et moderation restantes | 1 | A migrer, sans faux succes de signalement |
| 6 | Communautes, prieres et contenus metier restants | 1 a 2 | Perimetre actif a confirmer |
| 7 | Site public, dont la page web reset demandee | 1 | Apres le jalon API |
| 8 | Administration en remplacement de Filament | 2 a 3 | Workflows et permissions a reprendre |
| 9 | Recette finale, bascule et retrait de Laravel | 1 | Apres qualification de tous les domaines |
| | Total API/backend (lignes 1 a 6) | 7 a 10 | Estimation |
| | Total remplacement complet | 11 a 15 | Front et administration inclus |

Pas de reecriture du mobile incluse. Les tests avec ses services inchanges ne
remplacent pas une recette sur appareil. Les medias de chat et le DELETE inbox
ambigu restent a cadrer avec la messagerie ; ils ne sont pas declares fonctionnels
ni transformes en fonctionnalites supplementaires approuvees.

## Prochaine Etape Concrete

Premier lot messagerie HTTP clos. Reprendre **lecture/non-lus/delivered** avant
de commencer typing et temps reel. La checklist de cadrage et les criteres de
sortie sont dans [messaging.md](messaging.md#prochaine-etape-lecture-et-non-lus).

Conserver pending/accepted et l'absence de quota bloquant de trois conversations.
Ne pas ajouter de marquage lu automatique au GET historique. Le compteur mobile
manquant, les alias de routes et leur comportement doivent etre definis avant
code ; aucune reponse de succes fictive en attendant.

## Travaux Transverses

Ces reserves doivent etre levees dans les lots concernes, sans attendre la bascule
et sans les compter une seconde fois comme une nouvelle liste de fonctionnalites :

- Hebergement et schema effectifs, donnees historiques, sauvegarde/restauration,
  CI distante, deploiement, observabilite et retour arriere.
- Configurations et parcours reels SMS, SMTP et OAuth ; secrets hors Git/chat.
- Reprise des queues/medias, retention et politiques d'effacement du contenu partage.
- Contrats historiques, IDs user/profil et recette mobile sur appareil.

Le detail des blocages reste dans [reprise.md](reprise.md). La liste
[reste-a-faire-hors-existant.md](reste-a-faire-hors-existant.md) reste strictement
limitee a la page reset : ce tableau suit la migration, pas des ajouts a l'existant.
