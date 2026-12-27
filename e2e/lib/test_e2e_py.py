"""Stdlib-only unit tests for the Python e2e helpers."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import chart  # noqa: E402
import sample  # noqa: E402


class ChartCoreTests(unittest.TestCase):
    def test_core_cpu_pct_sums_four_core_row(self) -> None:
        row = {
            "core0_pct": "10.5",
            "core1_pct": "20",
            "core2_pct": "0",
            "core3_pct": "4.5",
        }
        self.assertAlmostEqual(chart.core_cpu_pct(row), 35.0)
        self.assertEqual(chart.core_count([row]), 4)

    def test_core_cpu_pct_sums_sixteen_core_row(self) -> None:
        row = {f"core{i}_pct": str(i + 1) for i in range(16)}
        self.assertAlmostEqual(chart.core_cpu_pct(row), sum(range(1, 17)))
        self.assertEqual(chart.core_count([row]), 16)

    def test_empty_and_missing_rows_are_safe(self) -> None:
        self.assertEqual(chart.core_cpu_pct({}), 0.0)
        self.assertEqual(chart.core_cpu_pct({"cpu_app_pct": "99"}), 0.0)
        self.assertEqual(chart.core_count([]), 0)
        self.assertEqual(chart.core_count([{}]), 0)
        self.assertAlmostEqual(
            chart.core_cpu_pct({"core0_pct": "", "core1_pct": "bad", "core2_pct": None}),
            0.0,
        )

    def test_non_core_columns_are_ignored(self) -> None:
        row = {
            "core0_pct": "2",
            "core15_pct": "3",
            "cpu_app_pct": "100",
            "corefoo_pct": "999",
        }
        self.assertAlmostEqual(chart.core_cpu_pct(row), 5.0)
        self.assertEqual(chart.core_count([row]), 16)


class SampleProcessTests(unittest.TestCase):
    def test_resolve_proc_name_defaults_and_env(self) -> None:
        self.assertEqual(sample.resolve_proc_name({}), "lixa-gallery")
        self.assertEqual(sample.resolve_proc_name({"LIXA_PROC_NAME": ""}), "lixa-gallery")
        self.assertEqual(sample.resolve_proc_name({"LIXA_PROC_NAME": " lixa-smoke "}), "lixa-smoke")

    def test_comm_matches_exact_substring_and_truncated(self) -> None:
        self.assertTrue(sample.comm_matches("lixa-pr", "lixa-pr"))
        self.assertTrue(sample.comm_matches("lixa-pr", "lixa"))
        self.assertTrue(sample.comm_matches("abcdefghijklmno", "abcdefghijklmno-extra"))
        self.assertFalse(sample.comm_matches("other", "lixa-gallery"))
        self.assertFalse(sample.comm_matches("", "lixa-gallery"))

    def test_matching_pids_exact_and_lixa_fallback(self) -> None:
        processes = [(10, "lixa-pr"), (11, "WebKitWebProcess"), (12, "lixa-gallery")]
        self.assertEqual(sample.matching_pids(processes, "lixa-pr"), [10])
        self.assertEqual(sample.matching_pids(processes, "lixa-gallery"), [12])
        self.assertEqual(
            sample.matching_pids([(10, "lixa-pr"), (11, "other")], "lixa-gallery"),
            [10],
        )
        self.assertEqual(
            sample.matching_pids([(10, "lixa-pr"), (11, "other")], "custom-app"),
            [],
        )

    def test_core_columns(self) -> None:
        self.assertEqual(sample.core_columns(0), [])
        self.assertEqual(sample.core_columns(2), ["core0_pct", "core1_pct"])
        self.assertEqual(len(sample.core_columns(16)), 16)
        self.assertEqual(sample.core_columns(16)[-1], "core15_pct")


if __name__ == "__main__":
    unittest.main()
