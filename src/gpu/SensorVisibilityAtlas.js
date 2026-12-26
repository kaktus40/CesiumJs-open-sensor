/**
 * Méga-Atlas 2D `RGBA8` (`Cesium.Texture`) de visibilité par senseur.
 *
 * Allocateur par macro-blocs de `256 × 256` texels subdivisés en :
 * - Tier 0 : 1 page `256 × 256` ;
 * - Tier 1 : 4 pages `128 × 128` ;
 * - Tier 2 : 16 pages `64 × 64`.
 *
 * Un atlas `2048 × 2048` (16 Mo) loge jusqu'à 1 024 pages Tier 2 ou 64 pages
 * Tier 0 ; un atlas `4096 × 4096` (64 Mo) loge jusqu'à 4 096 pages Tier 2.
 * Lorsqu'un macro-bloc est entièrement libéré, il redevient disponible pour
 * n'importe quel tier (zéro fragmentation bloquante).
 *
 * @module gpu/SensorVisibilityAtlas
 */

import { getCesium } from "../cesium.js";
import { getNativeTextureHandle, getWebGl2Context } from "../cesiumAdapter.js";

export const ATLAS_TIER_SIZES = Object.freeze({
  0: 256,
  1: 128,
  2: 64,
});

const MACRO_BLOCK_SIZE = 256;

function slotsPerMacroBlock(tier) {
  const size = ATLAS_TIER_SIZES[tier];
  if (!size) {
    throw new Error(`Unknown atlas tier: ${tier}.`);
  }
  const perAxis = MACRO_BLOCK_SIZE / size;
  return { size, perAxis, count: perAxis * perAxis };
}

/**
 * Gestionnaire de Méga-Atlas 2D `RGBA8` compatible CesiumJS `1.147.0`.
 */
export class SensorVisibilityAtlas {
  /**
   * @param {object} [options]
   * @param {number} [options.size=2048] Taille carrée de l'atlas (multiple de 256).
   * @param {object} [options.context] Contexte Cesium (`scene.context`) optionnel.
   * @param {boolean} [options.keepCpuMirror=false] Conserve une copie CPU par
   *   page pour les lectures N-1 synchrones (`viewOf`).
   */
  constructor(options = {}) {
    const size = options.size !== undefined ? options.size : 2048;
    if (
      !Number.isInteger(size) ||
      size < MACRO_BLOCK_SIZE ||
      size % MACRO_BLOCK_SIZE !== 0
    ) {
      throw new Error(
        `Atlas size must be a multiple of ${MACRO_BLOCK_SIZE} (received ${size}).`,
      );
    }

    this._size = size;
    this._blocksPerAxis = size / MACRO_BLOCK_SIZE;
    this._blockCount = this._blocksPerAxis * this._blocksPerAxis;
    this._keepCpuMirror = options.keepCpuMirror === true;

    this._blocks = [];
    for (let i = 0; i < this._blockCount; i++) {
      this._blocks.push({
        index: i,
        bx: (i % this._blocksPerAxis) * MACRO_BLOCK_SIZE,
        by: Math.floor(i / this._blocksPerAxis) * MACRO_BLOCK_SIZE,
        tier: -1, // -1 = libre
        usedCount: 0,
        slots: null,
      });
    }

    this._pages = new Map();
    this._dirtyQueue = new Set();

    this._context = null;
    this._texture = null;
    this._destroyed = false;

    if (options.context) {
      this.attachCesiumContext(options.context);
    }
  }

  get size() {
    return this._size;
  }

  get pageCount() {
    return this._pages.size;
  }

  get dirtyCount() {
    return this._dirtyQueue.size;
  }

  isDestroyed() {
    return this._destroyed;
  }

  /**
   * Associe le contexte WebGL2 Cesium et crée la `Cesium.Texture` `RGBA8`
   * unique de l'atlas.
   *
   * @param {object} context `scene.context` CesiumJS.
   * @returns {object} Instance `Cesium.Texture`.
   */
  attachCesiumContext(context) {
    if (this._destroyed) {
      throw new Error("SensorVisibilityAtlas is destroyed.");
    }
    if (!context) {
      return null;
    }
    if (
      this._context === context &&
      this._texture &&
      !this._texture.isDestroyed?.()
    ) {
      return this._texture;
    }
    this._destroyTexture();
    this._context = context;

    const Cesium = getCesium();
    const {
      PixelDatatype,
      PixelFormat,
      Sampler,
      Texture,
      TextureMagnificationFilter,
      TextureMinificationFilter,
      TextureWrap,
    } = Cesium;

    this._texture = new Texture({
      context,
      width: this._size,
      height: this._size,
      pixelFormat: PixelFormat.RGBA,
      pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
      flipY: false,
      sampler: new Sampler({
        wrapS: TextureWrap.CLAMP_TO_EDGE,
        wrapT: TextureWrap.CLAMP_TO_EDGE,
        minificationFilter: TextureMinificationFilter.NEAREST,
        magnificationFilter: TextureMagnificationFilter.NEAREST,
      }),
    });
    return this._texture;
  }

