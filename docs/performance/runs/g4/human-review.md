# G4 — revue humaine de la référence `HIGH`

Date : 23 novembre 2026.

Support examiné : [`review.html`](review.html), avec les captures
[`reference-cpu.png`](reference-cpu.png) et
[`candidate-gpu.png`](candidate-gpu.png) générées par la campagne officielle G4
avec 3D Tiles actifs. La page a été ouverte à la demande de l’utilisateur.

## Observations

- Des artefacts sont visibles au niveau de l’horizon ou du masque de terrain.
- La palette et la transparence des volumes ne sont pas adaptées à une lecture
  humaine : avec 100 senseurs, les couleurs se mélangent et la scène devient
  illisible.
- Recommandation formulée : **ne pas utiliser de transparence**, sinon **réduire
  le nombre de senseurs** pour la revue humaine.

## Conclusion

La revue humaine est **défavorable**. Elle confirme le verdict automatique KO de
la campagne officielle et n’apporte aucun élément permettant d’accepter la
nouvelle référence `HIGH`.

Cette revue ne modifie ni le seuil arrêté le 23 novembre 2026, ni la campagne
officielle, ni la production. Le rapport généré
[`../g4-visual-qualification.json`](../g4-visual-qualification.json) conserve son
champ `verdict.humanReview: "en attente"` tel qu’il était au moment de la capture
; le présent document est la trace de la revue effectuée ensuite.

Une capture complémentaire à 12 senseurs opaques a ensuite été examinée dans
Firefox et validée par l’utilisateur pour sa lisibilité. Ce retour est propre à
cette aide non décisionnelle et ne modifie pas la conclusion défavorable ci‑dessus
: voir [`../g4-review-12-opaque/human-review.md`](../g4-review-12-opaque/human-review.md).
