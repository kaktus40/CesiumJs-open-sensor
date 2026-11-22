#!/usr/bin/env python3
"""Construit un fixture 3D Tiles local depuis la BDTOPO Express, sans PostGIS.

Le jeu produit est volontairement limité à un échantillon déterministe de
bâtiments situés dans l'emprise du tileset terrain du prototype
(``terrain/layer.json``). Les bâtiments les plus proches du centre de
simulation (``prototype/simulation.js``) sont retenus. L'option ``--all``
conserve tous les bâtiments de l'emprise.

Le format de sortie est du 3D Tiles 1.0 avec une tuile ``b3dm`` contenant un
glTF 2.0 non indexé. Aucune base de données, aucun service réseau et aucun
outil externe autre que GDAL, NumPy, Shapely et pyproj ne sont nécessaires.

Hypothèse verticale : les altitudes BDTOPO sont écrites telles quelles comme
hauteurs ellipsoïdiques. C'est la même convention que celle utilisée par
``scripts/build-terrain-tileset.py`` pour le relief local : les bâtiments et le
terrain du prototype restent donc alignés, sans grille géoïde à installer.

Usage :
    python3 scripts/build-tiles3d-fixture.py
    python3 scripts/build-tiles3d-fixture.py --max-buildings 500
    python3 scripts/build-tiles3d-fixture.py --all --output /tmp/tiles3d-complet
"""

from __future__ import annotations

import argparse
import heapq
import json
import math
import re
import struct
import sys
from pathlib import Path

import numpy as np
from osgeo import ogr, osr
from pyproj import CRS, Geod, Transformer
from shapely.geometry import Polygon
from shapely.ops import triangulate

FIXTURE_VERSION = 1
DEFAULT_SOURCE = (
    "/home/abdou/FourreTout/android/telephone/TIN/chargeurIGN/"
    "donnees_BDTOPO_EXPRESS/BATI0/batiment.gpkg"
)
DEFAULT_CENTER = (6.0303, 45.0553)
DEFAULT_MAX_BUILDINGS = 2000


def finite(value):
    """Renvoie ``value`` comme flottant fini, ou ``None``."""
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def read_terrain_bounds(path):
    with open(path, encoding="utf-8") as handle:
        layer = json.load(handle)
    bounds = tuple(float(value) for value in layer["bounds"])
    if len(bounds) != 4 or not (bounds[0] < bounds[2] and bounds[1] < bounds[3]):
        raise SystemExit(f"Emprise invalide dans {path}: {bounds}")
    return bounds


def read_simulation_center(path):
    source = path.read_text(encoding="utf-8")
    longitude = re.search(r"discCenterLongitude:\s*([-\d.]+)", source)
    latitude = re.search(r"discCenterLatitude:\s*([-\d.]+)", source)
    if longitude is None or latitude is None:
        return DEFAULT_CENTER
    return float(longitude.group(1)), float(latitude.group(1))


def spatial_reference(epsg):
    reference = osr.SpatialReference()
    reference.ImportFromEPSG(epsg)
    reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return reference


def bounds_as_layer_polygon(bounds, layer_srs):
    west, south, east, north = bounds
    ring = ogr.Geometry(ogr.wkbLinearRing)
    for longitude, latitude in (
        (west, south),
        (east, south),
        (east, north),
        (west, north),
        (west, south),
    ):
        ring.AddPoint_2D(longitude, latitude)
    polygon = ogr.Geometry(ogr.wkbPolygon)
    polygon.AddGeometry(ring)
    polygon.Transform(osr.CoordinateTransformation(spatial_reference(4326), layer_srs))
    return polygon


def feature_field(feature, name):
    try:
        return feature.GetField(name)
    except Exception:
        return None


def feature_centroid_lonlat(geometry, to_wgs84):
    centroid = geometry.Centroid()
    if centroid is None or centroid.IsEmpty():
        return None
    centroid.Transform(to_wgs84)
    longitude, latitude = centroid.GetX(), centroid.GetY()
    if not (math.isfinite(longitude) and math.isfinite(latitude)):
        return None
    return longitude, latitude


