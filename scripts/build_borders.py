"""Build the static Borders & Capitals layer from Natural Earth 1:10m (public domain).

Writes two files into public/borders/ (committed to git; borders change rarely, so run this rarely):
  countries.json  country outlines as a shared-arc topology for two points of view
                  (international/de facto and India's official view), country facts, capitals
  states.json     state/province outlines as shared arcs (the arcs inside a country are the dashed state
                  lines), states/provinces with capitals, area, neighbours, and population + Wikipedia
                  title from Wikidata (cached in scripts/.cache; --refresh-wikidata asks again)

Usage:  .venv\\Scripts\\python.exe scripts\\build_borders.py
"""
from __future__ import annotations

import io
import json
import math
import os
import sys
import time
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_rivers import cached, read_dbf, read_shp_polylines, simplify, encode, QUANT  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "public", "borders")
NE = "https://naciscdn.org/naturalearth/10m/cultural/"

COUNTRY_TOL = 0.012   # Douglas-Peucker tolerance in degrees (~1.3 km) for land borders
COAST_TOL = 0.03      # coastlines (drawn only around the selected country; the Earth image shows them anyway)
STATE_TOL = 0.03      # state lines are thin dashes: ~3 km detail is plenty
STATE_EDGE_TOL = 0.02  # state outline along a country border (drawn only around the selected state)
STATE_COAST_TOL = 0.05  # state outline along the coast (drawn only around the selected state)
STATE_QUANT = 200     # state coordinates in steps of 0.005° (~0.5 km): plenty for 3-5 km detail, fewer digits
EARTH_KM = 6371.0088
SHARED_CAPITALS = {("IND", "Punjab"): "Chandigarh", ("IND", "Haryana"): "Chandigarh"}
VIEWS = [("iso", "ne_10m_admin_0_countries", "FCLASS_ISO"), ("ind", "ne_10m_admin_0_countries_ind", "FCLASS_IN")]


def load(name, shapes=True):
    z = zipfile.ZipFile(io.BytesIO(cached(name + ".zip", NE + name + ".zip")))
    return read_dbf(z.read(name + ".dbf")), read_shp_polylines(z.read(name + ".shp")) if shapes else None


def vkey(p) -> int:
    return (round((p[0] + 180) * 1e7) << 32) | round((p[1] + 90) * 1e7)


def ekey(a: int, b: int) -> int:
    return (a << 64) | b if a < b else (b << 64) | a


def on_seam(p, q) -> bool:
    """Edge along the antimeridian or the south pole cut (artefacts of the flat map, not borders)."""
    return (abs(p[0]) > 179.9999 and abs(q[0]) > 179.9999) or (p[1] < -89.9999 and q[1] < -89.9999)


def ring_area_km2(ring) -> float:
    """Signed spherical area of a lon/lat ring (shapefile outer rings come out positive)."""
    s = 0.0
    for (x1, y1), (x2, y2) in zip(ring, ring[1:]):
        s += math.radians(x2 - x1) * (2 + math.sin(math.radians(y1)) + math.sin(math.radians(y2)))
    return s * EARTH_KM * EARTH_KM / 2


def gc_deg(a, b) -> float:
    la1, la2 = math.radians(a[1]), math.radians(b[1])
    c = math.sin(la1) * math.sin(la2) + math.cos(la1) * math.cos(la2) * math.cos(math.radians(b[0] - a[0]))
    return math.degrees(math.acos(max(-1.0, min(1.0, c))))


def pip(x, y, rings) -> bool:
    inside = False
    for ring in rings:
        j = len(ring) - 1
        for i in range(len(ring)):
            xi, yi = ring[i]
            xj, yj = ring[j]
            if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
                inside = not inside
            j = i
    return inside


def clean(s):
    return s.strip() if isinstance(s, str) and s.strip() and s.strip() != "-99" else None


def visible_in(row, fclass_field, default_field="featurecla"):
    cls = row.get(fclass_field) or row.get(default_field) or ""
    return not cls.startswith("Unrecognized"), cls


