# Workspace Coding, Documentation & Release Rules (`cesiumjs-open-sensor`)

Every feature, refactor, or fix **MUST** satisfy all gates below **before** any `git commit`, GitHub push, or npm publication.

---

## 1. Language Policy (English Only)

- **Strictly English everywhere for new and modified content**: all JavaScript/TypeScript source code, inline comments, module-level header comments, JSDoc/TSDoc comments (`/** ... */`), TypeScript declarations (`types/open-sensor.d.ts`), user/developer guides (`docs/*.md`), prototype UI text and comments (`prototype/**/*`, `snippets.html`), workflow files (`.github/workflows/*.yml`), Git commit messages, and this `AGENTS.md` file itself **MUST** be written in clear, idiomatic English.
- When touching legacy files that still contain non-English comments or docs, migrate the touched sections (and any newly added sections) to English.

---

## 2. Code Maintainability & Modularity

- **File size & cohesion**: keep source files focused and readable (target **< 600 lines** per source file). Split any substantial feature into coherent modules organized by responsibility:
  - `src/core/` — sensor models, bounds, radiation patterns, factories, occluder registry, `SensorManager`, glTF triangle extraction.
  - `src/gpu/` — device/backend selection (`GpuDeviceManager`), `RTC`/`DF64` precision, octahedral mapping, visibility atlas, `LBVH` builder, terrain Hi-Z field, 3D Tiles occlusion, WebGPU/WebGL2 shaders & bridges.
  - `src/render/` — `PostProcessStage` deferred viewshed/heatmap/footprint rendering, screen-tile clustering, instanced volume rendering.
  - `src/queries/` — async GPU visibility queries, volume calculator, shadow zone analyzer, line-of-sight analysis.
  - `src/dataSources/` — CesiumJS `Entity` graphics/visualizer and CZML processors.
  - `src/cesium.js` and `src/cesiumAdapter.js` — strict isolation of CesiumJS global/private APIs and resource/URL resolution.
- **Strict Separation of Concerns (SoC)**: each module must own a single, well-defined layer of responsibility. Never mix transport/URL-scheme resolution, CesiumJS resource hooks, UI/DOM logic, or serialization concerns into GPU/compute, occlusion, or rendering modules (for example, all `Cesium.Resource` / URL fetching belongs in `src/cesiumAdapter.js`, never inside `src/gpu/*`, `src/render/*`, or `src/queries/*`).
- **Module-level header comment**: every source file must start with a concise header comment (`@module ...`) explaining its purpose, its role in the data/rendering pipeline, and its key design decisions/invariants.
- **Comprehensive JSDoc & Type Declarations (`/** ... */`)**:
  - Every exported function, class, interface, type, enum, and non-trivial internal helper/field must have a JSDoc comment specifying intent, inputs/outputs, units (meters, radians, degrees, bytes, milliseconds, ECEF/RTC coordinates, zoom/LOD tiers), and important invariants (e.g., `DF64` split precision, `RGBA8` 24+8-bit atlas encoding, WebGPU/WebGL2/CPU fallback parity, zero `gl.finish()` calls, CesiumJS injection via `getCesium()`).
  - Keep `types/open-sensor.d.ts` and `Specs/types-check.ts` in sync with every public API change.
- **Reuse & deduplication**: avoid duplicating logic across `src/core`, `src/gpu`, `src/queries`, `src/render`, and `src/dataSources` (for example coordinate transforms, CesiumJS access via `getCesium()`, atlas encoding/decoding, ray/occlusion helpers, and shader snippets).
- **CesiumJS isolation**: never access `window.Cesium` directly outside `src/cesium.js`; isolate any private/internal CesiumJS API usage behind a documented adapter so multi-version support remains maintainable.

---

## 3. Pedagogical Documentation (User & Zero-Prerequisite Developer)

Every new feature, API, option, or integration mode must update the relevant documentation in English:

