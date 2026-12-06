"""Describe native regional GeoTIFF grids for the Worker projection reader."""

from functools import lru_cache
import hashlib
import math
import re
import warnings

from pyproj import CRS, Geod, Transformer
from pyproj.transformer import TransformerGroup
from rasterio.enums import ColorInterp

from r2_release import ReleaseError


WGS84 = CRS.from_epsg(4326)
GEODESIC = Geod(ellps="WGS84")
PAD_DEGREES = 0.0001
HEIGHT_UNITS = {
    "": 1.0, "m": 1.0, "meter": 1.0, "meters": 1.0, "metre": 1.0, "metres": 1.0,
    "foot": 0.3048, "feet": 0.3048, "ft": 0.3048,
    "us survey foot": 1200 / 3937, "us survey feet": 1200 / 3937, "us-ft": 1200 / 3937,
}
REVIEWED_DATUMS = {
    ("au5e", 28352): ("GRS80", "0.06155,-0.01087,-0.04019,0.0394924,0.0327221,0.0328979,-0.009994"),
    ("au5f", 28353): ("GRS80", "0.06155,-0.01087,-0.04019,0.0394924,0.0327221,0.0328979,-0.009994"),
    ("itaosta", 23032): ("intl", "-84,-97,-117,0,0,0,0"),
    ("lu", 2169): ("intl", "-189.6806,18.3463,-42.7695,-0.33746,-3.09264,2.53861,0.4598"),
    ("sk", 5514): ("bessel", "485,169.5,483.8,7.786,4.398,4.103,0"),
    ("us1aa", 26904): ("GRS80", "1,1,-1,0,0,0,0"),
    ("us1ba", 26905): ("GRS80", "1,1,-1,0,0,0,0"),
}
YEAR_IN_USGS_NAME = re.compile(r"(?<![0-9])(?:19[5-9][0-9]|20[0-2][0-9])(?![0-9])")
# Sint Eustatius uses a projection far outside its UTM zone. The 1.615 m
# projected step in existing packed receipts represents 0.5 m at the ground.
RESOLUTION_CORRECTIONS = {"nlcaribischb": {1.615: 0.5}}


def reviewed_projection(source, code, projection):
    datum = REVIEWED_DATUMS.get((source, int(code)))
    if datum is None:
        return projection
    ellipsoid, terms = datum
    # These source-area operations were matched to actual native cell centers.
    definition = " ".join(
        word for word in projection["definition"].split()
        if not word.startswith(("+datum=", "+ellps=", "+towgs84=", "+nadgrids="))
    )
    return {**projection, "definition": f"{definition} +ellps={ellipsoid} +towgs84={terms}"}


def usgs_survey_year(source, filename):
    if source.startswith("us1"):
        # USGS names identify the acquisition project and survey year.
        years = YEAR_IN_USGS_NAME.findall(filename.split("_", maxsplit=4)[-1])
        if years:
            return max(map(int, years))


def proj_terms(definition):
    return dict(term.lstrip("+").split("=", 1) for term in definition.split() if "=" in term)


def browser_projection(horizontal):
    with warnings.catch_warnings():
        warnings.filterwarnings("ignore", message="You will likely lose important projection information")
        definition = horizontal.to_proj4().replace(" +type=crs", "")
        warnings.filterwarnings("ignore", message="Best transformation is not available")
        group = TransformerGroup(horizontal.geodetic_crs, WGS84, always_xy=True)
    if not definition or not group.transformers:
        raise ReleaseError(f"No WGS 84 transform for {horizontal.name}.")

    # PROJ.4 strings alone can omit the datum operation, notably Madeira's EPSG:3061.
    operation = group.transformers[0].definition
    steps = [step for step in operation.split(" step ") if step.startswith("proj=helmert ")]
    if steps:
        if len(steps) != 1 or any(term in operation for term in ("proj=hgridshift", "proj=deformation", "t_epoch=")):
            raise ReleaseError(f"Unsupported compound datum operation for {horizontal.name}.")
        terms = proj_terms(steps[0])
        values = [float(terms.get(field, "0")) for field in ("x", "y", "z", "rx", "ry", "rz", "s")]
        if terms.get("convention") == "coordinate_frame":
            values[3:6] = [-value for value in values[3:6]]
        keep = [term for term in definition.split() if not term.startswith(("+datum=", "+towgs84=", "+nadgrids="))]
        if not any(term.startswith(("+ellps=", "+a=")) for term in keep):
            keep.extend((f"+a={horizontal.ellipsoid.semi_major_metre}", f"+rf={horizontal.ellipsoid.inverse_flattening}"))
        keep.append("+towgs84=" + ",".join(f"{value:.14g}" for value in values))
        return " ".join(keep)
    if any(term in operation for term in ("inv proj=helmert", "proj=hgridshift", "proj=deformation")):
        raise ReleaseError(f"Unsupported datum operation for {horizontal.name}.")
    return definition


