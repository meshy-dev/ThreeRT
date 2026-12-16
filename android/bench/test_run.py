"""Host-only tests. No physical device or adb binary is used."""
import contextlib
import io
import json
from pathlib import Path
import re
import shlex
import subprocess
import tempfile
import unittest
from unittest.mock import patch

if __package__:
    from . import run as bench
else:
    import run as bench


def options(*args):
    return bench.options(["--duration", "1000", "--warmup", "0", "--cooldown", "0", *args])


def cases(*args):
    catalog, _ = bench.load_catalog(bench.CATALOG)
    return bench.plan(options(*args), catalog)


def sample(variant="original", game="snowball"):
    case = cases("--games", game, "--variants", variant)[0]
    return dict(case, runId="fedcba")


def report(case):
    """Two measured frames with GPU timestamps delayed by one frame."""
    native = case["renderer"] == "native"
    names = "vsyncDeltaNs,totalHostNs,acquireNs,guestNs,presentNs,draws,writes,writeBytes,submits,bindingNs"
    rows = [[500000000, 8000 if native else 0, 0, 0, 0, 80, 0, 0, 1, 0] for _ in range(2)]
    if native:
        names += ",passes,gpuNs,gpuVsyncNs,blit,pipelines,pipelineNs,cacheBytes,vsyncNs"
        rows[0] += [4, 7000, 500000000, 0, 0, 0, 0, 1000000000]
        rows[1] += [4, 9100, 1000000000, 0, 0, 0, 0, 1500000000]
    d = dict(game=case["slug"], backend="wgpu/Vulkan" if native else "WebGL2",
             fixed=True, backingWidth=case["width"], backingHeight=case["height"],
             active=True, changedSize=False, time=201000, columns=names, count=2, frames=rows,
             ms=1000, fps=2.0, startupMs=600)
    for k in ("runId", "version", "revision", "seed", "tune", "preset", "renderer", "height",
              "warmupMs", "durationMs", "passProfile"):
        d[k] = case[k]
    if native and case["sourceRenderer"] == "webgl":
        d["materials"] = dict(fallbacks=0)
    if case["variant"] == "auto":
        first = 540 if case["height"] > 540 else 468
        for row, h, goal, heat, adpf in zip(rows, (first, case["height"]), (30, 60), (-1, 2), (0, 1)):
            row[-1:-1] = [h * 16 // 9, h, goal, heat, adpf]
        d.update(adaptive=True, fixed=False, targetFps=0, changedSize=True, refreshHz=59.94,
                 initialHeight=540, columns=names.replace(",vsyncNs", ",width,height,targetFps,thermal,adpf,vsyncNs"))
    return d


def timeline(case, durations, sizes=None, goals=None):
    """Synthetic native submission times in ns. No timestamp samples."""
    r = report(case)
    columns = r["columns"].split(",")
    rows, token = [], 1_000_000_000
    for i, delta in enumerate(durations):
        token += delta
        row = r["frames"][0].copy()
        row[0] = delta
        row[11:13] = [-1, 0]
        row[-1] = token
        if sizes:
            row[columns.index("width")] = sizes[i] * 16 // 9
            row[columns.index("height")] = sizes[i]
            row[columns.index("targetFps")] = goals[i]
        rows.append(row)
    if sizes:
        r.update(changedSize=len(set(sizes)) != 1, backingWidth=sizes[-1] * 16 // 9, backingHeight=sizes[-1])
    r.update(frames=rows, count=len(rows), ms=sum(durations) / 1e6, fps=len(rows) * 1e9 / sum(durations))
    return r


class ScheduleTests(unittest.TestCase):
    def test_five_solo_titles_counterbalanced_with_one_seed_per_round(self):
        schedule = cases("--rounds", "4", "--heights", "540", "720", "900", "1080")
        self.assertEqual(len(schedule), 5 * 4 * 4 * 4)
        for height in bench.HEIGHTS:
            for game in bench.GAMES:
                orders = []
                for r in range(1, 5):
                    group = [s for s in schedule if s["height"] == height and s["game"] == game and s["round"] == r]
                    self.assertEqual({s["width"] for s in group}, {height * 16 // 9})
                    self.assertEqual({s["seed"] for s in group}, {71522 + r})
                    self.assertEqual({s["variant"] for s in group}, set(bench.VARIANTS))
                    orders.append([s["variant"] for s in group])
                self.assertEqual(orders[1], orders[0][::-1])
                self.assertEqual(orders[3], orders[2][::-1])
                self.assertNotEqual(orders[0][0], orders[2][0])

    def test_profiles_are_extra_native_trials_with_identical_seeds(self):
        runs = cases("--passes", "--seed", "2147483647", "--games", "bull", "--variants", "web", "lod")
        self.assertEqual([s["passProfile"] for s in runs], [False] * 4 + [True] * 2)
        self.assertEqual([s["seed"] for s in runs[-2:]], [2147483647, 1])
        for s in runs[-2:]:
            self.assertEqual(s["renderer"], "native")
            self.assertEqual(s["preset"], "lod")
            self.assertIn("passes", bench.intent(s))

    def test_handheld_matches_launcher_auto_without_dynamic_scaling(self):
        runs = cases("--variants", "handheld", "--rounds", "1")
        self.assertEqual({s["game"]:s["preset"] for s in runs}, {
            "derby": "rapid", "snowball": "rapid", "anatomy": "rapid", "bull": "rapid", "coast": "mobile"})
        self.assertTrue(all(s["tune"] == "handheld" for s in runs))

    def test_profile_selection_uses_the_pinned_entry_and_keeps_generic_opt_in(self):
        for variant, expected in [("auto", "rapid"), ("pace30", "mobile"),
                                  ("pace60", "rapid"), ("generic", "mobile")]:
            run = sample(variant)
            self.assertEqual(run["preset"], expected)
            args = bench.intent(run)
            self.assertEqual(args[args.index("baseline") + 1], variant)
            self.assertEqual(sample(variant, "coast")["preset"], "mobile")
        catalog, _ = bench.load_catalog(bench.CATALOG)
        for game in catalog["games"]:
            game["quality"] = None
        runs = bench.plan(options("--variants", "auto", "--games", "derby"), catalog)
        self.assertTrue(runs and all(run["preset"] == "mobile" for run in runs))

    def test_auto_and_stock_control_are_paired_opt_ins(self):
        self.assertEqual(bench.VARIANTS, ("web", "stock", "original", "handheld"))
        runs = cases("--variants", "auto", "handheld-stock", "handheld", "--passes", "--rounds", "1")
        for game in bench.GAMES:
            group = [s for s in runs if s["game"] == game]
            self.assertEqual(len(group), 6)
            self.assertEqual(len({(s["preset"], s["revision"], s["seed"]) for s in group}), 1)
            for case in group:
                cmd = bench.intent(case)
                self.assertEqual(case["renderer"], "native")
                self.assertEqual(case["tune"], "stock" if case["variant"] == "handheld-stock" else "handheld")
                self.assertEqual("passes" in cmd, case["passProfile"])
                if case["variant"] == "auto":
                    i = cmd.index("baseline")
                    self.assertEqual(cmd[i - 1:i + 2], ["--es", "baseline", "auto"])
                else:
                    self.assertNotIn("baseline", cmd)

    def test_auto_ladder_matches_frame_budget(self):
        source = Path(__file__).resolve().parents[1] / "app/src/dev/threert/play/FrameBudget.java"
        if not source.exists():
            self.skipTest("runner distributed without Android source")
        ladder = re.search(r"HEIGHTS\s*=\s*\{([^}]+)\}", source.read_text())
        self.assertIsNotNone(ladder)
        self.assertEqual(tuple(map(int, ladder[1].split(","))), bench.SPEED_HEIGHTS + bench.AUTO_HEIGHTS)

    def test_bridge_controls_hold_each_graphics_preset_fixed(self):
        runs = cases("--variants", "original", "bridge", "handheld", "handheld-bridge", "--rounds", "1")
        for game in bench.GAMES:
            by_name = {s["variant"]: s for s in runs if s["game"] == game}
            for base, control in (("original", "bridge"), ("handheld", "handheld-bridge")):
                case = by_name[control]
                self.assertEqual(case["tune"], "bridge")
                self.assertEqual(case["renderer"], "native")
                for field in ("preset", "seed", "height", "revision"):
                    self.assertEqual(case[field], by_name[base][field])
                cmd = bench.intent(case)
                self.assertEqual(cmd[cmd.index("tune") + 1], "bridge")
                self.assertEqual(cmd[cmd.index("trial") + 1], by_name[base]["preset"])
                self.assertNotIn("baseline", cmd)

    def test_intents_and_variant_names(self):
        for name, renderer, preset, tune in (
            ("web", "web", "original", "stock"), ("stock", "native", "original", "stock"),
            ("original", "native", "original", "handheld"), ("mobile", "native", "mobile", "handheld")):
            case = sample(name)
            self.assertEqual((case["renderer"], case["preset"], case["tune"]), (renderer, preset, tune))
            cmd = bench.intent(case)
            self.assertEqual(cmd[:6], ["am", "start", "-W", "-S", "-n", "dev.threert.play/.MainActivity"])
            self.assertEqual(cmd[cmd.index("trial") + 1], preset)
            self.assertEqual(cmd[cmd.index("runId") + 1], "fedcba")
            self.assertNotIn("debug", cmd)

    def test_room_and_unbundled_trials_are_never_launched(self):
        for game in ("room", "drift", "open", "showcase", "unknown"):
            with self.assertRaises(ValueError):
                cases("--games", game)

    def test_native_presets_track_main_activity(self):
        source = Path(__file__).resolve().parents[1] / "app/src/dev/threert/play/MainActivity.java"
        if not source.exists():
            self.skipTest("runner distributed without Android source")
        section = re.search(r"Arrays\.asList\(([^)]*)\)\.contains\(preset\)", source.read_text())
        self.assertIsNotNone(section)
        self.assertEqual(set(re.findall(r'"([^"]+)"', section[1])), set(bench.PRESETS))

    def test_dry_run_is_reproducible_and_never_invokes_adb(self):
        outputs = []
        with patch.object(subprocess, "run") as adb:
            for _ in range(2):
                with contextlib.redirect_stdout(io.StringIO()) as output:
                    self.assertEqual(bench.main(["--games", "derby", "--dry-run"]), 0)
                outputs.append(output.getvalue())
            adb.assert_not_called()
        self.assertEqual(outputs[0], outputs[1])


class ValidationTests(unittest.TestCase):
    def test_extra_gpu_steps_require_an_allowed_target_and_normal_initial_size(self):
        case = sample("auto")
        r = timeline(case, [500_000_000] * 2, [288, 270], [60] * 2)
        bench.validate(r, case)
        with self.assertRaises(bench.Failure):
            bench.validate(dict(r, initialHeight=270), case)
        bench.validate(dict(r, targetFps=60), dict(case, variant="pace60"))
        with self.assertRaises(bench.Failure):
            bench.validate(dict(r, targetFps=30), dict(case, variant="pace30"))

    def test_auto_accepts_exact_steps_even_when_start_and_end_differ(self):
        case = dict(sample("auto"), width=1920, height=1080)
        levels = list(bench.AUTO_HEIGHTS)[::-1]
        r = timeline(case, [100_000_000] * len(levels), levels, [30] * len(levels))
        self.assertIsNotNone(bench.validate(r, case))
        self.assertTrue(r["changedSize"])
        self.assertEqual((r["backingWidth"], r["backingHeight"]), (576, 324))
        same = timeline(case, [500_000_000] * 2, [540] * 2, [60] * 2)
        bench.validate(same, case)
        # A transition may occur from the untimed start to the first row.
        bench.validate(dict(same, changedSize=True, refreshHz=0), case)

    def test_auto_requires_the_recorded_policy_and_last_backing(self):
        case = sample("auto")
        for name, bad in (
            ("adaptive", False), ("fixed", True), ("targetFps", 30), ("initialHeight", 810),
            ("initialHeight", 500), ("refreshHz", float("nan")), ("refreshHz", -1), ("refreshHz", True),
            ("backingWidth", 960), ("backingHeight", 540), ("backingHeight", 720.0), ("changedSize", False),
            ("changedSize", 1), ("count", 2.0), ("active", False), ("fallback", True)):
            with self.subTest(field=name), self.assertRaises(bench.Failure):
                bench.validate(dict(report(case), **{name: bad}), case)
        for field in bench.AUTO_COLUMNS:
            r = report(case)
            r["columns"] = r["columns"].replace("," + field + ",", ",unknown,")
            with self.subTest(field=field), self.assertRaisesRegex(bench.Failure, "schema"):
                bench.validate(r, case)

    def test_auto_rejects_any_bad_interior_frame(self):
        case = sample("auto")
        for values in (dict(width=959), dict(height=450, width=800), dict(height=810, width=1440),
                       dict(targetFps=0), dict(targetFps=45), dict(thermal=-2), dict(thermal=7),
                       dict(adpf=True), dict(adpf=2)):
            r = timeline(case, [400_000_000] * 3, [540, 540, 720], [30] * 3)
            for name, value in values.items():
                r["frames"][1][r["columns"].split(",").index(name)] = value
            with self.subTest(values=values), self.assertRaises(bench.Failure):
                bench.validate(r, case)

    def test_handheld_stock_still_requires_a_fixed_run(self):
        case = sample("handheld-stock")
        bench.validate(report(case), case)
        for name, bad in (("adaptive", True), ("changedSize", True), ("fixed", False),
                          ("backingHeight", 540), ("tune", "handheld")):
            with self.subTest(field=name), self.assertRaises(bench.Failure):
                bench.validate(dict(report(case), **{name: bad}), case)

    def test_bridge_reports_must_match_the_selected_host_and_preset(self):
        for variant in bench.BRIDGE:
            case = sample(variant, "anatomy")
            ref = report(case)
            bench.validate(ref, case)
            other = "rapid" if case["preset"] == "original" else "original"
            for name, bad in (("tune", "handheld"), ("tune", "stock"), ("preset", other),
                              ("adaptive", True), ("fixed", False), ("renderer", "web")):
                with self.subTest(variant=variant, field=name), self.assertRaises(bench.Failure):
                    bench.validate(dict(ref, **{name: bad}), case)

    def test_actual_webgpu_or_webgl2_not_a_native_fallback(self):
        case = sample("web", "derby")
        for backend in ("WebGPU", "WebGL2"):
            self.assertIsNone(bench.validate(dict(report(case), backend=backend), case))
        for name, bad in (("backend", "WebGL"), ("fallback", True), ("active", False)):
            with self.assertRaises(bench.Failure):
                bench.validate(dict(report(case), **{name: bad}), case)

    def test_stale_wrong_target_or_unscored_game_cannot_be_valid(self):
        case = sample()
        for k, v in (
            ("runId", "previous"), ("game", "another"), ("version", "v0"), ("revision", "abc"),
            ("renderer", "web"), ("tune", "stock"), ("preset", "mobile"), ("seed", 2),
            ("height", 900), ("backingWidth", 1279), ("backingHeight", 719), ("changedSize", True),
            ("fixed", False), ("active", 1), ("backend", "WebGL2"), ("passProfile", True),
            ("durationMs", 3000), ("warmupMs", 3000), ("materials", {"fallbacks": 1}),
            ("materials", None), ("count", 5), ("fps", 0), ("ms", 0), ("frames", [])):
            with self.subTest(field=k), self.assertRaises(bench.Failure):
                bench.validate(dict(report(case), **{k: v}), case)

    def test_short_window_and_invalid_intervals(self):
        case = sample()
        r = report(case)
        r["frames"][0][0] -= 100000
        with self.assertRaisesRegex(bench.Failure, "short"):
            bench.validate(r, case)
        r["frames"][0][0] = 0
        with self.assertRaisesRegex(bench.Failure, "interval"):
            bench.validate(r, case)

    def test_gpu_readbacks_are_joined_to_source_not_receipt(self):
        case = dict(sample(), passProfile=True)
        r = report(case)
        r["passSamples"] = [{"vsyncNs": token, "passes": [{"ns": 2}]} for token in (500000000, 1000000000)]
        sync = bench.validate(r, case)
        self.assertEqual(sync, {"gpuNs": [9100, None], "passIndices": [1, None]})
        r["frames"][1][11:13] = [-1, 0]
        self.assertEqual(bench.validate(r, case)["gpuNs"], [None, None])
        r["passSamples"].clear()
        with self.assertRaisesRegex(bench.Failure, "aligned"):
            bench.validate(r, case)

    def test_legacy_still_needs_new_timestamp_and_gameplay(self):
        case = dict(sample(), runId=None)
        r = report(case)
        del r["active"], r["runId"]
        for prev, start in ((201000, 198000), (190000, 202000)):
            with self.assertRaisesRegex(bench.Failure, "stale"):
                bench.check_legacy(r, prev, start, "")
        with self.assertRaisesRegex(bench.Failure, "active"):
            bench.check_legacy(r, 198000, 200000, "Trial waiting")
        checked = bench.check_legacy(r, 198000, 200000, 'E/ThreeRT: Trial {"phase":"active"}')
        bench.validate(checked, case)
        self.assertNotIn("active", r)


class SummaryTests(unittest.TestCase):
    def test_nearest_rank_slowest_percent_and_unsplit_windows(self):
        case = sample()
        deltas = [10_000_000] * 100 + [70_000_000, 130_000_000]
        stats = bench.summarize(timeline(case, deltas), case)
        self.assertEqual((stats["count"], stats["ms"], stats["fps"]), (102, 1200, 85))
        self.assertEqual((stats["p50Ms"], stats["p95Ms"], stats["p99Ms"], stats["longestMs"]),
                         (10, 10, 70, 130))
        self.assertEqual((stats["slowestCount"], stats["onePercentLowFps"]), (2, 10))
        self.assertEqual(stats["windows"], [
            dict(startMs=0, ms=1000, count=100, fps=100, complete=True),
            dict(startMs=1000, ms=200, count=2, fps=10, complete=False)])
        self.assertIsNone(stats["misses"]["target"])
        self.assertEqual(stats["targets"], [])
        self.assertEqual(stats["resolutions"], [
            dict(width=1280, height=720, count=102, ms=1200, fps=85, timePct=100)])
        self.assertEqual(stats["gpu"]["missing"], 102)
        self.assertIsNone(stats["gpu"]["p95Ms"])
        json.dumps(stats, allow_nan=False)

    def test_nominal_and_actual_goal_have_different_misses(self):
        case = sample("auto")
        ns = [16_666_667, 16_666_668, 33_333_334, 40_000_000, 900_000_000]
        r = timeline(case, ns, [540] * 5, [60, 30, 30, 60, 30])
        stats = bench.summarize(r, case)
        self.assertEqual(stats["misses"]["30"], dict(count=2, pct=40, lateCount=2, latePct=40))
        self.assertEqual(stats["misses"]["60"], dict(count=4, pct=80, lateCount=3, latePct=60))
        self.assertEqual(stats["misses"]["target"], dict(count=2, pct=40, lateCount=2, latePct=40))
        self.assertEqual(stats["targetChanges"], 3)
        self.assertAlmostEqual(stats["onePercentLowFps"], 1e9 / ns[-1])
        self.assertEqual(len(stats["windows"]), 1)
        self.assertEqual(stats["windows"][0]["ms"], sum(ns) / 1e6)

    def test_resolution_distribution_uses_elapsed_time_not_frame_share(self):
        case = sample("auto")
        r = timeline(case, [100_000_000, 300_000_000, 400_000_000, 300_000_000],
                     [540, 540, 720, 720], [30, 30, 30, 60])
        stats = bench.summarize(r, case)
        self.assertEqual(stats["resolutionChanges"], 1)
        self.assertEqual(stats["resolutions"][0], dict(width=960, height=540, count=2,
                         ms=400, fps=5, timePct=40000 / 1100))
        self.assertEqual(stats["targets"][0]["ms"], 800)
        self.assertEqual(stats["thermal"][0]["thermal"], -1)
        self.assertEqual(stats["adpf"][0]["adpf"], 0)
        self.assertAlmostEqual(sum(size["timePct"] for size in stats["resolutions"]), 100)

    def test_gpu_coverage_ignores_warmup_and_unknown_counters(self):
        case = sample("auto")
        stats = bench.summarize(report(case), case)
        gpu = stats["gpu"]
        self.assertEqual((gpu["aligned"], gpu["missing"], gpu["unmatched"], gpu["coveragePct"]), (1, 1, 1, 50))
        self.assertAlmostEqual(gpu["p50Ms"], .0091)
        self.assertAlmostEqual(gpu["p95Ms"], .0091)
        web = sample("web")
        reference = bench.summarize(report(web), web)
        self.assertIsNone(reference["guest"])
        self.assertIsNone(reference["gpu"])
        raw = report(case)
        raw["frames"][1][11] = 0
        self.assertIsNone(bench.summarize(raw, case)["gpu"]["p50Ms"])
        raw["frames"][0][12] = 9_999_999_999
        with self.assertRaises(bench.Failure):
            bench.summarize(raw, case)

    def test_summary_never_accepts_unverified_or_failed_data(self):
        case = sample()
        with self.assertRaises(bench.Failure):
            bench.summarize(dict(report(case), game="stale"), case)
        with self.assertRaises(bench.Failure):
            bench.summarize(report(case), dict(case, status="failed"))


class MockAdb:
    """Model a scoped adb shell with an existing stale result and one replacement."""
    def __init__(self, payload, foreground=True):
        self.payload = payload
        self.started = False
        self.commands = []
        self.foreground = foreground

    def __call__(self, argv, **kwargs):
        if argv[:4] != ["adb", "-s", "local-fixture", "shell"]:
            raise AssertionError(argv)
        command = shlex.split(argv[-1])
        self.commands.append(command)
        if command[:2] == ["run-as", bench.PACKAGE]:
            if "stat -c" in command[-1]:
                out = b"2:4000:200" if self.started else b"1:2000:100"
            elif command[-1] == "cat files/metrics.json":
                out = self.payload if self.started else b'{"time":100000}'
            elif command[-1] == "date +%s":
                out = b"200\n"
            else:
                raise AssertionError(command)
        elif command[:2] == ["am", "start"] and command[5] == bench.ACTIVITY:
            self.started = True
            out = b"Status: ok\n"
        elif command == ["pidof", bench.PACKAGE]:
            out = b"1721\n"
        elif command == ["dumpsys", "activity", "activities", bench.PACKAGE]:
            out = b"topResumedActivity=ActivityRecord{dev.threert.play/.MainActivity t123}" if self.foreground else b"mResumedActivity: null"
        elif command == ["dumpsys", "battery"]:
            out = b"  temperature: 354\n  level: 99\n"
        elif command == ["am", "force-stop", bench.PACKAGE]:
            self.started = False
            out = b""
        else:
            raise AssertionError(command)
        return subprocess.CompletedProcess(argv, 0, stdout=out, stderr=b"")


class CollectionTests(unittest.TestCase):
    def collect(self, case, payload, foreground=True):
        args = options("-s", "local-fixture", "--battery", *(["--no-run-id"] if not case["runId"] else []))
        mock = MockAdb(payload, foreground)
        with tempfile.TemporaryDirectory() as path, patch.object(subprocess, "run", mock), patch.object(bench.time, "sleep"):
            root = Path(path)
            item = bench.attempt(bench.Device(args), case, root, args)
            self.assertEqual(item, json.loads((root / "samples.jsonl").read_text()))
            self.assertEqual(item, json.loads((root / item["directory"] / "sample.json").read_text()))
            if item["metricsPath"]:
                self.assertEqual((root / item["metricsPath"]).read_bytes(), payload)
                self.assertEqual(item["metricsSha256"], bench.digest(payload))
            if item["status"] == "valid":
                self.assertEqual(json.loads((root / item["summaryPath"]).read_text()),
                                 bench.summarize(json.loads(payload), item))
            else:
                self.assertIsNone(item["summaryPath"])
                self.assertFalse((root / item["directory"] / "summary.json").exists())
            self.assertEqual(mock.commands[-1], ["am", "force-stop", bench.PACKAGE])
            self.assertEqual((item["batteryStartC"], item["batteryEndC"]), (35.4, 35.4))
            return item

    def test_valid_raw_and_alignment_preserved(self):
        case = sample()
        item = self.collect(case, json.dumps(report(case)).encode())
        self.assertEqual(item["status"], "valid")
        self.assertEqual(item["alignedGpuCount"], 1)
        self.assertEqual(item["errors"], [])

    def test_auto_attempt_keeps_summary_only_after_validation(self):
        case = sample("auto")
        item = self.collect(case, json.dumps(report(case)).encode())
        self.assertEqual(item["status"], "valid")
        self.assertIn("baseline", item["intent"])
        bad = self.collect(case, json.dumps(dict(report(case), backingWidth=960)).encode())
        self.assertEqual(bad["status"], "failed")
        self.assertTrue(bad["metricsPath"])

    def test_invalid_and_malformed_results_are_preserved(self):
        case = sample()
        for raw in (json.dumps(dict(report(case), revision="stale")).encode(), b"{malformed"):
            item = self.collect(case, raw)
            self.assertEqual(item["status"], "failed")
            self.assertTrue(item["metricsPath"])
            self.assertNotIn("fps", item)

    def test_missing_or_hidden_does_not_become_zero_fps(self):
        case = sample()
        item = self.collect(case, b'{"time":100000}')
        self.assertEqual(item["status"], "failed")
        self.assertIsNone(item["metricsPath"])
        item = self.collect(case, json.dumps(report(case)).encode(), foreground=False)
        self.assertEqual(item["status"], "failed")
        self.assertIn("foreground", item["errors"][0])

    def test_no_transport_records_setup_failure_then_stops(self):
        with tempfile.TemporaryDirectory() as path, patch.object(
                subprocess, "run", side_effect=FileNotFoundError()) as adb, contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(bench.main(["--out", path]), 2)
            adb.assert_called_once()
            root = Path(path)
            manifest = json.loads((root / "manifest.json").read_text())
            item = json.loads((root / "samples.jsonl").read_text())
            self.assertEqual(manifest["samples"][0]["runId"], item["runId"])
            self.assertEqual(item["status"], "failed")
            self.assertFalse(item["launched"])
            self.assertIsNone(item["metricsPath"])

    def test_unchanged_atomic_file_times_out(self):
        mock = MockAdb(b"{}")
        with patch.object(subprocess, "run", mock), patch.object(bench.time, "sleep"), patch.object(
                bench.time, "monotonic", return_value=12):
            d = bench.Device(options("-s", "local-fixture"))
            with self.assertRaisesRegex(bench.Failure, "timeout"):
                bench.wait_result(d, "1721", d.stamp(), 0, sample(), 1)
            self.assertFalse(any("cat " in c[-1] for c in mock.commands))

    def test_preview_starts_reads_and_stops_only_the_preview(self):
        device = bench.Device(options("--preview"))
        activity = "dev.threert.preview/dev.threert.play.MainActivity"
        self.assertEqual(bench.intent(sample(), device.activity)[5], activity)
        with patch.object(device, "shell", return_value=b"") as command:
            device.stats()
            self.assertEqual(command.call_args.args[:2], ("run-as", "dev.threert.preview"))
            command.return_value = b"topResumedActivity=ActivityRecord{dev.threert.play/.MainActivity t123}"
            self.assertFalse(device.foreground())
            command.return_value = ("topResumedActivity=ActivityRecord{" + activity + " t125}").encode()
            self.assertTrue(device.foreground())
            device.stop()
            command.assert_called_with("am", "force-stop", "dev.threert.preview")

    def test_foreground_fallback_scopes_client_dump_to_activity(self):
        device = bench.Device(options())
        for flag in ("true", "false"):
            state = "ACTIVITY " + bench.ACTIVITY + " token\n  mResumed=" + flag + " mStopped=false"
            with patch.object(device, "shell", side_effect=[b"", state.encode()]) as command:
                self.assertEqual(device.foreground(), flag == "true")
                command.assert_called_with("dumpsys", "activity", bench.ACTIVITY)

    def test_legacy_launch_omits_run_id_without_reusing_output(self):
        case = dict(sample(), runId=None)
        item = self.collect(case, json.dumps(report(case)).encode())
        self.assertEqual(item["status"], "valid")
        self.assertNotIn("runId", item["intent"])
        stale = self.collect(case, json.dumps(dict(report(case), time=199000)).encode())
        self.assertEqual(stale["status"], "failed")


if __name__ == "__main__":
    unittest.main()