- **User Documentation** (`README.md`, `docs/api/open-sensor-api.md`, `docs/api/czml-schema.md`, `docs/sensor-catalog.md`, `docs/self-hosted-stack.md`):
  - Explain what the feature is for, when to use it, its trade-offs (GPU/CPU cost, WebGPU vs WebGL2 vs CPU fallback, atlas memory budget, browser compatibility), and provide ready-to-copy JavaScript/TypeScript and CZML examples.
  - Keep examples runnable against the included prototypes (`prototype/`, `snippets.html`) whenever possible.
- **Zero-Prerequisite Developer Documentation** (`docs/developer-guide.md` and architecture guides):
  - Explain **why** the feature exists and the underlying 3D/GIS/GPGPU concepts in plain, accessible words for a developer with **no prior domain background** (ECEF vs RTC/DF64 floating-point precision, octahedral/angular visibility atlas, LBVH acceleration structures, Hi-Z Max-Pyramid terrain occlusion, 3D Tiles `b3dm`/`glb`, `PostProcessStage` & `depthTexture`, PCF filtering, raycasting, CesiumJS version adapters), linking directly to the exact source modules.
  - **All acronyms and abbreviations MUST be expanded, explained, and illustrated**: never leave an unexplained acronym (such as `ECEF`, `ENU`, `RTC`, `DF64`, `GPGPU`, `LBVH`, `Hi-Z`, `OBB`, `AABB`, `PCF`, `LOS`, `FOV`, `BVH`, `LOD`, `BDV`, `CZML`, `b3dm`, `glTF`/`glb`, `VTF`, `VRAM`, `FBO`, `WGSL`, `GLSL`, `CI`, `E2E`). Every acronym must be written out in full on first use, explained in plain language, and accompanied by a concrete example or visual illustration (diagram, table, or annotated schema).
- **Diagrams & Visuals**:
  - Whenever a new pipeline step or architectural concept is introduced, update or add a clear diagram/visual (for example a Mermaid diagram in `README.md` / `docs/` or an updated screenshot in `docs/screenshots/`) and make sure it matches the implemented behavior.

---

## 4. Systematic README, Prototypes & Prerequisites Pass

- Review and update the **root `README.md`** for every user-visible change (feature summary, integration modes, API/options, prototype commands, and links to guides/examples).
- **Verify and update prerequisites**: whenever a feature, prototype, or build/test path introduces or changes a runtime, build, or tooling dependency, update **runtime, build, and optional external prerequisites** in `README.md` and `docs/developer-guide.md`.
  - Typical prerequisites to keep accurate: Node.js version (`engines.node`), npm, supported `cesium` peerDependency range, browser capabilities (WebGL2 / WebGPU, `depthTexture`), and Playwright/SwiftShader requirements for E2E tests.
- Update **`prototype/`** and **`snippets.html`** when integration behavior or public APIs change.
- Before any npm release, review and update `package.json` metadata and published content (`name`, `version`, `description`, `license`, `repository`, `homepage`, `bugs`, `exports`, `types`, `files`, `keywords`, `engines`, `peerDependencies`).
- **Keep version numbers synchronized everywhere**: whenever `package.json` `version` is updated, also update all version references across `package-lock.json`, `CHANGELOG.md`, `README.md`, `index.html`, `docs/README.md`, and `docs/api/open-sensor-api.md` (which serves as the JSDoc homepage configured in `jsdoc.json`), and rebuild JSDoc / GitHub Pages (`npm run docs:pages`) to verify the generated `dist/docs/` output reflects the current version.

---

## 5. Executable Examples & "With vs Without" Comparisons

