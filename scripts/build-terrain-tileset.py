#!/usr/bin/env python3
"""Génère un tileset terrain lisible par CesiumTerrainProvider.

Deux formats de tuiles `{z}/{x}/{y}.terrain` sont disponibles dans le schéma
géodésique global (2 tuiles en longitude au niveau 0, indexation TMS) :

* `quantized-mesh` (défaut visé pour Cesium) : maillage RTIN produit par
  `pymartini` (portage Python de Martini) puis encodé par
  `quantized-mesh-encoder` (spec CesiumGS/quantized-mesh-1.0 : en-tête ECEF,
  sommets quantifiés en zigzag-delta, indices high-water-mark, listes de bords
  que Cesium utilise pour coudre les jupes). `layer.json` annonce
  `"format": "quantized-mesh-1.0"`.

* `heightmap` : `65 × 65` hauteurs en uint16 petit-boutiste, **ligne 0 au
  nord**, puis **un octet `childTileMask`**, puis un masque d'eau. Cesium active
  systématiquement le masque d'eau pour les tuiles heightmap ; on écrit un
  masque d'un octet à zéro (tuile entièrement terrestre), que le parseur accepte
  sans allouer de texture. Encodage `encoded = (hauteur + 1000) × 5`, borné à
  [0, 65535].

La source peut être un GeoTIFF unique ou un dossier (parcouru récursivement)
de dalles GeoTIFF, dans n'importe quel CRS : les dalles sont mosaïquées et
rééchantillonnées en EPSG:4326 avant la découpe en tuiles.

Dépendances du format quantized-mesh (à installer dans un venv local) :
    python3 -m venv --system-site-packages .venv
    .venv/bin/pip install pymartini quantized-mesh-encoder
    .venv/bin/python scripts/build-terrain-tileset.py source terrain \
        --center 6.2,45.0 --size-km 100 --format quantized-mesh

Usage (heightmap) :
    python3 scripts/build-terrain-tileset.py dossier_ou_geotiff terrain \
        --center 6.2,45.0 --size-km 100 --name "Alpes"
"""

import argparse
import json
import math
import os
import shutil
import struct
import sys
import tempfile

import numpy as np
from osgeo import gdal, osr

try:
    import quantized_mesh_encoder
    from pymartini import Martini, rescale_positions
except ImportError:  # le format heightmap n'en a pas besoin
    quantized_mesh_encoder = None
    Martini = None
    rescale_positions = None

TILE_SIZE = 65
HEIGHT_SCALE = 0.2
HEIGHT_OFFSET = -1000.0
ENCODED_MAX = 65535
NODATA = -99999.0


def wgs84():
    srs = osr.SpatialReference()
    srs.ImportFromEPSG(4326)
    srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return srs


def open_dataset(path):
    dataset = gdal.Open(path)
    if dataset is None:
        raise SystemExit(f"Impossible d'ouvrir {path}")
    return dataset


def source_files(source):
    """Liste les GeoTIFF d'une source (fichier unique ou dossier récursif)."""
    if os.path.isfile(source):
        return [source]
    if not os.path.isdir(source):
        raise SystemExit(f"Source introuvable : {source}")
    files = []
    for directory, _, names in os.walk(source):
        for name in sorted(names):
            if name.lower().endswith((".tif", ".tiff")):
                files.append(os.path.join(directory, name))
    files.sort()
    if not files:
        raise SystemExit(f"Aucun GeoTIFF trouvé sous {source}")
    return files


def source_srs(dataset, default_epsg):
    """CRS d'un GeoTIFF ; les dalles BD ALTI sont livrées sans projection."""
    projection = dataset.GetProjection()
    srs = (
        osr.SpatialReference(wkt=projection)
        if projection
        else osr.SpatialReference()
    )
    if not projection:
        srs.ImportFromEPSG(default_epsg)
    srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return srs


