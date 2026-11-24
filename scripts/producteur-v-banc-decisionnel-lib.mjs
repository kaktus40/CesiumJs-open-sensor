import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import * as prettier from "prettier";

// Bibliothèque du banc décisionnel du producteur de V. Elle ne lance aucune
// mesure : elle vérifie les cinq portes figées par le cadrage, calcule le coût
// propre et le gain sur les médianes des exécutions recevables, puis arrête le
// verdict. Les constantes sont celles du protocole gelé et du cadrage : aucune
// n'est ajustable depuis la ligne de commande ni depuis une variable
// d'environnement, hors chemin du fichier d'accord explicite.

export const CHEMINS = Object.freeze({
  cadrage: "docs/performance/cadrage-banc-decisionnel-producteur-v.md",
  protocole: "docs/performance/protocole-producteur-v-measure-only.md",
  config: "docs/performance/runs/producteur-v-config-webgpu.json",
  oracle: "docs/performance/runs/producteur-v-oracle-verdict.json",
  baseline: "docs/performance/runs/producteur-v-baseline-cpu-webgpu.json",
  rapports: Object.freeze({
    0: "docs/performance/runs/producteur-v-banc-decisionnel-0.json",
    1: "docs/performance/runs/producteur-v-banc-decisionnel-1.json",
    2: "docs/performance/runs/producteur-v-banc-decisionnel-2.json",
    verdict: "docs/performance/runs/producteur-v-banc-decisionnel-verdict.json",
  }),
});

export const NIVEAUX = Object.freeze([0, 1, 2]);
export const NOMS_NIVEAU = Object.freeze({
  0: "cpu",
  1: "webgl2",
  2: "webgpu",
});
export const JEUX = Object.freeze([
  "synthetique",
  "carte_reelle_echantillonnee",
  "tiles3d_fixture",
]);
export const LODS = Object.freeze([0, 1, 2]);
export const PALIERS = Object.freeze([1, 100, 400, 500]);
export const EXECUTIONS = 3;
export const FRAMES_GPU = 24;
export const FRAMES_RENDU = 6;
export const SEUIL_GAIN = 25;
export const TOLERANCE = Object.freeze({ absolue: 1e-3, relative: 1e-5 });
export const LOGICIEL = /swiftshader|llvmpipe|softpipe|lavapipe|software/i;

export const POSTES = Object.freeze([
  "soumissionMs",
  "readbackMs",
  "empreinteMs",
  "publicationMs",
  "uploadMs",
  "cpuParImageMs",
  "fpsMoyen",
  "fpsMinimum",
]);

// Le rendu Cesium est actif dans les deux bras mais exclu comme poste commun :
// `cpuParImageMs`, `fpsMoyen` et `fpsMinimum` n'entrent pas dans le coût propre.
// Le readback, l'empreinte, la publication et l'upload sont toujours inclus dans
// le candidat ; l'upload est déjà contenu dans `publicationMs` et n'est pas
// compté une seconde fois.
export const POSTES_COUT_PROPRE = Object.freeze([
  "soumissionMs",
  "readbackMs",
  "empreinteMs",
  "publicationMs",
]);

const POSTES_LIBELLES = Object.freeze([
  "soumission",
  "readback",
  "calcul de l'empreinte",
  "publication par échange atomique",
  "upload dans la primitive",
  "coût CPU par image",
  "FPS moyen et minimum",
  "senseurs recalculés",
  "taux de repli CPU",
]);

const MARQUEURS_ACCORD = Object.freeze([
  "accord explicite",
  "campagne décisionnelle du producteur de V",
  "producteur-v-backend",
  "sans push ni merge",
  "aucune réouverture d'ADR",
]);

export const MODELE_ACCORD = `accord explicite : campagne décisionnelle du producteur de V
périmètre : producteur de V uniquement, aucun changement de src/ ni de README.md
branche et worktree isolés : producteur-v-backend
sans push ni merge
aucune réouverture d'ADR : G4, G5, G6, ADR-0014 et ADR-0018 inchangées
trois exécutions, sept étapes et seuil de gain ≥ 25 % figés avant lecture`;

export function sha256(texte) {
  return createHash("sha256").update(texte, "utf8").digest("hex");
}

export function lireJson(chemin) {
  return JSON.parse(readFileSync(chemin, "utf8"));
}

export async function ecrireRapport(chemin, rapport) {
  const cible = join(process.cwd(), chemin);
  mkdirSync(dirname(cible), { recursive: true });
  // Prettier 3 renvoie une Promise : l'attendre avant l'écriture synchrone,
  // sinon `writeFileSync` recevrait la Promise au lieu du JSON formaté.
  const contenu = await prettier.format(
    `${JSON.stringify(rapport, null, 2)}\n`,
    {
      parser: "json",
    },
  );
  writeFileSync(cible, contenu, "utf8");
}