- Every new feature must ship with an **end-to-end runnable example** (in `prototype/` or `scripts/`) using local, reproducible fixtures/datasets (such as `Specs/fixtures/` or `terrain/`).
- Whenever a feature introduces **comparable modes or options** (for example: WebGPU vs WebGL2 vs CPU fallback, Viewshed PCF filtering ON vs OFF, LBVH concave mesh vs OBB fallback, Terrain Hi-Z ON vs OFF, 3D Tiles occlusion ON vs OFF, or `OpenViewshed` vs raw `DetailedSensor` pipeline), add a **side-by-side comparison example or benchmark script** (e.g., extending `scripts/benchmark-v2.mjs` or adding a prototype toggle/script) that prints/measures observable differences (frame time ms, draw calls, memory usage, ray/query count, visible output/limitations).
- Run all added or affected prototypes, benchmarks, and smoke checks and confirm they succeed cleanly before committing.

---

## 6. Mandatory Quality Gate Before Commit / GitHub Push / npm Release

Run and verify (0 errors, 0 failing tests) before every commit or release:

1. `npm run preflight` (runs preflight checks + `npm run format:check`)
2. `npm run lint`
3. `npm run typecheck`
4. `npm test` (runs `node run-tests.mjs` and `node scripts/check-cesium-injection.mjs`)
5. `npm run build`
6. Verify generated build artifacts exist after build-affecting changes: `dist/open-sensor.js`, `dist/open-sensor.js.map`, `dist/open-sensor.d.ts`.
7. Run affected E2E / prototype checks (`npm run test:e2e`, and/or start `npm run start:prototype` to verify the affected prototype flow works).
8. Verify prerequisites, version numbers (including JSDoc homepage `docs/api/open-sensor-api.md`, `index.html`, `docs/README.md`, `README.md`, and `CHANGELOG.md`), and documentation in `README.md`, `docs/developer-guide.md`, and `docs/api/` match current runtime/build/hosting requirements.
9. Check `git status -s`: never commit `node_modules/`, `dist/` (unless explicitly requested), local datasets/caches, `roadmaps/`, `.tmp/`, `.venv/`, or any temporary/scratch file.
10. **Before any npm publication**:
    - Verify `package.json` metadata, `exports`, `types/open-sensor.d.ts`, and the version are intentional.
    - Run `npm pack --dry-run` and inspect the packaged contents.
    - Run `npm run prepublishOnly` (which runs preflight, lint, typecheck, test, and build).
11. Never run `git push` or `npm publish` without an explicit request from the user.

---

## 7. Mandatory Two-Pass Self-Critique, Optimization & Documentation Gate

Every non-trivial feature, bugfix, or ticket **MUST** undergo **at least two full review-and-validation passes** before presenting final validation or preparing a release:

1. **Pass 1 (Implementation + Initial Tests + Initial Docs)**:
   - Implement the feature/fix following modularity (`< 600` lines/file target), SoC, CesiumJS isolation, and WebGPU/WebGL2/CPU parity.
   - Update user documentation (`README.md`, `docs/api/`) and zero-prerequisite developer documentation (`docs/developer-guide.md`, expanding every acronym and adding diagrams) alongside the code so documentation stays aligned from the first pass.
   - Add unit tests (`Specs/`) and Playwright E2E non-regression tests (`tests/e2e/`) covering both default (`OFF`) and new (`ON`) paths.
   - Run `npm run prepublishOnly` and `npm run test:e2e`.
2. **Pass 2 (Systematic Self-Critique, Bug Hunt, Optimization & Documentation Alignment)**:
   - Re-read the full diff critically to hunt for edge-case bugs (e.g., default uniform values like `fieldMin = 0` in `LOG` dB mode, normalized `R8` texel scaling `1/255`, GPU early-out conditions, VRAM/buffer reuse, zero duplication).
   - Apply all identified fixes, performance optimizations, and modular refactors.
   - Re-align and enrich all documentation (`README.md`, `docs/api/`, `docs/developer-guide.md`, `CHANGELOG.md`) in English so every optimization, edge case, acronym, and diagram reflects the final code for zero-prerequisite developers.
   - Re-run the full verification gate (`npx prettier --check .`, `npm run prepublishOnly`, `npm run docs:pages`, `npm run test:e2e`) **after the final edit** and confirm 0 errors/0 failures before presenting the summary and visual test notebook.
