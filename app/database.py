"""SQLite连接、迁移和备份。"""

from __future__ import annotations

import os
import sqlite3
from datetime import datetime
from pathlib import Path

from .selection_presets import SELECTION_PRESETS


PROJECT_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("DAOGOU_DATA_DIR", PROJECT_ROOT / "data")).resolve()
BACKUP_DIR = Path(os.environ.get("DAOGOU_BACKUP_DIR", PROJECT_ROOT / "backups")).resolve()
DATABASE_PATH = DATA_DIR / "daogou.sqlite3"


class ClosingConnection(sqlite3.Connection):
    """提交或回滚后立即关闭，避免Windows长期占用数据库文件。"""

    def __exit__(self, exc_type, exc_value, traceback):  # type: ignore[no-untyped-def]
        try:
            return super().__exit__(exc_type, exc_value, traceback)
        finally:
            self.close()


MIGRATIONS: list[tuple[int, str]] = [
    (
        1,
        """
        CREATE TABLE IF NOT EXISTS products (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            brand TEXT NOT NULL DEFAULT '',
            ip_name TEXT NOT NULL DEFAULT '',
            studio TEXT NOT NULL DEFAULT '',
            manufacturer TEXT NOT NULL DEFAULT '',
            character_name TEXT NOT NULL DEFAULT '',
            series TEXT NOT NULL DEFAULT '',
            version TEXT NOT NULL DEFAULT '',
            scale TEXT NOT NULL DEFAULT '',
            official_no TEXT NOT NULL DEFAULT '',
            image_url TEXT NOT NULL DEFAULT '',
            source_platform TEXT NOT NULL DEFAULT '',
            source_url TEXT NOT NULL DEFAULT '',
            watch_level TEXT NOT NULL DEFAULT 'C' CHECK (watch_level IN ('A', 'B', 'C')),
            reminder_hours INTEGER NOT NULL DEFAULT 72 CHECK (reminder_hours BETWEEN 1 AND 72),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_checked_at TEXT,
            archived_at TEXT
        );

        CREATE TABLE IF NOT EXISTS price_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            recorded_at TEXT NOT NULL,
            price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
            currency TEXT NOT NULL DEFAULT 'CNY',
            source_platform TEXT NOT NULL DEFAULT '',
            source_url TEXT NOT NULL DEFAULT '',
            market_status TEXT NOT NULL DEFAULT '',
            note TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS level_changes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            old_level TEXT,
            new_level TEXT NOT NULL CHECK (new_level IN ('A', 'B', 'C')),
            reason TEXT NOT NULL DEFAULT '',
            changed_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS market_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            event_at TEXT NOT NULL,
            event_type TEXT NOT NULL,
            content TEXT NOT NULL,
            source_url TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS reminders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            reminder_type TEXT NOT NULL,
            severity TEXT NOT NULL CHECK (severity IN ('normal', 'warning', 'strong')),
            reason TEXT NOT NULL,
            created_at TEXT NOT NULL,
            handled_at TEXT,
            dedupe_key TEXT NOT NULL UNIQUE
        );

        CREATE TABLE IF NOT EXISTS research_reviews (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            judgment TEXT NOT NULL,
            expected_result TEXT NOT NULL DEFAULT '',
            actual_result TEXT NOT NULL DEFAULT '',
            result_status TEXT CHECK (result_status IN ('正确', '错误', '待确认')),
            created_at TEXT NOT NULL,
            reviewed_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_products_level ON products(watch_level, archived_at);
        CREATE INDEX IF NOT EXISTS idx_prices_product_time ON price_records(product_id, recorded_at);
        CREATE INDEX IF NOT EXISTS idx_reminders_open ON reminders(handled_at, created_at);
        """,
    ),
    (
        2,
        """
        ALTER TABLE products ADD COLUMN official_url TEXT NOT NULL DEFAULT '';

        ALTER TABLE price_records ADD COLUMN low_price_count INTEGER;
        ALTER TABLE price_records ADD COLUMN record_kind TEXT NOT NULL DEFAULT 'price';

        CREATE TABLE IF NOT EXISTS product_keywords (
            product_id INTEGER PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
            primary_terms TEXT NOT NULL DEFAULT '',
            extended_terms TEXT NOT NULL DEFAULT '',
            excluded_terms TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_events_product_time ON market_events(product_id, event_at);
        CREATE INDEX IF NOT EXISTS idx_reviews_product_time ON research_reviews(product_id, created_at);
        """,
    ),
    (
        3,
        """
        CREATE TABLE IF NOT EXISTS monitor_detection_events (
            event_id TEXT PRIMARY KEY,
            run_id TEXT NOT NULL UNIQUE,
            monitor_task_id TEXT NOT NULL,
            product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
            product_name TEXT NOT NULL,
            platform TEXT NOT NULL,
            completed_at TEXT NOT NULL,
            run_result TEXT NOT NULL,
            lowest_safe_price_cents INTEGER CHECK (lowest_safe_price_cents IS NULL OR lowest_safe_price_cents >= 0),
            lowest_safe_candidate_url TEXT NOT NULL DEFAULT '',
            formal_baseline_price_cents INTEGER CHECK (formal_baseline_price_cents IS NULL OR formal_baseline_price_cents >= 0),
            price_change_status TEXT NOT NULL DEFAULT 'UNCOMPARABLE',
            price_change_cents INTEGER,
            price_change_percent REAL,
            stock_status TEXT NOT NULL DEFAULT '',
            pending_review INTEGER NOT NULL DEFAULT 0 CHECK (pending_review IN (0, 1)),
            exception_reason TEXT NOT NULL DEFAULT '',
            evidence_reference TEXT NOT NULL DEFAULT '',
            formal_price_write_status TEXT NOT NULL DEFAULT 'NOT_WRITTEN_OBSERVATION_ONLY',
            alert_status TEXT NOT NULL DEFAULT 'NOT_APPLICABLE' CHECK (alert_status IN ('OPEN', 'HANDLED', 'NOT_APPLICABLE')),
            alert_handled_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_detection_product_time
        ON monitor_detection_events(product_id, completed_at DESC);
        CREATE INDEX IF NOT EXISTS idx_detection_task_time
        ON monitor_detection_events(monitor_task_id, completed_at DESC);
        CREATE INDEX IF NOT EXISTS idx_detection_open_alerts
        ON monitor_detection_events(alert_status, completed_at DESC);
        """,
    ),
    (
        4,
        """
        ALTER TABLE products ADD COLUMN monitor_task_id TEXT;

        CREATE UNIQUE INDEX IF NOT EXISTS idx_products_monitor_task
        ON products(monitor_task_id)
        WHERE monitor_task_id IS NOT NULL;
        """,
    ),
    (
        5,
        """
        CREATE TABLE IF NOT EXISTS purchase_todos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
            item_name TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            target_price_cents INTEGER CHECK (target_price_cents IS NULL OR target_price_cents >= 0),
            planned_date TEXT,
            status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'COMPLETED', 'ARCHIVED')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            completed_at TEXT,
            archived_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_purchase_todos_status_date
        ON purchase_todos(status, planned_date, updated_at DESC);
        """,
    ),
    (
        6,
        """
        ALTER TABLE monitor_detection_events
        ADD COLUMN issue_status TEXT NOT NULL DEFAULT 'NOT_APPLICABLE'
            CHECK (issue_status IN ('OPEN', 'HANDLED', 'SUPERSEDED', 'NOT_APPLICABLE'));
        ALTER TABLE monitor_detection_events ADD COLUMN issue_kind TEXT NOT NULL DEFAULT '';
        ALTER TABLE monitor_detection_events ADD COLUMN issue_handled_at TEXT;
        ALTER TABLE monitor_detection_events ADD COLUMN issue_handled_note TEXT NOT NULL DEFAULT '';

        UPDATE monitor_detection_events
        SET issue_status = 'OPEN',
            issue_kind = CASE
                WHEN run_result IN ('LOGIN_REQUIRED', 'NEEDS_USER_AUTH') THEN 'LOGIN_REQUIRED'
                WHEN run_result = 'CAPTCHA_REQUIRED' THEN 'CAPTCHA_REQUIRED'
                WHEN run_result IN ('FAILED', 'COLLECTION_FAILED') THEN 'COLLECTION_FAILED'
                WHEN run_result = 'PARSE_ERROR' THEN 'PARSE_ERROR'
                WHEN run_result = 'NO_VALID_CANDIDATE' THEN 'NO_VALID_CANDIDATE'
                WHEN run_result = 'OUT_OF_STOCK' OR stock_status = 'OUT_OF_STOCK' THEN 'OUT_OF_STOCK'
                ELSE ''
            END
        WHERE pending_review = 0
          AND (
              run_result IN (
                  'LOGIN_REQUIRED', 'NEEDS_USER_AUTH', 'CAPTCHA_REQUIRED',
                  'FAILED', 'COLLECTION_FAILED', 'PARSE_ERROR',
                  'NO_VALID_CANDIDATE', 'OUT_OF_STOCK'
              )
              OR stock_status = 'OUT_OF_STOCK'
          );

        UPDATE monitor_detection_events AS older
        SET issue_status = 'SUPERSEDED'
        WHERE older.issue_status = 'OPEN'
          AND EXISTS (
              SELECT 1
              FROM monitor_detection_events AS newer
              WHERE newer.issue_status = 'OPEN'
                AND newer.monitor_task_id = older.monitor_task_id
                AND newer.issue_kind = older.issue_kind
                AND (
                    newer.completed_at > older.completed_at
                    OR (newer.completed_at = older.completed_at AND newer.event_id > older.event_id)
                )
          );

        CREATE INDEX IF NOT EXISTS idx_detection_open_issues
        ON monitor_detection_events(issue_status, completed_at DESC);
        """,
    ),
    (
        7,
        """
        CREATE TABLE IF NOT EXISTS selection_candidates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            seed_key TEXT UNIQUE,
            name TEXT NOT NULL,
            primary_category TEXT NOT NULL,
            secondary_category TEXT NOT NULL DEFAULT '',
            pdd_url TEXT NOT NULL DEFAULT '',
            purchase_price_cents INTEGER CHECK (purchase_price_cents IS NULL OR purchase_price_cents >= 0),
            xianyu_price_cents INTEGER CHECK (xianyu_price_cents IS NULL OR xianyu_price_cents >= 0),
            shipping_cents INTEGER CHECK (shipping_cents IS NULL OR shipping_cents >= 0),
            coupon_required INTEGER CHECK (coupon_required IS NULL OR coupon_required IN (0, 1)),
            customized INTEGER CHECK (customized IS NULL OR customized IN (0, 1)),
            niche_level TEXT NOT NULL DEFAULT '待判断'
                CHECK (niche_level IN ('待判断', '低', '中', '高')),
            niche_tags TEXT NOT NULL DEFAULT '',
            note TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'RESEARCH'
                CHECK (status IN ('RESEARCH', 'KEEP', 'FOCUS', 'REJECT')),
            source_kind TEXT NOT NULL DEFAULT 'MANUAL'
                CHECK (source_kind IN ('MANUAL', 'PRESET')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_selection_status_category
        ON selection_candidates(status, primary_category, secondary_category, updated_at DESC);
        """,
    ),
    (
        8,
        """
        CREATE TABLE IF NOT EXISTS selection_seed_deletions (
            seed_key TEXT PRIMARY KEY,
            deleted_at TEXT NOT NULL
        );
        """,
    ),
    (
        9,
        """
        CREATE TABLE IF NOT EXISTS review_price_actions (
            action_key TEXT PRIMARY KEY,
            review_id TEXT NOT NULL DEFAULT '',
            queue_item_id TEXT NOT NULL DEFAULT '',
            monitor_task_id TEXT NOT NULL,
            product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
            price_record_id INTEGER NOT NULL REFERENCES price_records(id) ON DELETE CASCADE,
            price_cents INTEGER NOT NULL CHECK (price_cents > 0),
            action_type TEXT NOT NULL CHECK (
                action_type IN ('AUTO_AFTER_REVIEW', 'MANUAL_EXCEPTION', 'MANUAL_ADJUSTMENT')
            ),
            source_run_id TEXT NOT NULL DEFAULT '',
            source_candidate_id TEXT NOT NULL DEFAULT '',
            source_url TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_review_price_auto_once
        ON review_price_actions(review_id)
        WHERE action_type = 'AUTO_AFTER_REVIEW' AND review_id <> '';

        CREATE INDEX IF NOT EXISTS idx_review_price_actions_product_time
        ON review_price_actions(product_id, created_at DESC);
        """,
    ),
]


