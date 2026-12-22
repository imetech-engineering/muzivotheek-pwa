// Wat is er nieuw: na bijwerken toont de app wat er veranderd is sinds de
// vorige keer. Bij elke wijziging die de gebruiker merkt: bovenaan een regel
// toevoegen met een hoger id. Kort en in gewone taal, vanuit de gebruiker.

import { h, dialog } from "./ui.js";

export const CHANGES = [
  {
    id: 5,
    date: "2026-12-22",
    items: [
      "SharePoint: is een link verlopen of ingetrokken, dan zegt de app dat nu duidelijk en legt uit hoe je een nieuwe link krijgt.",
    ],
  },
  {
    id: 4,
    date: "2026-12-22",
    items: [
      "Na bijwerken zie je voortaan wat er nieuw is (ook terug te lezen onder Instellingen).",
      "Back-up: terugzetten op een nieuw apparaat neemt nu ook je instellingen mee (sneltoets, pen, weergave).",
      "Back-up: ook de plek van de video en de meespeelbalk gaan mee.",
    ],
  },
  {
    id: 3,
    date: "2026-12-22",
    items: [
      "Meespelen: de YouTube-video kun je wegklappen met › (of over de rand slepen). Tik op het lipje om hem terug te halen; het geluid speelt door.",
      "SharePoint: plak je het adres uit de adresbalk in plaats van een deellink, dan legt de app uit hoe je de goede link kopieert.",
    ],
  },
  {
    id: 2,
    date: "2026-12-17",
    items: [
      "Meespelen: compacte balk onderin (of bovenin, aan het greepje slepen), het blad blijft helemaal zichtbaar.",
      "Meespelen: tijdens schuiven zie je de tijd en loopt de muziek/video meteen mee.",
      "Meespelen: YouTube klein in een hoek, naar een andere hoek te slepen.",
      "SharePoint: oude koppelingen werken zonder inloggen als de link voor iedereen is.",
    ],
  },
];

const SEEN = "muzivotheek.seenChanges";
const fmt = (d) => new Date(d + "T12:00:00").toLocaleDateString("nl-NL", { day: "numeric", month: "long" });

function list(entries) {
  return h(
    "div",
    { class: "changes" },
    entries.map((e) => h("div", { class: "chg" }, h("div", { class: "chg-d" }, fmt(e.date)), h("ul", {}, e.items.map((t) => h("li", {}, t)))))
  );
}

export function showChanges(entries = CHANGES, title = "Wat is er nieuw") {
  return dialog({ title, content: list(entries) });
}

// Bij opstarten: nieuwe punten sinds de vorige keer tonen. existing = de app
// was hier al in gebruik (bij een nieuwe installatie niets tonen).
export function maybeShowChanges(existing) {
  const latest = CHANGES[0].id;
  let seen = null;
  try {
    seen = localStorage.getItem(SEEN);
    localStorage.setItem(SEEN, String(latest));
  } catch (e) {
    return;
  }
  // Eerste keer met deze functie: alleen de nieuwste versie tonen.
  const from = seen == null ? (existing ? latest - 1 : latest) : +seen;
  const fresh = CHANGES.filter((c) => c.id > from);
  if (fresh.length) showChanges(fresh, "Bijgewerkt: dit is er nieuw");
}
