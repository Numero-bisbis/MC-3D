"""Walkways for the film set's pedestrians (viewer/people.js).

Takes OpenStreetMap's footways around Port Hercule and Casino square, lays
them on the film set itself (heights from the built glb, so people stand on
the same quays, steps and pavements the set shows), drops every stretch that
runs into a wall, a hull or the water, and writes viewer/filmset/walkways.json:
polylines in the set's east/north/up metres (origin Casino square, as the glb).

  node pipeline/dump_filmset_tris.mjs viewer/filmset/monte-carlo.glb /tmp/set "BOXES"
  python3 pipeline/build_walkers.py /tmp/set port.osm casino.osm

BOXES is ZONES below as "e0,n0,e1,n1;...". The .osm files are
api.openstreetmap.org/api/0.6/map extracts covering the zones.
"""
import json
import math
import sys
import xml.etree.ElementTree as ET
from collections import defaultdict

import numpy as np
import pyproj

ORIGIN = (7.4280, 43.7395)          # same as build_filmset.py
# Where people walk, east/north metres from the origin: the harbour quays
# (Quai Albert 1er, Quai Antoine 1er, the Rascasse, the Digue) and Casino
# square with the Allée, the Café de Paris and the Hôtel de Paris.
ZONES = {
    "port": (-720, -900, -150, -260),
    "casino": (-170, -130, 230, 170),
}
GROUND, WALL_OLD, WALL_NEW, ROOF_FLAT, ROOF_TILE, LEAF, WOOD, HULL, WATER, PLAIN, WALL_GLASS, ROAD = range(12)
FLOOR_KINDS = (GROUND, ROAD, PLAIN, WOOD)
SOLID_KINDS = (WALL_OLD, WALL_NEW, WALL_GLASS, HULL, ROOF_FLAT, ROOF_TILE)
WALK = {"footway", "pedestrian", "path", "living_street"}
STEP = 1.0          # metres between samples along a way
CELL = 2.0          # triangle hash cell
BODY_R = 0.32       # a person's half width against walls

_ECEF = pyproj.Transformer.from_crs("EPSG:4979", "EPSG:4978", always_xy=True)


def _frame():
    lon, lat = map(math.radians, ORIGIN)
    o = np.array(_ECEF.transform(ORIGIN[0], ORIGIN[1], 0.0))
    e = np.array([-math.sin(lon), math.cos(lon), 0.0])
    n = np.array([-math.sin(lat) * math.cos(lon), -math.sin(lat) * math.sin(lon), math.cos(lat)])
    u = np.array([math.cos(lat) * math.cos(lon), math.cos(lat) * math.sin(lon), math.sin(lat)])
    return np.vstack([e, n, u]), o


ROT, ORG = _frame()


def to_en(lon, lat):
    p = np.array(_ECEF.transform(lon, lat, 0.0)) - ORG
    q = ROT @ p
    return float(q[0]), float(q[1])


def in_zone(e, n):
    return any(e0 <= e <= e1 and n0 <= n <= n1 for e0, n0, e1, n1 in ZONES.values())


def zone_of(e, n):
    for k, (e0, n0, e1, n1) in ZONES.items():
        if e0 <= e <= e1 and n0 <= n <= n1:
            return k
    return None


# ------------------------------------------------------------- the set ----
class TriHash:
    def __init__(self, tris):
        self.t = tris
        lo = tris[:, :, :2].min(1)
        hi = tris[:, :, :2].max(1)
        self.cells = defaultdict(list)
        i0 = np.floor(lo / CELL).astype(int)
        i1 = np.floor(hi / CELL).astype(int)
        for k in range(len(tris)):
            for cx in range(i0[k, 0], i1[k, 0] + 1):
                for cy in range(i0[k, 1], i1[k, 1] + 1):
                    self.cells[(cx, cy)].append(k)

    def near(self, e, n, r=0.0):
        out = set()
        for cx in range(int(math.floor((e - r) / CELL)), int(math.floor((e + r) / CELL)) + 1):
            for cy in range(int(math.floor((n - r) / CELL)), int(math.floor((n + r) / CELL)) + 1):
                out.update(self.cells.get((cx, cy), ()))
        return np.fromiter(out, int) if out else np.zeros(0, int)


