"""应用数据访问层。"""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
import re
import sqlite3
from typing import Any
from urllib.parse import urlparse

from .database import DATABASE_PATH, backup_database, connect, ensure_daily_backup
from .services import generate_search_keywords, now_iso
from .price_pool import PricePoolMixin, identity_key


def _clean(value: Any) -> str:
    return str(value or "").strip()


def _is_pinduoduo_source(value: str) -> bool:
    """接受拼多多网页地址及微信内可用的小程序分享文本。"""
    if not value:
        return True
    if re.search(r"#?小程序://拼多多/\S+", value, flags=re.IGNORECASE):
        return True
    for candidate in re.findall(r"https?://[^\s<>\"']+", value, flags=re.IGNORECASE):
        parsed = urlparse(candidate)
        hostname = (parsed.hostname or "").lower()
        if parsed.scheme in {"http", "https"} and (
            hostname == "pinduoduo.com"
            or hostname.endswith(".pinduoduo.com")
            or hostname == "yangkeduo.com"
            or hostname.endswith(".yangkeduo.com")
        ):
            return True
    return "拼多多" in value and any(marker in value for marker in ("小程序", "复制", "打开"))


def detection_issue_kind(
    run_result: Any, stock_status: Any = "", pending_review: bool = False
) -> str:
    """把已有终态映射成异常类型；待人工审核单独处理，不混入异常。"""
    if pending_review:
        return ""
    result = _clean(run_result).upper()
    stock = _clean(stock_status).upper()
    if result in {"LOGIN_REQUIRED", "NEEDS_USER_AUTH"}:
        return "LOGIN_REQUIRED"
    if result == "CAPTCHA_REQUIRED":
        return "CAPTCHA_REQUIRED"
    if result in {"FAILED", "COLLECTION_FAILED"}:
        return "COLLECTION_FAILED"
    if result == "PARSE_ERROR":
        return "PARSE_ERROR"
    if result == "NO_VALID_CANDIDATE":
        return "NO_VALID_CANDIDATE"
    if result == "OUT_OF_STOCK" or stock == "OUT_OF_STOCK":
        return "OUT_OF_STOCK"
    return ""


