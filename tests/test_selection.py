from __future__ import annotations

import json
import re
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from app.database import migrate
from app.repository import Repository
from app.selection_presets import SELECTION_PRESETS
from app.web import create_server


class SelectionRepositoryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.database_path = Path(self.temp_dir.name) / "selection.sqlite3"
        migrate(self.database_path)
        self.repository = Repository(self.database_path, auto_backup=False)

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def test_presets_are_idempotent_and_all_start_as_research(self) -> None:
        migrate(self.database_path)
        items = self.repository.list_selection_candidates(view="all")
        self.assertEqual(len(items), len(SELECTION_PRESETS))
        self.assertTrue(all(item["status"] == "RESEARCH" for item in items))
        self.assertTrue(all(item["source_kind"] == "PRESET" for item in items))
        self.assertIn("定制类", self.repository.selection_categories())
        self.assertIn("3D打印耗材/配件", self.repository.selection_categories())

    def test_deleted_preset_does_not_return_after_restart_migration(self) -> None:
        preset = next(item for item in self.repository.list_selection_candidates(view="all") if item["source_kind"] == "PRESET")
        self.repository.delete_selection_candidate(preset["id"])
        migrate(self.database_path)
        self.assertFalse(any(
            item["seed_key"] == preset["seed_key"]
            for item in self.repository.list_selection_candidates(view="all")
        ))

    def test_selection_crud_profit_filters_and_reject_semantics(self) -> None:
        item_id = self.repository.create_selection_candidate({
            "name": "车型专用测试件", "primary_category": "车型专用汽车小配件",
            "secondary_category": "测试件", "pdd_url": "https://mobile.yangkeduo.com/goods.html?goods_id=1",
            "purchase_price_cents": 1200, "xianyu_price_cents": 3000, "shipping_cents": 600,
            "coupon_required": "NO", "customized": "NO", "niche_level": "高",
            "niche_tags": "车型明确", "note": "先研究", "status": "RESEARCH",
        })
        item = self.repository.get_selection_candidate(item_id)
        self.assertEqual(item["rough_profit_cents"], 1200)
        self.assertEqual(item["coupon_required"], 0)
        self.repository.set_selection_status(item_id, "KEEP")
        self.assertIn(item_id, [entry["id"] for entry in self.repository.list_selection_candidates(view="pool")])
        self.repository.set_selection_status(item_id, "REJECT")
        self.assertNotIn(item_id, [entry["id"] for entry in self.repository.list_selection_candidates(view="research")])
        self.assertIn(item_id, [entry["id"] for entry in self.repository.list_selection_candidates(view="rejected")])
        self.repository.delete_selection_candidate(item_id)
        self.assertIsNone(self.repository.get_selection_candidate(item_id))

    def test_selection_rejects_non_pinduoduo_link(self) -> None:
        with self.assertRaisesRegex(ValueError, "拼多多"):
            self.repository.create_selection_candidate({
                "name": "错误链接", "primary_category": "测试", "pdd_url": "https://example.com/item",
            })

    def test_selection_accepts_pinduoduo_miniprogram_share(self) -> None:
        share_text = "#小程序://拼多多/AbCdEf123"
        item_id = self.repository.create_selection_candidate({
            "name": "小程序货源", "primary_category": "测试", "pdd_url": share_text,
        })
        self.assertEqual(self.repository.get_selection_candidate(item_id)["pdd_url"], share_text)

    def test_quick_add_reuses_same_page_and_moves_status(self) -> None:
        source = "https://mobile.yangkeduo.com/goods.html?goods_id=2468"
        first = self.repository.quick_add_selection_candidate({
            "name": "气动快速接头-拼多多", "pdd_url": source, "status": "RESEARCH",
        })
        second = self.repository.quick_add_selection_candidate({
            "name": "气动快速接头-拼多多", "pdd_url": source, "status": "FOCUS",
        })
        self.assertTrue(first["created"])
        self.assertFalse(second["created"])
        self.assertEqual(first["candidate"]["id"], second["candidate"]["id"])
        self.assertEqual(second["candidate"]["status"], "FOCUS")
        self.assertEqual(second["candidate"]["primary_category"], "待归类")

    def test_review_moves_item_between_exclusive_columns(self) -> None:
        item_id = self.repository.create_selection_candidate({"name": "归档测试商品", "primary_category": "测试"})
        for status, destination in (("KEEP", "keep"), ("FOCUS", "focus"), ("REJECT", "rejected"), ("RESEARCH", "research")):
            self.repository.set_selection_status(item_id, status)
            for view in ("research", "keep", "focus", "rejected"):
                ids = [item["id"] for item in self.repository.list_selection_candidates(view=view)]
                self.assertEqual(item_id in ids, view == destination)
            self.assertEqual(len(self.repository.list_selection_candidates(search="归档测试商品", primary_category="测试", view=destination)), 1)
            if status != "RESEARCH":
                self.assertEqual(self.repository.list_selection_candidates(search="归档测试商品", status=status, view="research"), [])


class SelectionWebTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        root = Path(self.temp_dir.name)
        self.server = create_server("127.0.0.1", 0, root / "web.sqlite3", collector_data_dir=root / "collector")
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temp_dir.cleanup()

    def _token(self, path: str) -> tuple[str, str]:
        with urlopen(f"{self.base_url}{path}", timeout=3) as response:
            body = response.read().decode("utf-8")
        return re.search(r'name="csrf_token" value="([^"]+)"', body).group(1), body

    def test_selection_page_form_status_and_delete_flow(self) -> None:
        token, page = self._token("/selections")
        self.assertIn("槐序工作台", page)
        self.assertIn("闲鱼选品工作台", page)
        self.assertIn("拼多多找货 → 闲鱼卖货", page)
        self.assertIn("3D打印机喷嘴", page)
        self.assertIn("预置候选均未验证", page)
        self.assertIn('href="/static/workbench-v2.css?v=1"', page)
        token, form = self._token("/selections/new")
        self.assertIn('data-profit-form', form)
        self.assertIn("#小程序://拼多多/", form)
        create = Request(
            f"{self.base_url}/selections",
            data=urlencode({
                "csrf_token": token, "name": "手动测试商品", "primary_category": "测试类目",
                "secondary_category": "测试小件", "pdd_url": "https://mobile.yangkeduo.com/goods.html?goods_id=2",
                "purchase_price": "10.00", "xianyu_price": "28.00", "shipping": "6.00",
                "coupon_required": "NO", "customized": "NO", "niche_level": "中",
                "niche_tags": "测试标签", "note": "测试备注", "status": "RESEARCH",
            }).encode("utf-8"), method="POST",
        )
        with urlopen(create, timeout=3) as response:
            created = response.read().decode("utf-8")
        self.assertIn("手动测试商品", created)
        self.assertIn("¥12.00", created)
        repository = Repository(Path(self.temp_dir.name) / "web.sqlite3", auto_backup=False)
        item = next(entry for entry in repository.list_selection_candidates(view="all") if entry["name"] == "手动测试商品")
        token, page = self._token("/selections")
        reject = Request(
            f"{self.base_url}/selections/{item['id']}/status",
            data=urlencode({"csrf_token": token, "status": "REJECT", "return_to": "/selections"}).encode("utf-8"),
            method="POST",
        )
        with urlopen(reject, timeout=3):
            pass
        with urlopen(f"{self.base_url}/selections", timeout=3) as response:
            research_page = response.read().decode("utf-8")
        self.assertNotIn("手动测试商品", research_page)
        token, rejected_page = self._token("/selections?view=rejected")
        self.assertIn("手动测试商品", rejected_page)
        delete = Request(
            f"{self.base_url}/selections/{item['id']}/delete",
            data=urlencode({"csrf_token": token}).encode("utf-8"), method="POST",
        )
        with urlopen(delete, timeout=3):
            pass
        self.assertIsNone(repository.get_selection_candidate(item["id"]))

    def test_quick_add_selection_api(self) -> None:
        source = "https://mobile.yangkeduo.com/goods.html?goods_id=97531"
        request = Request(
            f"{self.base_url}/api/selections/quick-add",
            data=json.dumps({
                "name": "页面商品标题-拼多多", "pdd_url": source, "status": "KEEP",
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urlopen(request, timeout=3) as response:
            result = json.loads(response.read().decode("utf-8"))
        self.assertTrue(result["ok"])
        self.assertTrue(result["created"])
        self.assertEqual(result["candidate"]["status"], "KEEP")


if __name__ == "__main__":
    unittest.main()