def _seed_selection_candidates(connection: sqlite3.Connection) -> None:
    """幂等写入首批候选；所有预置项均保持“待研究”。"""
    timestamp = datetime.now().astimezone().isoformat(timespec="seconds")
    deleted_seed_keys = {
        str(row["seed_key"])
        for row in connection.execute("SELECT seed_key FROM selection_seed_deletions")
    }
    connection.executemany(
        """
        INSERT OR IGNORE INTO selection_candidates(
            seed_key, name, primary_category, secondary_category,
            coupon_required, customized, niche_level, niche_tags, note,
            status, source_kind, created_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, ?, '待判断', ?, ?, 'RESEARCH', 'PRESET', ?, ?)
        """,
        (
            (
                f"preset:{primary}:{secondary}:{name}",
                name,
                primary,
                secondary,
                1 if primary == "定制类" else 0,
                "冷门候选",
                "首批预置研究方向，尚未验证市场与利润。",
                timestamp,
                timestamp,
            )
            for primary, secondary, name in SELECTION_PRESETS
            if f"preset:{primary}:{secondary}:{name}" not in deleted_seed_keys
        ),
    )


def connect(path: Path | None = None) -> sqlite3.Connection:
    """创建启用外键和WAL的数据库连接。"""
    db_path = Path(path or DATABASE_PATH)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(db_path, factory=ClosingConnection)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    connection.execute("PRAGMA journal_mode = WAL")
    connection.execute("PRAGMA busy_timeout = 5000")
    return connection