def heights_at(tris, e, n):
    """z of every triangle in tris whose footprint holds (e, n)."""
    a, b, c = tris[:, 0], tris[:, 1], tris[:, 2]
    v0 = b[:, :2] - a[:, :2]
    v1 = c[:, :2] - a[:, :2]
    v2 = np.array([e, n]) - a[:, :2]
    den = v0[:, 0] * v1[:, 1] - v1[:, 0] * v0[:, 1]
    ok = np.abs(den) > 1e-9
    den = np.where(ok, den, 1)
    v = (v2[:, 0] * v1[:, 1] - v1[:, 0] * v2[:, 1]) / den
    w = (v0[:, 0] * v2[:, 1] - v2[:, 0] * v0[:, 1]) / den
    u = 1 - v - w
    inside = ok & (u >= -1e-4) & (v >= -1e-4) & (w >= -1e-4)
    z = u * a[:, 2] + v * b[:, 2] + w * c[:, 2]
    return z[inside], inside


def seg_dist(p, a, b):
    ab = b - a
    t = np.clip(((p - a) * ab).sum(-1) / np.maximum((ab * ab).sum(-1), 1e-12), 0, 1)
    d = a + ab * t[:, None] - p
    return np.sqrt((d * d).sum(-1))


class SetGround:
    def __init__(self, prefix):
        pos = np.fromfile(prefix + ".pos.f32", np.float32).reshape(-1, 3, 3).astype(np.float64)
        kind = np.fromfile(prefix + ".kind.u8", np.uint8)
        nrm = np.cross(pos[:, 1] - pos[:, 0], pos[:, 2] - pos[:, 0])
        ln = np.linalg.norm(nrm, axis=1)
        nz = np.abs(nrm[:, 2]) / np.maximum(ln, 1e-12)
        floor = np.isin(kind, FLOOR_KINDS) & (nz > 0.7) & (ln > 1e-8)
        solid = np.isin(kind, SOLID_KINDS) & (ln > 1e-8)
        self.floor_k = kind[floor]
        self.floor = TriHash(pos[floor])
        self.solid = TriHash(pos[solid])
        print("floor tris", floor.sum(), "solid tris", solid.sum())

    def height(self, e, n):
        idx = self.floor.near(e, n)
        if not len(idx):
            return None
        z, inside = heights_at(self.floor.t[idx], e, n)
        if not len(z):
            return None
        k = self.floor_k[idx][inside]
        base = z[np.isin(k, (GROUND, ROAD))]
        lim = (base.max() if len(base) else z.min()) + 1.0
        ok = z[z <= lim]
        return float(ok.max()) if len(ok) else None

    def blocked(self, e, n, h):
        idx = self.solid.near(e, n, BODY_R)
        if not len(idx):
            return False
        t = self.solid.t[idx]
        # under a roof, a deck or a hull at any height: inside a building
        z, inside = heights_at(t, e, n)
        if len(z) and (z > h + 0.4).any():
            return True
        zlo, zhi = t[:, :, 2].min(1), t[:, :, 2].max(1)
        hit = (zhi > h + 0.4) & (zlo < h + 1.8)
        if not hit.any():
            return False
        t = t[hit]
        p = np.array([e, n])
        d = np.minimum.reduce([seg_dist(p, t[:, i, :2], t[:, (i + 1) % 3, :2]) for i in range(3)])
        return bool((d < BODY_R).any())

    def spot(self, e, n):
        """Height where a person can stand at (e, n), or None."""
        h = self.height(e, n)
        if h is None or self.blocked(e, n, h):
            return None
        return h

    def clear(self, a, b):
        """Can one walk straight from a to b ([e, n, h] each)?"""
        L = math.hypot(b[0] - a[0], b[1] - a[1])
        k = max(1, int(L / 0.5))
        prev = a[2]
        for i in range(1, k):
            e = a[0] + (b[0] - a[0]) * i / k
            n = a[1] + (b[1] - a[1]) * i / k
            h = self.spot(e, n)
            if h is None or abs(h - prev) > 0.45:
                return False
            prev = h
        return abs(b[2] - prev) <= 0.45