def iter_rings(geometry):
    try:
        geojson = json.loads(geometry.ExportToJson())
    except Exception:
        return
    kind = geojson.get("type")
    coordinates = geojson.get("coordinates", [])
    if kind == "Polygon":
        polygons = [coordinates]
    elif kind == "MultiPolygon":
        polygons = coordinates
    else:
        return
    for polygon in polygons:
        if not polygon:
            continue
        exterior = polygon[0]
        ring = []
        for point in exterior:
            if len(point) < 2:
                continue
            ring.append(
                (
                    float(point[0]),
                    float(point[1]),
                    finite(point[2]) if len(point) > 2 else None,
                )
            )
        if len(ring) > 1 and ring[0][:2] == ring[-1][:2]:
            ring.pop()
        if len(ring) >= 3:
            yield ring


def cross_2d(origin, first, second):
    return (first[0] - origin[0]) * (second[1] - origin[1]) - (
        first[1] - origin[1]
    ) * (second[0] - origin[0])


def building_triangles(feature):
    """Renvoie (triangles_lambert93, batch_id) pour un bâtiment.

    Chaque triangle est une liste de trois tuples ``(x, y, z)`` en EPSG:2154,
    avec ``z`` traité comme hauteur ellipsoïdique. Les toits proviennent de la
    géométrie 3D BDTOPO ; les murs descendent à ``altitude_minimale_sol``.
    """
    hauteur = finite(feature_field(feature, "hauteur"))
    toit = finite(feature_field(feature, "altitude_maximale_toit"))
    sol = finite(feature_field(feature, "altitude_minimale_sol"))

    rings = list(iter_rings(feature.geometry()))
    if not rings:
        return [], None

    roof_zs = [z for ring in rings for _, _, z in ring if z is not None]
    roof_fallback = toit
    if roof_fallback is None and sol is not None and hauteur is not None:
        roof_fallback = sol + hauteur
    if roof_fallback is None and roof_zs:
        roof_fallback = max(roof_zs)
    if roof_fallback is None:
        roof_fallback = 0.0

    base = sol
    if base is None and toit is not None and hauteur is not None:
        base = toit - hauteur
    if base is None and roof_zs and hauteur is not None:
        base = min(roof_zs) - hauteur
    if base is None:
        base = roof_fallback - (hauteur or 1.0)
    if hauteur is not None and hauteur > 0 and roof_fallback - base < 0.5:
        roof_fallback = base + hauteur

    identifier = feature_field(feature, "cleabs")
    if identifier is None:
        identifier = str(feature.GetFID())

    triangles = []
    for ring in rings:
        points = []
        for x, y, z in ring:
            if z is None:
                z = roof_fallback
            if z < base + 0.25:
                z = base + (hauteur if hauteur is not None and hauteur > 0.25 else 1.0)
            points.append((x, y, z))

        polygon = Polygon([(x, y) for x, y, _ in points])
        if not polygon.is_valid:
            polygon = polygon.buffer(0)
        if polygon.is_empty or polygon.geom_type != "Polygon":
            continue

        index_by_coordinate = {
            (round(x, 3), round(y, 3)): index
            for index, (x, y, _) in enumerate(points)
        }
        exterior = list(polygon.exterior.coords)[:-1]
        if len(exterior) < 3:
            continue

        faces = []
        for triangle in triangulate(polygon):
            representative = triangle.representative_point()
            if not polygon.covers(representative):
                continue
            indices = []
            for x, y in list(triangle.exterior.coords)[:-1]:
                index = index_by_coordinate.get((round(x, 3), round(y, 3)))
                if index is None:
                    indices = []
                    break
                indices.append(index)
            if len(indices) == 3:
                faces.append(indices)
        if not faces:
            # Dernier recours pour les emprises très simples : éventail.
            faces = [[0, index, index + 1] for index in range(1, len(points) - 1)]

        for indices in faces:
            i, j, k = indices
            if cross_2d(points[i], points[j], points[k]) < 0:
                j, k = k, j
            roof = [points[i], points[j], points[k]]
            triangles.append(roof)
            triangles.append([(x, y, base) for x, y, _ in reversed(roof)])
            for first, second in ((i, j), (j, k), (k, i)):
                x0, y0, z0 = points[first]
                x1, y1, z1 = points[second]
                triangles.append(
                    [(x0, y0, base), (x1, y1, base), (x1, y1, z1)]
                )
                triangles.append(
                    [(x0, y0, base), (x1, y1, z1), (x0, y0, z0)]
                )
    return triangles, str(identifier)