def migrate(path: Path | None = None) -> list[int]:
    """按版本执行迁移，返回本次应用的版本号。"""
    db_path = Path(path or DATABASE_PATH).resolve()
    applied: list[int] = []
    with connect(db_path) as connection:
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                applied_at TEXT NOT NULL
            )
            """
        )
        existing = {
            row["version"]
            for row in connection.execute("SELECT version FROM schema_migrations")
        }

    from .price_pool import SCHEMA as PRICE_POOL_SCHEMA
    price_pool_link_migration = """
    DROP INDEX IF EXISTS price_pool_review_link_once;
    CREATE INDEX IF NOT EXISTS price_pool_approved_link
      ON price_pool_actions(pool_key, source_url) WHERE action = 'APPROVE';
    """
    pending = [(version, sql) for version, sql in [*MIGRATIONS, (10, PRICE_POOL_SCHEMA),
                                                   (11, price_pool_link_migration)] if version not in existing]
    if pending and existing and db_path == DATABASE_PATH.resolve():
        backup_database(source_path=db_path, label=f"pre_migrate_v{pending[0][0]}")

    with connect(db_path) as connection:
        for version, sql in pending:
            connection.executescript(sql)
            connection.execute(
                "INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)",
                (version, datetime.now().astimezone().isoformat(timespec="seconds")),
            )
            applied.append(version)
        if 7 in existing or 7 in applied:
            _seed_selection_candidates(connection)
    return applied


def backup_database(
    source_path: Path | None = None,
    backup_dir: Path | None = None,
    label: str = "manual",
) -> Path:
    """使用SQLite在线备份API生成一致性备份。"""
    source = Path(source_path or DATABASE_PATH).resolve()
    target_dir = Path(backup_dir or BACKUP_DIR).resolve()
    target_dir.mkdir(parents=True, exist_ok=True)
    if not source.exists():
        raise FileNotFoundError(f"数据库不存在：{source}")

    timestamp = datetime.now().astimezone().strftime("%Y%m%d_%H%M%S")
    safe_label = "".join(char for char in label if char.isalnum() or char in "-_") or "backup"
    target = (target_dir / f"daogou_{safe_label}_{timestamp}.sqlite3").resolve()
    if not target.is_relative_to(target_dir):
        raise ValueError("备份目标超出指定目录")

    source_connection = sqlite3.connect(source)
    target_connection = sqlite3.connect(target)
    try:
        source_connection.backup(target_connection)
    finally:
        target_connection.close()
        source_connection.close()
    return target


def ensure_daily_backup() -> Path | None:
    """当天已有自动备份时不重复创建。"""
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    today = datetime.now().astimezone().strftime("%Y%m%d")
    if any(BACKUP_DIR.glob(f"daogou_daily_{today}_*.sqlite3")):
        return None
    return backup_database(label="daily")
