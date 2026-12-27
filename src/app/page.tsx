export default function Home() {
  return (
    <main>
      <p className="eyebrow">Ndolo / Migration technique</p>
      <h1>Un socle neuf.<br />Une migration progressive.</h1>
      <p className="introduction">
        Les API et leur compatibilite mobile seront validees avant la migration
        des vues et de l&apos;administration.
      </p>
      <section aria-labelledby="scope">
        <h2 id="scope">Etat du projet</h2>
        <p>
          Ce socle ne remplace encore aucune fonctionnalite Laravel et ne se
          connecte a aucune base de donnees ou service de production.
        </p>
        <a href="/api/health">Verifier la sante du serveur</a>
      </section>
      <p className="footnote">Plan de travail : docs/migration-plan.md</p>
    </main>
  );
}