def dataset_wgs84_extent(dataset, default_epsg):
    """Emprise d'un GeoTIFF en degrés WGS84."""
    if not dataset.GetGeoTransform():
        return None
    transform = osr.CoordinateTransformation(
        source_srs(dataset, default_epsg), wgs84()
    )
    geotransform = dataset.GetGeoTransform()
    columns, rows = dataset.RasterXSize, dataset.RasterYSize
    corners = [
        transform.TransformPoint(
            geotransform[0] + column * geotransform[1] + row * geotransform[2],
            geotransform[3] + column * geotransform[4] + row * geotransform[5],
        )
        for column, row in ((0, 0), (columns, 0), (columns, rows), (0, rows))
    ]
    longitudes = [corner[0] for corner in corners]
    latitudes = [corner[1] for corner in corners]
    return (
        min(longitudes),
        min(latitudes),
        max(longitudes),
        max(latitudes),
    )


def intersects(first, second, margin=1e-6):
    return not (
        first[2] < second[0] + margin
        or first[0] > second[2] - margin
        or first[3] < second[1] + margin
        or first[1] > second[3] - margin
    )


def pixel_size_meters(dataset, default_epsg):
    """Taille d'un pixel en mètres (approchée pour les CRS géographiques)."""
    geotransform = dataset.GetGeoTransform()
    width = abs(geotransform[1])
    height = abs(geotransform[5])
    srs = source_srs(dataset, default_epsg)
    if srs.IsProjected():
        units = srs.GetLinearUnits() or 1.0
        return width * units, height * units
    latitude = geotransform[3] + geotransform[5] * dataset.RasterYSize / 2
    return (
        width * 111320.0 * math.cos(math.radians(latitude)),
        height * 111320.0,
    )


def resolve_bounds(args):
    if args.bounds:
        values = [float(value) for value in args.bounds.split(",")]
        if len(values) != 4:
            raise SystemExit("--bounds attend ouest,sud,est,nord")
        return tuple(values)
    longitude, latitude = (float(value) for value in args.center.split(","))
    half_latitude = args.size_km * 1000.0 / 2.0 / 111320.0
    half_longitude = half_latitude / math.cos(math.radians(latitude))
    return (
        longitude - half_longitude,
        latitude - half_latitude,
        longitude + half_longitude,
        latitude + half_latitude,
    )


def pick_max_zoom(resolution_m, latitude):
    """Niveau dont l'espacement des échantillons est le plus proche du MNT."""
    def score(level):
        spacing = (
            180.0
            / (1 << level)
            / (TILE_SIZE - 1)
            * 111320.0
            * math.cos(math.radians(latitude))
        )
        return abs(math.log(spacing / resolution_m))

    return min(range(0, 18), key=score)


def warp_dem(files, bounds, resolution, work_directory, source_srs_option):
    """Mosaïque les dalles et les rééchantillonne en EPSG:4326."""
    gdal.UseExceptions()
    vrt = gdal.BuildVRT(
        "", files, options=gdal.BuildVRTOptions(resolution="highest")
    )
    if vrt is None:
        raise SystemExit("Échec de la mosaïque des dalles source")

    path = os.path.join(work_directory, "dem_4326.tif")
    gdal.Warp(
        path,
        vrt,
        options=gdal.WarpOptions(
            srcSRS=source_srs_option,
            dstSRS="EPSG:4326",
            outputBounds=bounds,
            xRes=resolution,
            yRes=resolution,
            resampleAlg="bilinear",
            dstNodata=NODATA,
            multithread=True,
            warpOptions=["NUM_THREADS=ALL_CPUS"],
            creationOptions=[
                "TILED=YES",
                "COMPRESS=DEFLATE",
                "PREDICTOR=2",
                "BIGTIFF=IF_SAFER",
            ],
        ),
    )
    vrt = None
    dataset = open_dataset(path)
    return dataset, path