/**
 * Porte 1 : accord séparé et explicite. Le fichier d'accord n'est pas versionné
 * et doit être fourni hors dépôt ; la simple présence du harnais n'autorise
 * aucune mesure.
 */
export function verifierAccord(options = {}) {
  const chemin = options.chemin;
  const raison = [];
  if (options.autorisation !== "1") {
    raison.push(
      "variable OPEN_SENSOR_PRODUCTEUR_V_BANC_DECISIONNEL absente ou différente de 1",
    );
  }
  if (!chemin || !existsSync(chemin)) {
    raison.push(
      "fichier d'accord absent (OPEN_SENSOR_PRODUCTEUR_V_BANC_DECISIONNEL_ACCORD)",
    );
  }
  let contenu = "";
  if (chemin && existsSync(chemin)) {
    const cible = resolve(chemin);
    const racine = resolve(process.cwd());
    if (cible === racine || cible.startsWith(`${racine}${sep}`)) {
      raison.push(`fichier d'accord dans le dépôt : ${chemin}`);
    }
    contenu = readFileSync(chemin, "utf8");
    for (const marqueur of MARQUEURS_ACCORD) {
      if (!contenu.includes(marqueur)) {
        raison.push(`marqueur d'accord manquant : ${marqueur}`);
      }
    }
  }
  try {
    const branche = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      cwd: process.cwd(),
    }).trim();
    if (branche !== "producteur-v-backend") {
      raison.push(`branche locale inattendue : ${branche}`);
    }
  } catch (erreur) {
    raison.push(`branche locale illisible : ${String(erreur)}`);
  }
  return {
    ok: raison.length === 0,
    chemin: chemin || null,
    marqueurs: MARQUEURS_ACCORD,
    raison,
  };
}

/** Porte 2 : protocole gelé archivé tel quel, empreinte à l'appui. */
export function verifierProtocole() {
  const empreinte = sha256(readFileSync(CHEMINS.protocole, "utf8"));
  const archivee = lireJson(CHEMINS.baseline).protocole?.sha256;
  return {
    ok: empreinte === archivee,
    chemin: CHEMINS.protocole,
    sha256: empreinte,
    reference: archivee || null,
    raison:
      empreinte === archivee
        ? []
        : ["l'empreinte du protocole diffère de l'archive de la baseline"],
  };
}

/** Porte 3 : oracle CPU qualifié sur les trois jeux et les trois LOD. */
export function verifierOracle() {
  const oracle = lireJson(CHEMINS.oracle);
  const parJeu = oracle.niveaux?.CPU?.parJeu || {};
  const manquants = [];
  for (const jeu of JEUX) {
    for (const lod of LODS) {
      if (parJeu[jeu]?.[String(lod)] !== "recevable") {
        manquants.push(`${jeu} / LOD ${lod}`);
      }
    }
  }
  const toleranceConforme =
    oracle.tolerance?.absolue === TOLERANCE.absolue &&
    oracle.tolerance?.relative === TOLERANCE.relative;
  const ok =
    oracle.niveaux?.CPU?.verdict === "recevable" &&
    toleranceConforme &&
    manquants.length === 0;
  return {
    ok,
    chemin: CHEMINS.oracle,
    verdictCpu: oracle.niveaux?.CPU?.verdict ?? null,
    tolerance: oracle.tolerance || null,
    parJeu,
    raison: [
      ...(oracle.niveaux?.CPU?.verdict === "recevable"
        ? []
        : ["verdict CPU non recevable"]),
      ...(toleranceConforme ? [] : ["tolérance figée différente"]),
      ...manquants.map((entree) => `jeu non qualifié : ${entree}`),
    ],
  };
}

/** Porte 4 : configuration Phase 0 qualifiée, matériel non logiciel. */
export function verifierBanc() {
  const configuration = lireJson(CHEMINS.config);
  const environnement = configuration.environnement || {};
  const controle = [];
  if (configuration.phase !== 0) {
    controle.push("phase de qualification différente de 0");
  }
  if (!environnement.webgl2) {
    controle.push("WebGL 2 absent");
  }
  if (!environnement.timerDisjoint) {
    controle.push("timer EXT_disjoint_timer_query_webgl2 absent");
  }
  if (!environnement.webgpu) {
    controle.push("WebGPU absent");
  }
  if (environnement.niveauDetecte !== "webgpu") {
    controle.push("niveau détecté différent de webgpu");
  }
  if (LOGICIEL.test(environnement.rendererWebgl || "")) {
    controle.push("renderer WebGL2 logiciel");
  }
  if (environnement.adaptateurWebgpu?.vendor !== "nvidia") {
    controle.push("adaptateur WebGPU non NVIDIA");
  }
  if (environnement.adaptateurWebgpu?.architecture !== "blackwell") {
    controle.push("architecture WebGPU différente de blackwell");
  }
  if (
    JSON.stringify(environnement.ordreRepli) !==
    JSON.stringify(["webgpu", "webgl2", "cpu"])
  ) {
    controle.push("ordre de repli différent de WebGPU → WebGL2 → CPU");
  }
  return {
    ok: controle.length === 0,
    chemin: CHEMINS.config,
    navigateur: environnement.navigateur || null,
    arguments: environnement.arguments || [],
    rendererWebgl: environnement.rendererWebgl || null,
    adaptateurWebgpu: environnement.adaptateurWebgpu || null,
    raison: controle,
  };
}

