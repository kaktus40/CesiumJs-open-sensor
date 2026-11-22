# Documentation `open-sensor`

## Point d’entrée

- [Guide de démarrage](getting-started.md)
- [API publique](api/open-sensor-api.md)
- [Schéma CZML](api/czml-schema.md)
- [Requête de visibilité](queries/visibility-query.md)
- [Repères d’adoption de l’API actuelle](migration-from-legacy.md)
- [Glossaire](glossary.md)

## Modèle et performances

- [Spécification technique du modèle de senseur](technical/spec-modele-senseur.md)
- [Matrice de compatibilité](compatibility-matrix.md)
- [Coût des requêtes de visibilité](performance/queries.md)
- [Protocole de benchmark](performance/benchmark-protocol.md)
- [Matériaux](materials.md)
- [Fixture 3D Tiles BDTOPO local](technical/tiles3d-fixture.md)

## Tests et exploitation

- [Fixtures de benchmark](../Specs/fixtures/README.md)
- [Scènes de test](testing/scene-fixtures.md)
- [Plan de tests](testing/test-plan.md)
- [Tests CesiumJS : entités, primitives et rendu](testing/cesium-tests.md)
- [Configuration Playwright](testing/playwright.md)
- [Processus de publication](release-process.md)

La suite active compte 208 tests unitaires (`npm test`) et 35 tests e2e
(`npm run test:e2e`) avec CesiumJS `1.147.0`.

## Règle de maintenance

Toute décision qui modifie l’API, le schéma CZML, la sémantique d’occlusion ou
les garanties de performance doit mettre à jour le document concerné. Les
exemples et les compteurs de tests doivent refléter l’API actuelle.