def fill_nodata(path):
    """Comble les trous du MNT rééchantillonné par propagation du plus proche."""
    dataset = gdal.Open(path, gdal.GA_Update)
    band = dataset.GetRasterBand(1)
    gdal.FillNodata(
        targetBand=band,
        maskBand=band.GetMaskBand(),
        maxSearchDist=500,
        smoothingIterations=0,
    )
    dataset = None


def nodata_fraction(dataset):
    band = dataset.GetRasterBand(1)
    sample = band.ReadAsArray(buf_xsize=1024, buf_ysize=1024)
    return float(np.count_nonzero(sample == band.GetNoDataValue())) / sample.size


class DemSampler:
    """Échantillonnage bilinéaire en fenêtre, sans charger tout le MNT."""

    def __init__(self, dataset):
        self.dataset = dataset
        self.band = dataset.GetRasterBand(1)
        self.geotransform = dataset.GetGeoTransform()
        self.width = dataset.RasterXSize
        self.height = dataset.RasterYSize
        self.nodata = self.band.GetNoDataValue()

    def sample(self, longitudes, latitudes):
        geotransform = self.geotransform
        columns = (longitudes - geotransform[0]) / geotransform[1] - 0.5
        rows = (latitudes - geotransform[3]) / geotransform[5] - 0.5
        columns = np.clip(columns, 0.0, self.width - 1)
        rows = np.clip(rows, 0.0, self.height - 1)

        column0 = np.floor(columns).astype(np.int64)
        row0 = np.floor(rows).astype(np.int64)
        column1 = np.minimum(column0 + 1, self.width - 1)
        row1 = np.minimum(row0 + 1, self.height - 1)

        first_column = int(column0.min())
        first_row = int(row0.min())
        block = self.band.ReadAsArray(
            first_column,
            first_row,
            int(column1.max()) - first_column + 1,
            int(row1.max()) - first_row + 1,
        ).astype(np.float64)
        if self.nodata is not None:
            block[block == self.nodata] = np.nan
        if np.isnan(block).any():
            replacement = np.nanmedian(block)
            block = np.nan_to_num(
                block, nan=0.0 if np.isnan(replacement) else replacement
            )

        local_column0 = column0 - first_column
        local_column1 = column1 - first_column
        local_row0 = row0 - first_row
        local_row1 = row1 - first_row
        fraction_column = columns - column0
        fraction_row = rows - row0

        return (
            block[local_row0, local_column0]
            * (1 - fraction_column)
            * (1 - fraction_row)
            + block[local_row0, local_column1]
            * fraction_column
            * (1 - fraction_row)
            + block[local_row1, local_column0]
            * (1 - fraction_column)
            * fraction_row
            + block[local_row1, local_column1]
            * fraction_column
            * fraction_row
        )


def tile_extent(x, y, level):
    """Emprise d'une tuile du schéma géodésique global, en degrés."""
    size = 180.0 / (1 << level)
    west = -180.0 + x * size
    south = -90.0 + y * size
    return west, south, west + size, south + size


def tile_range(minimum, maximum, level, offset):
    size = 180.0 / (1 << level)
    first = int(math.floor((minimum + offset) / size))
    last = int(math.floor((maximum + offset - 1e-12) / size))
    return first, last


def child_mask(level, x, y, ranges, maximum_level):
    """Octet `childTileMask` d'une tuile (bit 0 = sud-ouest, 2 = nord-ouest)."""
    if level >= maximum_level:
        return 0
    x_range, y_range = ranges[level + 1]

    def exists(child_x, child_y):
        return (
            x_range[0] <= child_x <= x_range[1]
            and y_range[0] <= child_y <= y_range[1]
        )

    mask = 0
    if exists(2 * x, 2 * y):
        mask |= 1  # sud-ouest
    if exists(2 * x + 1, 2 * y):
        mask |= 2  # sud-est
    if exists(2 * x, 2 * y + 1):
        mask |= 4  # nord-ouest
    if exists(2 * x + 1, 2 * y + 1):
        mask |= 8  # nord-est
    return mask


