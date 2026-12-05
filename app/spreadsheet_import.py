"""CSV/XLSX价格表读取、字段识别和商品匹配。"""

from __future__ import annotations

import csv
import io
import posixpath
import re
import unicodedata
import zipfile
from datetime import datetime, timedelta
from difflib import SequenceMatcher
from pathlib import PurePosixPath
from typing import Any, Iterable
from xml.etree import ElementTree


HEADER_ALIASES = {
    "product_name": {"商品名称", "产品名称", "商品", "产品", "名称", "name", "product", "title"},
    "official_no": {"商品编号", "产品编号", "官方编号", "编号", "sku", "productid", "itemid"},
    "price": {"价格", "当前价格", "售价", "最低价", "市场价", "price", "amount"},
    "recorded_at": {"记录时间", "更新时间", "日期", "时间", "recordedat", "date", "time"},
    "source_platform": {"来源平台", "平台", "渠道", "来源", "platform", "source"},
    "source_url": {"商品链接", "来源链接", "链接", "网址", "url", "link"},
    "market_status": {"市场状态", "商品状态", "状态", "status"},
    "low_price_count": {"低价数量", "低价报价数量", "报价数量", "数量", "count"},
    "note": {"备注", "说明", "记录", "note", "memo", "comment"},
}


def normalize_text(value: Any) -> str:
    text = unicodedata.normalize("NFKC", str(value or "")).lower()
    return re.sub(r"[^0-9a-z\u4e00-\u9fff]+", "", text)