  getCesiumTexture() {
    return this._texture;
  }

  /**
   * Alloue une page d'atlas pour `key` au palier `tier` (`0`, `1` ou `2`).
   *
   * @param {unknown} key Identifiant ou instance `DetailedSensor`.
   * @param {0|1|2} [tier=2] Palier de résolution.
   * @returns {object} Descripteur de page `{key, tier, x, y, width, height, u0, v0, uSpan, vSpan, version}`.
   */
  allocate(key, tier = 2) {
    if (this._destroyed) {
      throw new Error("SensorVisibilityAtlas is destroyed.");
    }
    if (this._pages.has(key)) {
      const existing = this._pages.get(key);
      if (existing.tier === tier) {
        return existing;
      }
      return this.resize(key, tier);
    }

    const { size, perAxis, count } = slotsPerMacroBlock(tier);

    // 1. Chercher un macro-bloc déjà du bon tier avec un slot libre
    let targetBlock = null;
    let slotIndex = -1;
    for (let i = 0; i < this._blocks.length; i++) {
      const block = this._blocks[i];
      if (block.tier === tier && block.usedCount < count) {
        targetBlock = block;
        slotIndex = block.slots.indexOf(false);
        break;
      }
    }

    // 2. Sinon réquisitionner un macro-bloc libre
    if (!targetBlock) {
      for (let i = 0; i < this._blocks.length; i++) {
        const block = this._blocks[i];
        if (block.tier === -1) {
          block.tier = tier;
          block.slots = new Array(count).fill(false);
          block.usedCount = 0;
          targetBlock = block;
          slotIndex = 0;
          break;
        }
      }
    }

    if (!targetBlock || slotIndex < 0) {
      throw new Error(
        `SensorVisibilityAtlas (${this._size}×${this._size}) is full for tier ${tier}.`,
      );
    }

    targetBlock.slots[slotIndex] = true;
    targetBlock.usedCount++;

    const x = targetBlock.bx + (slotIndex % perAxis) * size;
    const y = targetBlock.by + Math.floor(slotIndex / perAxis) * size;

    const page = {
      key,
      tier,
      blockIndex: targetBlock.index,
      slotIndex,
      x,
      y,
      width: size,
      height: size,
      u0: x / this._size,
      v0: y / this._size,
      uSpan: size / this._size,
      vSpan: size / this._size,
      version: 0,
      cpuMirror: this._keepCpuMirror ? new Uint8Array(size * size * 4) : null,
    };

    this._pages.set(key, page);
    this._dirtyQueue.add(key);
    return page;
  }

  /**
   * Déplace une page vers un nouveau palier de résolution.
   *
   * @param {unknown} key
   * @param {0|1|2} newTier
   * @returns {object}
   */
  resize(key, newTier) {
    const existing = this._pages.get(key);
    if (!existing) {
      return this.allocate(key, newTier);
    }
    if (existing.tier === newTier) {
      return existing;
    }
    this.release(key);
    return this.allocate(key, newTier);
  }

  /**
   * Libère la page associée à `key` et recycle son macro-bloc s'il est vide.
   *
   * @param {unknown} key
   * @returns {boolean} `true` si la page existait.
   */
  release(key) {
    const page = this._pages.get(key);
    if (!page) {
      return false;
    }
    const block = this._blocks[page.blockIndex];
    block.slots[page.slotIndex] = false;
    block.usedCount--;
    if (block.usedCount === 0) {
      block.tier = -1;
      block.slots = null;
    }
    this._pages.delete(key);
    this._dirtyQueue.delete(key);
    return true;
  }

  getPage(key) {
    return this._pages.get(key) || null;
  }

  markDirty(key) {
    if (this._pages.has(key)) {
      this._dirtyQueue.add(key);
    }
  }

  /**
   * Extrait au plus `maxPages` pages sales à recalculer dans la frame courante.
   *
   * @param {number} [maxPages=Infinity]
   * @returns {object[]} Pages retirées de la file dirty.
   */
  takeDirtyBatch(maxPages = Infinity) {
    const batch = [];
    for (const key of this._dirtyQueue) {
      if (batch.length >= maxPages) {
        break;
      }
      const page = this._pages.get(key);
      if (page) {
        batch.push(page);
      }
      this._dirtyQueue.delete(key);
    }
    return batch;
  }

