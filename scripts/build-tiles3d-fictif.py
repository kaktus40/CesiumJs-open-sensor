#!/usr/bin/env python3
"""Construit un fixture 3D Tiles fictif : dix tours alignées derrière le mur.

Le jeu remplace le fixture BDTOPO livré précédemment. Il est volontairement
synthétique, déterministe et minuscule (120 triangles) pour servir de repère
visuel et de fixture de chargement dans le prototype.

Géométrie (repère ENU relatif au centre de simulation) :

- le mur du prototype est centré à ``buildingDistance`` (1 200 m) du centre,
  perpendiculairement à son azimut, et haut de ``buildingHeight`` (2 000 m) ;
- les dix bâtiments forment une rangée **parallèle au mur**, à
  ``WALL_CLEARANCE`` (5 000 m) au-delà de celui-ci : ils sont donc bien de
  l'autre côté du mur par rapport à la cible située à l'origine ;
- chaque bâtiment mesure 1 000 m de large le long du mur, 1 000 m de
  profondeur et ``2 * buildingHeight`` = 4 000 m de haut, base à 0 m.

L'azimut du mur dépend du nombre de pylônes. La valeur par défaut (0°) correspond
à la scène par défaut (100 pylônes) et aux scènes d'un seul pylône ; l'option
``--wall-bearing`` permet de régénérer le fixture pour une autre scène.

Le format de sortie reste du 3D Tiles 1.0 avec une tuile b3dm contenant un glTF
2.0 non indexé, afin de ne rien changer au chargement dans le prototype.

Usage :
    python3 scripts/build-tiles3d-fictif.py
    python3 scripts/build-tiles3d-fictif.py --wall-bearing 14
    python3 scripts/build-tiles3d-fictif.py --output /tmp/tiles3d-fictif
"""

from __future__ import annotations

import argparse
import json
import math
import struct
import sys
from pathlib import Path

import numpy as np
from pyproj import Transformer

FIXTURE_VERSION = 2
DEFAULT_CENTER = (6.0303, 45.0553)
# Valeurs de SIMULATION dans prototype/simulation.js.
DEFAULT_WALL_DISTANCE = 1200.0
DEFAULT_WALL_HEIGHT = 2000.0
DEFAULT_WALL_BEARING_DEG = 0.0
WALL_CLEARANCE = 5000.0
BUILDING_COUNT = 10
BUILDING_WIDTH = 1000.0
BUILDING_DEPTH = 1000.0
BUILDING_SPACING = 1200.0
BUILDING_HEIGHT = 2.0 * DEFAULT_WALL_HEIGHT
BUILDING_BASE_HEIGHT = 0.0


def pad(data, fill=b" ", alignment=8):
    remainder = len(data) % alignment
    return data if remainder == 0 else data + fill * (alignment - remainder)


