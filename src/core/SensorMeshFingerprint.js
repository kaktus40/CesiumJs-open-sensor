// Empreinte du contenu réellement publié par le producteur de V. Elle porte
// sur les tableaux CPU du maillage (positions et indices), après la publication
// atomique et avant la construction de la primitive Cesium. Les deux chemins,
// CPU et GPU, passent par la même fonction : `getMeshVersion()` dépend donc du
// contenu publié, ni du numéro de frame ni du seul niveau de calcul.

/**
 * Empreinte déterministe d'un maillage publié.
 *
 * @param {object} mesh Maillage `{ positions, indices }`.
 * @returns {string} Empreinte hexadécimale sur 64 bits, ou "" si incomplet.
 */
export function meshContentFingerprint(mesh) {
  const positions = mesh && mesh.positions;
  const indices = mesh && mesh.indices;
  if (!positions || !indices) {
    return "";
  }

  let premiere = 0x811c9dc5;
  let seconde = 0x9e3779b9;
  const melanger = (octet) => {
    premiere = Math.imul(premiere ^ octet, 0x01000193) >>> 0;
    seconde = (Math.imul(seconde ^ octet, 0x85ebca6b) + 0x6d2b79f5) >>> 0;
  };

  for (const tableau of [positions, indices]) {
    const octets = new Uint8Array(
      tableau.buffer,
      tableau.byteOffset,
      tableau.byteLength,
    );
    for (let i = 0; i < octets.length; i++) {
      melanger(octets[i]);
    }
  }

  // Les longueurs distinguent deux maillages vides de tableaux différents et
  // gardent l'empreinte stable d'une frame à l'autre.
  const longueurs = new DataView(new ArrayBuffer(8));
  longueurs.setUint32(0, positions.length, true);
  longueurs.setUint32(4, indices.length, true);
  for (let i = 0; i < 8; i++) {
    melanger(longueurs.getUint8(i));
  }

  return (
    premiere.toString(16).padStart(8, "0") +
    seconde.toString(16).padStart(8, "0")
  );
}