  /**
   * Téléverse un tampon `Uint8Array` `RGBA8` dans la sous-région de la page.
   *
   * @param {unknown} key
   * @param {Uint8Array} rgbaBytes Longueur `page.width * page.height * 4`.
   * @returns {object} Page mise à jour.
   */
  uploadPageBytes(key, rgbaBytes) {
    const page = this._pages.get(key);
    if (!page) {
      throw new Error("Cannot upload bytes to an unallocated atlas page.");
    }
    const expected = page.width * page.height * 4;
    if (
      !(rgbaBytes instanceof Uint8Array) ||
      rgbaBytes.byteLength !== expected
    ) {
      throw new Error(
        `Atlas page expects ${expected} RGBA8 bytes (received ${rgbaBytes?.byteLength}).`,
      );
    }

    if (page.cpuMirror) {
      page.cpuMirror.set(rgbaBytes);
    }

    if (this._texture && !this._texture.isDestroyed?.()) {
      const gl = getWebGl2Context(this._context);
      const glTexture = getNativeTextureHandle(this._texture);
      if (gl && glTexture) {
        gl.bindTexture(gl.TEXTURE_2D, glTexture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          page.x,
          page.y,
          page.width,
          page.height,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          rgbaBytes,
        );
        gl.bindTexture(gl.TEXTURE_2D, null);
      } else if (typeof this._texture.copyFrom === "function") {
        this._texture.copyFrom({
          source: {
            width: page.width,
            height: page.height,
            arrayBufferView: rgbaBytes,
          },
          xOffset: page.x,
          yOffset: page.y,
        });
      }
    }

    page.version++;
    this._dirtyQueue.delete(key);
    return page;
  }

  /**
   * Assembles a full `size × size × 4` RGBA8 CPU mirror from allocated pages
   * when `keepCpuMirror` is enabled, or returns `null` otherwise.
   *
   * @returns {Uint8Array|null}
   */
  getCpuMirrorBytes() {
    if (!this._keepCpuMirror) {
      return null;
    }
    const size = this.size;
    const totalBytes = size * size * 4;
    if (!this._fullCpuMirror || this._fullCpuMirror.byteLength !== totalBytes) {
      this._fullCpuMirror = new Uint8Array(totalBytes);
    }
    this._fullCpuMirror.fill(0);
    for (const page of this._pages.values()) {
      if (!page.cpuMirror) continue;
      for (let row = 0; row < page.height; row++) {
        const srcOff = row * page.width * 4;
        const dstOff = ((page.y + row) * size + page.x) * 4;
        this._fullCpuMirror.set(
          page.cpuMirror.subarray(srcOff, srcOff + page.width * 4),
          dstOff,
        );
      }
    }
    return this._fullCpuMirror;
  }

  /**
   * Téléverse une source image/canvas (ex. `OffscreenCanvas` WebGPU) dans la
   * sous-région de la page via `gl.texSubImage2D` (chemin GPU-to-GPU).
   *
   * @param {unknown} key
   * @param {OffscreenCanvas|HTMLCanvasElement|ImageBitmap} source
   * @returns {object} Page mise à jour.
   */
  uploadPageImageSource(key, source) {
    const page = this._pages.get(key);
    if (!page) {
      throw new Error(
        "Cannot upload image source to an unallocated atlas page.",
      );
    }
    if (!source) {
      throw new Error(
        "uploadPageImageSource requires a canvas or ImageBitmap.",
      );
    }

    if (this._texture && !this._texture.isDestroyed?.()) {
      const gl = getWebGl2Context(this._context);
      const glTexture = getNativeTextureHandle(this._texture);
      if (gl && glTexture) {
        gl.bindTexture(gl.TEXTURE_2D, glTexture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
        gl.texSubImage2D(
          gl.TEXTURE_2D,
          0,
          page.x,
          page.y,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          source,
        );
        gl.bindTexture(gl.TEXTURE_2D, null);
      } else if (typeof this._texture.copyFrom === "function") {
        this._texture.copyFrom({
          source,
          xOffset: page.x,
          yOffset: page.y,
        });
      }
    }

    page.version++;
    this._dirtyQueue.delete(key);
    return page;
  }

  getStats() {
    let freeBlocks = 0;
    const pagesByTier = { 0: 0, 1: 0, 2: 0 };
    for (let i = 0; i < this._blocks.length; i++) {
      const block = this._blocks[i];
      if (block.tier === -1) {
        freeBlocks++;
      } else {
        pagesByTier[block.tier] += block.usedCount;
      }
    }
    return {
      size: this._size,
      totalBlocks: this._blockCount,
      freeBlocks,
      usedBlocks: this._blockCount - freeBlocks,
      pageCount: this._pages.size,
      dirtyCount: this._dirtyQueue.size,
      pagesByTier,
    };
  }

  _destroyTexture() {
    if (this._texture && !this._texture.isDestroyed?.()) {
      this._texture.destroy();
    }
    this._texture = null;
  }

  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._destroyTexture();
    this._pages.clear();
    this._dirtyQueue.clear();
    this._blocks.length = 0;
    this._context = null;
  }
}
