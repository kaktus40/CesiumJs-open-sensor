# Sensor Catalog & Volumetric Analysis — `cesiumjs-open-sensor`

This guide showcases all **17 static sensor configurations** and volumetric occlusion analysis available in `cesiumjs-open-sensor` (live prototype: `/prototype/catalog.html`).

---

## 1. Complete Static Sensor Catalog

![All 17 static sensor configurations rendered in 1 instanced DrawCommand](screenshots/catalog-footprint.png)

### Geometric & Spherical Volumes

| Factory                              | Projection                   | Key Parameters                                                                                   | Typical Use Case                                                |
| ------------------------------------ | ---------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `DetailedSensor.conic()`             | `"angular"`                  | `outerHalfAngle`, `innerHalfAngle`, `minimumClockAngle`, `maximumClockAngle`                     | Circular radar cones and partial azimuthal wedges.              |
| `DetailedSensor.rectangular()`       | `"angular"`                  | `xHalfAngle`, `yHalfAngle`, `samplesPerSide`                                                     | Optical/IR camera frustums and rectangular beams.               |
| `DetailedSensor.elliptical()`        | `"angular"`                  | `xHalfAngle`, `yHalfAngle`, `samples`                                                            | Smooth oval radar and optical beams.                            |
| `DetailedSensor.fanBeam()` / `sar()` | `"angular"`                  | `horizontalHalfAngle`, `verticalHalfAngle`, `innerVerticalHalfAngle`, `azimuth`, `tilt`          | SAR satellite swaths and coastal/airport fan radars.            |
| `DetailedSensor.torus()`             | `"octahedral"`               | `verticalHalfAngle`, `elevationMin`, `elevationMax`, `minimumClockAngle`, `maximumClockAngle`    | 360° or sectorial surveillance rings (`TorusSensor`).           |
| `DetailedSensor.lidar()`             | `"octahedral"`               | `lowerHalfAngle`, `upperHalfAngle`, `minimumClockAngle`, `maximumClockAngle`                     | 3D LiDAR scanners (`[-15°, +15°] × 360°`).                      |
| `DetailedSensor.dome()`              | `"octahedral"`               | `outerHalfAngle` (`(0, π]`), `innerHalfAngle`                                                    | Hemispherical, wide-angle, or full-sphere sensors.              |
| `DetailedSensor.scanningPair()`      | `"octahedral"` + `"angular"` | `fovHorizontalHalfAngle`, `fovVerticalHalfAngle`, `forVerticalHalfAngle`, `updateScan(az, tilt)` | Rotating radar / gimbal Field-of-Regard + active Field-of-View. |

### RF & Telecom Antenna Factories

| Factory                                 | Projection                   | Highlights                                                                        |
| --------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------- |
| `DetailedSensor.antenna()`              | `"angular"`                  | Sectoral panel with main lobe, side lobes, and rear null.                         |
| `DetailedSensor.omni()`                 | `"octahedral"`               | Seamless 360° omnidirectional emitter (`octEncode`/`octDecode`).                  |
| `DetailedSensor.beamforming()`          | `"angular"` / `"octahedral"` | 5G Massive MIMO / AESA scanning envelope.                                         |
| `DetailedSensor.parabolic()`            | `"angular"`                  | Narrow pencil beam or point-to-point `(origin, target)` microwave/satellite link. |
| `DetailedSensor.bidirectional()`        | `"octahedral"`               | Back-to-back / V-shaped dual lobes (tunnels, railways, highways).                 |
| `DetailedSensor.yagi()`                 | `"angular"`                  | Directional Yagi / log-periodic with multiple side lobes.                         |
| `DetailedSensor.cardioid()`             | `"octahedral"`               | Wide `> 180°` directional pattern with rear null (FM / DAB+ / coastal).           |
| `DetailedSensor.fromRadiationPattern()` | auto                         | Measured manufacturer H + V attenuation tables (MSI / NSMA style).                |

|                 360° Omnidirectional (`omni`, Octahedral)                 |          Physical $r^2$ Attenuation (`attenuationRadius`)          |
| :-----------------------------------------------------------------------: | :----------------------------------------------------------------: |
| ![360° omnidirectional octahedral antenna](screenshots/antennes-omni.png) | ![RF antenna r² attenuation](screenshots/antennes-attenuation.png) |

---

## 2. Occluded Volume Calculation ($\text{m}^3$)

`sensor.computeVolume()` and `manager.computeSensorVolume(sensor)` integrate spherical volume directly over the sensor's VRAM Mega-Atlas page (`RGBA8`), guaranteeing **zero divergence** with the 3D rendered volume:

```js
const stats = await manager.computeSensorVolume(sensor);
// Example output on an occluded rectangular pyramid:
// {
//   theoreticalVolume: 3577240000, // ~3577.24 M m³ (unoccluded)
//   visibleVolume:      719050000, // ~719.05 M m³ (free line-of-sight)
//   occludedVolume:    2858190000, // ~2858.19 M m³ (blocked by terrain/walls)
//   occludedRatio:          0.799, // 79.9% occluded
//   texelCount:             65536,
//   occludedTexelCount:     52360,
// }
```