WGS84_A = 6378137.0
WGS84_B = 6356752.314245179
WGS84_E2 = 1.0 - (WGS84_B * WGS84_B) / (WGS84_A * WGS84_A)


def ecef_positions(positions):
    """Convertit longitude, latitude (degrés) et hauteur en ECEF WGS84."""
    longitude = np.radians(positions[:, 0].astype(np.float64))
    latitude = np.radians(positions[:, 1].astype(np.float64))
    height = positions[:, 2].astype(np.float64)
    normal = WGS84_A / np.sqrt(1.0 - WGS84_E2 * np.sin(latitude) ** 2)
    return np.stack(
        [
            (normal + height) * np.cos(latitude) * np.cos(longitude),
            (normal + height) * np.cos(latitude) * np.sin(longitude),
            (normal * (1.0 - WGS84_E2) + height) * np.sin(latitude),
        ],
        axis=1,
    )


def horizon_occlusion_point(ecef, center):
    """Point d'occultation de l'horizon, formule de Cesium.

    Renvoie None si un sommet est de l'autre côté de la Terre : la tuile est
    alors trop grande pour être écartée par l'horizon.
    """
    radii = np.array([WGS84_A, WGS84_A, WGS84_B])
    scaled = ecef / radii
    direction = center / radii
    direction = direction / np.linalg.norm(direction)
    magnitude_squared = np.einsum("ij,ij->i", scaled, scaled)
    magnitude = np.sqrt(magnitude_squared)
    unit = scaled / magnitude[:, None]
    cos_alpha = unit @ direction
    sin_alpha = np.linalg.norm(np.cross(unit, direction), axis=1)
    magnitude_squared = np.maximum(magnitude_squared, 1.0)
    magnitude = np.maximum(magnitude, 1.0)
    cos_beta = 1.0 / magnitude
    sin_beta = np.sqrt(magnitude_squared - 1.0) * cos_beta
    with np.errstate(divide="ignore", invalid="ignore"):
        required = 1.0 / (cos_alpha * cos_beta - sin_alpha * sin_beta)
    if not np.all(np.isfinite(required)) or np.any(required <= 0.0):
        return None
    return direction * required.max() * radii


def quantized_mesh_header(positions, extent):
    """En-tête de 88 octets de la spec, recalcule pour cette tuile.

    `quantized-mesh-encoder` centre son repère sur le centre de la boîte ECEF
    des sommets : pour une tuile de niveau 0 couvrant le globe, ce centre tombe
    au centre de la Terre et Cesium rejette la tuile. On impose donc le centre
    géographique de la tuile et une sphère englobante valide.
    """
    ecef = ecef_positions(positions)
    west, south, east, north = extent
    heights = positions[:, 2]
    center = ecef_positions(
        np.array(
            [
                [
                    (west + east) / 2.0,
                    (south + north) / 2.0,
                    (float(heights.min()) + float(heights.max())) / 2.0,
                ]
            ]
        )
    )[0]
    radius = float(np.linalg.norm(ecef - center, axis=1).max())
    occlusion = horizon_occlusion_point(ecef, center)
    if occlusion is None:
        # Un point NaN empêche Cesium d'écarter la tuile par l'horizon.
        occlusion = np.full(3, np.nan)
    return struct.pack(
        "<3d2f4d3d",
        center[0],
        center[1],
        center[2],
        float(heights.min()),
        float(heights.max()),
        center[0],
        center[1],
        center[2],
        radius,
        float(occlusion[0]),
        float(occlusion[1]),
        float(occlusion[2]),
    )