def _decode_text(data: bytes) -> str:
    for encoding in ("utf-8-sig", "gb18030", "utf-16"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    raise ValueError("无法识别表格文本编码，请另存为UTF-8 CSV或XLSX")


def _read_delimited(data: bytes, delimiter: str | None = None) -> list[list[str]]:
    text = _decode_text(data)
    sample = text[:4096]
    if delimiter is None:
        try:
            delimiter = csv.Sniffer().sniff(sample, delimiters=",\t;|").delimiter
        except csv.Error:
            delimiter = ","
    return [[str(cell).strip() for cell in row] for row in csv.reader(io.StringIO(text), delimiter=delimiter)]


def _column_index(cell_reference: str) -> int:
    letters = "".join(char for char in cell_reference if char.isalpha()).upper()
    index = 0
    for char in letters:
        index = index * 26 + ord(char) - 64
    return max(index - 1, 0)


def _read_xlsx(data: bytes) -> list[list[str]]:
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise ValueError("XLSX文件损坏或格式不正确") from exc

    with archive:
        shared_strings: list[str] = []
        if "xl/sharedStrings.xml" in archive.namelist():
            root = ElementTree.fromstring(archive.read("xl/sharedStrings.xml"))
            shared_strings = ["".join(node.itertext()) for node in root]

        workbook = ElementTree.fromstring(archive.read("xl/workbook.xml"))
        relationships = ElementTree.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
        rel_map = {
            item.attrib.get("Id", ""): item.attrib.get("Target", "")
            for item in relationships
        }
        sheet = next((node for node in workbook.iter() if node.tag.endswith("}sheet")), None)
        if sheet is None:
            return []
        relationship_id = next(
            (value for key, value in sheet.attrib.items() if key.endswith("}id")),
            "",
        )
        target = rel_map.get(relationship_id, "worksheets/sheet1.xml")
        sheet_path = posixpath.normpath(str(PurePosixPath("xl") / target))
        if sheet_path not in archive.namelist() and target.startswith("/"):
            sheet_path = target.lstrip("/")
        sheet_root = ElementTree.fromstring(archive.read(sheet_path))

        rows: list[list[str]] = []
        for row_node in (node for node in sheet_root.iter() if node.tag.endswith("}row")):
            values: dict[int, str] = {}
            for cell in (node for node in row_node if node.tag.endswith("}c")):
                index = _column_index(cell.attrib.get("r", "A1"))
                cell_type = cell.attrib.get("t", "")
                raw_node = next((node for node in cell.iter() if node.tag.endswith("}v")), None)
                if cell_type == "inlineStr":
                    value = "".join(node.text or "" for node in cell.iter() if node.tag.endswith("}t"))
                else:
                    raw = raw_node.text if raw_node is not None and raw_node.text is not None else ""
                    if cell_type == "s" and raw:
                        value = shared_strings[int(raw)] if int(raw) < len(shared_strings) else raw
                    else:
                        value = raw
                values[index] = str(value).strip()
            if values:
                width = max(values) + 1
                rows.append([values.get(index, "") for index in range(width)])
        return rows


def read_table(filename: str, data: bytes) -> list[dict[str, str]]:
    """读取CSV、TSV或XLSX的首个工作表，并映射为规范字段。"""
    suffix = PurePosixPath(filename.lower()).suffix
    if suffix == ".xlsx":
        rows = _read_xlsx(data)
    elif suffix == ".csv":
        rows = _read_delimited(data)
    elif suffix == ".tsv":
        rows = _read_delimited(data, delimiter="\t")
    else:
        raise ValueError("仅支持 .xlsx、.csv 和 .tsv；旧版 .xls 请先另存为 .xlsx")

    rows = [row for row in rows if any(str(cell).strip() for cell in row)]
    if len(rows) < 2:
        raise ValueError("表格至少需要一行表头和一行数据")
    headers = [normalize_text(cell) for cell in rows[0]]
    aliases = {
        field: {normalize_text(alias) for alias in values}
        for field, values in HEADER_ALIASES.items()
    }
    mapping: dict[str, int] = {}
    for index, header in enumerate(headers):
        for field, candidates in aliases.items():
            if header in candidates and field not in mapping:
                mapping[field] = index
                break
    if "product_name" not in mapping and "official_no" not in mapping:
        raise ValueError("未找到商品名称或商品编号列")
    if "price" not in mapping:
        raise ValueError("未找到价格列")

    result: list[dict[str, str]] = []
    for row_number, row in enumerate(rows[1:], start=2):
        item = {"row_number": str(row_number)}
        for field, index in mapping.items():
            item[field] = row[index].strip() if index < len(row) else ""
        if item.get("product_name") or item.get("official_no") or item.get("price"):
            result.append(item)
    if not result:
        raise ValueError("表格中没有可导入的数据行")
    return result


def excel_date_text(value: str) -> str:
    """把可能的Excel日期序列转换为ISO文本，其余值原样返回。"""
    text = str(value or "").strip()
    if not re.fullmatch(r"\d+(?:\.\d+)?", text):
        return text
    number = float(text)
    if not 20_000 <= number <= 80_000:
        return text
    return (datetime(1899, 12, 30) + timedelta(days=number)).isoformat(timespec="seconds")


def match_product(
    row: dict[str, str],
    products: Iterable[dict[str, Any]],
) -> tuple[dict[str, Any] | None, float, str]:
    """按编号、名称与结构化关键词匹配；歧义结果不自动写入。"""
    product_list = list(products)
    official_no = normalize_text(row.get("official_no"))
    if official_no:
        exact_ids = [item for item in product_list if normalize_text(item.get("official_no")) == official_no]
        if len(exact_ids) == 1:
            return exact_ids[0], 1.0, "商品编号完全一致"

    source_name = normalize_text(row.get("product_name"))
    if not source_name:
        return None, 0.0, "缺少可匹配的商品名称"

    scores: list[tuple[float, dict[str, Any], str]] = []
    for product in product_list:
        name = normalize_text(product.get("name"))
        if not name:
            continue
        if source_name == name:
            score, reason = 1.0, "商品名称完全一致"
        else:
            score = SequenceMatcher(None, source_name, name).ratio()
            reason = "名称相似"
            if min(len(source_name), len(name)) >= 4 and (source_name in name or name in source_name):
                score, reason = max(score, 0.93), "商品名称包含匹配"
            terms = [
                product.get("brand"), product.get("ip_name"), product.get("character_name"),
                product.get("series"), product.get("version"), product.get("scale"),
                product.get("manufacturer"), product.get("studio"),
                product.get("primary_terms"), product.get("extended_terms"),
            ]
            hits = sum(
                1 for term in terms
                if len(normalize_text(term)) >= 2 and normalize_text(term) in source_name
            )
            if hits >= 2:
                keyword_score = min(0.9, 0.66 + hits * 0.06)
                if keyword_score > score:
                    score, reason = keyword_score, f"命中{hits}个身份关键词"
        scores.append((score, product, reason))

    scores.sort(key=lambda item: item[0], reverse=True)
    if not scores or scores[0][0] < 0.78:
        return None, scores[0][0] if scores else 0.0, "没有达到自动匹配门槛"
    if len(scores) > 1 and scores[0][0] < 0.99 and scores[0][0] - scores[1][0] < 0.08:
        return None, scores[0][0], "存在多个相似商品，需要人工确认"
    return scores[0][1], scores[0][0], scores[0][2]