def select_features(layer, polygon, center, max_buildings, geod):
    layer.SetAttributeFilter("hauteur IS NOT NULL")
    layer.SetSpatialFilter(polygon)
    layer.ResetReading()

    heap = []
    selected = []
    for feature in layer:
        geometry = feature.geometry()
        centroid = feature_centroid_lonlat(geometry, select_features.to_wgs84)
        if centroid is None:
            continue
        distance = geod.inv(center[0], center[1], centroid[0], centroid[1])[2]
        item = (-distance, feature.GetFID(), feature.Clone())
        if max_buildings is None:
            selected.append(item)
        elif len(heap) < max_buildings:
            heapq.heappush(heap, item)
        elif distance < -heap[0][0]:
            heapq.heapreplace(heap, item)

    if max_buildings is None:
        selected.sort(key=lambda item: (item[0], item[1]))
    else:
        selected = sorted(heap, key=lambda item: (-item[0], item[1]))
    return [(item[2], -item[0]) for item in selected]


def pad(data, fill=b" ", alignment=8):
    remainder = len(data) % alignment
    return data if remainder == 0 else data + fill * (alignment - remainder)


def build_glb(positions, normals, batch_ids, batch_length):
    """Écrit un GLB 2.0 non indexé avec attributs POSITION/NORMAL/_BATCHID."""
    count = len(positions)
    if count == 0:
        raise SystemExit("Aucun triangle à écrire")

    positions_f32 = np.ascontiguousarray(positions, dtype="<f4")
    normals_f32 = np.ascontiguousarray(normals, dtype="<f4")
    id_dtype = "<u2" if batch_length < 65536 else "<u4"
    batch_u32 = np.ascontiguousarray(batch_ids, dtype=id_dtype)
    component_type = 5123 if id_dtype == "<u2" else 5125

    buffers = [positions_f32.tobytes(), normals_f32.tobytes(), batch_u32.tobytes()]
    offsets = []
    offset = 0
    for buffer in buffers:
        offsets.append(offset)
        offset += len(buffer)
    binary = pad(b"".join(buffers), b"\0", 4)

    minimum = positions_f32.min(axis=0).tolist()
    maximum = positions_f32.max(axis=0).tolist()
    gltf = {
        "asset": {
            "version": "2.0",
            "generator": "scripts/build-tiles3d-fixture.py",
        },
        "extensionsUsed": ["KHR_materials_unlit"],
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": "BDTOPO buildings"}],
        "meshes": [
            {
                "name": "Buildings",
                "primitives": [
                    {
                        "attributes": {
                            "POSITION": 0,
                            "NORMAL": 1,
                            "_BATCHID": 2,
                        },
                        "material": 0,
                        "mode": 4,
                    }
                ],
            }
        ],
        "materials": [
            {
                "name": "BDTOPO white model",
                "doubleSided": True,
                # Matériau non éclairé : le shader PBR coûteux est inutile pour
                # un fixture de contexte et ralentit fortement les rendus
                # logiciels (SwiftShader) utilisés par les tests.
                "extensions": {"KHR_materials_unlit": {}},
                "pbrMetallicRoughness": {
                    "baseColorFactor": [0.76, 0.78, 0.8, 1.0],
                },
            }
        ],
        "buffers": [{"byteLength": len(binary)}],
        "bufferViews": [
            {
                "buffer": 0,
                "byteOffset": offsets[0],
                "byteLength": len(buffers[0]),
                "target": 34962,
            },
            {
                "buffer": 0,
                "byteOffset": offsets[1],
                "byteLength": len(buffers[1]),
                "target": 34962,
            },
            {
                "buffer": 0,
                "byteOffset": offsets[2],
                "byteLength": len(buffers[2]),
                "target": 34962,
            },
        ],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": count,
                "type": "VEC3",
                "min": minimum,
                "max": maximum,
            },
            {
                "bufferView": 1,
                "componentType": 5126,
                "count": count,
                "type": "VEC3",
            },
            {
                "bufferView": 2,
                "componentType": component_type,
                "count": count,
                "type": "SCALAR",
            },
        ],
    }
    json_chunk = pad(
        json.dumps(gltf, separators=(",", ":"), ensure_ascii=False).encode("utf-8"),
        b" ",
        4,
    )
    chunks = (
        struct.pack("<I", len(json_chunk))
        + b"JSON"
        + json_chunk
        + struct.pack("<I", len(binary))
        + b"BIN\0"
        + binary
    )
    length = 12 + len(chunks)
    return b"glTF" + struct.pack("<II", 2, length) + chunks