@lru_cache(maxsize=256)
def source_projection(wkt):
    crs = CRS.from_wkt(wkt)
    horizontal = crs.sub_crs_list[0] if crs.is_compound else crs
    vertical = crs.sub_crs_list[1].to_epsg() if crs.is_compound and len(crs.sub_crs_list) == 2 else None
    if not horizontal.is_projected and not horizontal.is_geographic:
        raise ReleaseError(f"Unsupported horizontal CRS {horizontal.name}.")
    definition = browser_projection(horizontal)
    epsg = horizontal.to_epsg()
    metadata = {"definition": definition, "geographic": horizontal.is_geographic}
    if epsg is None:
        # Reserve a separate range for projections without an EPSG identifier.
        epsg = 10_000_000 + int(hashlib.sha256(definition.encode()).hexdigest()[:12], 16) % 90_000_000
        terms = proj_terms(definition)
        metadata["crs"] = "WGS 84 / custom transverse Mercator" if terms.get("proj") == "tmerc" and terms.get("datum") == "WGS84" else horizontal.name
    return epsg, metadata, horizontal, vertical, Transformer.from_crs(horizontal, WGS84, always_xy=True)


def window_envelope(transform, width, height, to_wgs84, padding=PAD_DEGREES):
    corners = [transform * corner for corner in ((0, 0), (0, height), (width, 0), (width, height))]
    xs, ys = zip(*corners)
    west, south, east, north = to_wgs84.transform_bounds(min(xs), min(ys), max(xs), max(ys), densify_pts=21)
    if not all(map(math.isfinite, (west, south, east, north))) or west == east or south >= north:
        raise ReleaseError("Could not derive the source raster's geographic footprint.")
    if west > east:
        west = max(-180.0, west - padding)
        east = min(180.0, east + padding)
        if west <= east:
            west, east = -180.0, 180.0
    else:
        west, east = max(-180.0, west - padding), min(180.0, east + padding)
    return [round(value, 9) for value in (west, max(-90.0, south - padding), east, min(90.0, north + padding))]


def native_resolution(raster, horizontal, to_wgs84, nominal):
    transform = raster.transform
    if horizontal.is_projected:
        axes = horizontal.axis_info
        projected = max(
            math.hypot(transform.a * axes[0].unit_conversion_factor, transform.d * axes[1].unit_conversion_factor),
            math.hypot(transform.b * axes[0].unit_conversion_factor, transform.e * axes[1].unit_conversion_factor),
        )
        if math.isclose(projected, nominal, rel_tol=0.05):
            return nominal
    col, row = raster.width / 2, raster.height / 2
    native = [transform * point for point in ((col, row), (col + 1, row), (col, row + 1))]
    lon, lat = to_wgs84.transform(*zip(*native))
    metre_size = max(GEODESIC.inv(lon[0], lat[0], lon[i], lat[i])[2] for i in (1, 2))
    if not math.isfinite(metre_size) or metre_size <= 0:
        raise ReleaseError(f"Invalid source cell size in {raster.name}.")
    if horizontal.is_geographic:
        return nominal if math.isclose(metre_size, nominal, rel_tol=0.20) else round(metre_size, 3)
    if math.isclose(metre_size, nominal, rel_tol=0.05):
        return nominal
    # Keep local projected spacing where its scale agrees with ground distance.
    return round(projected if math.isclose(projected, metre_size, rel_tol=0.05) else metre_size, 3)


def raster_layout(raster, entry):
    transform = raster.transform
    alpha_band = 2 if raster.count == 2 and raster.colorinterp[1] == ColorInterp.alpha else None
    if (
        raster.driver != "GTiff" or raster.crs is None or (raster.count != 1 and alpha_band is None)
        or raster.dtypes[0] not in ("float32", "float64", "uint8", "int8", "uint16", "int16", "uint32", "int32")
        or transform.a <= 0 or transform.e >= 0 or not all(map(math.isfinite, tuple(transform)[:6]))
        or transform.determinant >= 0 or raster.width <= 0 or raster.height <= 0
    ):
        raise ReleaseError(f"Unsupported native GeoTIFF layout in {entry['source']}/{raster.name}.")
    code, projection, horizontal, vertical, to_wgs84 = source_projection(raster.crs.to_wkt())
    height_unit = (raster.units[0] or "").strip().lower()
    if height_unit not in HEIGHT_UNITS:
        raise ReleaseError(f"Unsupported height unit {height_unit!r} in {entry['source']}.")
    scale = raster.scales[0] * HEIGHT_UNITS[height_unit]
    offset = raster.offsets[0] * HEIGHT_UNITS[height_unit]
    if not math.isfinite(scale) or scale == 0 or not math.isfinite(offset):
        raise ReleaseError(f"Invalid height conversion in {entry['source']}.")
    if vertical == 6360:  # NAVD88 feet samples are returned in metres.
        vertical = 5703
    datum = f"EPSG:{vertical}" if vertical is not None else entry.get("verticalDatum", "source-defined")
    resolution = native_resolution(raster, horizontal, to_wgs84, entry["resolution"])
    return code, projection, to_wgs84, datum, resolution, scale, offset, alpha_band
