from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone

from app.services import (
    calculate_trend,
    chart_polyline,
    compare_market_records,
    generate_search_keywords,
    price_to_cents,
)


class ServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.zone = timezone(timedelta(hours=8))
        self.now = datetime(2026, 8, 25, 12, 0, tzinfo=self.zone)

    def test_price_to_cents_uses_decimal_rounding(self) -> None:
        self.assertEqual(price_to_cents("5200"), 520000)
        self.assertEqual(price_to_cents("10.235"), 1024)
        with self.assertRaises(ValueError):
            price_to_cents("abc")

    def test_calculate_seven_day_trend(self) -> None:
        records = [
            {"recorded_at": (self.now - timedelta(days=8)).isoformat(), "price_cents": 500000},
            {"recorded_at": self.now.isoformat(), "price_cents": 550000},
        ]
        trend = calculate_trend(records, 7, self.now)
        self.assertTrue(trend.available)
        self.assertEqual(trend.direction, "上涨")
        self.assertEqual(trend.percent_text, "+10.0%")

    def test_single_record_is_insufficient(self) -> None:
        trend = calculate_trend(
            [{"recorded_at": self.now.isoformat(), "price_cents": 500000}], 30, self.now
        )
        self.assertFalse(trend.available)

    def test_chart_points_are_generated(self) -> None:
        points = chart_polyline(
            [
                {"recorded_at": self.now.isoformat(), "price_cents": 500000},
                {"recorded_at": self.now.isoformat(), "price_cents": 550000},
            ]
        )
        self.assertIn("18.0,", points)
        self.assertIn("742.0,", points)

    def test_search_keywords_include_structured_identity(self) -> None:
        keywords = generate_search_keywords(
            {
                "name": "INART Batman 1/6 BvS",
                "brand": "INART",
                "ip_name": "DC",
                "character_name": "Batman",
                "version": "BvS",
                "scale": "1/6",
            }
        )
        self.assertIn("INART", keywords["primary_terms"])
        self.assertIn("蝙蝠侠", keywords["extended_terms"])
        self.assertIn("非正版", keywords["excluded_terms"])

    def test_market_record_comparison(self) -> None:
        change = compare_market_records(
            [
                {
                    "recorded_at": (self.now - timedelta(days=5)).isoformat(),
                    "price_cents": 500000,
                    "low_price_count": 5,
                    "market_status": "有货",
                },
                {
                    "recorded_at": self.now.isoformat(),
                    "price_cents": 550000,
                    "low_price_count": 2,
                    "market_status": "低价减少",
                },
            ]
        )
        self.assertTrue(change.changed)
        self.assertEqual(change.price_percent_text, "+10.0%")
        self.assertEqual(change.low_count_change, -3)


if __name__ == "__main__":
    unittest.main()
