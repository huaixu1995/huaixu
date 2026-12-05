"""价格、趋势和展示规则。"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import re
from typing import Iterable, Mapping


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def parse_datetime(value: str | None) -> datetime:
    if not value:
        return datetime.now().astimezone()
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        parsed = parsed.astimezone()
    return parsed


def price_to_cents(value: str) -> int:
    """将用户输入金额转换为整数分，避免浮点误差。"""
    try:
        amount = Decimal(value.strip()).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    except (InvalidOperation, AttributeError) as exc:
        raise ValueError("请输入有效价格") from exc
    if amount < 0:
        raise ValueError("价格不能小于0")
    return int(amount * 100)


def format_price(cents: int | None, currency: str = "CNY") -> str:
    if cents is None:
        return "尚未记录"
    symbol = "¥" if currency == "CNY" else f"{currency} "
    return f"{symbol}{Decimal(cents) / 100:,.2f}"


@dataclass(frozen=True)
class Trend:
    days: int
    available: bool
    amount_cents: int = 0
    percent: Decimal | None = None
    direction: str = "数据不足"
    baseline_at: str = ""
    latest_at: str = ""

    @property
    def percent_text(self) -> str:
        if self.percent is None:
            return "—"
        prefix = "+" if self.percent > 0 else ""
        return f"{prefix}{self.percent.quantize(Decimal('0.1'))}%"


def calculate_trend(
    records: Iterable[Mapping[str, object]],
    days: int,
    reference_time: datetime | None = None,
) -> Trend:
    """用截止日前最近记录作为基准；无基准时使用窗口内最早记录。"""
    items = sorted(records, key=lambda item: str(item["recorded_at"]))
    if len(items) < 2:
        return Trend(days=days, available=False)

    now = reference_time or datetime.now().astimezone()
    cutoff = now - timedelta(days=days)
    latest = items[-1]
    latest_time = parse_datetime(str(latest["recorded_at"]))
    if latest_time < cutoff:
        return Trend(days=days, available=False)

    before_cutoff = [item for item in items if parse_datetime(str(item["recorded_at"])) <= cutoff]
    baseline = before_cutoff[-1] if before_cutoff else items[0]
    if baseline is latest:
        return Trend(days=days, available=False)

    baseline_cents = int(baseline["price_cents"])
    latest_cents = int(latest["price_cents"])
    amount = latest_cents - baseline_cents
    percent = None if baseline_cents == 0 else Decimal(amount) * 100 / Decimal(baseline_cents)
    direction = "上涨" if amount > 0 else "下降" if amount < 0 else "平稳"
    return Trend(
        days=days,
        available=True,
        amount_cents=amount,
        percent=percent,
        direction=direction,
        baseline_at=str(baseline["recorded_at"]),
        latest_at=str(latest["recorded_at"]),
    )


def chart_polyline(records: Iterable[Mapping[str, object]], width: int = 760, height: int = 220) -> str:
    """生成无外部图表依赖的SVG折线坐标。"""
    items = list(records)
    if not items:
        return ""
    values = [int(item["price_cents"]) for item in items]
    minimum, maximum = min(values), max(values)
    span = maximum - minimum or 1
    padding = 18
    usable_width = width - padding * 2
    usable_height = height - padding * 2
    divisor = max(len(values) - 1, 1)
    points: list[str] = []
    for index, value in enumerate(values):
        x = padding + usable_width * index / divisor
        y = padding + usable_height * (maximum - value) / span
        points.append(f"{x:.1f},{y:.1f}")
    return " ".join(points)


CHARACTER_ALIASES = {
    "batman": "蝙蝠侠",
    "superman": "超人",
    "iron man": "钢铁侠",
    "spider-man": "蜘蛛侠",
    "spiderman": "蜘蛛侠",
    "goku": "悟空",
}


def _unique_terms(values: Iterable[str]) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for value in values:
        cleaned = str(value or "").strip()
        key = cleaned.casefold()
        if cleaned and key not in seen:
            result.append(cleaned)
            seen.add(key)
    return result


def generate_search_keywords(product: Mapping[str, object]) -> dict[str, str]:
    """根据商品结构化资料生成可编辑的搜索关键词。"""
    primary = _unique_terms(
        [
            str(product.get("brand", "")),
            str(product.get("character_name", "")),
            str(product.get("version", "")),
            str(product.get("scale", "")),
            str(product.get("series", "")),
            str(product.get("official_no", "")),
        ]
    )
    if not primary:
        # 陌生商品至少保留名称中的可搜索片段。
        primary = _unique_terms(re.split(r"[\s/|,，]+", str(product.get("name", ""))))

    character = str(product.get("character_name", "")).strip()
    alias = CHARACTER_ALIASES.get(character.casefold(), "")
    extended = _unique_terms(
        [
            str(product.get("ip_name", "")),
            alias,
            str(product.get("manufacturer", "")),
            str(product.get("studio", "")),
            "收藏模型",
        ]
    )
    excluded = ["钥匙扣", "小比例", "非正版"]
    return {
        "primary_terms": "\n".join(primary),
        "extended_terms": "\n".join(extended),
        "excluded_terms": "\n".join(excluded),
    }


def terms_to_query(primary_terms: str, extended_terms: str = "") -> str:
    """把每行关键词组合为浏览器搜索语句。"""
    values = _unique_terms(
        [*primary_terms.replace(",", "\n").splitlines(), *extended_terms.replace(",", "\n").splitlines()]
    )
    return " ".join(values)


@dataclass(frozen=True)
class MarketChange:
    available: bool
    changed: bool = False
    elapsed_days: Decimal | None = None
    price_percent: Decimal | None = None
    price_direction: str = ""
    low_count_change: int | None = None
    status_changed: bool = False

    @property
    def price_percent_text(self) -> str:
        if self.price_percent is None:
            return "—"
        prefix = "+" if self.price_percent > 0 else ""
        return f"{prefix}{self.price_percent.quantize(Decimal('0.1'))}%"


def compare_market_records(records: Iterable[Mapping[str, object]]) -> MarketChange:
    items = sorted(records, key=lambda item: str(item["recorded_at"]))
    if len(items) < 2:
        return MarketChange(available=False)
    previous, latest = items[-2], items[-1]
    previous_price = int(previous["price_cents"])
    latest_price = int(latest["price_cents"])
    difference = latest_price - previous_price
    percent = None if previous_price == 0 else Decimal(difference) * 100 / Decimal(previous_price)
    direction = "上涨" if difference > 0 else "下降" if difference < 0 else "平稳"

    previous_count = previous.get("low_price_count")
    latest_count = latest.get("low_price_count")
    count_change = None
    if previous_count is not None and latest_count is not None:
        count_change = int(latest_count) - int(previous_count)
    status_changed = str(previous.get("market_status") or "") != str(latest.get("market_status") or "")
    elapsed = Decimal(
        str((parse_datetime(str(latest["recorded_at"])) - parse_datetime(str(previous["recorded_at"]))).total_seconds() / 86400)
    ).quantize(Decimal("0.1"))
    return MarketChange(
        available=True,
        changed=difference != 0 or (count_change not in (None, 0)) or status_changed,
        elapsed_days=elapsed,
        price_percent=percent,
        price_direction=direction,
        low_count_change=count_change,
        status_changed=status_changed,
    )