# ------------------------------------------------------------- the ways ----
def load_osm(paths):
    nodes, ways = {}, {}
    for path in paths:
        root = ET.parse(path).getroot()
        for nd in root.iter("node"):
            nodes[nd.get("id")] = (float(nd.get("lon")), float(nd.get("lat")))
        for w in root.iter("way"):
            tags = {t.get("k"): t.get("v") for t in w.iter("tag")}
            ways[w.get("id")] = ([nd.get("ref") for nd in w.iter("nd")], tags)
    return nodes, ways


def walkable(tags):
    if tags.get("highway") not in WALK:
        return False
    if tags.get("area") == "yes" or tags.get("tunnel") == "yes" or tags.get("indoor") == "yes":
        return False
    if tags.get("access") in ("no", "private") or tags.get("foot") == "no":
        return False
    if tags.get("level", "0").startswith("-") or tags.get("layer", "0").startswith("-"):
        return False
    return True


def pedestrian_areas(nodes, ways, rels):
    """Rings (outer, inners) of pedestrian squares: area ways and multipolygons."""
    out = []
    for wid, (refs, tags) in ways.items():
        if tags.get("highway") == "pedestrian" and tags.get("area") == "yes" and "building" not in tags \
                and "bridge" not in tags and refs[0] == refs[-1]:
            out.append(([nodes[r] for r in refs if r in nodes], []))
    for members, tags in rels.values():
        if tags.get("highway") != "pedestrian" or tags.get("type") != "multipolygon":
            continue
        outer = [ways[m][0] for m, role in members if role == "outer" and m in ways]
        inner = [ways[m][0] for m, role in members if role == "inner" and m in ways]
        for o in outer:
            if o[0] == o[-1]:
                out.append(([nodes[r] for r in o if r in nodes], [[nodes[r] for r in i if r in nodes] for i in inner]))
    return out


def point_in(ring, x, y):
    c = False
    for (x0, y0), (x1, y1) in zip(ring, ring[1:] + ring[:1]):
        if (y0 > y) != (y1 > y) and x < x0 + (x1 - x0) * (y - y0) / (y1 - y0):
            c = not c
    return c


