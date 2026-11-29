"""Build the static Borders & Capitals layer from Natural Earth 1:10m (public domain).

Writes two files into public/borders/ (committed to git; borders change rarely, so run this rarely):
  countries.json  country outlines as a shared-arc topology for two points of view
                  (international/de facto and India's official view), country facts, capitals
  states.json     state/province boundary lines, states/provinces with their capitals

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
from build_rivers import cached, read_dbf, read_shp_polylines, simplify, chain_lines, encode, QUANT  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "public", "borders")
NE = "https://naciscdn.org/naturalearth/10m/cultural/"

COUNTRY_TOL = 0.012   # Douglas-Peucker tolerance in degrees (~1.3 km) for land borders
COAST_TOL = 0.03      # coastlines (drawn only around the selected country; the Earth image shows them anyway)
STATE_TOL = 0.025     # state lines are thin dashes: ~2.7 km detail is plenty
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

    # 1) every undirected edge -> the (view, country) owners whose outline uses it
    owners: dict[int, tuple] = {}
    rings_by_owner = []  # (owner, vi, ci, [vertex keys], [points])
    for vi, (_, rows, geoms) in enumerate(views):
        for r, rings in zip(rows, geoms):
            ci = cidx[r["ADM0_A3"]]
            o = vi * 1000 + ci
            for ring in rings:
                pts = [ring[0]]
                for p in ring[1:]:
                    if vkey(p) != vkey(pts[-1]):
                        pts.append(p)
                if len(pts) < 4:
                    continue
                countries[ci]["area"][vi] += ring_area_km2(pts)
                keys = [vkey(p) for p in pts]
                for a, b in zip(keys, keys[1:]):
                    k = ekey(a, b)
                    t = owners.get(k, ())
                    if o not in t:
                        owners[k] = t + (o,)
                rings_by_owner.append((o, vi, ci, keys, pts))
    print(f"{len(owners)} distinct edges")

    # 2) split each ring into runs of edges with the same owners; the lowest owner emits each run as an arc
    arcs, arc_meta, edge_arc = [], [], {}

    def runs_of(keys, pts):
        sig = []
        for i in range(len(keys) - 1):
            sig.append((owners[ekey(keys[i], keys[i + 1])], on_seam(pts[i], pts[i + 1])))
        n = len(sig)
        start = next((i for i in range(n) if sig[i] != sig[i - 1]), None)
        if start is None:  # whole ring shares one signature (island, enclave)
            return [(sig[0], list(range(n + 1)), True)]
        out, cur = [], [start]
        for s in range(n):
            i = (start + s) % n
            if s > 0 and sig[i] != sig[i - 1]:
                out.append((sig[cur[0]], cur + [i], False))
                cur = [i]
            elif s > 0:
                cur.append(i)
        out.append((sig[cur[0]], cur + [start], False))
        return out

    all_runs = []
    for o, vi, ci, keys, pts in rings_by_owner:
        runs = runs_of(keys, pts)
        all_runs.append((o, vi, ci, keys, pts, runs))
        for (own, seam), idx, closed in runs:
            if o != min(own):
                continue
            aid = len(arcs)
            arcs.append([pts[i % (len(pts) - 1)] if i == len(pts) - 1 else pts[i] for i in idx])
            per_view = [[], []]
            for x in own:
                per_view[x // 1000].append(x % 1000)
            meta = []
            for pv in per_view:
                meta += (pv + [-1, -1])[:2]
            arc_meta.append(meta + [1 if seam else 0])
            for j in range(len(idx) - 1):
                a, b = keys[idx[j]], keys[idx[j + 1]]
                edge_arc[ekey(a, b)] = (aid, a)

    # 3) every ring as a list of arc references (~id = reversed)
    bad = 0
    for o, vi, ci, keys, pts, runs in all_runs:
        refs = []
        for _, idx, _ in runs:
            last = None
            for j in range(len(idx) - 1):
                a, b = keys[idx[j]], keys[idx[j + 1]]
                aid, start = edge_arc[ekey(a, b)]
                if aid != last:
                    refs.append(aid if start == a else ~aid)
                    if last is not None:
                        bad += 1
                    last = aid
        countries[ci]["rings"][vi].append(refs)
    if bad:
        print(f"  note: {bad} runs map onto more than one arc (pinch points); harmless")

    # 4) simplify each arc once, so neighbours stay seamless
    nv0 = sum(len(a) for a in arcs)
    enc = []
    for a, m in zip(arcs, arc_meta):
        coast = not ((m[0] >= 0 and m[1] >= 0) or (m[2] >= 0 and m[3] >= 0))
        s = simplify(a, COAST_TOL if coast else COUNTRY_TOL)
        if a[0] == a[-1] and len(s) < 4:  # keep tiny islands as small rings rather than dropping them
            step = max(1, (len(a) - 1) // 3)
            s = a[:-1:step][:3] + [a[0]]
        enc.append(encode(s))
    nv = sum(len(e) // 2 for e in enc)
    print(f"{len(arcs)} arcs, {nv0} -> {nv} vertices")
    return views, countries, cidx, arcs, arc_meta, enc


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
        })
        bbox.append((min(xs), min(ys), max(xs), max(ys)))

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
    print(f"{sum(1 for s in states if s)} states/provinces, {len(caps)} capitals")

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


def build_state_lines(cidx):
    rows, geoms = load("ne_10m_admin_1_states_provinces_lines")
    groups: dict[tuple, list] = {}
    seen = set()
    dup = 0
    for r, parts in zip(rows, geoms):
        cls = r.get("FEATURECLA") or ""
        if cls in ("Admin-1 boundary indicator",) or not parts:
            continue
        vis = [visible_in(r, f, "FEATURECLA")[0] for f in ("FCLASS_ISO", "FCLASS_IN")]
        mask = vis[0] | vis[1] << 1
        if not mask:
            continue
        ci = cidx.get(r.get("ADM0_A3"), cidx.get(r.get("SOV_A3"), -1))
        mz = round(min(11.0, max(3.0, r.get("MIN_ZOOM") or 8)), 1)
        for part in parts:
            # drop pieces already drawn by another line record (rare overlaps in the source)
            keep = [part[0]]
            for p, q in zip(part, part[1:]):
                k = ekey(vkey(p), vkey(q))
                if k in seen:
                    dup += 1
                    if len(keep) >= 2:
                        groups.setdefault((ci, mz, mask), []).append(keep)
                    keep = [q]
                    continue
                seen.add(k)
                keep.append(q)
            if len(keep) >= 2:
                groups.setdefault((ci, mz, mask), []).append(keep)
    lines = []
    nv0 = nv = 0
    for (ci, mz, mask), ls in groups.items():
        for c in chain_lines(ls):
            nv0 += len(c)
            s = simplify(c, STATE_TOL)
            if len(s) >= 2 and not (len(s) == 2 and s[0] == s[1]):
                nv += len(s)
                lines.append([encode(s), ci, int(mz * 10), mask])
    print(f"state lines: {len(lines)} polylines, {nv0} -> {nv} vertices ({dup} duplicate edges skipped)")
    return lines


# ----------------------------------------------------------------------------- main
def main():
    views, countries, cidx, arcs, arc_meta, enc = build_countries()
    states, caps = build_states_and_capitals(countries, cidx)
    lines = build_state_lines(cidx)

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
        if s:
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
    out_states = [[s["n"], s["t"], s["c"], s["x"], s["y"], s["r"], s["ml"], s["v"], s["cap"]] if s else None for s in states]
    out_states = [s for s in out_states if s]
    with open(os.path.join(OUT, "states.json"), "w", encoding="utf-8") as f:
        json.dump({"meta": meta, "states": out_states, "lines": lines}, f, ensure_ascii=False, separators=(",", ":"))
    for fn in ("countries.json", "states.json"):
        print(f"  {fn}: {os.path.getsize(os.path.join(OUT, fn)) / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