def sample_corner_grid(sampler, extent, grid_size):
    """Échantillonne une tuile aux nœuds du maillage, bords inclus.

    La grille renvoyée est de forme (grid_size, grid_size), ligne 0 au sud et
    colonne 0 à l'ouest : c'est l'ordre attendu par `pymartini`
    (`terrain[y, x]`, `y` croissant vers le nord).
    """
    west, south, east, north = extent
    longitudes = west + np.arange(grid_size) * (east - west) / (grid_size - 1)
    latitudes = south + np.arange(grid_size) * (north - south) / (grid_size - 1)
    grid_longitude, grid_latitude = np.meshgrid(longitudes, latitudes)
    return np.ascontiguousarray(
        sampler.sample(grid_longitude, grid_latitude), dtype=np.float32
    )


def write_quantized_tile(path, heights, extent, martini, max_error):
    """Écrit une tuile quantized-mesh-1.0 depuis une grille de hauteurs."""
    mesh = martini.create_tile(heights)
    vertices, triangles = mesh.get_mesh(max_error)
    positions = rescale_positions(vertices, heights, bounds=extent)

    # `rescale_positions` renvoie du float32 : les bornes dérivées de ces
    # sommets rendent les bords exactement 0 et 32767, ce dont
    # `quantized-mesh-encoder` a besoin pour détecter les listes de bords.
    west = float(positions[:, 0].min())
    south = float(positions[:, 1].min())
    east = float(positions[:, 0].max())
    north = float(positions[:, 1].max())

    # Martini oriente ses triangles dans le sens horaire vu du dessus ;
    # Cesium rend les faces antihoraires, d'où l'inversion du 2e et du 3e.
    flat = triangles[:, [0, 2, 1]].reshape(-1)

    # L'encodage high-water-mark de la spec suppose que le premier emploi de
    # chaque sommet se fait dans l'ordre croissant des indices : sinon le code
    # `plus grand indice vu - indice` devient négatif et déborde en uint16.
    # Martini numérote ses sommets sans cet ordre, on les renumérote donc par
    # ordre de première apparition dans la liste de triangles.
    used, first_use = np.unique(flat, return_index=True)
    order = used[np.argsort(first_use)]
    relabel = np.empty(positions.shape[0], dtype=np.int64)
    relabel[order] = np.arange(order.size)

    positions = positions[order]
    indices = np.ascontiguousarray(relabel[flat].reshape(-1, 3), dtype=np.uint32)
    header = quantized_mesh_header(positions, extent)

    with open(path, "wb") as handle:
        quantized_mesh_encoder.encode(
            handle,
            positions,
            indices,
            bounds=(west, south, east, north),
        )
        # Remplace l'en-tête écrit par la bibliothèque.
        handle.seek(0)
        handle.write(header)


