#!/usr/bin/env python3
"""Collect per-frame, paired samples from the ThreeRT development APK over adb."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import math
from pathlib import Path
import re
import shlex
import subprocess
import sys
import time
import uuid

if __package__:
    from . import presentation
else:
    import presentation

PACKAGE = "dev.threert.play"
ACTIVITY = PACKAGE + "/.MainActivity"
PREVIEW = "dev.threert.preview"
CATALOG = Path(__file__).resolve().parents[1] / "catalog" / "sources.json"
HEIGHTS = (540, 720, 900, 1080)
# Native FrameBudget steps, including sizes below the launcher's lowest cap.
AUTO_HEIGHTS = (324, 360, 414, 468, 540, 594, 648, 720, 810, 900, 990, 1080)
SPEED_HEIGHTS = (270, 288)
AUTO_COLUMNS = {"width", "height", "targetFps", "thermal", "adpf"}
GAMES = ("derby", "snowball", "anatomy", "bull", "coast")
PRESETS = ("original", "ultra", "high", "lod", "mobile", "rapid")
VARIANTS = ("web", "stock", "original", "handheld")
ADAPTIVE = {"auto": 0, "generic": 0, "pace30": 30, "pace60": 60}
HANDHELD = ("handheld", "handheld-stock", "handheld-bridge", *ADAPTIVE)
BRIDGE = ("bridge", "handheld-bridge")
MAX_SEED = 2147483647
STATS = "files/metrics.json"


class Failure(Exception):
    """A sample or transport failure. Never convert this to a frame rate."""


def digest(data):
    return hashlib.sha256(data).hexdigest()


def utc():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def save(path, value):
    pending = path.with_suffix(".tmp")
    pending.write_text(json.dumps(value, indent=2, ensure_ascii=False, allow_nan=False) + "\n",
                       encoding="utf-8")
    pending.replace(path)


def options(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("-s", "--serial", help="adb serial (optional for a single device)")
    parser.add_argument("--preview", action="store_true", help="target the side-by-side ThreeRT Preview APK")
    parser.add_argument("--adb", default="adb", help="path to adb")
    parser.add_argument("--catalog", type=Path, default=CATALOG)
    parser.add_argument("--out", type=Path, help="new or empty output directory")
    parser.add_argument("--games", nargs="+", default=GAMES, help="trial IDs or slugs")
    parser.add_argument("--variants", nargs="+", default=VARIANTS,
                        help="web, stock, handheld, handheld-stock, bridge, handheld-bridge, auto, generic, pace30, pace60, "
                             "or a native preset from "
                             + ", ".join(PRESETS))
    parser.add_argument("--heights", "--resolution", nargs="+", type=int, choices=HEIGHTS, default=[720])
    parser.add_argument("--rounds", type=int, default=2)
    parser.add_argument("--seed", type=int, default=71523)
    parser.add_argument("--warmup", type=int, default=3000, help="warmup in ms")
    parser.add_argument("--duration", type=int, default=12000, help="timed interval in ms")
    parser.add_argument("--cooldown", type=float, default=5, help="seconds between attempts")
    parser.add_argument("--timeout", type=float, default=150, help="extra seconds for loading and entry")
    parser.add_argument("--passes", action="store_true", help="append separate native GPU pass trials")
    parser.add_argument("--battery", action="store_true", help="record battery temperature before and after")
    parser.add_argument("--display", action="store_true",
                        help="observe SurfaceFlinger presentation timestamps for native samples")
    parser.add_argument("--no-run-id", action="store_true", help="legacy host, require fresh device timestamp")
    parser.add_argument("--dry-run", action="store_true", help="print plan without adb or file writes")
    args = parser.parse_args(argv)
    if not (1 <= args.rounds <= MAX_SEED and 1 <= args.seed <= MAX_SEED):
        parser.error("rounds and seed must be positive signed 32-bit integers")
    if not (0 <= args.warmup <= 30000 and 1000 <= args.duration <= 120000):
        parser.error("warmup must be 0–30000 ms and duration must be 1000–120000 ms")
    if not (0 <= args.cooldown < math.inf and 0 < args.timeout < math.inf):
        parser.error("use a finite nonnegative cooldown and positive timeout")
    for item in args.variants:
        if item not in ("web", "stock") + BRIDGE + HANDHELD + PRESETS:
            parser.error("unsupported variant " + item)
    if any(len(set(items)) != len(items) for items in (args.heights, args.variants)):
        parser.error("duplicate heights or variants")
    if args.passes and set(args.variants) == {"web"}:
        parser.error("--passes needs at least one native variant")
    return args


def _read_manifest_dir(directory: Path):
    manifests = []
    raw_blobs = []
    for sub in sorted(p for p in directory.iterdir() if p.is_dir() and not p.name.startswith(".")):
        mfile = sub / "threert.json"
        if not mfile.is_file():
            continue
        blob = mfile.read_bytes()
        raw_blobs.append(blob)
        m = json.loads(blob)
        origin = m.get("origin") or {}
        external = origin.get("mode") == "external-lobby"
        manifests.append(dict(
            id=m["id"],
            slug=origin.get("slug", m["id"]),
            aliases=m.get("aliases", []),
            title=m["name"],
            version=origin.get("upstreamVersion", m["version"]),
            entrySha256=origin.get("entrySha256", ""),
            renderer=origin.get("renderer", "webgpu"),
            roomRequired=external,
            rank=origin.get("rank", 999),
            quality=m.get("quality"),
            hasTrial=bool(m.get("trial")),
        ))
    manifests.sort(key=lambda g: (g["rank"], g["id"]))
    return manifests, raw_blobs


def load_catalog(path: Path):
    """Load sources.json, a directory of <slug>/threert.json manifests, or a single catalog JSON file."""
    if path.is_dir():
        manifests, raw_blobs = _read_manifest_dir(path)
        return {"games": manifests}, b"".join(raw_blobs)
    blob = path.read_bytes()
    parsed = json.loads(blob)
    if isinstance(parsed, dict) and isinstance(parsed.get("sources"), list) and "games" not in parsed:
        manifests = []
        raw_blobs = [blob]
        for src in parsed["sources"]:
            mdir = src.get("manifests")
            if mdir:
                items, blobs = _read_manifest_dir(path.parent / mdir)
                manifests.extend(items)
                raw_blobs.extend(blobs)
        return {"games": manifests}, b"".join(raw_blobs)
    return parsed, blob


def handheld_preset(game, variant):
    if variant == "generic" or not game.get("quality"):
        return "mobile"
    gpu = (game.get("quality") or {}).get("gpu") or []
    low = gpu[-1] if gpu else {}
    if variant == "pace30":
        return "mobile"
    return "rapid" if low.get("rasterQuality") == "performance" else "mobile"


def plan(args, catalog):
    titles = list(catalog.get("games", [])) + list(catalog.get("supplemental", [])[:1]) + list(catalog.get("pinned", []))
    selected = []
    for name in args.games:
        def matches(g):
            aliases = list(g.get("aliases") or [])
            if g.get("trial"):
                aliases.append(g["trial"])
            return name in (g.get("slug"), g.get("id"), *aliases)
        game = next((g for g in titles if matches(g)), None)
        if not game or game.get("roomRequired") or (not game.get("hasTrial", True)):
            raise ValueError("not an installed solo trial: " + name)
        if game in selected:
            raise ValueError("duplicate game: " + name)
        selected.append(game)

    result = []
    # Counterbalance each pair by reversing the same block. Rotate the first
    # condition between titles and pairs. Profiled attempts run in a later block.
    for profile in ([False, True] if args.passes else [False]):
        variants = [v for v in args.variants if not profile or v != "web"]
        for r in range(args.rounds):
            seed = (args.seed - 1 + r) % MAX_SEED + 1
            for h, height in enumerate(args.heights):
                for g, game in enumerate(selected):
                    shift = (g + h + r // 2) % len(variants)
                    order = variants[shift:] + variants[:shift]
                    for variant in (reversed(order) if r % 2 else order):
                        tune = "stock" if variant in ("web", "stock", "handheld-stock") else "handheld"
                        if variant in BRIDGE:
                            tune = "bridge"
                        preset = variant if variant in PRESETS else "original"
                        if variant in HANDHELD:
                            preset = handheld_preset(game, variant)
                        label = (game.get("aliases") or [None])[0] or game.get("trial") or game["slug"]
                        result.append(dict(
                            index=len(result) + 1, round=r + 1, game=label,
                            slug=game["slug"], title=game["title"], version=game["version"],
                            revision=game["entrySha256"], sourceRenderer=game["renderer"],
                            variant=variant, renderer="web" if variant == "web" else "native",
                            preset=preset, tune=tune,
                            width=height * 16 // 9, height=height, warmupMs=args.warmup,
                            durationMs=args.duration, seed=seed, passProfile=profile))
    return result


def intent(sample, activity=ACTIVITY):
    fields = dict(game=sample["slug"], renderer=sample["renderer"], benchmark="true",
                  trial=sample["preset"], tune=sample["tune"], resolution=sample["height"],
                  warmup=sample["warmupMs"], duration=sample["durationMs"], seed=sample["seed"])
    if sample.get("variant") in ADAPTIVE:
        fields["baseline"] = sample["variant"]
    if sample.get("runId"):
        fields["runId"] = sample["runId"]
    if sample["passProfile"]:
        fields["debug"] = "passes"
    return ["am", "start", "-W", "-S", "-n", activity] + [
        word for k, v in fields.items() for word in ("--es", k, str(v))]


def aligned(rows, columns, passes):
    """GPU timestamps arrive later. Join by source vsync, never by receipt row."""
    tokens = {row[columns["vsyncNs"]]: i for i, row in enumerate(rows)}
    if len(tokens) != len(rows) or min(tokens) <= 0:
        raise Failure("invalid or repeated frame token")
    gpu, indices = [None] * len(rows), [None] * len(rows)
    for i, row in enumerate(rows):
        if i and row[columns["vsyncNs"]] - rows[i - 1][columns["vsyncNs"]] != row[columns["vsyncDeltaNs"]]:
            raise Failure("frame tokens disagree with intervals")
        token = row[columns["gpuVsyncNs"]]
        j = tokens.get(token)
        ns = row[columns["gpuNs"]]
        if token < 0 or token > row[columns["vsyncNs"]] or ns < -1 or (ns > 0 and not token):
            raise Failure("invalid GPU token or duration")
        if j is not None and ns > 0:
            if gpu[j] is not None or j > i:
                raise Failure("duplicate or future GPU token")
            gpu[j] = ns
    if not isinstance(passes, list):
        raise Failure("invalid pass samples")
    for i, p in enumerate(passes):
        if not isinstance(p, dict) or type(p.get("vsyncNs")) is not int:
            raise Failure("invalid pass token")
        j = tokens.get(p["vsyncNs"])
        if j is not None and isinstance(p.get("passes"), list) and p["passes"]:
            if indices[j] is not None:
                raise Failure("duplicate pass token")
            indices[j] = i
    return dict(gpuNs=gpu, passIndices=indices)


def validate_auto(report, rows, columns, cap):
    """Check the recorded backing, not the size of the output SurfaceView."""
    initial, hz = report.get("initialHeight"), report.get("refreshHz")
    if type(initial) is not int or initial not in AUTO_HEIGHTS or initial > cap:
        raise Failure("invalid initialHeight")
    if type(hz) not in (int, float) or not 0 <= hz < math.inf:
        raise Failure("invalid refreshHz")
    if type(report.get("changedSize")) is not bool:
        raise Failure("missing or invalid changedSize")
    previous = None
    for i, row in enumerate(rows):
        w, h = row[columns["width"]], row[columns["height"]]
        speed_step = h in SPEED_HEIGHTS and (h >= 288 or report.get("targetFps") != 30)
        if (h not in AUTO_HEIGHTS and not speed_step) or h > cap or w * 9 != h * 16:
            raise Failure(f"invalid adaptive backing at frame {i}: {w}x{h}")
        if previous is not None and previous != h and not report["changedSize"]:
            raise Failure("adaptive transition without changedSize")
        previous = h
        if row[columns["targetFps"]] not in (30, 60):
            raise Failure(f"invalid targetFps at frame {i}")
        if row[columns["thermal"]] not in range(-1, 7) or row[columns["adpf"]] not in (0, 1):
            raise Failure(f"invalid thermal or adpf at frame {i}")
    for field, key in (("backingWidth", "width"), ("backingHeight", "height")):
        if type(report.get(field)) is not int or report[field] != rows[-1][columns[key]]:
            raise Failure(f"{field} disagrees with final measured frame")


def validate(report, sample):
    """Verify identity, play gate, backing size and timing before publishing a sample."""
    if not isinstance(report, dict):
        raise Failure("expected a metrics object")
    expected = {k: sample[k] for k in (
        "renderer", "preset", "tune", "height", "revision", "version", "seed",
        "warmupMs", "durationMs", "passProfile")}
    variant = sample.get("variant")
    auto = variant in ADAPTIVE
    expected.update(game=sample["slug"], fixed=not auto, active=True)
    if auto:
        # Zero is the launch preference for automatic 30/60 selection. Each
        # measured frame records the actual nonzero goal for that cycle.
        if sample["renderer"] != "native" or sample["tune"] != "handheld" or sample["height"] not in HEIGHTS:
            raise Failure("unexpected auto target")
        expected.update(adaptive=True, targetFps=ADAPTIVE[variant])
    else:
        expected.update(backingWidth=sample["width"], backingHeight=sample["height"], changedSize=False)
        if "adaptive" in report:  # pre-adaptive hosts omitted this flag
            expected.update(adaptive=False)
    if sample.get("runId"):
        expected["runId"] = sample["runId"]
    wrong = [k for k, v in expected.items() if type(report.get(k)) is not type(v) or report[k] != v]
    if auto and wrong == ["preset"] and report.get("deviceTier") in ("high", "mid") and report.get("preset") in ("ultra", "high", "mobile", "rapid"):
        wrong = []
    if wrong:
        raise Failure("missing or mismatched " + ", ".join(wrong))
    native = sample["renderer"] == "native"
    if report.get("backend") not in (("wgpu/Vulkan",) if native else ("WebGL2", "WebGPU")):
        raise Failure("unexpected backend")
    if report.get("fallback") or report.get("fallbacks"):
        raise Failure("renderer fallback")
    materials = report.get("materials")
    if materials is not None or (native and sample["sourceRenderer"] == "webgl"):
        if not isinstance(materials, dict) or materials.get("fallbacks") != 0:
            raise Failure("material fallback or missing material counters")
    rows = report.get("frames")
    if (not isinstance(rows, list) or not 2 <= len(rows) <= 10000 or
            type(report.get("count")) is not int or report["count"] != len(rows)):
        raise Failure("missing or inconsistent frame count")
    names = report.get("columns")
    if not isinstance(names, str):
        raise Failure("missing frame schema")
    names = names.split(",")
    columns = {k: i for i, k in enumerate(names)}
    required = {"vsyncDeltaNs", "draws", "submits"}
    if native:
        required.update(("vsyncNs", "gpuVsyncNs", "gpuNs", "totalHostNs", "guestNs"))
    if auto:
        required.update(AUTO_COLUMNS)
    elif AUTO_COLUMNS.intersection(columns):
        raise Failure("unexpected adaptive columns in fixed trial")
    if len(columns) != len(names) or not required.issubset(columns):
        raise Failure("unexpected frame schema")
    for row in rows:
        if (not isinstance(row, list) or len(row) != len(names) or
                any(type(n) is not int or not -(2**63) <= n < 2**63 for n in row) or
                row[columns["vsyncDeltaNs"]] <= 0 or (native and row[columns["guestNs"]] < 0)):
            raise Failure("invalid frame counters or interval")
    if auto:
        validate_auto(report, rows, columns, sample["height"])
    elapsed = sum(row[columns["vsyncDeltaNs"]] for row in rows)
    # WebView rounds each interval to integral nanoseconds.
    if elapsed + (0 if native else len(rows) / 2) < sample["durationMs"] * 1e6:
        raise Failure("short measurement window")
    for name, value in (("ms", elapsed / 1e6), ("fps", len(rows) * 1e9 / elapsed)):
        got = report.get(name)
        if type(got) not in (float, int) or not math.isclose(value, got, rel_tol=1e-7):
            raise Failure("inconsistent " + name)
    if native:
        sync = aligned(rows, columns, report.get("passSamples", []))
        if sample["passProfile"] and not any(i is not None for i in sync["passIndices"]):
            raise Failure("no aligned native pass samples")
        return sync
    return None


def _percentile_ms(ordered, percent):
    """Nearest rank, matching the host's use of the lower median."""
    return ordered[(len(ordered) * percent - 1) // 100] / 1e6 if ordered else None


def _timings(values):
    ordered = sorted(values)
    return dict(p50Ms=_percentile_ms(ordered, 50), p95Ms=_percentile_ms(ordered, 95))


def _misses(deltas, goals):
    # Strict deadlines round up by less than a nanosecond. The separate late
    # threshold uses exactly the integer arithmetic in FrameBudget.frame().
    misses = late = 0
    for dt, hz in zip(deltas, goals):
        misses += dt > (1_000_000_000 + hz - 1) // hz
        late += dt > (1_000_000_000 // hz) * 6 // 5
    return dict(count=misses, pct=100 * misses / len(deltas),
                lateCount=late, latePct=100 * late / len(deltas))


def _distribution(deltas, keys, fields):
    """Assign each measured interval to the observation at its endpoint."""
    groups = {}
    for ns, key in zip(deltas, keys):
        group = groups.setdefault(key, [0, 0])
        group[0] += 1
        group[1] += ns
    total = sum(deltas)
    return [dict(zip(fields, key), count=n, ms=t / 1e6, timePct=100 * t / total, fps=n * 1e9 / t)
            for key, (n, t) in sorted(groups.items())]


def _windows(deltas):
    # Never split an interval or synthesize a submission. A long stall makes
    # its window longer and is included in full, even in the final window.
    result = []
    start = elapsed = count = 0
    for i, dt in enumerate(deltas):
        elapsed += dt
        count += 1
        if elapsed >= 1_000_000_000 or i + 1 == len(deltas):
            result.append(dict(startMs=start / 1e6, ms=elapsed / 1e6, count=count,
                               fps=count * 1e9 / elapsed, complete=elapsed >= 1_000_000_000))
            start += elapsed
            elapsed = count = 0
    return result


def summarize(report, sample):
    """Return JSON-safe submission statistics. Reject failed or unverified data."""
    if sample.get("status", "valid") != "valid":
        raise Failure("cannot summarize a failed sample")
    return _summary(report, sample, validate(report, sample))


def _summary(report, sample, sync):
    rows = report["frames"]
    columns = {key: i for i, key in enumerate(report["columns"].split(","))}
    deltas = [row[columns["vsyncDeltaNs"]] for row in rows]
    ordered = sorted(deltas)
    n, elapsed = len(deltas), sum(deltas)
    slow = (n + 99) // 100
    auto = sample.get("variant") in ADAPTIVE
    sizes = ([(row[columns["width"]], row[columns["height"]]) for row in rows] if auto
             else [(report["backingWidth"], report["backingHeight"])] * n)
    goals = [row[columns["targetFps"]] for row in rows] if auto else []
    misses = {str(hz): _misses(deltas, [hz] * n) for hz in (30, 60)}
    misses["target"] = _misses(deltas, goals) if auto else None

    def changes(values):
        return sum(a != b for a, b in zip(values, values[1:]))

    def states(key):
        return _distribution(deltas, ((row[columns[key]],) for row in rows), (key,)) if auto else []

    gpu = guest = None
    if sync is not None:
        times = [ns for ns in sync["gpuNs"] if ns is not None]
        received = sum(row[columns["gpuNs"]] > 0 for row in rows)
        matched_passes = sum(index is not None for index in sync["passIndices"])
        gpu = dict(_timings(times), aligned=len(times), missing=n - len(times),
                   unmatched=received - len(times), coveragePct=100 * len(times) / n,
                   alignedPasses=matched_passes, unmatchedPasses=len(report.get("passSamples", [])) - matched_passes)
        guest = _timings(row[columns["guestNs"]] for row in rows)
    return dict(
        count=n, ms=elapsed / 1e6, fps=n * 1e9 / elapsed,
        p50Ms=_percentile_ms(ordered, 50), p95Ms=_percentile_ms(ordered, 95),
        p99Ms=_percentile_ms(ordered, 99), longestMs=ordered[-1] / 1e6,
        onePercentLowFps=slow * 1e9 / sum(ordered[-slow:]), slowestCount=slow,
        misses=misses, windows=_windows(deltas), adaptive=auto, capHeight=sample["height"],
        resolutions=_distribution(deltas, sizes, ("width", "height")), resolutionChanges=changes(sizes),
        targets=states("targetFps"), targetChanges=changes(goals),
        thermal=states("thermal"), adpf=states("adpf"), refreshHz=report["refreshHz"] if auto else None,
        gpu=gpu, guest=guest)


class Device:
    """Restrict all state changes to the development package."""

    def __init__(self, args):
        self.package = PREVIEW if args.preview else PACKAGE
        self.activity = PREVIEW + "/" + PACKAGE + ".MainActivity" if args.preview else ACTIVITY
        self.prefix = [args.adb] + (["-s", args.serial] if args.serial else [])

    def shell(self, *args, optional=False, timeout=12):
        try:
            p = subprocess.run(self.prefix + ["shell", shlex.join(args)], stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise Failure(f"adb {args[0]} failed ({type(exc).__name__})") from exc
        if p.returncode and not optional:
            error = p.stderr.decode(errors="replace").strip().splitlines()
            reason = error[-1][:160] if error else f"exit {p.returncode}"
            raise Failure(f"adb {args[0]}: {reason}")
        return p.stdout if not p.returncode else b""

    def read(self, command):
        return self.shell("run-as", self.package, "sh", "-c", command)

    def stamp(self):
        return self.read(f"if [ -s {STATS} ]; then stat -c '%i:%s:%Y' {STATS}; fi").strip()

    def stats(self):
        return self.read(f"cat {STATS}")

    def pid(self):
        pid = self.shell("pidof", self.package, optional=True).decode().strip()
        if not re.fullmatch(r"[1-9][0-9]*", pid):
            raise Failure("development app not running")
        return pid

    def foreground(self):
        state = self.shell("dumpsys", "activity", "activities", self.package).decode(errors="replace")
        name = r"\b" + presentation.activity_pattern(self.package) + r"\b"
        lines = [line for line in state.splitlines() if re.search(
            r"\b(?:topResumedActivity|mResumedActivity|ResumedActivity)\s*[:=]", line)]
        if lines:
            return any(re.search(name, line) for line in lines)
        # Some releases only expose the resumed flag in the client dump.
        activity = self.shell("dumpsys", "activity", self.activity).decode(errors="replace")
        return bool(re.search(name, activity) and re.search(r"\bmResumed=true\b", activity))

    def app_log(self, pid):
        # Error-level messages only, scoped to the exact process and app tag.
        return self.shell("logcat", "-d", "--pid=" + pid, "-v", "brief", "ThreeRT:E",
                          "*:S", optional=True).decode(errors="replace")

    def temperature(self):
        try:
            data = self.shell("dumpsys", "battery").decode(errors="replace")
            m = re.search(r"^\s*temperature:\s*(-?\d+)\s*$", data, re.M)
            return int(m[1]) / 10 if m else None
        except Failure:
            return None

    def stop(self):
        self.shell("am", "force-stop", self.package)


def read_json(raw):
    try:
        value = json.loads(raw)
    except (ValueError, UnicodeError) as exc:
        raise Failure("could not parse host metrics") from exc
    if not isinstance(value, dict):
        raise Failure("expected host metrics object")
    return value


def check_legacy(report, old, start_ms, logs):
    # An older APK may lack a run nonce. A changed atomic file by itself is
    # insufficient. Check the device clock and, where needed, its active event.
    stamp = report.get("time")
    minimum = report.get("durationMs")
    if (type(stamp) is not int or type(minimum) is not int or
            stamp <= old or stamp < start_ms + minimum):
        raise Failure("stale legacy timestamp")
    if "active" not in report:
        active = re.search(r'\b(?:Trial |Reference \{"type":"trial",).*?"phase":"active"', logs)
        if not active:
            raise Failure("missing active gameplay evidence")
        return dict(report, active=True)
    return report


def wait_result(device, pid, old_stamp, start, sample, timeout):
    # No screenshots or frame polling in the timed window. AtomicFile replaces
    # the completed report. Poll only its small stat record while waiting.
    earliest = start + (sample["warmupMs"] + sample["durationMs"]) / 1000
    deadline = earliest + timeout
    time.sleep(max(0, earliest - time.monotonic()))
    next_log = earliest + 5
    while True:
        stamp = device.stamp()
        if stamp and stamp != old_stamp:
            return
        if device.pid() != pid:
            raise Failure("app process changed before a result")
        now = time.monotonic()
        if now >= deadline:
            raise Failure("no fresh metrics before timeout")
        if now >= next_log:
            match = re.search(r"\b(Page error|Render thread|Benchmark output)\b[^\n]*",
                              device.app_log(pid))
            if match:
                raise Failure(match[0][:220])
            next_log = now + 10
        time.sleep(min(2, deadline - now))


def attempt(device, sample, root, args):
    tag = "{index:03d}-{game}-{height}-r{round:02d}-{variant}".format(**sample)
    if sample["passProfile"]:
        tag += "-passes"
    directory = root / tag
    directory.mkdir()
    item = dict(sample, directory=tag, startedAt=utc(), status="failed", errors=[],
                metricsPath=None, metricsSha256=None, alignmentPath=None, summaryPath=None)
    item["intent"] = intent(item, device.activity)
    launched, cancelled = False, False
    before, previous, pid = None, b"", None
    display = None
    started = time.monotonic()

    def capture():
        raw = device.stats()
        if not raw or raw == previous:
            raise Failure("unchanged metrics file")
        (directory / "metrics.json").write_bytes(raw)
        item.update(metricsPath=tag + "/metrics.json", metricsSha256=digest(raw))
        return raw

    try:
        before = device.stamp()  # also verifies that run-as is available
        if args.no_run_id:
            # Stop any earlier writer before recording the legacy baseline.
            device.stop()
            before = device.stamp()
        if before:
            previous = device.stats()
        if args.battery:
            item["batteryStartC"] = device.temperature()
        if args.no_run_id:
            old = read_json(previous).get("time") if previous else 0
            if type(old) is not int:
                raise Failure("previous legacy timestamp not available")
            item["deviceStartMs"] = int(device.read("date +%s")) * 1000
        launched = True
        launch_at = time.monotonic()
        output = device.shell(*item["intent"], timeout=45).decode(errors="replace")
        if "Status: ok" not in output or "Error:" in output:
            raise Failure("activity start did not succeed")
        pid = device.pid()
        if not device.foreground():
            raise Failure("activity not in foreground after launch")
        if args.display and sample["renderer"] == "native":
            display = presentation.Presentations(device.shell, device.package)
            display.start()
        wait_result(device, pid, before, launch_at, item, args.timeout)
        # Older AtomicFile implementations expose the destination briefly
        # during a write. Keep raw bytes even if parsing eventually fails.
        for retry in range(3):
            try:
                report = read_json(capture())
                break
            except Failure:
                if retry == 2:
                    raise
                time.sleep(.2)
        if device.pid() != pid or not device.foreground():
            raise Failure("foreground or process changed during the sample")
        if args.no_run_id:
            logs = device.app_log(pid) if "active" not in report else ""
            report = check_legacy(report, old, item["deviceStartMs"], logs)
        sync = validate(report, item)
        summary = _summary(report, item, sync)
        if sync is not None:
            save(directory / "alignment.json", sync)
            item.update(alignmentPath=tag + "/alignment.json",
                        alignedGpuCount=sum(v is not None for v in sync["gpuNs"]),
                        alignedPassCount=sum(v is not None for v in sync["passIndices"]))
        item["status"] = "valid"
    except KeyboardInterrupt:
        item["errors"].append("cancelled")
        cancelled = True
    except (Failure, ValueError, OverflowError) as exc:
        item["errors"].append(str(exc))
    finally:
        if display is not None:
            capture_data = display.finish()
            save(directory / "display.json", capture_data)
            item["displayPath"] = tag + "/display.json"
            if item["status"] == "valid":
                summary["display"] = presentation.summarize_presents(report, capture_data)
                item["displayComplete"] = summary["display"]["complete"]
        if launched:
            if item["metricsPath"] is None:
                try:
                    if device.stamp() not in (b"", before):
                        capture()
                except Failure:
                    pass
            if args.battery:
                item["batteryEndC"] = device.temperature()
            try:
                device.stop()
            except Failure as exc:
                item["errors"].append(str(exc))
                item["status"] = "failed"
        if item["status"] == "valid":
            save(directory / "summary.json", summary)
            item["summaryPath"] = tag + "/summary.json"
        item.update(launched=launched, endedAt=utc(), elapsedSeconds=round(time.monotonic() - started, 3))
        save(directory / "sample.json", item)
        with (root / "samples.jsonl").open("a", encoding="utf-8") as file:
            file.write(json.dumps(item, ensure_ascii=False) + "\n")
    if cancelled:
        raise KeyboardInterrupt
    return item


def main(argv=None):
    args = options(argv)
    try:
        parsed_catalog, data = load_catalog(args.catalog)
        samples = plan(args, parsed_catalog)
        device = Device(args)
        manifest = dict(schema=1, package=device.package, activity=device.activity, catalogSha256=digest(data),
                        collectorSha256=digest(Path(__file__).read_bytes()), cooldown=args.cooldown,
                        timeout=args.timeout, battery=args.battery, requireRunId=not args.no_run_id,
                        display=args.display, displayCollectorSha256=digest(Path(presentation.__file__).read_bytes()),
                        samples=samples)
        if args.dry_run:
            print(json.dumps(manifest, indent=2, ensure_ascii=False))
            return 0
        root = args.out or Path("out/android-bench") / (
            datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ-") + uuid.uuid4().hex[:8])
        root.mkdir(parents=True, exist_ok=True)
        if any(root.iterdir()):
            raise ValueError("output directory is not empty")
        for sample in samples:
            sample["runId"] = None if args.no_run_id else uuid.uuid4().hex
        manifest["createdAt"] = utc()
        save(root / "manifest.json", manifest)
        print(root, flush=True)
        failed = 0
        for sample in samples:
            if sample["index"] > 1:
                time.sleep(args.cooldown)
            item = attempt(device, sample, root, args)
            failed += item["status"] != "valid"
            print(item["directory"], item["status"], *item["errors"], flush=True)
            if not item["launched"]:
                # An inaccessible run-as or a missing adb binary affects every condition.
                return 2
        return 1 if failed else 0
    except KeyboardInterrupt:
        return 130
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print("benchmark:", exc, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