def build_glb(positions, normals, batch_ids, batch_length):
    """Écrit un GLB 2.0 non indexé avec POSITION/NORMAL/_BATCHID."""
    count = len(positions)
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

    gltf = {
        "asset": {
            "version": "2.0",
            "generator": "scripts/build-tiles3d-fictif.py",
        },
        "extensionsUsed": ["KHR_materials_unlit"],
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": "Dix tours fictives"}],
        "meshes": [
            {
                "name": "Fictional buildings",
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
                "name": "Fictive tower",
                "doubleSided": True,
                "extensions": {"KHR_materials_unlit": {}},
                "pbrMetallicRoughness": {
                    "baseColorFactor": [0.9, 0.62, 0.24, 1.0],
                },
            }
        ],
        "buffers": [{"byteLength": len(binary)}],
        "bufferViews": [
            {
                "buffer": 0,
                "byteOffset": offsets[index],
                "byteLength": len(buffer),
                "target": 34962,
            }
            for index, buffer in enumerate(buffers)
        ],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": count,
                "type": "VEC3",
                "min": positions_f32.min(axis=0).tolist(),
                "max": positions_f32.max(axis=0).tolist(),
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
    return b"glTF" + struct.pack("<II", 2, 12 + len(chunks)) + chunks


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
    header = struct.pack(
        "<4sIIIIII",
        b"b3dm",
        1,
        28 + len(body),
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
        half[0], 0.0, 0.0,
        0.0, half[1], 0.0,
        0.0, 0.0, half[2],
    ]


def enu_to_ecef_offsets(enu, enu_to_ecef):
    """Convertit des offsets ENU (est, nord, haut) en offsets ECEF.

    ``root.transform`` porte uniquement la translation vers l'origine : les
    sommets glTF doivent donc être exprimés dans le repère ECEF, pas en ENU brut.
    Sans cette rotation, un décalage de 5 km vers le nord placerait les tours
    à plusieurs kilomètres sous la surface et elles resteraient invisibles.
    """
    return enu @ enu_to_ecef.T


def make_enu_rotation(longitude, latitude):
    """Matrice dont les colonnes sont les axes est, nord et haut en ECEF."""
    lon = math.radians(longitude)
    lat = math.radians(latitude)
    sin_lon, cos_lon = math.sin(lon), math.cos(lon)
    sin_lat, cos_lat = math.sin(lat), math.cos(lat)
    east = [-sin_lon, cos_lon, 0.0]
    north = [-sin_lat * cos_lon, -sin_lat * sin_lon, cos_lat]
    up = [cos_lat * cos_lon, cos_lat * sin_lon, sin_lat]
    return np.asarray(np.column_stack([east, north, up]), dtype=np.float64)


def transform_to_tiles(local_z_up):
    """Convertit des offsets ECEF Z-up en sommets glTF Y-up.

    Cesium applique la rotation Y-up → Z-up au modèle : on stocke ``(x, z, -y)``
    pour retrouver ``(x, y, z)`` après cette rotation. La translation ECEF est
    déjà portée par ``root.transform``, elle ne doit pas être soustraite ici.
    """
    return np.column_stack(
        [local_z_up[:, 0], local_z_up[:, 2], -local_z_up[:, 1]]
    ).astype(np.float32)


def building_triangles(center_east, center_north, bearing_deg):
    """Renvoie les douze triangles d'une boîte alignée sur le mur."""
    theta = math.radians(bearing_deg)
    cos_t, sin_t = math.cos(theta), math.sin(theta)

    # u suit la direction du mur, v s'en éloigne vers l'extérieur.
    u0 = -BUILDING_WIDTH / 2.0
    u1 = BUILDING_WIDTH / 2.0
    v0 = -BUILDING_DEPTH / 2.0
    v1 = BUILDING_DEPTH / 2.0
    z0 = BUILDING_BASE_HEIGHT
    z1 = z0 + BUILDING_HEIGHT

    def corner(u, v, z):
        return (
            center_east + u * cos_t + v * sin_t,
            center_north - u * sin_t + v * cos_t,
            z,
        )

    corners = {
        "a": corner(u0, v0, z0),
        "b": corner(u1, v0, z0),
        "c": corner(u1, v1, z0),
        "d": corner(u0, v1, z0),
        "A": corner(u0, v0, z1),
        "B": corner(u1, v0, z1),
        "C": corner(u1, v1, z1),
        "D": corner(u0, v1, z1),
    }
    quads = [
        ("A", "B", "C", "D"),  # toit
        ("d", "c", "b", "a"),  # sol
        ("a", "b", "B", "A"),  # côté intérieur
        ("c", "d", "D", "C"),  # côté extérieur
        ("d", "a", "A", "D"),
        ("b", "c", "C", "B"),
    ]
    triangles = []
    for first, second, third, fourth in quads:
        p0, p1, p2, p3 = (corners[name] for name in (first, second, third, fourth))
        triangles.extend(((p0, p1, p2), (p0, p2, p3)))
    return triangles


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--center",
        nargs=2,
        type=float,
        metavar=("LON", "LAT"),
        default=list(DEFAULT_CENTER),
        help="centre de simulation (longitude, latitude)",
    )
    parser.add_argument(
        "--wall-distance",
        type=float,
        default=DEFAULT_WALL_DISTANCE,
        help="distance du mur à la cible, en mètres (défaut 1200)",
    )
    parser.add_argument(
        "--wall-height",
        type=float,
        default=DEFAULT_WALL_HEIGHT,
        help="hauteur du mur, en mètres (défaut 2000)",
    )
    parser.add_argument(
        "--wall-bearing",
        type=float,
        default=DEFAULT_WALL_BEARING_DEG,
        help="azimut du mur en degrés (défaut 0, scène à 100 pylônes)",
    )
    parser.add_argument(
        "--clearance",
        type=float,
        default=WALL_CLEARANCE,
        help="distance entre le mur et la rangée de bâtiments (défaut 5000)",
    )
    parser.add_argument(
        "--output", default="terrain/3dtiles", help="dossier de sortie 3D Tiles"
    )
    args = parser.parse_args()

    if args.wall_distance <= 0 or args.clearance <= 0 or args.wall_height <= 0:
        raise SystemExit("Les distances et la hauteur du mur doivent être positives")

    root = Path(__file__).resolve().parent.parent
    output = Path(args.output)
    if not output.is_absolute():
        output = root / output

    longitude, latitude = args.center
    enu_to_ecef = make_enu_rotation(longitude, latitude)
    origin_ecef = np.asarray(
        Transformer.from_crs("EPSG:4326", "EPSG:4978", always_xy=True).transform(
            longitude, latitude, 0.0
        ),
        dtype=np.float64,
    )

    theta = math.radians(args.wall_bearing)
    normal_east, normal_north = math.sin(theta), math.cos(theta)
    tangent_east, tangent_north = math.cos(theta), -math.sin(theta)
    row_distance = args.wall_distance + args.clearance

    local_parts = []
    identifiers = []
    batch_ids = []
    centers = []
    for index in range(BUILDING_COUNT):
        offset = (index - (BUILDING_COUNT - 1) / 2.0) * BUILDING_SPACING
        east = row_distance * normal_east + offset * tangent_east
        north = row_distance * normal_north + offset * tangent_north
        centers.append((east, north))
        triangles = building_triangles(east, north, args.wall_bearing)
        local_parts.append(np.asarray(triangles, dtype=np.float64))
        identifiers.append(f"BATIMENT_FICTIF_{index + 1:02d}")
        # `triangles` contient des triplets de sommets : un batch id par sommet.
        batch_ids.extend([index] * len(triangles) * 3)

    local_z_up = np.concatenate(local_parts, axis=0).reshape(-1, 3)
    local = enu_to_ecef_offsets(local_z_up, enu_to_ecef)

    vertices = local.reshape(-1, 3, 3)
    normals_local = np.cross(
        vertices[:, 1] - vertices[:, 0], vertices[:, 2] - vertices[:, 0]
    )
    lengths = np.linalg.norm(normals_local, axis=1)
    lengths[lengths == 0] = 1.0
    normals_local /= lengths[:, None]
    normals_local = np.repeat(normals_local, 3, axis=0)

    positions = transform_to_tiles(local)
    normals = transform_to_tiles(normals_local)
    glb = build_glb(positions, normals, np.asarray(batch_ids), len(identifiers))
    b3dm = build_b3dm(glb, identifiers)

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
            "tilesetVersion": f"fiction-{FIXTURE_VERSION}",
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
        "generator": "scripts/build-tiles3d-fictif.py",
        "kind": "fictif",
        "center": {"longitude": longitude, "latitude": latitude},
        "wall": {
            "distanceFromTarget": args.wall_distance,
            "bearingDeg": args.wall_bearing,
            "height": args.wall_height,
            "clearance": args.clearance,
        },
        "selection": {
            "count": BUILDING_COUNT,
            "ids": identifiers,
            "side": "au-delà du mur, opposé à la cible",
            "alignment": "rangée parallèle au mur",
        },
        "geometry": {
            "width": BUILDING_WIDTH,
            "depth": BUILDING_DEPTH,
            "height": BUILDING_HEIGHT,
            "heightRatioToWall": BUILDING_HEIGHT / args.wall_height,
            "baseHeight": BUILDING_BASE_HEIGHT,
            "spacing": BUILDING_SPACING,
            "centers": centers,
            "triangles": len(batch_ids) // 3,
        },
        "verticalReference": "Hauteurs ellipsoïdiques, base à 0 m.",
        "tiles": ["tileset.json", "buildings.b3dm"],
    }
    (output / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    print(
        f"{BUILDING_COUNT} bâtiments fictifs, {len(batch_ids) // 3} triangles, "
        f"{len(b3dm) / 1e3:.1f} ko → {output}",
        file=sys.stderr,
    )


if __name__ == "__main__":
    main()