# ----------------------------------------------------------------------------- countries
def build_countries():
    views = [(v, *load(f)) for v, f, _ in VIEWS]
    # one entry per ADM0_A3 across both views (attributes from the international file)
    countries, cidx = [], {}
    for vi, (_, rows, _) in enumerate(views):
        for r in rows:
            a3 = r["ADM0_A3"]
            if a3 not in cidx:
                cidx[a3] = len(countries)
                countries.append({"row": r, "views": 0, "rings": [[], []], "area": [0.0, 0.0]})
            countries[cidx[a3]]["views"] |= 1 << vi
    print(f"{len(countries)} countries / territories ({', '.join(f'{v}: {len(r)}' for v, r, _ in views)})")

    # (view, country) owners: o = view * 1000 + country index
    entries = []
    for vi, (_, rows, geoms) in enumerate(views):
        for r, rings in zip(rows, geoms):
            ci = cidx[r["ADM0_A3"]]
            for ring in rings:
                entries.append((vi * 1000 + ci, ring))
    arcs, arc_owners, arc_seam, ring_refs, ring_area = topology(entries)
    for (o, _), refs, area in zip(entries, ring_refs, ring_area):
        if refs is None:
            continue
        countries[o % 1000]["rings"][o // 1000].append(refs)
        countries[o % 1000]["area"][o // 1000] += area
    arc_meta = []
    for own, seam in zip(arc_owners, arc_seam):
        per_view = [[], []]
        for x in own:
            per_view[x // 1000].append(x % 1000)
        arc_meta.append((per_view[0] + [-1, -1])[:2] + (per_view[1] + [-1, -1])[:2] + [1 if seam else 0])
    enc = encode_arcs(arcs, [COUNTRY_TOL if (m[0] >= 0 and m[1] >= 0) or (m[2] >= 0 and m[3] >= 0) else COAST_TOL for m in arc_meta])
    return views, countries, cidx, arcs, arc_meta, enc


# ----------------------------------------------------------------------------- shared-arc topology
def topology(entries):
    """entries: [(owner id, ring of (lon, lat))]. Splits every ring into arcs shared between owners
    (each border stored once, so neighbours stay seamless after simplification).
    Returns arcs (point lists), arc_owners (tuple of owners per arc), arc_seam (antimeridian / pole cut),
    ring_refs (per entry: arc references, ~id = reversed; None for degenerate rings) and ring areas (km²)."""
    # 1) every undirected edge -> the owners whose outline uses it
    owners: dict[int, tuple] = {}
    prepared = []
    for o, ring in entries:
        pts = [ring[0]]
        for p in ring[1:]:
            if vkey(p) != vkey(pts[-1]):
                pts.append(p)
        if len(pts) < 4:
            prepared.append(None)
            continue
        keys = [vkey(p) for p in pts]
        for a, b in zip(keys, keys[1:]):
            k = ekey(a, b)
            t = owners.get(k, ())
            if o not in t:
                owners[k] = t + (o,)
        prepared.append((o, keys, pts))
    shared = sum(1 for t in owners.values() if len(t) > 1)
    print(f"  {len(owners)} distinct edges, {shared} shared by two outlines")

    # 2) split each ring into runs of edges with the same owners; the lowest owner emits each run as an arc
    arcs, arc_owners, arc_seam, edge_arc = [], [], [], {}

    def runs_of(keys, pts):
        sig = [(owners[ekey(keys[i], keys[i + 1])], on_seam(pts[i], pts[i + 1])) for i in range(len(keys) - 1)]
        n = len(sig)
        start = next((i for i in range(n) if sig[i] != sig[i - 1]), None)
        if start is None:  # whole ring shares one signature (island, enclave)
            return [(sig[0], list(range(n + 1)))]
        out, cur = [], [start]
        for s in range(1, n):
            i = (start + s) % n
            if sig[i] != sig[i - 1]:
                out.append((sig[cur[0]], cur + [i]))
                cur = [i]
            else:
                cur.append(i)
        out.append((sig[cur[0]], cur + [start]))
        return out

    all_runs = []
    for e in prepared:
        if e is None:
            all_runs.append(None)
            continue
        o, keys, pts = e
        runs = runs_of(keys, pts)
        all_runs.append(runs)
        for (own, seam), idx in runs:
            if o != min(own):
                continue
            aid = len(arcs)
            arcs.append([pts[i] for i in idx])
            arc_owners.append(tuple(sorted(own)))
            arc_seam.append(seam)
            for j in range(len(idx) - 1):
                a, b = keys[idx[j]], keys[idx[j + 1]]
                edge_arc[ekey(a, b)] = (aid, a)

    # 3) every ring as a list of arc references
    ring_refs, ring_area = [], []
    for e, runs in zip(prepared, all_runs):
        if e is None:
            ring_refs.append(None)
            ring_area.append(0.0)
            continue
        _, keys, pts = e
        refs = []
        for _, idx in runs:
            last = None
            for j in range(len(idx) - 1):
                a, b = keys[idx[j]], keys[idx[j + 1]]
                aid, start = edge_arc[ekey(a, b)]
                if aid != last:
                    refs.append(aid if start == a else ~aid)
                    last = aid
        ring_refs.append(refs)
        ring_area.append(ring_area_km2(pts))
    return arcs, arc_owners, arc_seam, ring_refs, ring_area


def encode_arcs(arcs, tols, quant=QUANT):
    """Simplify each arc once (with its own tolerance) and delta-encode it (integers of 1/quant degree)."""
    enc = []
    nv0 = sum(len(a) for a in arcs)
    for a, tol in zip(arcs, tols):
        s = simplify(a, tol)
        if a[0] == a[-1] and len(s) < 4:  # keep tiny islands as small rings rather than dropping them
            step = max(1, (len(a) - 1) // 3)
            s = a[:-1:step][:3] + [a[0]]
        out, px, py = [], 0, 0
        for x, y in s:
            qx, qy = round(x * quant), round(y * quant)
            out += [qx - px, qy - py]
            px, py = qx, qy
        enc.append(out)
    print(f"  {len(arcs)} arcs, {nv0} -> {sum(len(e) // 2 for e in enc)} vertices")
    return enc


# ----------------------------------------------------------------------------- capitals, states
def build_states_and_capitals(countries, cidx):
    srows, sgeoms = load("ne_10m_admin_1_states_provinces")
    prows, _ = load("ne_10m_populated_places", shapes=False)  # points: coordinates are in the table

    iso3 = {}
    for i, c in enumerate(countries):
        for f in ("ISO_A3", "ISO_A3_EH"):
            if clean(c["row"].get(f)):
                iso3.setdefault(c["row"][f], i)

    def country_of(*codes):
        for c in codes:
            if c and c in cidx:
                return cidx[c]
        for c in codes:  # e.g. Juba is filed under SSD, the country under SDS
            if c and c in iso3:
                return iso3[c]
        return -1

    states = []
    bbox = []
    for r, rings in zip(srows, sgeoms):
        name = clean(r.get("name_en")) or clean(r.get("name"))
        if not name or not rings:
            states.append(None)
            bbox.append(None)
            continue
        vis = [visible_in(r, f, "featurecla")[0] for f in ("FCLASS_ISO", "FCLASS_IN")]
        xs = [p[0] for ring in rings for p in ring]
        ys = [p[1] for ring in rings for p in ring]
        lab = (r.get("longitude") or (min(xs) + max(xs)) / 2, r.get("latitude") or (min(ys) + max(ys)) / 2)
        far = max(gc_deg(lab, c) for c in [(min(xs), min(ys)), (min(xs), max(ys)), (max(xs), min(ys)), (max(xs), max(ys))])
        states.append({
            "n": name, "t": clean(r.get("type_en")), "c": country_of(r.get("adm0_a3"), r.get("gu_a3"), r.get("sov_a3")),
            "x": round(lab[0], 3), "y": round(lab[1], 3), "r": round(min(far, 25.0), 2),
            "ml": r.get("min_label") or 6, "v": vis[0] | vis[1] << 1, "rings": rings, "cap": -1,
            "q": clean(r.get("wikidataid")), "iso": clean(r.get("iso_3166_2")),
        })
        bbox.append((min(xs), min(ys), max(xs), max(ys)))
    # drop unnamed rows now, so every index below (capital -> state, arcs -> state) refers to the output list
    keep = [i for i, s in enumerate(states) if s]
    states, bbox = [states[i] for i in keep], [bbox[i] for i in keep]

    caps = []
    for r in prows:
        k_iso = visible_in(r, "FCLASS_ISO", "FEATURECLA")[1]
        k_ind = visible_in(r, "FCLASS_IN", "FEATURECLA")[1]
        if "capital" not in (r.get("FEATURECLA") or "").lower() and "capital" not in k_iso.lower() + k_ind.lower():
            continue
        ci = country_of(r.get("ADM0_A3"), r.get("SOV_A3"))

        def kind(cls):
            cls = cls.lower()
            if "capital" not in cls:
                return -1
            if cls.startswith("admin-0 capital"):
                return 0
            if cls.startswith("admin-0 region capital"):
                # capital of a dependency drawn as its own unit (Nuuk, Hong Kong) vs. of a constituent part (Edinburgh)
                return 0 if r.get("ADM0_A3") != r.get("SOV_A3") and r.get("ADM0_A3") in cidx else 1
            return 1

        caps.append({"n": clean(r.get("NAME_EN")) or r["NAME"], "x": round(r["LONGITUDE"], 4), "y": round(r["LATITUDE"], 4),
                     "k": [kind(k_iso), kind(k_ind)], "c": ci, "s": -1, "p": int(r.get("POP_MAX") or 0),
                     "z": r.get("MIN_ZOOM") or 7, "a1": r.get("ADM1NAME"), "pri": (r.get("FEATURECLA") or "").startswith("Admin-0 capital") and not (r.get("FEATURECLA") or "").endswith("alt")})
    print(f"{len(states)} states/provinces, {len(caps)} capitals")

    # a unit drawn as its own country but without a national capital in a view (Kosovo and Somaliland in
    # the international file, Puerto Rico, Faroe Is., Aland): its biggest capital becomes its capital there
    for vi in (0, 1):
        has = {c["c"] for c in caps if c["k"][vi] == 0}
        best: dict[int, dict] = {}
        for c in caps:
            if c["k"][vi] == 1 and c["c"] >= 0 and c["c"] not in has and countries[c["c"]]["views"] >> vi & 1:
                if c["c"] not in best or c["p"] > best[c["c"]]["p"]:
                    best[c["c"]] = c
        for c in best.values():
            c["k"][vi] = 0
            c["pri"] = True

    # which state each capital lies in (point in polygon; the ADM1NAME field is sometimes outdated)
    by_country: dict[int, list[int]] = {}
    for i, s in enumerate(states):
        if s:
            by_country.setdefault(s["c"], []).append(i)
    for cap in caps:
        x, y = cap["x"], cap["y"]
        cand = [i for i in by_country.get(cap["c"], []) if bbox[i][0] - 1e-6 <= x <= bbox[i][2] + 1e-6 and bbox[i][1] - 1e-6 <= y <= bbox[i][3] + 1e-6]
        hit = next((i for i in cand if pip(x, y, states[i]["rings"])), -1)
        if hit < 0 and cap["a1"]:
            hit = next((i for i in by_country.get(cap["c"], []) if states[i]["n"].lower() == cap["a1"].lower()), -1)
        if hit < 0:
            near = sorted(by_country.get(cap["c"], []), key=lambda i: gc_deg((x, y), (states[i]["x"], states[i]["y"])))
            if near and gc_deg((x, y), (states[near[0]]["x"], states[near[0]]["y"])) < 1.5:
                hit = near[0]
        cap["s"] = hit
    # each state's capital: a state-level capital inside it (biggest), else the national capital if it lies there
    for ci, cap in sorted(enumerate(caps), key=lambda t: (max(t[1]["k"]) != 1, -t[1]["p"])):
        s = cap["s"]
        if s >= 0 and states[s]["cap"] < 0 and 1 in cap["k"]:
            states[s]["cap"] = ci
    for ci, cap in enumerate(caps):
        s = cap["s"]
        if s >= 0 and states[s]["cap"] < 0 and cap["k"][0] == 0:
            states[s]["cap"] = ci
    # capitals that lie outside the state they govern (not in the source data)
    for (a3, sname), cname in SHARED_CAPITALS.items():
        ci = cidx.get(a3, -1)
        cap = next((i for i, c in enumerate(caps) if c["c"] == ci and c["n"] == cname), -1)
        for s in states:
            if s and s["c"] == ci and s["n"] == sname and s["cap"] < 0 and cap >= 0:
                s["cap"] = cap

    # national capitals per country (primary first)
    for i, cap in enumerate(caps):
        if 0 in cap["k"] and cap["c"] >= 0:
            countries[cap["c"]].setdefault("caps", []).append(i)
    for c in countries:
        c.setdefault("caps", []).sort(key=lambda i: (not caps[i]["pri"], -caps[i]["p"]))
    return states, caps


def build_state_topology(states):
    """State/province outlines as shared arcs: the arcs between two states of one country are the dashed
    state lines; all arcs of a state make its outline when it is selected. Also: area and neighbours."""
    print("states topology:")
    # islets (< ~40 km²) are left out of the state shapes (they stay in the country layer): about half of all
    # state rings are islets, and they'd cost more download than everything else; a state keeps its largest ring
    entries = []
    for si, s in enumerate(states):
        areas = [abs(ring_area_km2(r)) for r in s["rings"]]
        big = max(range(len(areas)), key=areas.__getitem__) if areas else -1
        entries += [(si, r) for k, r in enumerate(s["rings"]) if areas[k] >= 40 or k == big]
    arcs, arc_owners, arc_seam, ring_refs, ring_area = topology(entries)
    for s in states:
        s["g"], s["area"], s["nb"] = [], 0.0, set()
    for (si, _), refs, area in zip(entries, ring_refs, ring_area):
        if refs is not None:
            states[si]["g"].append(refs)
            states[si]["area"] += area
    meta, tols = [], []
    for own, seam in zip(arc_owners, arc_seam):
        a, b = (list(own) + [-1, -1])[:2]
        if b >= 0:
            states[a]["nb"].add(b)
            states[b]["nb"].add(a)
        inner = b >= 0 and states[a]["c"] == states[b]["c"]
        # dashed line only inside a country; it appears when zoomed in about as far as the states' labels do
        mz = round(max(states[a]["ml"], states[b]["ml"]) * 10) if inner else 0
        meta += [a, b, mz, 1 if seam else 0]   # 4 numbers per arc: two states (-1: none), min zoom x10, seam
        tols.append(STATE_TOL if inner else STATE_EDGE_TOL if b >= 0 else STATE_COAST_TOL)
    enc = encode_arcs(arcs, tols, STATE_QUANT)
    return enc, meta


WD_CACHE = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".cache", "states_wikidata.json")
Q_STATE = """SELECT ?s ?pop ?date ?rank ?wp WHERE {
  VALUES ?s { %s }
  OPTIONAL { ?s p:P1082 ?st . ?st ps:P1082 ?pop ; wikibase:rank ?rank . OPTIONAL { ?st pq:P585 ?date } }
  OPTIONAL { ?wp schema:about ?s ; schema:isPartOf <https://en.wikipedia.org/> . }
}"""


def state_wikidata(states):
    """Population (latest non-deprecated, preferred first) and English Wikipedia title per state, from Wikidata.
    Cached in scripts/.cache (pass --refresh-wikidata to ask again)."""
    from build_rivers import run_batched, qid, num  # noqa: PLC0415  (network helpers, only needed here)
    ids = sorted({s["q"] for s in states if s.get("q")})
    if os.path.exists(WD_CACHE) and "--refresh-wikidata" not in sys.argv:
        with open(WD_CACHE, encoding="utf-8") as f:
            out = json.load(f)
        if all(q in out for q in ids):
            print(f"Wikidata: reusing {WD_CACHE}")
            return out
    print(f"Wikidata: population and Wikipedia titles for {len(ids)} states (a few minutes)")
    best: dict[str, dict] = {q: {} for q in ids}
    for r in run_batched(Q_STATE, ids, size=80):
        q = qid(r["s"])
        d = best.setdefault(q, {})
        if r.get("wp") and not d.get("wiki"):
            import urllib.parse  # noqa: PLC0415
            d["wiki"] = urllib.parse.unquote(r["wp"].rsplit("/", 1)[-1])
        pop = num(r.get("pop"))
        if pop is None or r.get("rank", "").endswith("Deprecated"):
            continue
        score = (r.get("rank", "").endswith("Preferred"), r.get("date") or "", pop)
        if score > tuple(d.get("score", (False, "", 0))):
            d["score"], d["pop"], d["year"] = list(score), int(pop), int(r["date"][:4]) if r.get("date") else None
    out = {q: {k: v for k, v in d.items() if k != "score"} for q, d in best.items()}
    os.makedirs(os.path.dirname(WD_CACHE), exist_ok=True)
    with open(WD_CACHE, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False)
    return out


# ----------------------------------------------------------------------------- main
def main():
    views, countries, cidx, arcs, arc_meta, enc = build_countries()
    states, caps = build_states_and_capitals(countries, cidx)
    state_arcs, state_arc_meta = build_state_topology(states)
    wd = state_wikidata(states)

    # framing radius: how far the main landmass reaches from the label point
    for c in countries:
        r = c["row"]
        lab = (r.get("LABEL_X"), r.get("LABEL_Y"))
        c["r"] = 3.0
        if lab[0] is None:
            continue
        best = None
        for vi, (_, rows, geoms) in enumerate(views[:1]):
            for row, rings in zip(rows, geoms):
                if row["ADM0_A3"] == r["ADM0_A3"]:
                    big = max(rings, key=lambda g: abs(ring_area_km2(g)), default=None)
                    if big:
                        best = max(gc_deg(lab, p) for p in big[::5])
        if best:
            c["r"] = round(min(best, 40.0), 2)

    state_count: dict[int, int] = {}
    for s in states:
        state_count[s["c"]] = state_count.get(s["c"], 0) + 1

    meta = {"generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "quant": QUANT,
            "views": [v for v, _, _ in VIEWS],
            "sources": ["Natural Earth 1:10m admin-0 countries v5.1 (default and India point of view)",
                        "Natural Earth 1:10m admin-1 states/provinces and lines", "Natural Earth 1:10m populated places"]}
    out_countries = []
    for i, c in enumerate(countries):
        r = c["row"]
        iso2 = clean(r.get("ISO_A2")) or clean(r.get("ISO_A2_EH"))
        out_countries.append({k: v for k, v in {
            "a3": r["ADM0_A3"], "n": clean(r.get("NAME")), "ln": clean(r.get("NAME_LONG")), "adm": clean(r.get("ADMIN")),
            "f": clean(r.get("FORMAL_EN")), "i2": iso2.lower() if iso2 and len(iso2) == 2 else None,
            "t": clean(r.get("TYPE")), "sov": clean(r.get("SOVEREIGNT")), "ct": clean(r.get("CONTINENT")), "sr": clean(r.get("SUBREGION")),
            "pop": int(r["POP_EST"]) if r.get("POP_EST") else None, "py": int(r["POP_YEAR"]) if r.get("POP_YEAR") else None,
            "gdp": int(r["GDP_MD"]) if r.get("GDP_MD") else None, "gy": int(r["GDP_YEAR"]) if r.get("GDP_YEAR") else None,
            "inc": clean(r.get("INCOME_GRP")), "q": clean(r.get("WIKIDATAID")),
            "x": round(r.get("LABEL_X") or 0, 3), "y": round(r.get("LABEL_Y") or 0, 3),
            "ml": r.get("MIN_LABEL") or 5, "lr": int(r.get("LABELRANK") or 5), "rad": c["r"],
            "ar": [round(a) for a in c["area"]], "v": c["views"], "cap": c["caps"] or None,
            "ns": state_count.get(i) or None, "g": c["rings"],
        }.items() if v is not None}
        )
    out_caps = [[c["n"], c["x"], c["y"], c["k"][0], c["k"][1], c["c"], c["s"], c["p"], c["z"]] for c in caps]
    flat_meta = [x for m in arc_meta for x in m]

    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, "countries.json"), "w", encoding="utf-8") as f:
        json.dump({"meta": meta, "countries": out_countries, "capitals": out_caps, "arcs": enc, "arcMeta": flat_meta},
                  f, ensure_ascii=False, separators=(",", ":"))
    out_states, types = [], []
    for s in states:
        w = wd.get(s.get("q") or "", {})
        if s["t"] not in types:
            types.append(s["t"])
        wiki = w.get("wiki")
        # [name, type index, country, lon, lat, radius, min label zoom, views, capital, area km², population,
        #  population year, Wikipedia title (1 = same as name), ISO 3166-2, rings (arc refs)]
        #  (neighbours aren't stored: the browser reads them off the arcs two states share)
        out_states.append([s["n"], types.index(s["t"]), s["c"], s["x"], s["y"], s["r"], s["ml"], s["v"], s["cap"],
                           round(abs(s["area"])), w.get("pop"), w.get("year"), 1 if wiki == s["n"] else wiki, s.get("iso"), s["g"]])
    print(f"  {sum(1 for s in out_states if s[10])} states with population, {sum(1 for s in out_states if s[12])} with a Wikipedia article")
    meta_s = dict(meta, quant=STATE_QUANT, sources=meta["sources"] + ["Wikidata (CC0): state population and Wikipedia links"])
    with open(os.path.join(OUT, "states.json"), "w", encoding="utf-8") as f:
        # column by column (compresses better than row by row): cols[k][i] is field k of state i
        json.dump({"meta": meta_s, "types": types, "cols": [list(col) for col in zip(*out_states)], "arcs": state_arcs, "arcMeta": state_arc_meta},
                  f, ensure_ascii=False, separators=(",", ":"))
    for fn in ("countries.json", "states.json"):
        print(f"  {fn}: {os.path.getsize(os.path.join(OUT, fn)) / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
