from __future__ import annotations

import tempfile
import unittest
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

from app.database import connect, migrate
from app.repository import Repository


class RepositoryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.database_path = Path(self.temp_dir.name) / "test.sqlite3"
        migrate(self.database_path)
        self.repository = Repository(self.database_path, auto_backup=False)
        self.zone = timezone(timedelta(hours=8))

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_product_level_and_price_change_reminder(self) -> None:
        product_id = self.repository.create_product(
            {"name": "INART Batman", "brand": "INART", "watch_level": "A"}
        )
        product = self.repository.get_product(product_id)
        self.assertEqual(product["watch_level"], "A")
        self.assertEqual(product["reminder_hours"], 48)

        first = datetime(2026, 8, 20, 12, 0, tzinfo=self.zone).isoformat()
        second = datetime(2026, 8, 23, 12, 0, tzinfo=self.zone).isoformat()
        self.repository.add_price_record(product_id, {"price_cents": 500000, "recorded_at": first})
        self.repository.add_price_record(product_id, {"price_cents": 505000, "recorded_at": second})

        reminders = self.repository.list_reminders()
        self.assertEqual(len(reminders), 1)
        self.assertEqual(reminders[0]["reminder_type"], "price_change")
        self.assertIn("上涨50.00元", reminders[0]["reason"])

    def test_level_change_is_recorded(self) -> None:
        product_id = self.repository.create_product({"name": "测试商品", "watch_level": "C"})
        self.repository.update_level(product_id, "B", "关注度上升")
        changes = self.repository.list_level_changes(product_id)
        self.assertEqual(changes[0]["old_level"], "C")
        self.assertEqual(changes[0]["new_level"], "B")
        self.assertEqual(changes[0]["reason"], "关注度上升")

    def test_72_hour_strong_reminder(self) -> None:
        product_id = self.repository.create_product({"name": "超时商品", "watch_level": "A"})
        old_time = datetime(2026, 8, 20, 8, 0, tzinfo=self.zone).isoformat()
        with connect(self.database_path) as connection:
            connection.execute(
                "UPDATE products SET created_at = ?, last_checked_at = ? WHERE id = ?",
                (old_time, old_time, product_id),
            )
        reference = datetime(2026, 8, 25, 8, 0, tzinfo=self.zone)
        self.repository.generate_due_reminders(reference)
        reminders = self.repository.list_reminders()
        self.assertEqual(len(reminders), 1)
        self.assertEqual(reminders[0]["severity"], "strong")
        self.assertIn("超过72小时", reminders[0]["reason"])

    def test_market_record_keywords_event_and_review(self) -> None:
        product_id = self.repository.create_product(
            {
                "name": "INART Batman 1/6 BvS",
                "brand": "INART",
                "ip_name": "DC",
                "character_name": "Batman",
                "version": "BvS",
                "scale": "1/6",
                "watch_level": "A",
            }
        )
        keywords = self.repository.get_keywords(product_id)
        self.assertIn("INART", keywords["primary_terms"])

        first = datetime(2026, 8, 20, 12, 0, tzinfo=self.zone).isoformat()
        second = datetime(2026, 8, 25, 12, 0, tzinfo=self.zone).isoformat()
        self.repository.add_price_record(
            product_id,
            {
                "price_cents": 500000,
                "recorded_at": first,
                "record_kind": "market",
                "market_status": "有货",
                "low_price_count": "5",
            },
        )
        self.repository.add_price_record(
            product_id,
            {
                "price_cents": 550000,
                "recorded_at": second,
                "record_kind": "market",
                "market_status": "低价减少",
                "low_price_count": "2",
            },
        )
        reminder = self.repository.list_reminders()[0]
        self.assertEqual(reminder["reminder_type"], "market_change")
        self.assertIn("+10.0%", reminder["reason"])
        self.assertIn("低价数量5→2", reminder["reason"])

        self.repository.add_market_event(
            product_id, {"event_type": "停产", "content": "官方公告停止生产"}
        )
        self.assertEqual(self.repository.list_market_events(product_id)[0]["event_type"], "停产")

        review_id = self.repository.add_review(
            product_id, {"judgment": "可能上涨", "expected_result": "观察停产后的价格"}
        )
        self.repository.update_review_result(
            product_id,
            review_id,
            {"result_status": "正确", "actual_result": "后续价格上涨"},
        )
        review = self.repository.list_reviews(product_id)[0]
        self.assertEqual(review["result_status"], "正确")

    def test_product_can_be_updated_and_deleted_with_related_records(self) -> None:
        product_id = self.repository.create_product(
            {"name": "原商品名", "brand": "原品牌", "watch_level": "C"}
        )
        self.repository.add_price_record(product_id, {"price_cents": 12300})
        self.repository.add_market_event(
            product_id, {"event_type": "用户判断", "content": "测试事件"}
        )
        self.repository.add_review(
            product_id, {"judgment": "等待观察", "expected_result": "测试复盘"}
        )

        self.repository.update_product(
            product_id,
            {
                "name": "修改后的商品名",
                "brand": "新品牌",
                "ip_name": "测试IP",
                "watch_level": "A",
            },
        )
        product = self.repository.get_product(product_id)
        self.assertEqual(product["name"], "修改后的商品名")
        self.assertEqual(product["brand"], "新品牌")
        self.assertEqual(product["watch_level"], "A")
        self.assertEqual(product["reminder_hours"], 48)

        self.repository.delete_product(product_id)
        self.assertIsNone(self.repository.get_product(product_id))
        with connect(self.database_path) as connection:
            for table in (
                "price_records",
                "level_changes",
                "market_events",
                "reminders",
                "research_reviews",
                "product_keywords",
            ):
                count = connection.execute(
                    f"SELECT COUNT(*) AS count FROM {table} WHERE product_id = ?",
                    (product_id,),
                ).fetchone()["count"]
                self.assertEqual(count, 0, table)

    def test_price_ledger_keeps_each_record_and_previous_price(self) -> None:
        product_id = self.repository.create_product(
            {"name": "台账测试商品", "watch_level": "B"}
        )
        first = datetime(2026, 8, 20, 12, 0, tzinfo=self.zone).isoformat()
        second = datetime(2026, 8, 23, 12, 0, tzinfo=self.zone).isoformat()
        self.repository.add_price_record(
            product_id, {"price_cents": 10000, "recorded_at": first, "source_platform": "淘宝"}
        )
        self.repository.add_price_record(
            product_id, {"price_cents": 12000, "recorded_at": second, "source_platform": "淘宝"}
        )
        ledger = self.repository.list_price_ledger()
        self.assertEqual(len(ledger), 2)
        self.assertEqual(ledger[0]["price_cents"], 12000)
        self.assertEqual(ledger[0]["previous_price_cents"], 10000)
        self.assertTrue(
            self.repository.price_record_exists(product_id, second, 12000, "淘宝")
        )

    def test_detection_events_are_idempotent_ordered_and_isolated_from_prices(self) -> None:
        first_product = self.repository.create_product({"name": "脱敏商品甲", "watch_level": "A"})
        second_product = self.repository.create_product({"name": "脱敏商品乙", "watch_level": "B"})
        base = {
            "eventId": "event-run-a", "runId": "run-a", "monitorTaskId": "task-a",
            "productName": "脱敏商品甲", "platform": "PINDUODUO",
            "completedAt": "2026-08-31T08:00:00+08:00", "runResult": "AWAITING_REVIEW",
            "lowestSafePriceCents": None, "lowestSafeCandidateUrl": "",
            "formalBaselinePriceCents": 27000, "priceChangeStatus": "UNCOMPARABLE",
            "priceChangeCents": None, "priceChangePercent": None, "stockStatus": "UNKNOWN",
            "pendingReview": True, "exceptionReason": "脱敏待审原因",
            "evidenceReference": '{"runId":"run-a"}', "formalPriceWriteStatus": "NOT_AUTHORIZED",
            "alertStatus": "NOT_APPLICABLE",
        }
        inserted = self.repository.upsert_detection_event(base)
        repeated = self.repository.upsert_detection_event(dict(base))
        self.assertEqual(repeated["updated_at"], inserted["updated_at"])
        base["exceptionReason"] = "重复启动更新同一runId"
        self.repository.upsert_detection_event(base)
        self.repository.upsert_detection_event({
            **base, "eventId": "event-run-b", "runId": "run-b", "monitorTaskId": "task-b",
            "productName": "脱敏商品乙", "completedAt": "2026-09-01T08:00:00+08:00",
            "runResult": "COMPLETED", "lowestSafePriceCents": 18000,
            "lowestSafeCandidateUrl": "https://example.invalid/goods/b",
            "formalBaselinePriceCents": 16500, "priceChangeStatus": "UP",
            "priceChangeCents": 1500, "priceChangePercent": 9.09, "stockStatus": "IN_STOCK_CONFIRMED",
            "pendingReview": False, "formalPriceWriteStatus": "NOT_WRITTEN_OBSERVATION_ONLY",
            "alertStatus": "OPEN",
        })
        first_events = self.repository.list_detection_events(first_product)
        second_events = self.repository.list_detection_events(second_product)
        self.assertEqual(len(first_events), 1)
        self.assertEqual(first_events[0]["exception_reason"], "重复启动更新同一runId")
        self.assertEqual(len(second_events), 1)
        self.assertEqual(self.repository.list_detection_events()[0]["run_id"], "run-b")
        self.assertEqual(self.repository.list_price_records(first_product), [])
        self.assertEqual(self.repository.list_price_records(second_product), [])
        self.assertEqual(self.repository.open_detection_alert_count(), 1)
        self.repository.handle_detection_alert("run-b")
        self.assertEqual(self.repository.open_detection_alert_count(), 0)
        reopen_payload = {
            **base, "eventId": "event-run-b", "runId": "run-b", "monitorTaskId": "task-b",
            "productName": "脱敏商品乙", "completedAt": "2026-09-01T08:00:00+08:00",
            "runResult": "COMPLETED", "lowestSafePriceCents": 18000,
            "lowestSafeCandidateUrl": "https://example.invalid/goods/b", "priceChangeStatus": "UP",
            "alertStatus": "OPEN",
        }
        self.repository.upsert_detection_event(reopen_payload)
        self.assertEqual(self.repository.open_detection_alert_count(), 0)
        handled_updated_at = next(
            item["updated_at"] for item in self.repository.list_detection_events()
            if item["run_id"] == "run-b"
        )
        self.repository.upsert_detection_event(dict(reopen_payload))
        repeated_handled_updated_at = next(
            item["updated_at"] for item in self.repository.list_detection_events()
            if item["run_id"] == "run-b"
        )
        self.assertEqual(repeated_handled_updated_at, handled_updated_at)

    def test_monitor_product_link_recovers_earlier_events_and_rejects_name_collision(self) -> None:
        self.repository.upsert_detection_event({
            "eventId": "event-before-product", "runId": "run-before-product",
            "monitorTaskId": "task-before-product", "productName": "稍后建档商品",
            "platform": "PINDUODUO", "completedAt": "2026-09-01T08:00:00+08:00",
            "runResult": "FAILED", "lowestSafePriceCents": None,
            "lowestSafeCandidateUrl": "", "formalBaselinePriceCents": None,
            "priceChangeStatus": "UNCOMPARABLE", "priceChangeCents": None,
            "priceChangePercent": None, "stockStatus": "UNKNOWN",
            "pendingReview": False, "exceptionReason": "脱敏失败",
            "evidenceReference": '{"runId":"run-before-product"}',
            "formalPriceWriteStatus": "NOT_WRITTEN_OBSERVATION_ONLY",
            "alertStatus": "NOT_APPLICABLE",
        })
        product = self.repository.ensure_monitor_product({
            "monitorTaskId": "task-before-product", "standardProductName": "稍后建档商品",
            "brandOrStudio": "脱敏品牌", "watchLevel": "A",
        })
        events = self.repository.list_detection_events(product["id"])
        self.assertEqual([event["run_id"] for event in events], ["run-before-product"])

        taobao = self.repository.ensure_monitor_product({
            "monitorTaskId": "task-taobao", "standardProductName": "淘宝隔离任务商品",
            "brandOrStudio": "脱敏品牌", "watchLevel": "C", "platform": "TAOBAO",
        })
        self.assertEqual(taobao["source_platform"], "淘宝")

        self.repository.create_product({"name": "冲突商品", "watch_level": "B"})
        with self.assertRaisesRegex(ValueError, "重名商品档案"):
            self.repository.ensure_monitor_product({
                "monitorTaskId": "task-before-product", "standardProductName": "冲突商品",
                "brandOrStudio": "脱敏品牌", "watchLevel": "A",
            })
        self.assertEqual(self.repository.get_product(product["id"])["name"], "稍后建档商品")
        self.assertEqual(self.repository.list_price_records(product["id"]), [])

    def test_left_alerts_dedupe_persist_handling_and_keep_evidence_and_prices(self) -> None:
        product_id = self.repository.create_product({"name": "异常去重商品", "watch_level": "A"})
        base = {
            "eventId": "issue-event-1", "runId": "issue-run-1", "monitorTaskId": "issue-task",
            "productName": "异常去重商品", "platform": "PINDUODUO",
            "completedAt": "2026-09-03T08:00:00+08:00", "runResult": "FAILED",
            "lowestSafePriceCents": None, "lowestSafeCandidateUrl": "",
            "formalBaselinePriceCents": 27000, "priceChangeStatus": "UNCOMPARABLE",
            "priceChangeCents": None, "priceChangePercent": None, "stockStatus": "UNKNOWN",
            "pendingReview": False, "exceptionReason": "脱敏失败证据",
            "evidenceReference": '{"fixture":true}',
            "formalPriceWriteStatus": "NOT_WRITTEN_OBSERVATION_ONLY", "alertStatus": "NOT_APPLICABLE",
        }
        self.repository.upsert_detection_event(base)
        self.repository.upsert_detection_event({
            **base, "eventId": "issue-event-2", "runId": "issue-run-2",
            "completedAt": "2026-09-03T09:00:00+08:00",
        })
        issues = self.repository.list_open_detection_issues()
        self.assertEqual([item["run_id"] for item in issues], ["issue-run-2"])
        all_events = {item["run_id"]: item for item in self.repository.list_detection_events(product_id)}
        self.assertEqual(all_events["issue-run-1"]["issue_status"], "SUPERSEDED")
        self.assertEqual(all_events["issue-run-1"]["evidence_reference"], '{"fixture":true}')
        self.repository.handle_detection_issue("issue-run-2", "人工处理，不删除证据")
        self.assertEqual(self.repository.list_open_detection_issues(), [])
        self.repository.upsert_detection_event({
            **base, "eventId": "issue-event-2", "runId": "issue-run-2",
            "completedAt": "2026-09-03T09:00:00+08:00",
        })
        handled = {item["run_id"]: item for item in self.repository.list_detection_events(product_id)}["issue-run-2"]
        self.assertEqual(handled["issue_status"], "HANDLED")
        self.assertEqual(handled["issue_handled_note"], "人工处理，不删除证据")
        self.assertEqual(self.repository.list_price_records(product_id), [])

        for index in range(2):
            self.repository.upsert_detection_event({
                **base, "eventId": f"up-event-{index}", "runId": f"up-run-{index}",
                "monitorTaskId": "up-task", "completedAt": f"2026-09-03T1{index}:00:00+08:00",
                "runResult": "COMPLETED", "lowestSafePriceCents": 28000,
                "priceChangeStatus": "UP", "priceChangeCents": 1000,
                "priceChangePercent": 3.7, "stockStatus": "IN_STOCK_CONFIRMED",
                "exceptionReason": "", "alertStatus": "OPEN",
            })
        self.assertEqual(self.repository.open_detection_alert_count(), 1)
        self.repository.handle_detection_alert("up-run-1")
        self.assertEqual(self.repository.open_detection_alert_count(), 0)
        self.assertEqual(self.repository.list_price_records(product_id), [])

    def test_purchase_todo_crud_is_manual_traceable_and_keeps_price_records_untouched(self) -> None:
        product_id = self.repository.create_product({"name": "采购关联商品", "watch_level": "A"})
        self.repository.upsert_detection_event({
            "eventId": "event-buy-ref", "runId": "run-buy-ref", "monitorTaskId": "task-buy-ref",
            "productName": "采购关联商品", "platform": "PINDUODUO",
            "completedAt": "2026-09-02T09:00:00+08:00", "runResult": "COMPLETED",
            "lowestSafePriceCents": 29900, "lowestSafeCandidateUrl": "https://example.invalid/buy",
            "formalBaselinePriceCents": 27000, "priceChangeStatus": "UP",
            "priceChangeCents": 2900, "priceChangePercent": 10.74,
            "stockStatus": "IN_STOCK_CONFIRMED", "pendingReview": False,
            "exceptionReason": "", "evidenceReference": '{"runId":"run-buy-ref"}',
            "formalPriceWriteStatus": "NOT_WRITTEN_OBSERVATION_ONLY", "alertStatus": "OPEN",
        })
        todo_id = self.repository.create_purchase_todo({
            "product_id": str(product_id), "item_name": "", "note": "只作人工记录",
            "target_price_cents": 28000, "planned_date": "2026-09-12",
        })
        todo = self.repository.get_purchase_todo(todo_id)
        self.assertEqual(todo["item_name"], "采购关联商品")
        self.assertEqual(todo["latest_safe_price_cents"], 29900)
        self.repository.update_purchase_todo(todo_id, {
            "product_id": "", "item_name": "手工商品名", "note": "修改备注",
            "target_price_cents": None, "planned_date": "",
        })
        self.assertEqual(self.repository.get_purchase_todo(todo_id)["item_name"], "手工商品名")
        self.repository.complete_purchase_todo(todo_id)
        completed = self.repository.get_purchase_todo(todo_id)
        self.assertEqual(completed["status"], "COMPLETED")
        self.assertIsNotNone(completed["completed_at"])
        self.repository.archive_purchase_todo(todo_id)
        self.assertIsNone(self.repository.get_purchase_todo(todo_id))
        archived = self.repository.get_purchase_todo(todo_id, include_archived=True)
        self.assertEqual(archived["status"], "ARCHIVED")
        self.assertIsNotNone(archived["archived_at"])
        self.assertEqual(self.repository.list_price_records(product_id), [])

    def test_purchase_migration_repeats_safely_and_dashboard_activity_is_ordered(self) -> None:
        self.assertEqual(migrate(self.database_path), [])
        product_id = self.repository.create_product({"name": "活动商品", "watch_level": "C"})
        self.repository.update_level(product_id, "B", "人工调整")
        self.repository.add_price_record(product_id, {"price_cents": 16500})
        day_text = datetime.now().astimezone().date().isoformat()
        activity = self.repository.list_dashboard_activity(day_text)
        self.assertGreaterEqual(len(activity), 3)
        timestamps = [datetime.fromisoformat(item["occurred_at"]) for item in activity]
        self.assertEqual(timestamps, sorted(timestamps, reverse=True))
        self.assertEqual(len({item["source_key"] for item in activity}), len(activity))

    def test_repeated_migration_keeps_old_products_and_prices(self) -> None:
        product_id = self.repository.create_product({"name": "旧数据商品", "watch_level": "C"})
        self.repository.add_price_record(product_id, {"price_cents": 12300})
        self.assertEqual(migrate(self.database_path), [])
        self.assertEqual(self.repository.get_product(product_id)["name"], "旧数据商品")
        self.assertEqual(self.repository.list_price_records(product_id)[0]["price_cents"], 12300)
        self.assertEqual(self.repository.list_detection_events(), [])

    def test_review_price_action_is_idempotent_and_keeps_append_only_adjustment(self) -> None:
        product = self.repository.ensure_monitor_product({
            "monitorTaskId": "monitor-review-price",
            "standardProductName": "脱敏审核商品",
            "brandOrStudio": "脱敏品牌",
            "watchLevel": "C",
            "platform": "PINDUODUO",
        })
        auto_payload = {
            "action_key": "auto:review-1",
            "action_type": "AUTO_AFTER_REVIEW",
            "review_id": "review-1",
            "monitor_task_id": "monitor-review-price",
            "price_cents": 18800,
            "source_url": "https://mobile.yangkeduo.com/goods.html?goods_id=1001",
        }
        first = self.repository.add_review_price_action(auto_payload)
        repeated = self.repository.add_review_price_action(auto_payload)
        same_review_new_key = self.repository.add_review_price_action({**auto_payload, "action_key": "auto:review-1-retry"})
        self.assertTrue(first["created"])
        self.assertFalse(repeated["created"])
        self.assertFalse(same_review_new_key["created"])
        self.assertEqual(len(self.repository.list_price_records(product["id"])), 1)

        with self.assertRaisesRegex(ValueError, "明确确认"):
            self.repository.add_review_price_action({
                "action_key": "manual:missing-confirm",
                "action_type": "MANUAL_ADJUSTMENT",
                "review_id": "review-1",
                "monitor_task_id": "monitor-review-price",
                "price_cents": 18600,
                "source_url": "https://mobile.yangkeduo.com/goods.html?goods_id=1002",
            })
        adjusted = self.repository.add_review_price_action({
            "action_key": "manual:adjust-1",
            "action_type": "MANUAL_ADJUSTMENT",
            "review_id": "review-1",
            "monitor_task_id": "monitor-review-price",
            "price_cents": 18600,
            "source_url": "https://mobile.yangkeduo.com/goods.html?goods_id=1002",
            "confirmed_by_user": True,
        })
        self.assertTrue(adjusted["created"])
        self.assertEqual([row["price_cents"] for row in self.repository.list_price_records(product["id"])] , [18800, 18600])

    def test_review_price_and_audit_are_one_atomic_transaction(self) -> None:
        product = self.repository.ensure_monitor_product({
            "monitorTaskId": "monitor-atomic",
            "standardProductName": "脱敏原子商品",
            "platform": "PINDUODUO",
        })
        with connect(self.database_path) as connection:
            connection.execute("""
                CREATE TRIGGER reject_review_price_action
                BEFORE INSERT ON review_price_actions
                BEGIN SELECT RAISE(ABORT, 'isolated audit failure'); END
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.repository.add_review_price_action({
                "action_key": "auto:atomic",
                "action_type": "AUTO_AFTER_REVIEW",
                "review_id": "review-atomic",
                "monitor_task_id": "monitor-atomic",
                "price_cents": 19900,
                "source_url": "https://mobile.yangkeduo.com/goods.html?goods_id=2001",
            })
        self.assertEqual(self.repository.list_price_records(product["id"]), [])


if __name__ == "__main__":
    unittest.main()