/** Porte 5 : postes, emplacement des rapports et règle de gain connus avant lecture. */
export function verifierFormat() {
  const texte = readFileSync(CHEMINS.cadrage, "utf8").replace(/\s+/g, " ");
  const marqueurs = [
    "producteur-v-banc-decisionnel-<niveau>.json",
    "producteur-v-banc-decisionnel-verdict.json",
    "médiane_baseline - médiane_candidat",
    "25 %",
    ...POSTES_LIBELLES,
  ];
  const manquants = marqueurs.filter((marqueur) => !texte.includes(marqueur));
  return {
    ok: manquants.length === 0,
    chemin: CHEMINS.cadrage,
    sha256: sha256(readFileSync(CHEMINS.cadrage, "utf8")),
    postes: POSTES,
    coutPropre: POSTES_COUT_PROPRE,
    seuilGain: SEUIL_GAIN,
    raison: manquants.map(
      (marqueur) => `marqueur de cadrage absent : ${marqueur}`,
    ),
  };
}

export function verifierPortes(options = {}) {
  return {
    accord: verifierAccord(options),
    protocole: verifierProtocole(),
    oracle: verifierOracle(),
    banc: verifierBanc(),
    format: verifierFormat(),
  };
}

export function portesReunies(portes) {
  return Object.values(portes).every((porte) => porte.ok);
}

/** Synthèse médiane / minimum / maximum d'une série, sans retrait de mesure. */
export function synthetiser(valeurs) {
  const retenues = valeurs.filter((valeur) => Number.isFinite(valeur));
  if (retenues.length === 0) {
    return { executions: 0, mediane: null, minimum: null, maximum: null };
  }
  const triees = [...retenues].sort((a, b) => a - b);
  const milieu = Math.floor(triees.length / 2);
  return {
    executions: triees.length,
    mediane:
      triees.length % 2 === 1
        ? triees[milieu]
        : (triees[milieu - 1] + triees[milieu]) / 2,
    minimum: triees[0],
    maximum: triees[triees.length - 1],
  };
}

/** Coût propre d'une exécution : somme des postes communs, sans le rendu. */
export function coutPropre(enregistrement) {
  let total = 0;
  for (const poste of POSTES_COUT_PROPRE) {
    const valeur = enregistrement?.[poste];
    if (!Number.isFinite(valeur)) {
      return null;
    }
    total += valeur;
  }
  return total;
}

function cleScenario(scenario) {
  return `${scenario.jeu}|${scenario.lod}|${scenario.palier}`;
}

/**
 * Gain par scénario calculé sur les médianes des exécutions recevables, puis
 * gain intégré = médiane des gains de scénarios. Aucune mesure n'est retirée
 * après lecture.
 */
export function calculerGains(scenariosBaseline, scenariosCandidat) {
  const baseline = new Map(
    scenariosBaseline.map((scenario) => [cleScenario(scenario), scenario]),
  );
  const parScenario = [];
  for (const candidat of scenariosCandidat) {
    const reference = baseline.get(cleScenario(candidat));
    const medianeBaseline = reference?.coutPropreMs?.mediane;
    const medianeCandidat = candidat?.coutPropreMs?.mediane;
    if (!Number.isFinite(medianeBaseline) || medianeBaseline === 0) {
      continue;
    }
    if (!Number.isFinite(medianeCandidat)) {
      continue;
    }
    parScenario.push({
      jeu: candidat.jeu,
      lod: candidat.lod,
      palier: candidat.palier,
      baselineMs: medianeBaseline,
      candidatMs: medianeCandidat,
      gainPourcent:
        ((medianeBaseline - medianeCandidat) / medianeBaseline) * 100,
    });
  }
  const synthese = synthetiser(
    parScenario.map((entree) => entree.gainPourcent),
  );
  return {
    parScenario,
    gainIntegre: synthese.mediane,
    statistiques: synthese,
  };
}

/** Verdict figé avant lecture : aucun état n'est une adoption. */
export function determinerVerdict(options = {}) {
  if (
    !options.portesReunies ||
    !options.oracleSansDesaccord ||
    !options.executionsRecevables ||
    !Number.isFinite(options.gainIntegre)
  ) {
    return "non_recevable";
  }
  return options.gainIntegre >= SEUIL_GAIN
    ? "seuil_atteint"
    : "seuil_non_atteint";
}
