# 100% Self-Hosted Stack (`cesiumjs-gdal-gpu-tiler` + `cesiumjs-open-sensor`)

Pair `cesiumjs-open-sensor` with **[`cesiumjs-gdal-gpu-tiler`](https://github.com/kaktus40/cesiumjs-gdal-gpu-tiler)** to run **exact GPU viewshed, RF coverage, and shadow-zone analysis** over your own self-hosted terrain and buildings—with **zero Cesium ion dependency**.

---

## 1. End-to-End Pipeline

1. **Tile locally** with [`cesiumjs-gdal-gpu-tiler`](https://github.com/kaktus40/cesiumjs-gdal-gpu-tiler):
   - 1 m `quantized-mesh-1.0` terrain tiles
   - OGC 3D Tiles 1.1 (`b3dm` / `glb`) building tilesets
2. **Stream into open-source CesiumJS** and attach directly to `SensorManager`:

```js
const terrainProvider = await Cesium.CesiumTerrainProvider.fromUrl(
  "https://your-server.example/terrain/",
);
viewer.terrainProvider = terrainProvider;

const buildings = await Cesium.Cesium3DTileset.fromUrl(
  "https://your-server.example/3dtiles/tileset.json",
);
viewer.scene.primitives.add(buildings);

const manager = new SensorManager(viewer.scene, {
  terrain: terrainProvider,
  tilesets: [buildings],
  renderMode: RENDER_MODE.VIEWSHED,
});
await manager.initializeGpu();
```

---

## 2. Visual Results (Terrain Hi-Z + 3D Tiles LBVH)

|                     Exact 3D Tiles + Terrain Occlusion                      |           Vectorized Shadow-Zone Polygons (with Holes)           |
| :-------------------------------------------------------------------------: | :--------------------------------------------------------------: |
| ![3D Tiles and Alpine terrain occlusion](screenshots/pylones-occlusion.png) | ![Vectorized shadow zones](screenshots/pylones-shadow-zones.png) |