class Repository(PricePoolMixin):
    def __init__(self, database_path: Path | None = None, auto_backup: bool = True):
        self.database_path = Path(database_path or DATABASE_PATH)
        self.auto_backup = auto_backup and self.database_path.resolve() == DATABASE_PATH.resolve()

    def _after_write(self) -> None:
        if self.auto_backup:
            ensure_daily_backup()

    def create_product(self, data: dict[str, Any]) -> int:
        name = _clean(data.get("name"))
        if not name:
            raise ValueError("商品名称不能为空")
        level = _clean(data.get("watch_level") or "C").upper()
        if level not in {"A", "B", "C"}:
            raise ValueError("观察等级必须为A、B或C")
        default_hours = 48 if level == "A" else 72
        reminder_hours = min(max(int(data.get("reminder_hours") or default_hours), 1), 72)
        timestamp = now_iso()
        columns = [
            "name", "brand", "ip_name", "studio", "manufacturer", "character_name",
            "series", "version", "scale", "official_no", "image_url",
            "source_platform", "source_url", "official_url",
        ]
        values = [_clean(data.get(column)) for column in columns]
        with connect(self.database_path) as connection:
            cursor = connection.execute(
                f"""
                INSERT INTO products ({', '.join(columns)}, watch_level, reminder_hours, created_at, updated_at)
                VALUES ({', '.join('?' for _ in columns)}, ?, ?, ?, ?)
                """,
                (*values, level, reminder_hours, timestamp, timestamp),
            )
            product_id = int(cursor.lastrowid)
            connection.execute(
                """
                INSERT INTO level_changes(product_id, old_level, new_level, reason, changed_at)
                VALUES (?, NULL, ?, ?, ?)
                """,
                (product_id, level, "创建商品档案", timestamp),
            )
            generated = generate_search_keywords({column: value for column, value in zip(columns, values)})
            connection.execute(
                """
                INSERT INTO product_keywords(product_id, primary_terms, extended_terms, excluded_terms, updated_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (
                    product_id,
                    generated["primary_terms"],
                    generated["extended_terms"],
                    generated["excluded_terms"],
                    timestamp,
                ),
            )
        self._after_write()
        return product_id

    def ensure_monitor_product(self, data: dict[str, Any]) -> dict[str, Any]:
        """按监控任务幂等建立或复用商品档案，不触碰正式价格。"""
        task_id = _clean(data.get("monitorTaskId"))
        name = _clean(data.get("standardProductName"))
        brand = _clean(data.get("brandOrStudio"))
        requested_level = _clean(data.get("watchLevel") or "C").upper()
        platform_code = _clean(data.get("platform") or "PINDUODUO").upper()
        platform_labels = {
            "PINDUODUO": "拼多多",
            "TAOBAO": "淘宝",
            "DOUYIN": "抖音",
            "XIAOHONGSHU": "小红书",
        }
        if platform_code not in platform_labels:
            raise ValueError("监控商品平台不受支持")
        platform_label = platform_labels[platform_code]
        if not task_id or not name:
            raise ValueError("监控商品缺少任务ID或标准商品名称")
        if requested_level not in {"A", "B", "C"}:
            raise ValueError("观察等级必须为A、B或C")

        timestamp = now_iso()
        with connect(self.database_path) as connection:
            linked = connection.execute(
                "SELECT * FROM products WHERE monitor_task_id = ? AND archived_at IS NULL",
                (task_id,),
            ).fetchone()
            if linked:
                proposed = dict(linked)
                proposed['name'] = name
                proposed['brand'] = linked['brand'] or brand
                if identity_key(proposed) != identity_key(linked) and connection.execute(
                    'SELECT 1 FROM price_pool_members WHERE product_id=?', (linked['id'],)
                ).fetchone():
                    raise ValueError('商品已有价格池，名称或品牌变化须先人工核对归属')
                conflicting = connection.execute(
                    """
                    SELECT id FROM products
                    WHERE name = ? AND id <> ? AND archived_at IS NULL
                    ORDER BY id
                    """,
                    (name, int(linked["id"])),
                ).fetchall()
                if conflicting:
                    raise ValueError("存在重名商品档案，无法安全修改关联，请先人工核对")
                connection.execute(
                    """
                    UPDATE products
                    SET name = ?, brand = CASE WHEN brand = '' THEN ? ELSE brand END, updated_at = ?
                    WHERE id = ?
                    """,
                    (name, brand, timestamp, int(linked["id"])),
                )
                product_id = int(linked["id"])
            else:
                exact_matches = connection.execute(
                    """
                    SELECT * FROM products
                    WHERE name = ? AND archived_at IS NULL
                    ORDER BY id
                    """,
                    (name,),
                ).fetchall()
                reusable = [row for row in exact_matches if not _clean(row["monitor_task_id"])]
                if len(exact_matches) == 1 and len(reusable) == 1:
                    proposed = dict(reusable[0])
                    proposed['brand'] = reusable[0]['brand'] or brand
                    if identity_key(proposed) != identity_key(reusable[0]) and connection.execute(
                        'SELECT 1 FROM price_pool_members WHERE product_id=?', (reusable[0]['id'],)
                    ).fetchone():
                        raise ValueError('商品已有价格池，品牌变化须先人工核对归属')
                    product_id = int(reusable[0]["id"])
                    connection.execute(
                        """
                        UPDATE products
                        SET monitor_task_id = ?, brand = CASE WHEN brand = '' THEN ? ELSE brand END,
                            source_platform = CASE WHEN source_platform = '' THEN ? ELSE source_platform END,
                            updated_at = ?
                        WHERE id = ?
                        """,
                        (task_id, brand, platform_label, timestamp, product_id),
                    )
                elif exact_matches:
                    raise ValueError("存在重名商品档案，无法安全自动关联，请先人工核对")
                else:
                    reminder_hours = 48 if requested_level == "A" else 72
                    cursor = connection.execute(
                        """
                        INSERT INTO products(
                            name, brand, source_platform, watch_level, reminder_hours,
                            created_at, updated_at, monitor_task_id
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (name, brand, platform_label, requested_level, reminder_hours, timestamp, timestamp, task_id),
                    )
                    product_id = int(cursor.lastrowid)
                    connection.execute(
                        """
                        INSERT INTO level_changes(product_id, old_level, new_level, reason, changed_at)
                        VALUES (?, NULL, ?, '新增监控商品自动建立商品记录', ?)
                        """,
                        (product_id, requested_level, timestamp),
                    )
                    generated = generate_search_keywords({
                        "name": name,
                        "brand": brand,
                        "source_platform": platform_label,
                    })
                    connection.execute(
                        """
                        INSERT INTO product_keywords(
                            product_id, primary_terms, extended_terms, excluded_terms, updated_at
                        ) VALUES (?, ?, ?, ?, ?)
                        """,
                        (
                            product_id,
                            generated["primary_terms"],
                            generated["extended_terms"],
                            generated["excluded_terms"],
                            timestamp,
                        ),
                    )
            connection.execute(
                """
                UPDATE monitor_detection_events
                SET product_id = ?, product_name = ?, updated_at = ?
                WHERE monitor_task_id = ?
                """,
                (product_id, name, timestamp, task_id),
            )
        self._after_write()
        product = self.get_product(product_id)
        if not product:
            raise ValueError("商品档案建立失败")
        return product

    def list_products(self, level: str = "", search: str = "") -> list[dict[str, Any]]:
        conditions = ["p.archived_at IS NULL"]
        parameters: list[Any] = []
        if level in {"A", "B", "C"}:
            conditions.append("p.watch_level = ?")
            parameters.append(level)
        if search:
            conditions.append(
                "(p.name LIKE ? OR p.brand LIKE ? OR p.ip_name LIKE ? OR p.character_name LIKE ?)"
            )
            needle = f"%{search}%"
            parameters.extend([needle] * 4)
        sql = f"""
            SELECT p.*,
                   (SELECT pr.price_cents FROM price_records pr
                    WHERE pr.product_id = p.id ORDER BY pr.recorded_at DESC, pr.id DESC LIMIT 1) AS latest_price_cents,
                   (SELECT pr.currency FROM price_records pr
                    WHERE pr.product_id = p.id ORDER BY pr.recorded_at DESC, pr.id DESC LIMIT 1) AS latest_currency,
                   (SELECT pr.recorded_at FROM price_records pr
                    WHERE pr.product_id = p.id ORDER BY pr.recorded_at DESC, pr.id DESC LIMIT 1) AS latest_recorded_at
            FROM products p
            WHERE {' AND '.join(conditions)}
            ORDER BY CASE p.watch_level WHEN 'A' THEN 1 WHEN 'B' THEN 2 ELSE 3 END,
                     p.updated_at DESC
        """
        with connect(self.database_path) as connection:
            products = [dict(row) for row in connection.execute(sql, parameters)]
        for product in products:
            pool = self.get_price_pool(product['id'])
            if pool['managed']:
                product['latest_price_cents'] = pool['formal_price_cents']
        return products

    def list_products_for_matching(self) -> list[dict[str, Any]]:
        """返回商品身份和关键词，供批量价格表自动匹配。"""
        with connect(self.database_path) as connection:
            return [
                dict(row)
                for row in connection.execute(
                    """
                    SELECT p.*, k.primary_terms, k.extended_terms, k.excluded_terms
                    FROM products p
                    LEFT JOIN product_keywords k ON k.product_id = p.id
                    WHERE p.archived_at IS NULL
                    ORDER BY p.name
                    """
                )
            ]

    def get_product(self, product_id: int) -> dict[str, Any] | None:
        with connect(self.database_path) as connection:
            row = connection.execute(
                "SELECT * FROM products WHERE id = ? AND archived_at IS NULL", (product_id,)
            ).fetchone()
            return dict(row) if row else None

    def update_product(self, product_id: int, data: dict[str, Any]) -> None:
        """修改商品基础档案，并记录观察等级变化。"""
        name = _clean(data.get("name"))
        if not name:
            raise ValueError("商品名称不能为空")
        new_level = _clean(data.get("watch_level") or "C").upper()
        if new_level not in {"A", "B", "C"}:
            raise ValueError("观察等级必须为A、B或C")
        timestamp = now_iso()
        columns = [
            "name", "brand", "ip_name", "studio", "manufacturer", "character_name",
            "series", "version", "scale", "official_no", "image_url",
            "source_platform", "source_url", "official_url",
        ]
        values = [_clean(data.get(column)) for column in columns]
        with connect(self.database_path) as connection:
            current = connection.execute(
                "SELECT * FROM products WHERE id = ? AND archived_at IS NULL",
                (product_id,),
            ).fetchone()
            if not current:
                raise ValueError("商品不存在")
            proposed = dict(current)
            proposed.update(dict(zip(columns, values)))
            if identity_key(proposed) != identity_key(current) and connection.execute(
                'SELECT 1 FROM price_pool_members WHERE product_id=?', (product_id,)
            ).fetchone():
                raise ValueError('商品已有价格池，名称、品牌或版本变化须先人工核对归属')
            old_level = current["watch_level"]
            reminder_hours = 48 if new_level == "A" else 72
            assignments = ", ".join(f"{column} = ?" for column in columns)
            connection.execute(
                f"""
                UPDATE products
                SET {assignments}, watch_level = ?, reminder_hours = ?, updated_at = ?
                WHERE id = ? AND archived_at IS NULL
                """,
                (*values, new_level, reminder_hours, timestamp, product_id),
            )
            if old_level != new_level:
                connection.execute(
                    """
                    INSERT INTO level_changes(product_id, old_level, new_level, reason, changed_at)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (product_id, old_level, new_level, "修改商品档案", timestamp),
                )
        self._after_write()

    def delete_product(self, product_id: int) -> None:
        """永久删除商品及其关联记录；正式数据删除前自动创建备份。"""
        product = self.get_product(product_id)
        if not product:
            raise ValueError("商品不存在")
        if self.auto_backup:
            backup_database(
                source_path=self.database_path,
                label=f"pre_delete_product_{product_id}",
            )
        with connect(self.database_path) as connection:
            cursor = connection.execute(
                "DELETE FROM products WHERE id = ? AND archived_at IS NULL",
                (product_id,),
            )
            if cursor.rowcount != 1:
                raise ValueError("商品不存在或已被删除")
        self._after_write()

    def update_level(self, product_id: int, new_level: str, reason: str = "") -> None:
        new_level = new_level.upper()
        if new_level not in {"A", "B", "C"}:
            raise ValueError("观察等级必须为A、B或C")
        timestamp = now_iso()
        with connect(self.database_path) as connection:
            row = connection.execute(
                "SELECT watch_level FROM products WHERE id = ?", (product_id,)
            ).fetchone()
            if not row:
                raise ValueError("商品不存在")
            old_level = row["watch_level"]
            if old_level == new_level:
                return
            reminder_hours = 48 if new_level == "A" else 72
            connection.execute(
                "UPDATE products SET watch_level = ?, reminder_hours = ?, updated_at = ? WHERE id = ?",
                (new_level, reminder_hours, timestamp, product_id),
            )
            connection.execute(
                """
                INSERT INTO level_changes(product_id, old_level, new_level, reason, changed_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (product_id, old_level, new_level, _clean(reason), timestamp),
            )
        self._after_write()

    def _insert_price_record(
        self,
        connection: sqlite3.Connection,
        product_id: int,
        data: dict[str, Any],
    ) -> int:
        """在调用方事务中追加一条价格；由外层决定何时备份。"""
        price_cents = int(data["price_cents"])
        if price_cents < 0:
            raise ValueError("价格不能小于0")
        recorded_at = _clean(data.get("recorded_at")) or now_iso()
        created_at = now_iso()
        record_kind = _clean(data.get("record_kind") or "price")
        if record_kind not in {"price", "market"}:
            raise ValueError("记录类型无效")
        low_price_count_raw = _clean(data.get("low_price_count"))
        low_price_count = int(low_price_count_raw) if low_price_count_raw else None
        if low_price_count is not None and low_price_count < 0:
            raise ValueError("低价数量不能小于0")
        product = connection.execute(
            "SELECT watch_level FROM products WHERE id = ?", (product_id,)
        ).fetchone()
        if not product:
            raise ValueError("商品不存在")
        previous = connection.execute(
            """
            SELECT price_cents, low_price_count, market_status FROM price_records
            WHERE product_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 1
            """,
            (product_id,),
        ).fetchone()
        cursor = connection.execute(
            """
            INSERT INTO price_records(
                product_id, recorded_at, price_cents, currency, source_platform,
                source_url, market_status, note, created_at, low_price_count, record_kind
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                product_id,
                recorded_at,
                price_cents,
                _clean(data.get("currency") or "CNY"),
                _clean(data.get("source_platform")),
                _clean(data.get("source_url")),
                _clean(data.get("market_status")),
                _clean(data.get("note")),
                created_at,
                low_price_count,
                record_kind,
            ),
        )
        record_id = int(cursor.lastrowid)
        connection.execute(
            "UPDATE products SET last_checked_at = ?, updated_at = ? WHERE id = ?",
            (recorded_at, created_at, product_id),
        )
        connection.execute(
            """
            UPDATE reminders SET handled_at = ?
            WHERE product_id = ? AND reminder_type = 'stale' AND handled_at IS NULL
            """,
            (created_at, product_id),
        )
        if product["watch_level"] == "A" and previous:
            difference = price_cents - int(previous["price_cents"])
            previous_count = previous["low_price_count"]
            count_changed = (
                low_price_count is not None
                and previous_count is not None
                and low_price_count != int(previous_count)
            )
            status_changed = _clean(data.get("market_status")) != _clean(previous["market_status"])
            changes: list[str] = []
            if difference:
                direction = "上涨" if difference > 0 else "下降"
                baseline = int(previous["price_cents"])
                percent = 0 if baseline == 0 else difference * 100 / baseline
                changes.append(
                    f"人工记录价格{direction}{abs(difference) / 100:.2f}元（{percent:+.1f}%）"
                )
            if count_changed:
                changes.append(f"低价数量{int(previous_count)}→{low_price_count}")
            if status_changed and record_kind == "market":
                changes.append(
                    f"人工记录状态“{_clean(previous['market_status']) or '未记录'}”→“{_clean(data.get('market_status')) or '未记录'}”"
                )
            if changes:
                reminder_type = "market_change" if record_kind == "market" else "price_change"
                reason = "；".join(changes) + "。请人工确认原因。"
                connection.execute(
                    """
                    INSERT OR IGNORE INTO reminders(
                        product_id, reminder_type, severity, reason, created_at, dedupe_key
                    ) VALUES (?, ?, 'warning', ?, ?, ?)
                    """,
                    (
                        product_id,
                        reminder_type,
                        reason,
                        created_at,
                        f"{reminder_type}:{product_id}:{record_id}",
                    ),
                )
        return record_id

    def add_price_record(self, product_id: int, data: dict[str, Any]) -> int:
        with connect(self.database_path) as connection:
            record_id = self._insert_price_record(connection, product_id, data)
        self._after_write()
        return record_id

    def add_review_price_action(self, data: dict[str, Any]) -> dict[str, Any]:
        """把审核后的价格幂等写入正式历史，并保留可追溯的人工干预记录。"""
        action_key = _clean(data.get("action_key"))
        action_type = _clean(data.get("action_type")).upper()
        monitor_task_id = _clean(data.get("monitor_task_id"))
        review_id = _clean(data.get("review_id"))
        queue_item_id = _clean(data.get("queue_item_id"))
        source_url = _clean(data.get("source_url"))
        price_cents = int(data.get("price_cents") or 0)
        allowed = {"AUTO_AFTER_REVIEW", "MANUAL_EXCEPTION", "MANUAL_ADJUSTMENT"}
        if not action_key or not monitor_task_id:
            raise ValueError("缺少价格动作或监控商品标识")
        if action_type not in allowed:
            raise ValueError("价格动作类型无效")
        if price_cents <= 0:
            raise ValueError("正式价格必须大于0")
        if not source_url.startswith(("https://", "http://")):
            raise ValueError("必须保留可核对的商品来源链接")
        if action_type == "AUTO_AFTER_REVIEW" and not review_id:
            raise ValueError("自动入库必须关联已完成的审核")
        if action_type != "AUTO_AFTER_REVIEW" and data.get("confirmed_by_user") is not True:
            raise ValueError("人工价格必须由用户明确确认")

        origin_text = {
            "AUTO_AFTER_REVIEW": "人工审核完成后自动取最低有效价",
            "MANUAL_EXCEPTION": "异常处理中人工核对价格",
            "MANUAL_ADJUSTMENT": "入库后人工调整价格",
        }[action_type]
        note_parts = [origin_text]
        if review_id:
            note_parts.append(f"审核：{review_id}")
        if queue_item_id:
            note_parts.append(f"队列：{queue_item_id}")
        if _clean(data.get("note")):
            note_parts.append(_clean(data.get("note")))

        with connect(self.database_path) as connection:
            existing = connection.execute(
                """
                SELECT a.*, p.name AS product_name
                FROM review_price_actions a JOIN products p ON p.id = a.product_id
                WHERE a.action_key = ?
                """,
                (action_key,),
            ).fetchone()
            if existing:
                return {**dict(existing), "created": False}
            if action_type == "AUTO_AFTER_REVIEW":
                existing = connection.execute(
                    """
                    SELECT a.*, p.name AS product_name
                    FROM review_price_actions a JOIN products p ON p.id = a.product_id
                    WHERE a.review_id = ? AND a.action_type = 'AUTO_AFTER_REVIEW'
                    """,
                    (review_id,),
                ).fetchone()
                if existing:
                    return {**dict(existing), "created": False}
            product = connection.execute(
                "SELECT id, name FROM products WHERE monitor_task_id = ? AND archived_at IS NULL",
                (monitor_task_id,),
            ).fetchone()
            if not product:
                raise ValueError("监控商品尚未关联商品记录，不能写入正式价格")
            record_id = self._insert_price_record(
                connection,
                int(product["id"]),
                {
                    "price_cents": price_cents,
                    "recorded_at": _clean(data.get("recorded_at")) or now_iso(),
                    "currency": "CNY",
                    "source_platform": _clean(data.get("source_platform") or "PINDUODUO"),
                    "source_url": source_url,
                    "market_status": _clean(data.get("market_status") or "人工核对在售"),
                    "note": "；".join(note_parts),
                    "record_kind": "price",
                },
            )
            created_at = now_iso()
            connection.execute(
                """
                INSERT INTO review_price_actions(
                    action_key, review_id, queue_item_id, monitor_task_id,
                    product_id, price_record_id, price_cents, action_type,
                    source_run_id, source_candidate_id, source_url, note, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    action_key, review_id, queue_item_id, monitor_task_id,
                    int(product["id"]), record_id, price_cents, action_type,
                    _clean(data.get("source_run_id")),
                    _clean(data.get("source_candidate_id")),
                    source_url, _clean(data.get("note")), created_at,
                ),
            )
        self._after_write()
        return {
            "action_key": action_key,
            "review_id": review_id,
            "queue_item_id": queue_item_id,
            "monitor_task_id": monitor_task_id,
            "product_id": int(product["id"]),
            "product_name": product["name"],
            "price_record_id": record_id,
            "price_cents": price_cents,
            "action_type": action_type,
            "source_url": source_url,
            "created_at": created_at,
            "created": True,
        }

    def list_price_records(self, product_id: int) -> list[dict[str, Any]]:
        with connect(self.database_path) as connection:
            return [
                dict(row)
                for row in connection.execute(
                    """
                    SELECT * FROM price_records WHERE product_id = ?
                    ORDER BY recorded_at ASC, id ASC
                    """,
                    (product_id,),
                )
            ]

    def list_price_ledger(self, limit: int = 1000) -> list[dict[str, Any]]:
        """按时间倒序返回全部商品的价格台账，并附带同商品上次记录价格。"""
        safe_limit = min(max(int(limit), 1), 5000)
        with connect(self.database_path) as connection:
            return [
                dict(row)
                for row in connection.execute(
                    """
                    WITH sequenced AS (
                        SELECT
                            pr.*,
                            LAG(pr.price_cents) OVER (
                                PARTITION BY pr.product_id
                                ORDER BY pr.recorded_at, pr.id
                            ) AS previous_price_cents
                        FROM price_records pr
                    )
                    SELECT
                        s.*,
                        p.name AS product_name,
                        p.watch_level,
                        p.brand,
                        p.ip_name
                    FROM sequenced s
                    JOIN products p ON p.id = s.product_id
                    WHERE p.archived_at IS NULL
                    ORDER BY s.recorded_at DESC, s.id DESC
                    LIMIT ?
                    """,
                    (safe_limit,),
                )
            ]

    def price_record_exists(
        self,
        product_id: int,
        recorded_at: str,
        price_cents: int,
        source_platform: str = "",
    ) -> bool:
        """判断同商品、时间、价格和平台的记录是否已经存在。"""
        with connect(self.database_path) as connection:
            row = connection.execute(
                """
                SELECT 1 FROM price_records
                WHERE product_id = ? AND recorded_at = ? AND price_cents = ? AND source_platform = ?
                LIMIT 1
                """,
                (product_id, recorded_at, price_cents, _clean(source_platform)),
            ).fetchone()
            return row is not None

    def list_level_changes(self, product_id: int) -> list[dict[str, Any]]:
        with connect(self.database_path) as connection:
            return [
                dict(row)
                for row in connection.execute(
                    "SELECT * FROM level_changes WHERE product_id = ? ORDER BY changed_at DESC, id DESC",
                    (product_id,),
                )
            ]

    def get_keywords(self, product_id: int) -> dict[str, Any]:
        with connect(self.database_path) as connection:
            row = connection.execute(
                "SELECT * FROM product_keywords WHERE product_id = ?", (product_id,)
            ).fetchone()
            if row:
                return dict(row)
            product = connection.execute("SELECT * FROM products WHERE id = ?", (product_id,)).fetchone()
            if not product:
                raise ValueError("商品不存在")
            generated = generate_search_keywords(dict(product))
            timestamp = now_iso()
            connection.execute(
                """
                INSERT INTO product_keywords(product_id, primary_terms, extended_terms, excluded_terms, updated_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (
                    product_id,
                    generated["primary_terms"],
                    generated["extended_terms"],
                    generated["excluded_terms"],
                    timestamp,
                ),
            )
            return {"product_id": product_id, **generated, "updated_at": timestamp}

    def update_keywords(self, product_id: int, data: dict[str, Any]) -> None:
        timestamp = now_iso()
        with connect(self.database_path) as connection:
            connection.execute(
                """
                INSERT INTO product_keywords(product_id, primary_terms, extended_terms, excluded_terms, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(product_id) DO UPDATE SET
                    primary_terms = excluded.primary_terms,
                    extended_terms = excluded.extended_terms,
                    excluded_terms = excluded.excluded_terms,
                    updated_at = excluded.updated_at
                """,
                (
                    product_id,
                    _clean(data.get("primary_terms")),
                    _clean(data.get("extended_terms")),
                    _clean(data.get("excluded_terms")),
                    timestamp,
                ),
            )
        self._after_write()

    def add_market_event(self, product_id: int, data: dict[str, Any]) -> int:
        event_type = _clean(data.get("event_type"))
        content = _clean(data.get("content"))
        if not event_type or not content:
            raise ValueError("事件类型和内容不能为空")
        timestamp = now_iso()
        with connect(self.database_path) as connection:
            cursor = connection.execute(
                """
                INSERT INTO market_events(product_id, event_at, event_type, content, source_url, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    product_id,
                    _clean(data.get("event_at")) or timestamp,
                    event_type,
                    content,
                    _clean(data.get("source_url")),
                    timestamp,
                ),
            )
            event_id = int(cursor.lastrowid)
        self._after_write()
        return event_id

    def list_market_events(self, product_id: int) -> list[dict[str, Any]]:
        with connect(self.database_path) as connection:
            return [
                dict(row)
                for row in connection.execute(
                    "SELECT * FROM market_events WHERE product_id = ? ORDER BY event_at DESC, id DESC",
                    (product_id,),
                )
            ]

    def upsert_detection_event(self, data: dict[str, Any]) -> dict[str, Any]:
        """按runId幂等保存检测状态；该路径不会写price_records。"""
        event_id = _clean(data.get("eventId"))
        run_id = _clean(data.get("runId"))
        task_id = _clean(data.get("monitorTaskId"))
        product_name = _clean(data.get("productName"))
        if not event_id or not run_id or not task_id or not product_name:
            raise ValueError("检测事件缺少事件ID、运行ID、任务ID或商品名称")
        for field in ("lowestSafePriceCents", "formalBaselinePriceCents", "priceChangeCents"):
            value = data.get(field)
            if value is not None and not isinstance(value, int):
                raise ValueError(f"检测事件字段{field}必须是整数或空值")
        percent = data.get("priceChangePercent")
        if percent is not None and not isinstance(percent, (int, float)):
            raise ValueError("检测事件价格变化比例必须是数字或空值")
        alert_status = _clean(data.get("alertStatus") or "NOT_APPLICABLE")
        if alert_status not in {"OPEN", "HANDLED", "NOT_APPLICABLE"}:
            raise ValueError("上涨提醒状态无效")
        timestamp = now_iso()
        with connect(self.database_path) as connection:
            matches = connection.execute(
                """
                SELECT id FROM products
                WHERE monitor_task_id = ? AND archived_at IS NULL
                ORDER BY id
                """,
                (task_id,),
            ).fetchall()
            if not matches:
                matches = connection.execute(
                    "SELECT id FROM products WHERE name = ? AND archived_at IS NULL ORDER BY id",
                    (product_name,),
                ).fetchall()
            product_id = int(matches[0]["id"]) if len(matches) == 1 else None
            normalized = {
                "monitor_task_id": task_id,
                "product_id": product_id,
                "product_name": product_name,
                "platform": _clean(data.get("platform") or "PINDUODUO"),
                "completed_at": _clean(data.get("completedAt")) or timestamp,
                "run_result": _clean(data.get("runResult")),
                "lowest_safe_price_cents": data.get("lowestSafePriceCents"),
                "lowest_safe_candidate_url": _clean(data.get("lowestSafeCandidateUrl")),
                "formal_baseline_price_cents": data.get("formalBaselinePriceCents"),
                "price_change_status": _clean(data.get("priceChangeStatus") or "UNCOMPARABLE"),
                "price_change_cents": data.get("priceChangeCents"),
                "price_change_percent": percent,
                "stock_status": _clean(data.get("stockStatus")),
                "pending_review": 1 if data.get("pendingReview") is True else 0,
                "exception_reason": _clean(data.get("exceptionReason")),
                "evidence_reference": _clean(data.get("evidenceReference")),
                "formal_price_write_status": _clean(data.get("formalPriceWriteStatus") or "NOT_WRITTEN_OBSERVATION_ONLY"),
                "alert_status": alert_status,
            }
            issue_kind = detection_issue_kind(
                normalized["run_result"], normalized["stock_status"], bool(normalized["pending_review"])
            )
            normalized["issue_kind"] = issue_kind
            normalized["issue_status"] = "OPEN" if issue_kind else "NOT_APPLICABLE"
            existing = connection.execute(
                """
                SELECT d.*, p.name AS matched_product_name
                FROM monitor_detection_events d
                LEFT JOIN products p ON p.id = d.product_id
                WHERE d.run_id = ?
                """,
                (run_id,),
            ).fetchone()
            if existing and existing["alert_status"] == "HANDLED" and normalized["alert_status"] == "OPEN":
                normalized["alert_status"] = "HANDLED"
            if existing and existing["issue_status"] == "HANDLED" and normalized["issue_status"] == "OPEN":
                normalized["issue_status"] = "HANDLED"
            if existing and all(existing[key] == value for key, value in normalized.items()):
                return dict(existing)
            if normalized["issue_status"] == "OPEN":
                connection.execute(
                    """
                    UPDATE monitor_detection_events
                    SET issue_status = 'SUPERSEDED', updated_at = ?
                    WHERE monitor_task_id = ? AND issue_kind = ?
                      AND issue_status = 'OPEN' AND run_id <> ?
                    """,
                    (timestamp, task_id, issue_kind, run_id),
                )
            connection.execute(
                """
                INSERT INTO monitor_detection_events(
                    event_id, run_id, monitor_task_id, product_id, product_name, platform,
                    completed_at, run_result, lowest_safe_price_cents, lowest_safe_candidate_url,
                    formal_baseline_price_cents, price_change_status, price_change_cents,
                    price_change_percent, stock_status, pending_review, exception_reason,
                    evidence_reference, formal_price_write_status, alert_status,
                    issue_status, issue_kind, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(run_id) DO UPDATE SET
                    monitor_task_id = excluded.monitor_task_id,
                    product_id = excluded.product_id,
                    product_name = excluded.product_name,
                    platform = excluded.platform,
                    completed_at = excluded.completed_at,
                    run_result = excluded.run_result,
                    lowest_safe_price_cents = excluded.lowest_safe_price_cents,
                    lowest_safe_candidate_url = excluded.lowest_safe_candidate_url,
                    formal_baseline_price_cents = excluded.formal_baseline_price_cents,
                    price_change_status = excluded.price_change_status,
                    price_change_cents = excluded.price_change_cents,
                    price_change_percent = excluded.price_change_percent,
                    stock_status = excluded.stock_status,
                    pending_review = excluded.pending_review,
                    exception_reason = excluded.exception_reason,
                    evidence_reference = excluded.evidence_reference,
                    formal_price_write_status = excluded.formal_price_write_status,
                    alert_status = CASE
                        WHEN monitor_detection_events.alert_status = 'HANDLED' AND excluded.alert_status = 'OPEN'
                        THEN 'HANDLED' ELSE excluded.alert_status END,
                    alert_handled_at = CASE
                        WHEN monitor_detection_events.alert_status = 'HANDLED' AND excluded.alert_status = 'OPEN'
                        THEN monitor_detection_events.alert_handled_at ELSE NULL END,
                    issue_status = CASE
                        WHEN monitor_detection_events.issue_status = 'HANDLED' AND excluded.issue_status = 'OPEN'
                        THEN 'HANDLED' ELSE excluded.issue_status END,
                    issue_kind = excluded.issue_kind,
                    issue_handled_at = CASE
                        WHEN monitor_detection_events.issue_status = 'HANDLED' AND excluded.issue_status = 'OPEN'
                        THEN monitor_detection_events.issue_handled_at ELSE NULL END,
                    issue_handled_note = CASE
                        WHEN monitor_detection_events.issue_status = 'HANDLED' AND excluded.issue_status = 'OPEN'
                        THEN monitor_detection_events.issue_handled_note ELSE '' END,
                    updated_at = excluded.updated_at
                """,
                (
                    event_id, run_id, task_id, product_id, product_name,
                    _clean(data.get("platform") or "PINDUODUO"),
                    _clean(data.get("completedAt")) or timestamp, _clean(data.get("runResult")),
                    data.get("lowestSafePriceCents"), _clean(data.get("lowestSafeCandidateUrl")),
                    data.get("formalBaselinePriceCents"),
                    _clean(data.get("priceChangeStatus") or "UNCOMPARABLE"),
                    data.get("priceChangeCents"), percent, _clean(data.get("stockStatus")),
                    1 if data.get("pendingReview") is True else 0,
                    _clean(data.get("exceptionReason")), _clean(data.get("evidenceReference")),
                    _clean(data.get("formalPriceWriteStatus") or "NOT_WRITTEN_OBSERVATION_ONLY"),
                    alert_status, normalized["issue_status"], issue_kind, timestamp, timestamp,
                ),
            )
        self._after_write()
        return next(row for row in self.list_detection_events(limit=1000) if row["run_id"] == run_id)

    def list_detection_events(self, product_id: int | None = None, limit: int = 1000) -> list[dict[str, Any]]:
        safe_limit = min(max(int(limit), 1), 1000)
        where = "WHERE d.product_id = ?" if product_id is not None else ""
        parameters: tuple[Any, ...] = (product_id, safe_limit) if product_id is not None else (safe_limit,)
        with connect(self.database_path) as connection:
            return [dict(row) for row in connection.execute(
                f"""
                SELECT d.*, p.name AS matched_product_name
                FROM monitor_detection_events d
                LEFT JOIN products p ON p.id = d.product_id
                {where}
                ORDER BY d.completed_at DESC, d.event_id DESC
                LIMIT ?
                """,
                parameters,
            )]

    def open_detection_alert_count(self) -> int:
        with connect(self.database_path) as connection:
            return int(connection.execute(
                """
                SELECT COUNT(*) AS count FROM monitor_detection_events AS current
                WHERE current.alert_status = 'OPEN'
                  AND NOT EXISTS (
                      SELECT 1 FROM monitor_detection_events AS newer
                      WHERE newer.alert_status = 'OPEN'
                        AND COALESCE(CAST(newer.product_id AS TEXT), 'task:' || newer.monitor_task_id)
                            = COALESCE(CAST(current.product_id AS TEXT), 'task:' || current.monitor_task_id)
                        AND (newer.completed_at > current.completed_at
                             OR (newer.completed_at = current.completed_at AND newer.event_id > current.event_id))
                  )
                """
            ).fetchone()["count"])

    def handle_detection_alert(self, run_id: str) -> None:
        with connect(self.database_path) as connection:
            current = connection.execute(
                "SELECT product_id, monitor_task_id FROM monitor_detection_events WHERE run_id = ?",
                (_clean(run_id),),
            ).fetchone()
            if not current:
                raise ValueError("上涨提醒不存在或已经处理")
            timestamp = now_iso()
            cursor = connection.execute(
                """
                UPDATE monitor_detection_events
                SET alert_status = 'HANDLED', alert_handled_at = ?, updated_at = ?
                WHERE alert_status = 'OPEN'
                  AND ((? IS NOT NULL AND product_id = ?)
                       OR (? IS NULL AND product_id IS NULL AND monitor_task_id = ?))
                """,
                (timestamp, timestamp, current["product_id"], current["product_id"],
                 current["product_id"], current["monitor_task_id"]),
            )
            if cursor.rowcount < 1:
                raise ValueError("上涨提醒不存在或已经处理")
        self._after_write()

    def list_open_detection_issues(self, kinds: set[str] | None = None) -> list[dict[str, Any]]:
        parameters: list[Any] = []
        kind_clause = ""
        if kinds:
            clean_kinds = sorted({_clean(item).upper() for item in kinds if _clean(item)})
            if clean_kinds:
                kind_clause = f" AND d.issue_kind IN ({','.join('?' for _ in clean_kinds)})"
                parameters.extend(clean_kinds)
        with connect(self.database_path) as connection:
            return [dict(row) for row in connection.execute(
                f"""
                SELECT d.*, p.name AS matched_product_name, p.watch_level
                FROM monitor_detection_events d
                LEFT JOIN products p ON p.id = d.product_id
                WHERE d.issue_status = 'OPEN'{kind_clause}
                ORDER BY d.completed_at DESC, d.event_id DESC
                """,
                tuple(parameters),
            )]

    def open_detection_issue_counts(self) -> dict[str, int]:
        counts = {
            "AUTH_REQUIRED": 0,
            "COLLECTION_FAILED": 0,
            "PARSE_ERROR": 0,
            "NO_VALID_CANDIDATE": 0,
            "OUT_OF_STOCK": 0,
        }
        for item in self.list_open_detection_issues():
            kind = str(item["issue_kind"])
            key = "AUTH_REQUIRED" if kind in {"LOGIN_REQUIRED", "CAPTCHA_REQUIRED"} else kind
            if key in counts:
                counts[key] += 1
        return counts

    def handle_detection_issue(self, run_id: str, note: str = "") -> None:
        timestamp = now_iso()
        with connect(self.database_path) as connection:
            cursor = connection.execute(
                """
                UPDATE monitor_detection_events
                SET issue_status = 'HANDLED', issue_handled_at = ?, issue_handled_note = ?, updated_at = ?
                WHERE run_id = ? AND issue_status = 'OPEN'
                """,
                (timestamp, _clean(note), timestamp, _clean(run_id)),
            )
            if cursor.rowcount != 1:
                raise ValueError("异常提醒不存在或已经处理")
        self._after_write()

    def _selection_values(self, data: dict[str, Any]) -> dict[str, Any]:
        name = _clean(data.get("name"))
        primary_category = _clean(data.get("primary_category"))
        if not name:
            raise ValueError("请填写商品名称")
        if not primary_category:
            raise ValueError("请选择一级类目")
        pdd_url = _clean(data.get("pdd_url"))
        if not _is_pinduoduo_source(pdd_url):
            raise ValueError("货源入口必须是拼多多网页链接或拼多多小程序分享内容")

        def optional_cents(key: str) -> int | None:
            value = data.get(key)
            if value in (None, ""):
                return None
            cents = int(value)
            if cents < 0:
                raise ValueError("价格和运费不能小于0")
            return cents

        def optional_bool(key: str) -> int | None:
            value = data.get(key)
            if value in (None, "", "UNKNOWN"):
                return None
            normalized = str(value).upper()
            if normalized in {"1", "TRUE", "YES"}:
                return 1
            if normalized in {"0", "FALSE", "NO"}:
                return 0
            raise ValueError("是否选项的值无效")

        niche_level = _clean(data.get("niche_level") or "待判断")
        if niche_level not in {"待判断", "低", "中", "高"}:
            raise ValueError("冷门程度无效")
        status = _clean(data.get("status") or "RESEARCH").upper()
        if status not in {"RESEARCH", "KEEP", "FOCUS", "REJECT"}:
            raise ValueError("选品状态无效")
        return {
            "name": name,
            "primary_category": primary_category,
            "secondary_category": _clean(data.get("secondary_category")),
            "pdd_url": pdd_url,
            "purchase_price_cents": optional_cents("purchase_price_cents"),
            "xianyu_price_cents": optional_cents("xianyu_price_cents"),
            "shipping_cents": optional_cents("shipping_cents"),
            "coupon_required": optional_bool("coupon_required"),
            "customized": optional_bool("customized"),
            "niche_level": niche_level,
            "niche_tags": _clean(data.get("niche_tags")),
            "note": _clean(data.get("note")),
            "status": status,
        }

    def create_selection_candidate(self, data: dict[str, Any]) -> int:
        values = self._selection_values(data)
        timestamp = now_iso()
        columns = list(values)
        with connect(self.database_path) as connection:
            cursor = connection.execute(
                f"""
                INSERT INTO selection_candidates(
                    {', '.join(columns)}, source_kind, created_at, updated_at
                ) VALUES ({', '.join('?' for _ in columns)}, 'MANUAL', ?, ?)
                """,
                (*values.values(), timestamp, timestamp),
            )
            candidate_id = int(cursor.lastrowid)
        self._after_write()
        return candidate_id

    def quick_add_selection_candidate(self, data: dict[str, Any]) -> dict[str, Any]:
        """从工作台内嵌拼多多页面快速建档；同一地址只更新状态，不重复创建。"""
        status = _clean(data.get("status") or "RESEARCH").upper()
        if status not in {"RESEARCH", "KEEP", "FOCUS"}:
            raise ValueError("快速加入只支持待研究、保留或重点")
        title = _clean(data.get("name"))
        for suffix in ("-拼多多", "_拼多多", " | 拼多多"):
            if title.endswith(suffix):
                title = title[:-len(suffix)].strip()
        values = self._selection_values({
            "name": title or "拼多多待研究商品",
            "primary_category": "待归类",
            "secondary_category": "",
            "pdd_url": data.get("pdd_url", ""),
            "status": status,
            "niche_level": "待判断",
            "note": "从工作台内嵌拼多多页面快速加入，类目、价格与规格待人工补充。",
        })
        timestamp = now_iso()
        with connect(self.database_path) as connection:
            existing = connection.execute(
                "SELECT id FROM selection_candidates WHERE pdd_url = ? ORDER BY id LIMIT 1",
                (values["pdd_url"],),
            ).fetchone()
            if existing:
                candidate_id = int(existing["id"])
                connection.execute(
                    "UPDATE selection_candidates SET status = ?, updated_at = ? WHERE id = ?",
                    (status, timestamp, candidate_id),
                )
                created = False
            else:
                columns = list(values)
                cursor = connection.execute(
                    f"""
                    INSERT INTO selection_candidates(
                        {', '.join(columns)}, source_kind, created_at, updated_at
                    ) VALUES ({', '.join('?' for _ in columns)}, 'MANUAL', ?, ?)
                    """,
                    (*values.values(), timestamp, timestamp),
                )
                candidate_id = int(cursor.lastrowid)
                created = True
        self._after_write()
        candidate = self.get_selection_candidate(candidate_id)
        return {"created": created, "candidate": candidate}

    def get_selection_candidate(self, candidate_id: int) -> dict[str, Any] | None:
        with connect(self.database_path) as connection:
            row = connection.execute(
                """
                SELECT *,
                       CASE WHEN purchase_price_cents IS NOT NULL AND xianyu_price_cents IS NOT NULL
                            THEN xianyu_price_cents - purchase_price_cents - COALESCE(shipping_cents, 0)
                            ELSE NULL END AS rough_profit_cents
                FROM selection_candidates WHERE id = ?
                """,
                (candidate_id,),
            ).fetchone()
            return dict(row) if row else None

    def list_selection_candidates(
        self,
        search: str = "",
        primary_category: str = "",
        status: str = "",
        view: str = "research",
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        clean_search = _clean(search)
        clean_category = _clean(primary_category)
        clean_status = _clean(status).upper()
        if clean_search:
            clauses.append("(name LIKE ? OR primary_category LIKE ? OR secondary_category LIKE ? OR niche_tags LIKE ? OR note LIKE ?)")
            like = f"%{clean_search}%"
            params.extend([like] * 5)
        if clean_category:
            clauses.append("primary_category = ?")
            params.append(clean_category)
        if clean_status:
            if clean_status not in {"RESEARCH", "KEEP", "FOCUS", "REJECT"}:
                raise ValueError("选品状态筛选无效")
            clauses.append("status = ?")
            params.append(clean_status)
        if view == "pool":
            clauses.append("status IN ('KEEP', 'FOCUS')")
        elif view == "keep":
            clauses.append("status = 'KEEP'")
        elif view == "focus":
            clauses.append("status = 'FOCUS'")
        elif view == "rejected":
            clauses.append("status = 'REJECT'")
        elif view == "research":
            clauses.append("status = 'RESEARCH'")
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with connect(self.database_path) as connection:
            return [dict(row) for row in connection.execute(
                f"""
                SELECT *,
                       CASE WHEN purchase_price_cents IS NOT NULL AND xianyu_price_cents IS NOT NULL
                            THEN xianyu_price_cents - purchase_price_cents - COALESCE(shipping_cents, 0)
                            ELSE NULL END AS rough_profit_cents
                FROM selection_candidates
                {where}
                ORDER BY CASE status WHEN 'FOCUS' THEN 1 WHEN 'KEEP' THEN 2 WHEN 'RESEARCH' THEN 3 ELSE 4 END,
                         primary_category, secondary_category, id
                """,
                params,
            )]

    def selection_categories(self) -> list[str]:
        with connect(self.database_path) as connection:
            return [str(row["primary_category"]) for row in connection.execute(
                "SELECT DISTINCT primary_category FROM selection_candidates ORDER BY primary_category"
            )]

    def selection_status_counts(self) -> dict[str, int]:
        counts = {"RESEARCH": 0, "KEEP": 0, "FOCUS": 0, "REJECT": 0}
        with connect(self.database_path) as connection:
            for row in connection.execute(
                "SELECT status, COUNT(*) AS count FROM selection_candidates GROUP BY status"
            ):
                counts[str(row["status"])] = int(row["count"])
        return counts

    def update_selection_candidate(self, candidate_id: int, data: dict[str, Any]) -> None:
        if not self.get_selection_candidate(candidate_id):
            raise ValueError("选品记录不存在")
        values = self._selection_values(data)
        assignments = ", ".join(f"{column} = ?" for column in values)
        with connect(self.database_path) as connection:
            connection.execute(
                f"UPDATE selection_candidates SET {assignments}, updated_at = ? WHERE id = ?",
                (*values.values(), now_iso(), candidate_id),
            )
        self._after_write()

    def set_selection_status(self, candidate_id: int, status: str) -> None:
        normalized = _clean(status).upper()
        if normalized not in {"RESEARCH", "KEEP", "FOCUS", "REJECT"}:
            raise ValueError("选品状态无效")
        with connect(self.database_path) as connection:
            cursor = connection.execute(
                "UPDATE selection_candidates SET status = ?, updated_at = ? WHERE id = ?",
                (normalized, now_iso(), candidate_id),
            )
            if cursor.rowcount != 1:
                raise ValueError("选品记录不存在")
        self._after_write()

    def delete_selection_candidate(self, candidate_id: int) -> None:
        if self.auto_backup:
            backup_database(source_path=self.database_path, label="before_selection_delete")
        with connect(self.database_path) as connection:
            row = connection.execute(
                "SELECT seed_key FROM selection_candidates WHERE id = ?", (candidate_id,)
            ).fetchone()
            if not row:
                raise ValueError("选品记录不存在")
            if row["seed_key"]:
                connection.execute(
                    """
                    INSERT OR REPLACE INTO selection_seed_deletions(seed_key, deleted_at)
                    VALUES (?, ?)
                    """,
                    (row["seed_key"], now_iso()),
                )
            cursor = connection.execute("DELETE FROM selection_candidates WHERE id = ?", (candidate_id,))
            if cursor.rowcount != 1:
                raise ValueError("选品记录不存在")
        self._after_write()

    def create_purchase_todo(self, data: dict[str, Any]) -> int:
        """新增纯人工采购记录；该模型不包含任何下单或外部写操作。"""
        product_id_text = _clean(data.get("product_id"))
        product_id = int(product_id_text) if product_id_text else None
        linked_product = self.get_product(product_id) if product_id is not None else None
        if product_id is not None and not linked_product:
            raise ValueError("关联商品不存在")
        item_name = _clean(data.get("item_name")) or _clean(linked_product["name"] if linked_product else "")
        if not item_name:
            raise ValueError("请填写商品名称或关联现有商品")
        target_price = data.get("target_price_cents")
        target_price_cents = None if target_price in (None, "") else int(target_price)
        if target_price_cents is not None and target_price_cents < 0:
            raise ValueError("目标价不能小于0")
        planned_date = _clean(data.get("planned_date")) or None
        if planned_date:
            try:
                datetime.strptime(planned_date, "%Y-%m-%d")
            except ValueError as exc:
                raise ValueError("计划日期格式无效") from exc
        timestamp = now_iso()
        with connect(self.database_path) as connection:
            cursor = connection.execute(
                """
                INSERT INTO purchase_todos(
                    product_id, item_name, note, target_price_cents, planned_date,
                    status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, 'OPEN', ?, ?)
                """,
                (
                    product_id, item_name, _clean(data.get("note")), target_price_cents,
                    planned_date, timestamp, timestamp,
                ),
            )
            todo_id = int(cursor.lastrowid)
        self._after_write()
        return todo_id

    def update_purchase_todo(self, todo_id: int, data: dict[str, Any]) -> None:
        current = self.get_purchase_todo(todo_id, include_archived=True)
        if not current or current["status"] == "ARCHIVED":
            raise ValueError("采购待办不存在或已经归档")
        product_id_text = _clean(data.get("product_id"))
        product_id = int(product_id_text) if product_id_text else None
        linked_product = self.get_product(product_id) if product_id is not None else None
        if product_id is not None and not linked_product:
            raise ValueError("关联商品不存在")
        item_name = _clean(data.get("item_name")) or _clean(linked_product["name"] if linked_product else "")
        if not item_name:
            raise ValueError("请填写商品名称或关联现有商品")
        target_price = data.get("target_price_cents")
        target_price_cents = None if target_price in (None, "") else int(target_price)
        if target_price_cents is not None and target_price_cents < 0:
            raise ValueError("目标价不能小于0")
        planned_date = _clean(data.get("planned_date")) or None
        if planned_date:
            try:
                datetime.strptime(planned_date, "%Y-%m-%d")
            except ValueError as exc:
                raise ValueError("计划日期格式无效") from exc
        with connect(self.database_path) as connection:
            connection.execute(
                """
                UPDATE purchase_todos
                SET product_id = ?, item_name = ?, note = ?, target_price_cents = ?,
                    planned_date = ?, updated_at = ?
                WHERE id = ? AND status <> 'ARCHIVED'
                """,
                (
                    product_id, item_name, _clean(data.get("note")), target_price_cents,
                    planned_date, now_iso(), todo_id,
                ),
            )
        self._after_write()

    def get_purchase_todo(self, todo_id: int, include_archived: bool = False) -> dict[str, Any] | None:
        archived_clause = "" if include_archived else "AND t.status <> 'ARCHIVED'"
        with connect(self.database_path) as connection:
            row = connection.execute(
                f"""
                SELECT t.*, p.name AS linked_product_name, p.watch_level,
                       (
                           SELECT d.lowest_safe_price_cents
                           FROM monitor_detection_events d
                           WHERE d.product_id = t.product_id
                             AND d.lowest_safe_price_cents IS NOT NULL
                             AND d.pending_review = 0
                             AND d.run_result IN ('COMPLETED', 'PRICE_UNCHANGED')
                           ORDER BY d.completed_at DESC, d.event_id DESC LIMIT 1
                       ) AS latest_safe_price_cents
                FROM purchase_todos t
                LEFT JOIN products p ON p.id = t.product_id
                WHERE t.id = ? {archived_clause}
                """,
                (todo_id,),
            ).fetchone()
            return dict(row) if row else None

    def list_purchase_todos(self, include_archived: bool = False) -> list[dict[str, Any]]:
        archived_clause = "" if include_archived else "WHERE t.status <> 'ARCHIVED'"
        with connect(self.database_path) as connection:
            return [dict(row) for row in connection.execute(
                f"""
                SELECT t.*, p.name AS linked_product_name, p.watch_level,
                       (
                           SELECT d.lowest_safe_price_cents
                           FROM monitor_detection_events d
                           WHERE d.product_id = t.product_id
                             AND d.lowest_safe_price_cents IS NOT NULL
                             AND d.pending_review = 0
                             AND d.run_result IN ('COMPLETED', 'PRICE_UNCHANGED')
                           ORDER BY d.completed_at DESC, d.event_id DESC LIMIT 1
                       ) AS latest_safe_price_cents
                FROM purchase_todos t
                LEFT JOIN products p ON p.id = t.product_id
                {archived_clause}
                ORDER BY CASE t.status WHEN 'OPEN' THEN 1 WHEN 'COMPLETED' THEN 2 ELSE 3 END,
                         CASE WHEN t.planned_date IS NULL THEN 1 ELSE 0 END,
                         t.planned_date, t.updated_at DESC, t.id DESC
                """
            )]

    def complete_purchase_todo(self, todo_id: int) -> None:
        timestamp = now_iso()
        with connect(self.database_path) as connection:
            cursor = connection.execute(
                """
                UPDATE purchase_todos
                SET status = 'COMPLETED', completed_at = ?, updated_at = ?
                WHERE id = ? AND status = 'OPEN'
                """,
                (timestamp, timestamp, todo_id),
            )
            if cursor.rowcount != 1:
                raise ValueError("采购待办不存在或已经完成")
        self._after_write()

    def archive_purchase_todo(self, todo_id: int) -> None:
        timestamp = now_iso()
        with connect(self.database_path) as connection:
            cursor = connection.execute(
                """
                UPDATE purchase_todos
                SET status = 'ARCHIVED', archived_at = ?, updated_at = ?
                WHERE id = ? AND status <> 'ARCHIVED'
                """,
                (timestamp, timestamp, todo_id),
            )
            if cursor.rowcount != 1:
                raise ValueError("采购待办不存在或已经归档")
        self._after_write()

    def list_dashboard_activity(self, day_text: str) -> list[dict[str, Any]]:
        """按日汇总已有审计时间字段；不推断缺失动作。"""
        with connect(self.database_path) as connection:
            rows = connection.execute(
                """
                SELECT 'product' AS source, '新增商品' AS action, created_at AS occurred_at,
                       'product:' || id AS source_key, name AS title,
                       '建立' || watch_level || '级商品记录' AS detail
                FROM products WHERE date(created_at, 'localtime') = ?
                UNION ALL
                SELECT 'detection', '检测终态', completed_at,
                       'run:' || run_id, product_name,
                       run_result || CASE WHEN exception_reason = '' THEN '' ELSE ' · ' || exception_reason END
                FROM monitor_detection_events WHERE date(completed_at, 'localtime') = ?
                UNION ALL
                SELECT 'level', '调整等级', changed_at,
                       'level:' || l.id, p.name,
                       COALESCE(old_level, '未分级') || ' → ' || new_level
                FROM level_changes l JOIN products p ON p.id = l.product_id
                WHERE date(changed_at, 'localtime') = ? AND old_level IS NOT NULL
                UNION ALL
                SELECT 'formal_price', '写入正式价格', pr.created_at,
                       'price:' || pr.id, p.name,
                       printf('¥%.2f', pr.price_cents / 100.0)
                FROM price_records pr JOIN products p ON p.id = pr.product_id
                WHERE date(pr.created_at, 'localtime') = ? AND pr.record_kind = 'price'
                ORDER BY occurred_at DESC, source_key DESC
                """,
                (day_text, day_text, day_text, day_text),
            ).fetchall()
            return [dict(row) for row in rows]

    def add_review(self, product_id: int, data: dict[str, Any]) -> int:
        judgment = _clean(data.get("judgment"))
        if judgment not in {"可能上涨", "可能下降", "等待观察"}:
            raise ValueError("请选择有效判断")
        timestamp = now_iso()
        with connect(self.database_path) as connection:
            cursor = connection.execute(
                """
                INSERT INTO research_reviews(
                    product_id, judgment, expected_result, actual_result, result_status, created_at
                ) VALUES (?, ?, ?, '', '待确认', ?)
                """,
                (product_id, judgment, _clean(data.get("expected_result")), timestamp),
            )
            review_id = int(cursor.lastrowid)
        self._after_write()
        return review_id

    def update_review_result(self, product_id: int, review_id: int, data: dict[str, Any]) -> None:
        result_status = _clean(data.get("result_status"))
        if result_status not in {"正确", "错误", "待确认"}:
            raise ValueError("复盘结果无效")
        reviewed_at = None if result_status == "待确认" else now_iso()
        with connect(self.database_path) as connection:
            connection.execute(
                """
                UPDATE research_reviews
                SET actual_result = ?, result_status = ?, reviewed_at = ?
                WHERE id = ? AND product_id = ?
                """,
                (_clean(data.get("actual_result")), result_status, reviewed_at, review_id, product_id),
            )
        self._after_write()

    def list_reviews(self, product_id: int) -> list[dict[str, Any]]:
        with connect(self.database_path) as connection:
            return [
                dict(row)
                for row in connection.execute(
                    "SELECT * FROM research_reviews WHERE product_id = ? ORDER BY created_at DESC, id DESC",
                    (product_id,),
                )
            ]

    def generate_due_reminders(self, reference_time: datetime | None = None) -> int:
        now = reference_time or datetime.now().astimezone()
        created = 0
        with connect(self.database_path) as connection:
            products = connection.execute(
                "SELECT * FROM products WHERE archived_at IS NULL"
            ).fetchall()
            for product in products:
                anchor_text = product["last_checked_at"] or product["created_at"]
                anchor = datetime.fromisoformat(anchor_text)
                if anchor.tzinfo is None:
                    anchor = anchor.astimezone()
                elapsed_hours = (now - anchor).total_seconds() / 3600
                threshold = int(product["reminder_hours"])
                if elapsed_hours < threshold:
                    continue
                strong = elapsed_hours >= 72
                severity = "strong" if strong else "warning"
                label = "超过72小时未更新，必须检查" if strong else f"超过{threshold}小时未更新"
                anchor_key = anchor.isoformat(timespec="seconds")
                cursor = connection.execute(
                    """
                    INSERT OR IGNORE INTO reminders(
                        product_id, reminder_type, severity, reason, created_at, dedupe_key
                    ) VALUES (?, 'stale', ?, ?, ?, ?)
                    """,
                    (
                        product["id"],
                        severity,
                        f"{label}：请人工检查并记录市场情况。",
                        now.isoformat(timespec="seconds"),
                        f"stale:{product['id']}:{severity}:{anchor_key}",
                    ),
                )
                created += max(cursor.rowcount, 0)
        return created

    def list_reminders(self, include_handled: bool = False) -> list[dict[str, Any]]:
        where = "" if include_handled else "WHERE r.handled_at IS NULL"
        with connect(self.database_path) as connection:
            return [
                dict(row)
                for row in connection.execute(
                    f"""
                    SELECT r.*, p.name AS product_name, p.watch_level
                    FROM reminders r JOIN products p ON p.id = r.product_id
                    {where}
                    ORDER BY CASE r.severity WHEN 'strong' THEN 1 WHEN 'warning' THEN 2 ELSE 3 END,
                             r.created_at DESC
                    """
                )
            ]

    def mark_reminder_handled(self, reminder_id: int) -> None:
        with connect(self.database_path) as connection:
            connection.execute(
                "UPDATE reminders SET handled_at = ? WHERE id = ? AND handled_at IS NULL",
                (now_iso(), reminder_id),
            )
        self._after_write()
