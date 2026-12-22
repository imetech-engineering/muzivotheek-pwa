# Afspraken voor wijzigingen

- **Wat is er nieuw bijwerken, altijd.** Elke wijziging die gebruikers merken krijgt bovenaan `CHANGES` in
  `pwa/js/changelog.js` een regel met een hoger `id` en de datum: kort, in gewone taal, vanuit de gebruiker.
  Die punten verschijnen na *Bijwerken* in het venster "Bijgewerkt: dit is er nieuw".
  Interne dingen (refactor, README, CI) horen er niet in.
- **Direct live zetten als het klaar en getest is**: PR van de sessie-branch naar `main`, squash-merge,
  daarna controleren dat de workflow "Deploy Muzivotheek" slaagt. Alleen bij twijfel of iets riskants eerst vragen.
- **Nieuw JS-bestand?** Ook toevoegen aan `ASSETS` in `pwa/service-worker.js` (anders werkt het niet offline).
- Werkwijze, structuur en functies: zie `README.md`. UI-tekst en commentaar in het Nederlands.