def main():
    prefix, *osm = sys.argv[1:]
    ground = SetGround(prefix)
    nodes, ways, rels = {}, {}, {}
    for path in osm:
        root = ET.parse(path).getroot()
        for nd in root.iter("node"):
            nodes[nd.get("id")] = (float(nd.get("lon")), float(nd.get("lat")))
        for w in root.iter("way"):
            ways[w.get("id")] = ([nd.get("ref") for nd in w.iter("nd")], {t.get("k"): t.get("v") for t in w.iter("tag")})
        for r in root.iter("relation"):
            rels[r.get("id")] = ([(m.get("ref"), m.get("role")) for m in r.iter("member") if m.get("type") == "way"],
                                 {t.get("k"): t.get("v") for t in r.iter("tag")})
    en_cache = {}

    def en(r):
        if r not in en_cache:
            en_cache[r] = to_en(*nodes[r])
        return en_cache[r]

    # Graph nodes: [e, n, h]; edges between nodes one can walk straight between.
    V, E = [], set()
    vkey = {}

    def vid(e, n, h):
        k = (round(e * 2), round(n * 2))          # 0.5 m snap: shared junctions
        if k not in vkey:
            vkey[k] = len(V)
            V.append([e, n, h])
        return vkey[k]

    # 1. OSM footways, a node every ~3 m, cut wherever blocked.
    for wid, (refs, tags) in ways.items():
        if not walkable(tags) or any(r not in nodes for r in refs):
            continue
        pts = []
        for a, b in zip(refs, refs[1:]):
            (e0, n0), (e1, n1) = en(a), en(b)
            k = max(1, int(math.ceil(math.hypot(e1 - e0, n1 - n0) / 3.0)))
            pts += [(e0 + (e1 - e0) * i / k, n0 + (n1 - n0) * i / k) for i in range(k)]
        pts.append(en(refs[-1]))
        prev = None
        for e, n in pts:
            h = ground.spot(e, n) if in_zone(e, n) else None
            cur = vid(e, n, h) if h is not None else None
            if cur is not None and prev is not None and cur != prev and ground.clear(V[prev], V[cur]):
                E.add((min(prev, cur), max(prev, cur)))
            prev = cur

    # 2. Pedestrian squares (Place du Casino, quay esplanades): a 3 m grid
    # people can wander across, joined to the footways that reach them.
    GRID = 3.0
    for outer, inners in pedestrian_areas(nodes, ways, rels):
        ring = [to_en(*p) for p in outer]
        holes = [[to_en(*p) for p in i] for i in inners]
        es, ns = [p[0] for p in ring], [p[1] for p in ring]
        if not in_zone((min(es) + max(es)) / 2, (min(ns) + max(ns)) / 2):
            continue
        cells = {}
        for i in range(int(min(es) // GRID), int(max(es) // GRID) + 1):
            for j in range(int(min(ns) // GRID), int(max(ns) // GRID) + 1):
                e, n = (i + 0.5) * GRID, (j + 0.5) * GRID
                if not in_zone(e, n) or not point_in(ring, e, n) or any(point_in(hh, e, n) for hh in holes):
                    continue
                h = ground.spot(e, n)
                if h is not None:
                    cells[(i, j)] = vid(e, n, h)
        for (i, j), a in cells.items():
            for di, dj in ((1, 0), (0, 1), (1, 1), (1, -1)):
                b = cells.get((i + di, j + dj))
                if b is not None and ground.clear(V[a], V[b]):
                    E.add((min(a, b), max(a, b)))
    # 3. Footway nodes close to a square's grid join it.
    arr = np.array(V)
    deg = defaultdict(int)
    for a, b in E:
        deg[a] += 1
        deg[b] += 1
    for a in range(len(V)):
        d = np.hypot(arr[:, 0] - arr[a, 0], arr[:, 1] - arr[a, 1])
        for b in np.nonzero((d > 0.4) & (d < 3.2))[0]:
            b = int(b)
            if (min(a, b), max(a, b)) not in E and ground.clear(V[a], V[b]):
                E.add((min(a, b), max(a, b)))

    # Connected pieces; small ones (a few metres between two walls) go.
    parent = list(range(len(V)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i
    for a, b in E:
        parent[find(a)] = find(b)
    size = defaultdict(float)
    for a, b in E:
        size[find(a)] += math.hypot(V[a][0] - V[b][0], V[a][1] - V[b][1])
    keep = sorted({i for e_ in E for i in e_ if size[find(i)] >= 60})
    new = {o: k for k, o in enumerate(keep)}
    out = {
        "origin": ORIGIN, "zones": ZONES,
        "nodes": [[round(V[o][0], 2), round(V[o][1], 2), round(V[o][2], 2)] for o in keep],
        "zone": [list(ZONES).index(zone_of(V[o][0], V[o][1]) or "port") for o in keep],
        "edges": sorted([new[a], new[b]] for a, b in E if a in new and b in new),
    }
    with open("viewer/filmset/walkways.json", "w") as f:
        json.dump(out, f, separators=(",", ":"))
    total = defaultdict(float)
    for a, b in out["edges"]:
        total[out["zone"][a]] += math.hypot(out["nodes"][a][0] - out["nodes"][b][0], out["nodes"][a][1] - out["nodes"][b][1])
    print("nodes", len(out["nodes"]), "edges", len(out["edges"]), {list(ZONES)[k]: round(v) for k, v in total.items()})


if __name__ == "__main__":
    main()
