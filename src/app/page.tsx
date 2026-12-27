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
          Le pilote professions utilise une base SQLite de recette separee.
          Aucune base ni aucun service de production ne sont connectes.
        </p>
        <a href="/api/health">Verifier la sante du serveur</a>
        <p><a href="/api/v1/professions">Consulter les professions de recette</a></p>
      </section>
      <p className="footnote">Plan de travail : docs/migration-plan.md</p>
    </main>
  );
}
