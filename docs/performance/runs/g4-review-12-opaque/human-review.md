# G4 — retour humain sur la capture complémentaire (12 senseurs opaques)

Date : 23 novembre 2026.

Support examiné : [`review.html`](review.html), avec les captures
[`reference-cpu.png`](reference-cpu.png) et
[`candidate-gpu.png`](candidate-gpu.png) générées par le mode
`review:visual:g4`. La page a été ouverte dans Firefox à l’adresse
`http://127.0.0.1:8765/docs/performance/runs/g4-review-12-opaque/review.html`,
servie localement le temps de la revue.

## Observations

Après examen de la page, l’utilisateur a indiqué : « c’est validé pour moi ».
Le retour est donc **favorable sur la lisibilité de cette capture complémentaire**
: 12 senseurs, volumes opaques et palette contrastée. Aucune précision
supplémentaire n’a été apportée sur les artefacts d’horizon ou de masque de
terrain dans cette capture ; ce retour ne déclare pas ces artefacts résolus.

## Conclusion

Cette validation porte **uniquement sur l’aide à la revue**, explicitement non
décisionnelle. Elle ne remplace pas la revue humaine officielle, qui reste
défavorable ([trace](../g4/human-review.md)), et ne rend pas la porte G4 réussie :
les critères automatiques figés avant lecture restent KO et le `gateG4` de la
campagne officielle reste `KO`.

Elle n’entraîne aucune adoption de la référence `HIGH`, aucun réajustement du
seuil, de la tolérance ou de la résolution, et aucun changement de production.
Le rapport généré
[`../g4-visual-review-12-opaque.json`](../g4-visual-review-12-opaque.json)
conserve son champ `verdict.humanReview: "en attente"` tel qu’il était au moment
de la capture ; le présent document est la trace du retour formulé ensuite.