def build_b3dm(glb, identifiers):
    feature_json = pad(
        json.dumps({"BATCH_LENGTH": len(identifiers)}, separators=(",", ":")).encode(),
        b" ",
        8,
    )
    batch_json = pad(
        json.dumps({"id": identifiers}, ensure_ascii=False, separators=(",", ":")).encode(),
        b" ",
        8,
    )
    body = feature_json + batch_json + glb
    length = 28 + len(body)
    header = struct.pack(
        "<4sIIIIII",
        b"b3dm",
        1,
        length,
        len(feature_json),
        0,
        len(batch_json),
        0,
    )
    return header + body


def box_from_points(points):
    minimum = points.min(axis=0)
    maximum = points.max(axis=0)
    center = (minimum + maximum) / 2.0
    half = (maximum - minimum) / 2.0
    return [
        *center.tolist(),
        half[0],
        0.0,
        0.0,
        0.0,
        half[1],
        0.0,
        0.0,
        0.0,
        half[2],
    ]


def transform_to_tiles(local_z_up):
    """Convertit des coordonnées locales Z-up en sommets glTF Y-up.

    ``local_z_up`` est déjà exprimé relativement à l'origine du tileset : la
    translation ECEF est portée par ``root.transform``, il ne faut donc pas la
    soustraire une seconde fois ici. Cesium applique la rotation Y-up → Z-up au
    modèle. On stocke donc ``(x, z, -y)`` pour retrouver ``(x, y, z)`` après
    cette rotation.
    """
    return np.column_stack(
        [local_z_up[:, 0], local_z_up[:, 2], -local_z_up[:, 1]]
    ).astype(np.float32)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", default=DEFAULT_SOURCE, help="GeoPackage BDTOPO")
    parser.add_argument("--layer-name", default="batiment")
    parser.add_argument(
        "--layer",
        default="terrain/layer.json",
        help="layer.json dont l'emprise définit la sélection",
    )
    parser.add_argument(
        "--simulation",
        default="prototype/simulation.js",
        help="fichier contenant le centre de simulation",
    )
    parser.add_argument(
        "--output", default="terrain/3dtiles", help="dossier de sortie 3D Tiles"
    )
    parser.add_argument(
        "--max-buildings",
        type=int,
        default=DEFAULT_MAX_BUILDINGS,
        help="nombre maximal de bâtiments retenus (défaut 2000)",
    )
    parser.add_argument(
        "--all", action="store_true", help="conserver tous les bâtiments de l'emprise"
    )
    args = parser.parse_args()

    root = Path(__file__).resolve().parent.parent
    layer_path = Path(args.layer)
    simulation_path = Path(args.simulation)
    if not layer_path.is_absolute():
        layer_path = root / layer_path
    if not simulation_path.is_absolute():
        simulation_path = root / simulation_path
    bounds = read_terrain_bounds(layer_path)
    center = read_simulation_center(simulation_path)
    limit = None if args.all else args.max_buildings
    if limit is not None and limit <= 0:
        raise SystemExit("--max-buildings doit être positif, ou utiliser --all")

    ogr.UseExceptions()
    dataset = ogr.Open(args.source, 0)
    if dataset is None:
        raise SystemExit(f"Impossible d'ouvrir {args.source}")
    layer = dataset.GetLayerByName(args.layer_name)
    if layer is None:
        raise SystemExit(
            f"Couche {args.layer_name!r} absente de {args.source}"
        )

    layer_srs = layer.GetSpatialRef().Clone()
    layer_srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    to_wgs84 = osr.CoordinateTransformation(layer_srs, spatial_reference(4326))
    select_features.to_wgs84 = to_wgs84
    geod = Geod(ellps="WGS84")
    polygon = bounds_as_layer_polygon(bounds, layer_srs)
    selected = select_features(layer, polygon, center, limit, geod)
    if not selected:
        raise SystemExit("Aucun bâtiment retenu dans l'emprise")
    dataset = None

    to_ecef = Transformer.from_crs(
        CRS.from_epsg(2154), CRS.from_epsg(4978), always_xy=True
    )
    origin_ecef = np.asarray(
        Transformer.from_crs(CRS.from_epsg(4326), CRS.from_epsg(4978), always_xy=True)
        .transform(center[0], center[1], 0.0),
        dtype=np.float64,
    )

    local_parts = []
    identifiers = []
    batch_ids = []
    for feature, _distance in selected:
        triangles, identifier = building_triangles(feature)
        if not triangles:
            continue
        local_parts.append(np.asarray(triangles, dtype=np.float64))
        identifiers.append(identifier)
        batch_ids.extend([len(identifiers) - 1] * len(triangles))
    if not local_parts:
        raise SystemExit("Aucune géométrie exploitable dans la sélection")

    local_z_up = np.concatenate(local_parts, axis=0).reshape(-1, 3)
    ecef_x, ecef_y, ecef_z = to_ecef.transform(
        local_z_up[:, 0], local_z_up[:, 1], local_z_up[:, 2]
    )
    local = np.column_stack([ecef_x, ecef_y, ecef_z]) - origin_ecef

    vertices = local.reshape(-1, 3, 3)
    normals_local = np.cross(vertices[:, 1] - vertices[:, 0], vertices[:, 2] - vertices[:, 0])
    lengths = np.linalg.norm(normals_local, axis=1)
    lengths[lengths == 0] = 1.0
    normals_local /= lengths[:, None]
    normals_local = np.repeat(normals_local, 3, axis=0)

    positions = transform_to_tiles(local)
    normals = transform_to_tiles(normals_local)
    glb = build_glb(positions, normals, np.asarray(batch_ids), len(identifiers))
    b3dm = build_b3dm(glb, identifiers)

    output = Path(args.output)
    if not output.is_absolute():
        output = root / output
    output.mkdir(parents=True, exist_ok=True)
    (output / "buildings.b3dm").write_bytes(b3dm)

    transform = [
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        *origin_ecef.tolist(),
        1.0,
    ]
    tileset = {
        "asset": {
            "version": "1.0",
            "tilesetVersion": f"fixture-{FIXTURE_VERSION}",
            "gltfUpAxis": "Y",
        },
        "geometricError": 250.0,
        "root": {
            "boundingVolume": {"box": box_from_points(local)},
            "geometricError": 0.0,
            "refine": "ADD",
            "transform": transform,
            "content": {"uri": "buildings.b3dm"},
        },
    }
    (output / "tileset.json").write_text(
        json.dumps(tileset, indent=2) + "\n", encoding="utf-8"
    )

    manifest = {
        "version": FIXTURE_VERSION,
        "generator": "scripts/build-tiles3d-fixture.py",
        "source": str(args.source),
        "sourceLayer": args.layer_name,
        "terrainLayer": str(layer_path),
        "terrainBounds": list(bounds),
        "selection": {
            "centerLongitude": center[0],
            "centerLatitude": center[1],
            "maxBuildings": limit,
            "selected": len(identifiers),
            "criterion": "distance geodesique au centre de simulation",
            "firstIds": identifiers[:5],
        },
        "geometry": {
            "triangles": len(batch_ids),
            "roof": "géométrie 3D BDTOPO",
            "base": "altitude_minimale_sol",
        },
        "verticalReference": (
            "Altitudes BDTOPO écrites comme hauteurs ellipsoïdiques, "
            "comme le relief de terrain/layer.json"
        ),
        "tiles": ["tileset.json", "buildings.b3dm"],
    }
    (output / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    print(
        f"{len(identifiers)} bâtiments, {len(batch_ids)} triangles, "
        f"{len(b3dm) / 1e6:.2f} Mo → {output}",
        file=sys.stderr,
    )


if __name__ == "__main__":
    main()
