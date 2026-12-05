from __future__ import annotations

import tempfile
import threading
import unittest
import re
import json
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import urlencode
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from app.repository import Repository
from app.database import connect
from app.web import create_server


class WebSmokeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.database_path = Path(self.temp_dir.name) / "web.sqlite3"
        self.collector_data_dir = Path(self.temp_dir.name) / "collector"
        self.collector_data_dir.mkdir()
        self.server = create_server(
            "127.0.0.1", 0, self.database_path, collector_data_dir=self.collector_data_dir
        )
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temp_dir.cleanup()

    def test_alerts_show_review_entries_and_hide_retired_recovery(self) -> None:
        reviews = [
            {"id": "review-entry", "taskId": "task-entry", "standardProductName": "待审夹具", "status": "PENDING_REVIEW", "runIds": ["entry-run"]},
            {"id": "old-entry", "standardProductName": "旧轮夹具", "status": "SUPERSEDED", "formalIngestStatus": "BLOCKED_MISSING_VERIFIABLE_SOURCE"},
            {"id": "recovery-entry", "taskId": "recovery-task", "standardProductName": "补采夹具", "status": "REVIEW_CONFIRMED_PENDING_AUTHORIZATION", "formalIngestStatus": "BLOCKED_MISSING_VERIFIABLE_SOURCE", "runIds": ["recovery-run"]},
        ]
        (self.collector_data_dir / "gate0-run-queue.json").write_text(json.dumps({"reviews": reviews}), encoding="utf-8")
        with urlopen(f"{self.base_url}/alerts", timeout=3) as response:
            body = response.read().decode("utf-8")
        self.assertIn("待审夹具", body)
        self.assertIn("taskId=task-entry&amp;reviewId=review-entry", body)
        self.assertIn("进入审核", body)
        self.assertIn("filter=exception&amp;taskId=recovery-task&amp;runId=recovery-run", body)
        self.assertNotIn("旧轮夹具", body)
        with urlopen(f"{self.base_url}/alerts?kind=PARSE_ERROR", timeout=3) as response:
            self.assertNotIn("待审夹具", response.read().decode("utf-8"))

    def test_health_and_products_pages(self) -> None:
        with urlopen(f"{self.base_url}/health", timeout=3) as response:
            body = response.read().decode("utf-8")
            self.assertEqual(response.status, 200)
            health = json.loads(body)
            self.assertTrue(health["ok"])
            self.assertEqual(health["databasePath"], str(self.database_path.resolve()))
            self.assertEqual(health["collectorDataDir"], str(self.collector_data_dir.resolve()))
        with urlopen(f"{self.base_url}/products", timeout=3) as response:
            body = response.read().decode("utf-8")
            self.assertEqual(response.status, 200)
            self.assertIn("监控工作台", body)
            self.assertIn("商品记录", body)
            self.assertIn('data-platform-open="pinduoduo"', body)
            self.assertIn('data-platform-open="taobao"', body)
            self.assertIn('data-platform-open="douyin"', body)
            self.assertIn('data-platform-open="xiaohongshu"', body)
            self.assertIn("拼多多", body)
            self.assertIn("当前可用", body)
            self.assertIn('<details class="platform-menu">', body)
            self.assertNotIn('<details class="platform-menu" open>', body)
            self.assertIn('aria-controls="platform-menu-items"', body)
            self.assertEqual(body.count('class="platform-menu-item" type="button" disabled'), 0)
            self.assertIn("图片生成", body)
            self.assertIn("视频生成", body)
            self.assertIn("API接口", body)
            self.assertIn("AI助手", body)
            self.assertIn("文案生成", body)
            for forbidden in (("加入" + "观察池"), "观察" + "池", "导入" + "价格表"):
                self.assertNotIn(forbidden, body)
        with urlopen(f"{self.base_url}/static/app.js", timeout=3) as response:
            app_script = response.read().decode("utf-8")
        self.assertIn("daogou-platform-menu-expanded", app_script)
        self.assertIn("platformMenu.addEventListener('toggle'", app_script)
        for workspace, title, status in (
            ("api", "API接口", "尚未接入"),
            ("ai", "AI助手", "规划中，尚未启用"),
            ("copy", "文案生成", "规划中，尚未启用"),
            ("image", "图片生成", "规划中，尚未启用"),
            ("video", "视频生成", "规划中，尚未启用"),
        ):
            with urlopen(f"{self.base_url}/products?workspace={workspace}&level=B", timeout=3) as response:
                planning = response.read().decode("utf-8")
            self.assertIn(f'data-planning-workspace="{workspace}"', planning)
            self.assertIn(f"<h1>{title}</h1>", planning)
            self.assertIn(status, planning)
            self.assertIn('href="/products?level=B"', planning)
            planning_section = planning.split('<section class="generation-planning-page"', 1)[1].split("</section>", 1)[0]
            for executable in ("<button", "<form", "<input", "<textarea", "<select"):
                self.assertNotIn(executable, planning_section)
        with urlopen(f"{self.base_url}/products?workspace=api&level=A", timeout=3) as response:
            api_page = response.read().decode("utf-8")
        for forbidden in ("type=\"password\"", "测试连接", "保存密钥", "连接服务"):
            self.assertNotIn(forbidden, api_page)

    def test_second_stage_product_page(self) -> None:
        repository = Repository(self.database_path, auto_backup=False)
        product_id = repository.create_product(
            {
                "name": "INART Batman 1/6 BvS",
                "brand": "INART",
                "ip_name": "DC",
                "character_name": "Batman",
                "watch_level": "A",
            }
        )
        with urlopen(f"{self.base_url}/products/{product_id}", timeout=3) as response:
            body = response.read().decode("utf-8")
            self.assertEqual(response.status, 200)
            self.assertIn("拼多多查看", body)
            self.assertIn("记录本次市场查看", body)
            self.assertIn("商品观察时间线", body)
            self.assertIn("判断复盘", body)
            self.assertIn("修改商品", body)
            self.assertIn("永久删除", body)
        with urlopen(f"{self.base_url}/products/{product_id}/edit", timeout=3) as response:
            body = response.read().decode("utf-8")
            self.assertEqual(response.status, 200)
            self.assertIn("修改商品档案", body)
            self.assertIn("INART Batman", body)
        with urlopen(f"{self.base_url}/products", timeout=3) as response:
            body = response.read().decode("utf-8")
            self.assertIn("监控工作台", body)
            self.assertIn("最近30天检测记录", body)
            self.assertNotIn("imports/prices", body)
        with urlopen(f"{self.base_url}/ledger", timeout=3) as response:
            body = response.read().decode("utf-8")
            self.assertIn("价格台账与三日汇总", body)
            self.assertIn("最近3天变化汇总", body)
        with self.assertRaises(HTTPError) as hidden_import:
            urlopen(f"{self.base_url}/imports/prices", timeout=3)
        self.assertEqual(hidden_import.exception.code, 404)

    def test_monitor_workspace_can_read_exact_formal_price_history(self) -> None:
        repository = Repository(self.database_path, auto_backup=False)
        product_id = repository.create_product(
            {"name": "现货 魔契可动 超四孙悟空", "brand": "魔契可动", "watch_level": "C"}
        )
        repository.add_price_record(
            product_id,
            {
                "price_cents": 16500,
                "source_platform": "拼多多",
                "market_status": "全新低库存",
                "note": "一次性人工授权",
            },
        )
        with urlopen(
            f"{self.base_url}/api/product-history?name=%E7%8E%B0%E8%B4%A7%20%E9%AD%94%E5%A5%91%E5%8F%AF%E5%8A%A8%20%E8%B6%85%E5%9B%9B%E5%AD%99%E6%82%9F%E7%A9%BA",
            timeout=3,
        ) as response:
            payload = json.loads(response.read().decode("utf-8"))
        self.assertTrue(payload["matched"])
        self.assertEqual(payload["product"]["id"], product_id)
        self.assertEqual(len(payload["records"]), 1)
        self.assertEqual(payload["records"][0]["price_cents"], 16500)

        with urlopen(f"{self.base_url}/api/product-history?name=not-found", timeout=3) as response:
            missing = json.loads(response.read().decode("utf-8"))
        self.assertFalse(missing["matched"])
        self.assertEqual(missing["records"], [])

    def test_same_name_history_uses_monitor_task_id(self) -> None:
        repository = Repository(self.database_path, auto_backup=False)
        first = repository.create_product({'name': '同名商品', 'brand': '品牌甲'})
        second = repository.create_product({'name': '同名商品', 'brand': '品牌乙'})
        with connect(self.database_path) as connection:
            connection.execute('UPDATE products SET monitor_task_id=? WHERE id=?', ('history-task-a', first))
            connection.execute('UPDATE products SET monitor_task_id=? WHERE id=?', ('history-task-b', second))
        repository.add_price_record(first, {'price_cents': 10000})
        repository.add_price_record(second, {'price_cents': 20000})
        with urlopen(f'{self.base_url}/api/product-history?monitor_task_id=history-task-b', timeout=3) as response:
            payload = json.loads(response.read().decode('utf-8'))
        self.assertEqual(payload['product']['id'], second)
        self.assertEqual(payload['records'][0]['price_cents'], 20000)

    def test_compact_monitor_workbench_and_alert_count(self) -> None:
        repository = Repository(self.database_path, auto_backup=False)
        product_id = repository.create_product({
            "name": "脱敏商品甲", "brand": "脱敏品牌", "version": "标准版", "watch_level": "A"
        })
        completed_at = datetime.now().astimezone()
        payload = {
            "eventId": "event-run-web", "runId": "run-web", "monitorTaskId": "task-web",
            "productName": "脱敏商品甲", "platform": "PINDUODUO",
            "completedAt": completed_at.isoformat(timespec="seconds"),
            "runResult": "COMPLETED", "lowestSafePriceCents": 31500,
            "lowestSafeCandidateUrl": "https://example.invalid/goods/web",
            "formalBaselinePriceCents": 27000, "priceChangeStatus": "UP",
            "priceChangeCents": 4500, "priceChangePercent": 16.67,
            "stockStatus": "IN_STOCK_LOW", "pendingReview": False,
            "exceptionReason": "脱敏上涨状态", "evidenceReference": '{"runId":"run-web"}',
            "formalPriceWriteStatus": "NOT_WRITTEN_OBSERVATION_ONLY", "alertStatus": "OPEN",
        }
        body = json.dumps(payload).encode("utf-8")
        for _ in range(2):
            request = Request(
                f"{self.base_url}/api/detection-events", data=body,
                headers={"Content-Type": "application/json"}, method="POST",
            )
            with urlopen(request, timeout=3) as response:
                self.assertTrue(json.loads(response.read().decode("utf-8"))["ok"])
        sold_out = {
            **payload, "eventId": "event-run-sold-out", "runId": "run-sold-out",
            "completedAt": (completed_at + timedelta(minutes=1)).isoformat(timespec="seconds"),
            "runResult": "NO_VALID_CANDIDATE", "lowestSafePriceCents": None,
            "lowestSafeCandidateUrl": "", "priceChangeStatus": "UNCOMPARABLE",
            "priceChangeCents": None, "priceChangePercent": None, "stockStatus": "OUT_OF_STOCK",
            "exceptionReason": "上次最低价链接本次已售罄", "alertStatus": "NOT_APPLICABLE",
        }
        request = Request(
            f"{self.base_url}/api/detection-events", data=json.dumps(sold_out).encode("utf-8"),
            headers={"Content-Type": "application/json"}, method="POST",
        )
        with urlopen(request, timeout=3):
            pass
        pending = {
            **payload, "eventId": "event-run-pending", "runId": "run-pending",
            "completedAt": (completed_at + timedelta(minutes=2)).isoformat(timespec="seconds"),
            "runResult": "COMPLETED", "lowestSafePriceCents": 99900,
            "lowestSafeCandidateUrl": "https://example.invalid/goods/pending",
            "priceChangeStatus": "UP", "pendingReview": True,
            "exceptionReason": "仍待人工审核", "alertStatus": "NOT_APPLICABLE",
        }
        request = Request(
            f"{self.base_url}/api/detection-events", data=json.dumps(pending).encode("utf-8"),
            headers={"Content-Type": "application/json"}, method="POST",
        )
        with urlopen(request, timeout=3):
            pass
        with urlopen(f"{self.base_url}/products", timeout=3) as response:
            page = response.read().decode("utf-8")
        self.assertIn("监控工作台", page)
        self.assertIn("商品记录 · A级", page)
        self.assertIn("<span>A级</span>", page)
        self.assertIn("<span>B级</span>", page)
        self.assertIn("<span>C级</span>", page)
        self.assertEqual(page.count('class="monitor-product-row'), 1)
        self.assertIn("脱敏品牌", page)
        self.assertIn("标准版", page)
        self.assertIn("↑ 上涨", page)
        self.assertIn("处理上涨提醒（1）", page)
        self.assertIn("¥315.00", page)
        self.assertRegex(page, r'class="row-price"><strong>¥315\.00</strong>')
        self.assertIn("无可用链接", page)
        self.assertNotIn("https://example.invalid/goods/web", page)
        self.assertEqual(page.count('class="calendar-cell'), 30)
        self.assertNotIn("level-alert-total", page)
        self.assertIn('class="alert-badge"', page)
        self.assertIn('class="record-menu menu-group"', page)
        self.assertIn('aria-expanded="false" aria-controls="record-level-menu"', page)
        self.assertIn('id="record-level-menu" hidden', page)
        self.assertIn('data-record-current-level>A级</small>', page)
        self.assertIn('name="monitor-product"', page)
        self.assertIn("相对当次正式价格基线比较", page)
        with urlopen(f"{self.base_url}/api/detection-alerts/count", timeout=3) as response:
            self.assertEqual(json.loads(response.read().decode("utf-8"))["count"], 1)
        token = re.search(r'name="csrf_token" value="([^"]+)"', page).group(1)
        handle = Request(
            f"{self.base_url}/detections/run-web/handle",
            data=urlencode({"csrf_token": token}).encode("utf-8"), method="POST",
        )
        with urlopen(handle, timeout=3):
            pass
        with urlopen(f"{self.base_url}/api/detection-alerts/count", timeout=3) as response:
            self.assertEqual(json.loads(response.read().decode("utf-8"))["count"], 0)
        self.assertEqual(repository.list_price_records(product_id), [])

    def test_workbench_sort_search_and_level_move_keep_events(self) -> None:
        repository = Repository(self.database_path, auto_backup=False)
        ids = {
            "up": repository.create_product({"name": "红色商品", "brand": "甲品牌", "watch_level": "A"}),
            "same": repository.create_product({"name": "灰色商品", "brand": "乙品牌", "watch_level": "A"}),
            "down": repository.create_product({"name": "绿色商品", "brand": "丙品牌", "watch_level": "A"}),
            "search": repository.create_product({"name": "跨级搜索商品", "brand": "目标品牌", "watch_level": "B"}),
        }
        now = datetime.now().astimezone()
        for index, (key, status, alert) in enumerate((
            ("down", "DOWN", "NOT_APPLICABLE"),
            ("same", "SAME", "NOT_APPLICABLE"),
            ("up", "UP", "OPEN"),
        )):
            repository.upsert_detection_event({
                "eventId": f"event-{key}", "runId": f"run-{key}", "monitorTaskId": f"task-{key}",
                "productName": {"up": "红色商品", "same": "灰色商品", "down": "绿色商品"}[key],
                "platform": "PINDUODUO", "completedAt": (now + timedelta(minutes=index)).isoformat(timespec="seconds"),
                "runResult": "COMPLETED", "lowestSafePriceCents": 10000 + index,
                "lowestSafeCandidateUrl": f"https://example.invalid/{key}",
                "formalBaselinePriceCents": 10000, "priceChangeStatus": status,
                "priceChangeCents": index, "priceChangePercent": float(index), "stockStatus": "IN_STOCK_CONFIRMED",
                "pendingReview": False, "exceptionReason": f"脱敏{status}", "evidenceReference": f'{{"runId":"run-{key}"}}',
                "formalPriceWriteStatus": "NOT_WRITTEN_OBSERVATION_ONLY", "alertStatus": alert,
            })
        with urlopen(f"{self.base_url}/products", timeout=3) as response:
            page = response.read().decode("utf-8")
        self.assertLess(page.index("红色商品"), page.index("灰色商品"))
        self.assertLess(page.index("灰色商品"), page.index("绿色商品"))
        with urlopen(f"{self.base_url}/products?search={urlencode({'q': '目标品牌'})[2:]}", timeout=3) as response:
            searched = response.read().decode("utf-8")
        self.assertIn("商品记录 · B级", searched)
        self.assertRegex(
            searched,
            r'class="level-menu-item active" aria-current="page" data-record-level="B" href="/products\?level=B',
        )
        self.assertIn("search-hit", searched)
        self.assertIn("跨级搜索商品", searched)
        self.assertNotIn("红色商品", searched)
        with urlopen(f"{self.base_url}/products", timeout=3) as response:
            token_page = response.read().decode("utf-8")
        token = re.search(r'name="csrf_token" value="([^"]+)"', token_page).group(1)
        body = urlencode({"csrf_token": token, "watch_level": "C", "reason": "脱敏移动"}).encode("utf-8")
        request = Request(f"{self.base_url}/products/{ids['up']}/level", data=body, method="POST")
        with urlopen(request, timeout=3):
            pass
        self.assertEqual(repository.get_product(ids["up"])["watch_level"], "C")
        self.assertEqual(repository.list_detection_events(ids["up"])[0]["run_id"], "run-up")

    def test_old_price_import_route_is_hidden_and_does_not_change_prices(self) -> None:
        repository = Repository(self.database_path, auto_backup=False)
        product_id = repository.create_product(
            {"name": "INART Batman 1/6 BvS", "brand": "INART", "watch_level": "A"}
        )
        with self.assertRaises(HTTPError) as hidden_get:
            urlopen(f"{self.base_url}/imports/prices", timeout=3)
        self.assertEqual(hidden_get.exception.code, 404)
        request = Request(f"{self.base_url}/imports/prices", data=b"disabled", method="POST")
        with self.assertRaises(HTTPError) as hidden_post:
            urlopen(request, timeout=3)
        self.assertEqual(hidden_post.exception.code, 404)
        self.assertEqual(repository.list_price_records(product_id), [])

    def test_monitor_product_save_creates_or_reuses_one_product_record(self) -> None:
        repository = Repository(self.database_path, auto_backup=False)
        legacy_id = repository.create_product({
            "name": "脱敏旧商品", "brand": "旧品牌", "watch_level": "B"
        })
        payload = {
            "monitorTaskId": "task-one-step", "standardProductName": "脱敏旧商品",
            "brandOrStudio": "新品牌", "watchLevel": "A",
        }
        for _ in range(2):
            request = Request(
                f"{self.base_url}/api/monitor-products/ensure",
                data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json"}, method="POST",
            )
            with urlopen(request, timeout=3) as response:
                result = json.loads(response.read().decode("utf-8"))
            self.assertEqual(result["product"]["id"], legacy_id)
        linked = repository.get_product(legacy_id)
        self.assertEqual(linked["monitor_task_id"], "task-one-step")
        self.assertEqual(linked["watch_level"], "B")
        self.assertEqual(len(repository.list_products()), 1)

        created_payload = {
            "monitorTaskId": "task-new", "standardProductName": "一步新增商品",
            "brandOrStudio": "脱敏品牌", "watchLevel": "C",
        }
        for _ in range(2):
            request = Request(
                f"{self.base_url}/api/monitor-products/ensure",
                data=json.dumps(created_payload).encode("utf-8"),
                headers={"Content-Type": "application/json"}, method="POST",
            )
            with urlopen(request, timeout=3) as response:
                created = json.loads(response.read().decode("utf-8"))["product"]
        self.assertEqual(created["watch_level"], "C")
        self.assertEqual(len(repository.list_products()), 2)
        self.assertEqual(repository.list_price_records(created["id"]), [])
        with urlopen(f"{self.base_url}/products?level=C", timeout=3) as response:
            page = response.read().decode("utf-8")
        self.assertIn("一步新增商品", page)
        self.assertNotIn("脱敏旧商品", page)

    def test_home_counts_are_deduplicated_and_use_only_reliable_states(self) -> None:
        repository = Repository(self.database_path, auto_backup=False)
        product_id = repository.create_product({"name": "今日商品", "watch_level": "A"})
        now = datetime.now().astimezone().isoformat(timespec="seconds")
        event = {
            "eventId": "event-home-review", "runId": "run-home-review",
            "monitorTaskId": "task-home-review", "productName": "今日商品",
            "platform": "PINDUODUO", "completedAt": now,
            "runResult": "SKU_PROBED_REVIEW_REQUIRED", "lowestSafePriceCents": None,
            "lowestSafeCandidateUrl": "", "formalBaselinePriceCents": 27000,
            "priceChangeStatus": "UNCOMPARABLE", "priceChangeCents": None,
            "priceChangePercent": None, "stockStatus": "UNKNOWN", "pendingReview": True,
            "exceptionReason": "脱敏待审", "evidenceReference": '{"runId":"run-home-review"}',
            "formalPriceWriteStatus": "NOT_AUTHORIZED", "alertStatus": "NOT_APPLICABLE",
        }
        repository.upsert_detection_event(event)
        repository.upsert_detection_event({
            **event, "eventId": "event-home-up", "runId": "run-home-up",
            "monitorTaskId": "task-home-up", "runResult": "COMPLETED",
            "lowestSafePriceCents": 28000, "lowestSafeCandidateUrl": "https://example.invalid/home",
            "priceChangeStatus": "UP", "priceChangeCents": 1000, "priceChangePercent": 3.7,
            "stockStatus": "IN_STOCK_CONFIRMED", "pendingReview": False,
            "exceptionReason": "", "alertStatus": "OPEN",
        })
        repository.upsert_detection_event({
            **event, "eventId": "event-home-yesterday", "runId": "run-home-yesterday",
            "monitorTaskId": "task-home-yesterday",
            "completedAt": (datetime.now().astimezone() - timedelta(days=1)).isoformat(timespec="seconds"),
            "runResult": "COMPLETED", "pendingReview": False, "alertStatus": "NOT_APPLICABLE",
        })
        (self.collector_data_dir / "gate0-run-queue.json").write_text(json.dumps({
            "items": [
                {"id": "queue-one", "taskId": "task-queued", "status": "QUEUED"},
                {"id": "queue-two", "taskId": "task-queued", "status": "QUEUED"},
            ],
            "reviews": [{
                "id": "review-one", "status": "PENDING_REVIEW",
                "runIds": ["run-home-review"], "updatedAt": now,
                "standardProductName": "今日商品",
            }],
        }, ensure_ascii=False), encoding="utf-8")
        (self.collector_data_dir / "gate0-monitor-tasks.json").write_text(json.dumps({
            "tasks": [
                {"id": "task-queued", "status": "NOT_RUN", "enabled": True,
                 "intervalSchedule": {"enabled": True, "intervalDays": 1, "overdue": True}},
                {"id": "task-queued", "status": "NOT_RUN", "enabled": True},
            ]
        }, ensure_ascii=False), encoding="utf-8")
        with urlopen(f"{self.base_url}/", timeout=3) as response:
            page = response.read().decode("utf-8")
        self.assertIn("今日工作台", page)
        self.assertRegex(page, r'aria-current="page">.*?<span>今日工作台</span>')
        self.assertRegex(page, r'<span>待审核</span><strong>1</strong>')
        self.assertRegex(page, r'<span>上涨提醒</span><strong>1</strong>')
        self.assertRegex(page, r'<span>待运行／排队</span><strong>1</strong>')
        self.assertRegex(page, r'<span>定时到期</span><strong>1</strong>')
        self.assertIn("需人工点击补采", page)
        self.assertIn('/products?workspace=collector&amp;filter=overdue', page)
        self.assertIn("今天做了什么", page)
        self.assertIn("检测终态", page)
        self.assertEqual(page.count('class="dynamic-summary"'), 1)
        self.assertRegex(page, r'<a href="/products"><span>今日新增商品</span><strong>1</strong>')
        self.assertRegex(page, r'<a href="/products"><span>完成检测</span><strong>2</strong>')
        self.assertIn("不会自动下单", page)
        self.assertNotIn("今天到期", page)
        self.assertNotIn("新增候选商品", page)
        self.assertEqual(repository.list_price_records(product_id), [])

        # 审核已收口但旧检测事件尚未同步时，也不能把同一runId重新算成一条“未关联待审”。
        (self.collector_data_dir / "gate0-run-queue.json").write_text(json.dumps({
            "items": [],
            "reviews": [{
                "id": "review-one", "status": "REVIEW_CONFIRMED_PENDING_AUTHORIZATION",
                "runIds": ["run-home-review"], "updatedAt": now,
                "standardProductName": "今日商品",
            }],
        }, ensure_ascii=False), encoding="utf-8")
        with urlopen(f"{self.base_url}/", timeout=3) as response:
            closed_page = response.read().decode("utf-8")
        self.assertRegex(closed_page, r'<span>待审核</span><strong>0</strong>')

    def test_purchase_pages_require_manual_posts_and_cloud_login_is_disabled(self) -> None:
        repository = Repository(self.database_path, auto_backup=False)
        product_id = repository.create_product({"name": "关联商品", "watch_level": "B"})
        repository.upsert_detection_event({
            "eventId": "event-purchase", "runId": "run-purchase", "monitorTaskId": "task-purchase",
            "productName": "关联商品", "platform": "PINDUODUO",
            "completedAt": datetime.now().astimezone().isoformat(timespec="seconds"),
            "runResult": "COMPLETED", "lowestSafePriceCents": 18800,
            "lowestSafeCandidateUrl": "https://example.invalid/purchase",
            "formalBaselinePriceCents": 16500, "priceChangeStatus": "UP",
            "priceChangeCents": 2300, "priceChangePercent": 13.94,
            "stockStatus": "IN_STOCK_CONFIRMED", "pendingReview": False,
            "exceptionReason": "", "evidenceReference": '{"runId":"run-purchase"}',
            "formalPriceWriteStatus": "NOT_WRITTEN_OBSERVATION_ONLY", "alertStatus": "OPEN",
        })
        with urlopen(f"{self.base_url}/purchases/new", timeout=3) as response:
            form_page = response.read().decode("utf-8")
        token = re.search(r'name="csrf_token" value="([^"]+)"', form_page).group(1)
        self.assertIn("参考 ¥188.00", form_page)
        self.assertNotIn('type="password"', form_page)
        create = Request(
            f"{self.base_url}/purchases",
            data=urlencode({
                "csrf_token": token, "product_id": str(product_id), "item_name": "",
                "target_price": "180.00", "planned_date": "2026-09-10", "note": "人工确认后采购",
            }).encode("utf-8"),
            method="POST",
        )
        with urlopen(create, timeout=3):
            pass
        todo = repository.list_purchase_todos()[0]
        self.assertEqual(todo["item_name"], "关联商品")
        self.assertEqual(todo["target_price_cents"], 18000)
        self.assertEqual(repository.list_price_records(product_id), [])
        with urlopen(f"{self.base_url}/purchases", timeout=3) as response:
            list_page = response.read().decode("utf-8")
        self.assertIn("不会自动下单", list_page)
        self.assertIn("标记完成", list_page)
        token = re.search(r'name="csrf_token" value="([^"]+)"', list_page).group(1)
        complete = Request(
            f"{self.base_url}/purchases/{todo['id']}/complete",
            data=urlencode({"csrf_token": token}).encode("utf-8"), method="POST",
        )
        with urlopen(complete, timeout=3):
            pass
        self.assertEqual(repository.get_purchase_todo(todo["id"])["status"], "COMPLETED")
        with urlopen(f"{self.base_url}/account", timeout=3) as response:
            account = response.read().decode("utf-8")
        self.assertIn("云端登录（规划中）", account)
        self.assertIn("button type=\"button\" disabled", account)
        self.assertNotIn('type="password"', account)
        self.assertNotRegex(account, r'<(?:form|button|a)[^>]*>[^<]*团队邀请')

    def test_left_action_menu_filters_and_handles_issue_without_formal_price_write(self) -> None:
        repository = Repository(self.database_path, auto_backup=False)
        product_id = repository.create_product({"name": "左栏脱敏商品", "watch_level": "B"})
        repository.upsert_detection_event({
            "eventId": "left-issue-event", "runId": "left-issue-run", "monitorTaskId": "left-task",
            "productName": "左栏脱敏商品", "platform": "PINDUODUO",
            "completedAt": datetime.now().astimezone().isoformat(timespec="seconds"),
            "runResult": "PARSE_ERROR", "lowestSafePriceCents": None,
            "lowestSafeCandidateUrl": "", "formalBaselinePriceCents": 16500,
            "priceChangeStatus": "UNCOMPARABLE", "priceChangeCents": None,
            "priceChangePercent": None, "stockStatus": "UNKNOWN", "pendingReview": False,
            "exceptionReason": "脱敏解析异常", "evidenceReference": '{"fixture":true}',
            "formalPriceWriteStatus": "NOT_WRITTEN_OBSERVATION_ONLY", "alertStatus": "NOT_APPLICABLE",
        })
        with urlopen(f"{self.base_url}/products?level=B", timeout=3) as response:
            menu_page = response.read().decode("utf-8")
        self.assertIn('<span>待处理</span>', menu_page)
        self.assertEqual(menu_page.count('href="/alerts"'), 1)
        self.assertNotIn('class="action-menu menu-group"', menu_page)
        with urlopen(f"{self.base_url}/alerts?kind=PARSE_ERROR", timeout=3) as response:
            issue_page = response.read().decode("utf-8")
        for label in ("全部待处理", "登录／验证码", "采集失败", "解析异常", "无候选", "缺货", "打开审核工作台", "查看上涨商品", "查看到期采集", "查看采购计划"):
            self.assertIn(label, issue_page)
        self.assertIn('href="/alerts?kind=PARSE_ERROR" aria-current="page"', issue_page)
        self.assertIn("左栏脱敏商品", issue_page)
        self.assertIn("脱敏解析异常", issue_page)
        self.assertIn("runId=left-issue-run", issue_page)
        self.assertIn("已有链接时打开核对，没有链接时先重采", issue_page)
        self.assertIn("不批准候选、不写正式价格", issue_page)
        token = re.search(r'name="csrf_token" value="([^"]+)"', issue_page).group(1)
        request = Request(
            f"{self.base_url}/issues/left-issue-run/handle",
            data=urlencode({"csrf_token": token, "issue_kind": "PARSE_ERROR", "note": "人工处理"}).encode("utf-8"),
            method="POST",
        )
        with urlopen(request, timeout=3) as response:
            handled_page = response.read().decode("utf-8")
        self.assertIn("当前没有这类待处理异常", handled_page)
        event = repository.list_detection_events(product_id)[0]
        self.assertEqual(event["issue_status"], "HANDLED")
        self.assertEqual(event["evidence_reference"], '{"fixture":true}')
        self.assertEqual(repository.list_price_records(product_id), [])


if __name__ == "__main__":
    unittest.main()