def clear_tiles(output):
    for entry in os.listdir(output):
        path = os.path.join(output, entry)
        if entry.isdigit() and os.path.isdir(path):
            shutil.rmtree(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "source", help="GeoTIFF ou dossier de dalles GeoTIFF (tout CRS)"
    )
    parser.add_argument("output", help="dossier de sortie du tileset")
    parser.add_argument(
        "--center",
        default="6.2,45.0",
        help="centre du carré, longitude,latitude en degrés (défaut 6.2,45.0)",
    )
    parser.add_argument(
        "--size-km", type=float, default=100.0, help="côté du carré en km"
    )
    parser.add_argument(
        "--bounds",
        help="emprise ouest,sud,est,nord en degrés (prioritaire sur --center)",
    )
    parser.add_argument(
        "--max-zoom",
        type=int,
        help="zoom maximal (par défaut, déduit de la résolution de la source)",
    )
    parser.add_argument(
        "--resolution",
        type=float,
        help="résolution du MNT intermédiaire en degrés (par défaut, celle de la source)",
    )
    parser.add_argument(
        "--source-srs",
        type=int,
        default=2154,
        help="EPSG des dalles dépourvues de projection (défaut 2154, Lambert-93)",
    )
    parser.add_argument(
        "--format",
        choices=("quantized-mesh", "heightmap"),
        default="heightmap",
        help="format des tuiles (défaut heightmap)",
    )
    parser.add_argument(
        "--mesh-grid",
        type=int,
        default=65,
        help="nœuds par côté du maillage quantized-mesh, 2^k+1 (défaut 65)",
    )
    parser.add_argument(
        "--mesh-error",
        type=float,
        default=2.0,
        help=(
            "erreur verticale maximale du maillage au zoom max, en mètres "
            "(défaut 2.0 ; doublée à chaque niveau plus grossier)"
        ),
    )
    parser.add_argument("--name", default="Terrain")
    parser.add_argument(
        "--keep-dem",
        action="store_true",
        help="conserve le MNT rééchantillonné dans le dossier de sortie",
    )
    args = parser.parse_args()

    if args.format == "quantized-mesh":
        if quantized_mesh_encoder is None:
            raise SystemExit(
                "Le format quantized-mesh requiert pymartini et "
                "quantized-mesh-encoder :\n"
                "  python3 -m venv --system-site-packages .venv\n"
                "  .venv/bin/pip install pymartini quantized-mesh-encoder\n"
                "  .venv/bin/python " + sys.argv[0]
            )
        grid = args.mesh_grid - 1
        if args.mesh_grid < 3 or grid & (grid - 1):
            raise SystemExit("--mesh-grid doit valoir 2^k+1 (17, 33, 65, 129…)")

    gdal.UseExceptions()
    west, south, east, north = resolve_bounds(args)
    if not (west < east and south < north):
        raise SystemExit("Emprise invalide")
    latitude = (south + north) / 2.0

    candidates = source_files(args.source)
    selected = []
    resolution_m = None
    source_srs_option = None
    for path in candidates:
        dataset = open_dataset(path)
        extent = dataset_wgs84_extent(dataset, args.source_srs)
        if extent is None or not intersects(extent, (west, south, east, north)):
            continue
        selected.append(path)
        size = min(pixel_size_meters(dataset, args.source_srs))
        resolution_m = size if resolution_m is None else min(resolution_m, size)
        if source_srs_option is None and not dataset.GetProjection():
            source_srs_option = f"EPSG:{args.source_srs}"
    if not selected:
        raise SystemExit("Aucune dalle source ne couvre l'emprise demandée")

    resolution = args.resolution or resolution_m / 111320.0
    max_zoom = args.max_zoom
    if max_zoom is None:
        max_zoom = pick_max_zoom(resolution_m, latitude)

    print(
        f"{len(selected)} dalles retenues sur {len(candidates)}, "
        f"résolution source {resolution_m:.1f} m, zoom max {max_zoom}",
        file=sys.stderr,
    )

    work_directory = tempfile.mkdtemp(prefix="terrain-build-")
    try:
        dataset, dem_path = warp_dem(
            selected,
            (west, south, east, north),
            resolution,
            work_directory,
            source_srs_option,
        )
        missing = nodata_fraction(dataset)
        if missing > 0:
            dataset = None
            fill_nodata(dem_path)
            dataset = open_dataset(dem_path)
            print(
                f"{missing * 100:.2f} % de l'emprise sans donnée : "
                "comblé par la valeur la plus proche",
                file=sys.stderr,
            )
        sampler = DemSampler(dataset)

        os.makedirs(args.output, exist_ok=True)
        clear_tiles(args.output)

        ranges = {
            level: (
                tile_range(west, east, level, 180.0),
                tile_range(south, north, level, 90.0),
            )
            for level in range(max_zoom + 2)
        }

        written = 0
        total_bytes = 0
        martini = Martini(args.mesh_grid) if args.format == "quantized-mesh" else None
        for level in range(max_zoom + 1):
            first_x, last_x = ranges[level][0]
            first_y, last_y = ranges[level][1]
            step = 180.0 / (1 << level) / TILE_SIZE

            for x in range(first_x, last_x + 1):
                for y in range(first_y, last_y + 1):
                    extent = tile_extent(x, y, level)
                    directory = os.path.join(args.output, str(level), str(x))
                    os.makedirs(directory, exist_ok=True)
                    path = os.path.join(directory, f"{y}.terrain")

                    if martini is None:
                        tile_west, tile_south = extent[0], extent[1]
                        longitudes = tile_west + (np.arange(TILE_SIZE) + 0.5) * step
                        latitudes = tile_south + (np.arange(TILE_SIZE) + 0.5) * step
                        grid_longitude, grid_latitude = np.meshgrid(
                            longitudes, latitudes
                        )

                        heights = sampler.sample(grid_longitude, grid_latitude)
                        encoded = np.rint(
                            (heights - HEIGHT_OFFSET) / HEIGHT_SCALE
                        )
                        # Cesium lit la ligne 0 au nord : nos latitudes croissent
                        # vers le nord, il faut donc inverser les lignes.
                        encoded = np.clip(encoded, 0, ENCODED_MAX).astype("<u2")[::-1]

                        np.ascontiguousarray(encoded).tofile(path)
                        with open(path, "ab") as handle:
                            handle.write(
                                bytes(
                                    [
                                        child_mask(level, x, y, ranges, max_zoom),
                                        0,  # masque d'eau : entièrement terrestre
                                    ]
                                )
                            )
                        total_bytes += encoded.nbytes + 2
                    else:
                        heights = sample_corner_grid(
                            sampler, extent, args.mesh_grid
                        )
                        write_quantized_tile(
                            path,
                            heights,
                            extent,
                            martini,
                            args.mesh_error * (1 << (max_zoom - level)),
                        )
                        total_bytes += os.path.getsize(path)

                    written += 1

            print(
                f"  zoom {level}: {last_x - first_x + 1} × "
                f"{last_y - first_y + 1} tuiles",
                file=sys.stderr,
            )

        # `available` utilise la même indexation TMS que les fichiers : Cesium
        # la convertit lui-même en coordonnées de tuilage (y depuis le nord).
        available = [
            [
                {
                    "startX": ranges[level][0][0],
                    "startY": ranges[level][1][0],
                    "endX": ranges[level][0][1],
                    "endY": ranges[level][1][1],
                }
            ]
            for level in range(max_zoom + 1)
        ]

        layer = {
            "tilejson": "2.1.0",
            "name": args.name,
            "description": (
                f"Tileset {args.format} généré par "
                "scripts/build-terrain-tileset.py depuis "
                + (
                    os.path.basename(os.path.normpath(args.source))
                    if os.path.isdir(args.source)
                    else os.path.basename(args.source)
                )
            ),
            "version": "1.0.0",
            "format": (
                "quantized-mesh-1.0"
                if args.format == "quantized-mesh"
                else "heightmap-1.0"
            ),
            "scheme": "tms",
            "tiles": ["{z}/{x}/{y}.terrain"],
            "projection": "EPSG:4326",
            "bounds": [west, south, east, north],
            "available": available,
            "minzoom": 0,
            "maxzoom": max_zoom,
            "attribution": "BD ALTI® v2.0 — IGN",
        }
        layer_path = os.path.join(args.output, "layer.json")
        with open(layer_path, "w", encoding="utf-8") as handle:
            json.dump(layer, handle, indent=2)
            handle.write("\n")

        if args.keep_dem:
            shutil.copyfile(dem_path, os.path.join(args.output, "dem_4326.tif"))

        print(
            f"{written} tuiles écrites dans {args.output} "
            f"({total_bytes / 1e6:.1f} Mo), zoom 0 à {max_zoom}",
            file=sys.stderr,
        )
        print(
            f"emprise : {west:.5f}, {south:.5f} → {east:.5f}, {north:.5f}",
            file=sys.stderr,
        )
        print(
            f"source rééchantillonnée : {dataset.RasterXSize} × "
            f"{dataset.RasterYSize} px à {resolution:.7f}°",
            file=sys.stderr,
        )
    finally:
        shutil.rmtree(work_directory, ignore_errors=True)


if __name__ == "__main__":
    main()
