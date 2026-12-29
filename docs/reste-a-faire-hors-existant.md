# Reste a faire - ajout absent de l'existant

Cette liste contient uniquement l'ajout demande par l'utilisateur, pas un
inventaire des autres fonctionnalites absentes du projet historique.

- [ ] Construire la page web de reinitialisation accessible depuis l'email :
  route GET, lecture du token dans le fragment, formulaire nouveau mot de passe
  et confirmation, appel de l'API reset, etats succes/erreur/expiration et retour
  a la connexion. Configurer PASSWORD_RESET_URL et valider le parcours email.

Ajout confirme, a traiter avec le front apres les API. Page utilisable sur
telephone sans imposer une modification du mobile ; pas construite dans le lot
suppression du compte.

Constat : API forgot/reset presentes dans RaiNdolo/Modules/Core/routes/api.php,
mais aucune page correspondante dans resources/js/pages ni route web password.reset
trouvee. Une variante propre au serveur deploye n'a pas ete verifiee.
Voir [password-recovery.md](password-recovery.md) pour le backend deja implemente.
