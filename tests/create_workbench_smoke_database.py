from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.database import migrate
from app.repository import Repository


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("请提供隔离SQLite文件路径")
    database_path = Path(sys.argv[1]).resolve()
    database_path.parent.mkdir(parents=True, exist_ok=True)
    migrate(database_path)
    repository = Repository(database_path, auto_backup=False)
    product_id = repository.create_product(
        {"name": "脱敏商品甲", "brand": "脱敏品牌", "version": "标准版", "watch_level": "A"}
    )
    repository.add_price_record(
        product_id,
        {"price_cents": 27000, "source_platform": "拼多多", "note": "脱敏隔离正式基线"},
    )
    repository.create_product(
        {"name": "脱敏商品乙", "brand": "脱敏品牌", "version": "豪华版", "watch_level": "B"}
    )
    repository.create_product(
        {"name": "脱敏商品丙", "brand": "另一品牌", "version": "典藏版", "watch_level": "A"}
    )
    repository.ensure_monitor_product({
        "monitorTaskId": "fixture-task-legacy-review",
        "standardProductName": "脱敏三候选旧审核",
        "brandOrStudio": "脱敏品牌",
        "watchLevel": "C",
    })
    repository.upsert_detection_event({
        "eventId": "fixture-left-parse-event",
        "runId": "fixture-left-parse-run",
        "monitorTaskId": "fixture-left-parse-task",
        "productName": "脱敏商品乙",
        "platform": "PINDUODUO",
        "completedAt": "2026-09-04T07:00:00+08:00",
        "runResult": "PARSE_ERROR",
        "lowestSafePriceCents": None,
        "lowestSafeCandidateUrl": "",
        "formalBaselinePriceCents": None,
        "priceChangeStatus": "UNCOMPARABLE",
        "priceChangeCents": None,
        "priceChangePercent": None,
        "stockStatus": "UNKNOWN",
        "pendingReview": False,
        "exceptionReason": "脱敏解析异常，仅供隔离验收",
        "evidenceReference": '{"fixture":true}',
        "formalPriceWriteStatus": "NOT_WRITTEN_OBSERVATION_ONLY",
        "alertStatus": "NOT_APPLICABLE",
    })


if __name__ == "__main__":
    main()
