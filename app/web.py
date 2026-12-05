"""“倒狗的日常”本地网页服务。"""

from __future__ import annotations

import html
import json
import re
import secrets
from datetime import datetime, timedelta
from email import policy
from email.parser import BytesParser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from string import Template
from typing import Any
from urllib.parse import parse_qs, quote, quote_plus, urlencode, urlparse

from .database import backup_database, migrate
from .repository import Repository
from .spreadsheet_import import excel_date_text, match_product, read_table
from .services import (
    calculate_trend,
    chart_polyline,
    compare_market_records,
    format_price,
    parse_datetime,
    price_to_cents,
    terms_to_query,
)


APP_DIR = Path(__file__).resolve().parent
TEMPLATE_DIR = APP_DIR / "templates"
STATIC_DIR = APP_DIR / "static"
DEFAULT_COLLECTOR_DATA_DIR = APP_DIR.parent / "data" / "collector"


def e(value: Any) -> str:
    return html.escape(str(value or ""), quote=True)


def pinduoduo_web_url(value: Any) -> str:
    """从完整分享文本中提取可由浏览器打开的拼多多地址。"""
    for candidate in re.findall(r"https?://[^\s<>\"']+", str(value or ""), flags=re.IGNORECASE):
        parsed = urlparse(candidate)
        hostname = (parsed.hostname or "").lower()
        if hostname == "pinduoduo.com" or hostname.endswith(".pinduoduo.com") \
                or hostname == "yangkeduo.com" or hostname.endswith(".yangkeduo.com"):
            return candidate.rstrip("，。；;、）)")
    return ""


def local_datetime_text(value: str | None) -> str:
    if not value:
        return "从未记录"
    try:
        return parse_datetime(value).strftime("%Y-%m-%d %H:%M")
    except ValueError:
        return e(value)


def trend_badge(trend: Any) -> str:
    if not trend.available:
        return '<span class="trend neutral">数据不足</span>'
    css = "up" if trend.amount_cents > 0 else "down" if trend.amount_cents < 0 else "neutral"
    return f'<span class="trend {css}">{e(trend.direction)} {e(trend.percent_text)}</span>'


def csrf_field(token: str) -> str:
    return f'<input type="hidden" name="csrf_token" value="{e(token)}">'


def nav_icon(name: str) -> str:
    """返回与参考图一致的轻量线性图标。"""
    paths = {
        "home": '<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v10h13V10M9.5 20v-6h5v6"/>',
        "records": '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
        "collector": '<path d="M4 5h16M6 3v4M18 3v4"/><rect x="4" y="5" width="16" height="15" rx="2"/><path d="m8 13 2.2 2.2L16 9.5"/>',
        "selection": '<circle cx="10" cy="10" r="6"/><path d="m15 15 5 5M8 10h4M10 8v4"/>',
        "alerts": '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M9.5 21h5"/>',
        "purchase": '<path d="M3 6h18l-2 12H5L3 6Z"/><path d="M8 6a4 4 0 0 1 8 0M9 11h6"/>',
        "account": '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
        "settings": '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.6v-.2h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1Z"/>',
        "platform": '<path d="M4 7h16v12H4zM8 7V4h8v3M8 11h8M8 15h5"/>',
        "planning": '<path d="M5 4h14v16H5zM8 8h8M8 12h8M8 16h5"/>',
    }
    return f'<svg class="nav-icon" viewBox="0 0 24 24" aria-hidden="true">{paths.get(name, paths["records"])}</svg>'


class AppHandler(BaseHTTPRequestHandler):
    repository: Repository
    csrf_token: str
    collector_data_dir: Path
    server_version = "DaogouDaily/0.1"

    def log_message(self, format: str, *args: Any) -> None:
        print(f"[{self.log_date_time_string()}] {format % args}")

    def _base(self, title: str, content: str) -> str:
        reminders = self.repository.list_reminders()
        template = Template((TEMPLATE_DIR / "base.html").read_text(encoding="utf-8"))
        return template.safe_substitute(
            title=e(title),
            content=content,
            reminder_count=len(reminders),
        )

    def _send_html(self, title: str, content: str, status: int = 200) -> None:
        body = self._base(title, content).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self'; img-src 'self' data: https:; form-action 'self'; frame-ancestors 'none'")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _redirect(self, location: str) -> None:
        self.send_response(HTTPStatus.SEE_OTHER)
        self.send_header("Location", location)
        self.end_headers()

    def _send_json(self, payload: dict[str, Any], status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _read_form(self) -> dict[str, str]:
        length = int(self.headers.get("Content-Length", "0"))
        if length > 1_000_000:
            raise ValueError("提交内容过大")
        raw = self.rfile.read(length).decode("utf-8")
        parsed = parse_qs(raw, keep_blank_values=True)
        form = {key: values[-1] for key, values in parsed.items()}
        if not secrets.compare_digest(form.get("csrf_token", ""), self.csrf_token):
            raise ValueError("页面令牌已失效，请刷新后重试")
        return form

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 1_000_000:
            raise ValueError("JSON内容为空或过大")
        payload = json.loads(self.rfile.read(length).decode("utf-8"))
        if not isinstance(payload, dict):
            raise ValueError("JSON请求必须是对象")
        return payload

    def _read_multipart(self) -> tuple[dict[str, str], dict[str, dict[str, Any]]]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 10_000_000:
            raise ValueError("上传文件必须小于10MB")
        content_type = self.headers.get("Content-Type", "")
        if "multipart/form-data" not in content_type:
            raise ValueError("上传格式不正确")
        raw = self.rfile.read(length)
        message = BytesParser(policy=policy.default).parsebytes(
            f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8") + raw
        )
        form: dict[str, str] = {}
        files: dict[str, dict[str, Any]] = {}
        for part in message.iter_parts():
            name = part.get_param("name", header="content-disposition") or ""
            filename = part.get_filename()
            payload = part.get_payload(decode=True) or b""
            if filename:
                files[name] = {"filename": filename, "content": payload}
            else:
                charset = part.get_content_charset() or "utf-8"
                form[name] = payload.decode(charset, errors="replace")
        if not secrets.compare_digest(form.get("csrf_token", ""), self.csrf_token):
            raise ValueError("页面令牌已失效，请刷新后重试")
        return form, files

    def do_GET(self) -> None:  # noqa: N802
        if urlparse(self.path).path.rstrip('/') == '/health':
            self._send_json({'ok': True, 'databasePath': str(self.repository.database_path.resolve()),
                             'collectorDataDir': str(self.collector_data_dir.resolve())})
            return
        self.repository.generate_due_reminders()
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = parse_qs(parsed.query)
        try:
            if path in {"/", "/home"}:
                self._home_page()
            elif path == "/selections":
                self._selections_page(query)
            elif path == "/selections/new":
                self._selection_form_page()
            elif path.startswith("/selections/") and path.endswith("/edit"):
                self._selection_form_page(int(path.split("/")[2]))
            elif path == "/api/product-history":
                self._product_history_api(query)
            elif path == "/api/price-pool":
                self._send_json(self.repository.get_price_pool(int(query.get("product_id", ["0"])[0])))
            elif path == "/api/detection-alerts/count":
                self._send_json({"count": self.repository.open_detection_alert_count()})
            elif path == "/products":
                self._products_page(query)
            elif path == "/products/new":
                self._new_product_page(query)
            elif path == "/purchases":
                self._purchases_page(query)
            elif path == "/purchases/new":
                self._purchase_form_page()
            elif path == "/alerts":
                self._alerts_page(query)
            elif path.startswith("/purchases/") and path.endswith("/edit"):
                self._purchase_form_page(int(path.split("/")[2]))
            elif path == "/account":
                self._account_page()
            elif path == "/ledger":
                self._ledger_page()
            elif path == "/imports/prices":
                self._send_html("页面不可用", '<section class="panel"><h1>该旧功能已从日常工作台移除</h1><p><a href="/products">返回商品记录</a></p></section>', 404)
            elif path.startswith("/products/") and path.endswith("/edit"):
                self._edit_product_page(int(path.split("/")[2]))
            elif path.startswith("/products/"):
                self._product_detail(int(path.split("/")[2]))
            elif path == "/reminders":
                self._reminders_page()
            elif path in {"/static/style.css", "/static/workbench-v2.css"}:
                self._send_css(path.rsplit("/", 1)[-1])
            elif path == "/static/app.js":
                self._send_js()
            else:
                self._send_html("页面不存在", '<section class="panel"><h1>页面不存在</h1></section>', 404)
        except (ValueError, KeyError) as exc:
            self._send_html("请求错误", f'<section class="panel error"><h1>无法完成</h1><p>{e(exc)}</p></section>', 400)

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/") or "/"
        try:
            if path == "/imports/prices":
                self._send_html("页面不可用", '<section class="panel"><h1>该旧功能已从日常工作台移除</h1><p><a href="/products">返回商品记录</a></p></section>', 404)
                return
            if path == "/api/detection-events":
                if not self.headers.get("Content-Type", "").startswith("application/json"):
                    raise ValueError("检测事件接口只接受JSON")
                event = self.repository.upsert_detection_event(self._read_json())
                self._send_json({"ok": True, "event": event})
                return
            if path == "/api/detection-issues/handle":
                if not self.headers.get("Content-Type", "").startswith("application/json"):
                    raise ValueError("异常处理接口只接受JSON")
                data = self._read_json()
                if data.get("confirmed_by_user") is not True or not data.get("run_id"):
                    raise ValueError("必须明确指定人工处理的运行")
                if any(item['run_id'] == data['run_id'] for item in self.repository.list_open_detection_issues()):
                    self.repository.handle_detection_issue(data['run_id'], "人工移除本次失败项；原证据保留")
                self._send_json({"ok": True})
                return
            if path == "/api/monitor-products/ensure":
                if not self.headers.get("Content-Type", "").startswith("application/json"):
                    raise ValueError("监控商品关联接口只接受JSON")
                product = self.repository.ensure_monitor_product(self._read_json())
                self._send_json({"ok": True, "product": product})
                return
            if path == "/api/review-price-actions":
                if not self.headers.get("Content-Type", "").startswith("application/json"):
                    raise ValueError("审核价格接口只接受JSON")
                action = self.repository.add_review_price_action(self._read_json())
                self._send_json({"ok": True, "action": action})
                return
            if path == "/api/price-pool":
                if not self.headers.get("Content-Type", "").startswith("application/json"):
                    raise ValueError("价格池接口只接受JSON")
                self._send_json(self.repository.price_pool_action(self._read_json()))
                return
            if path == "/api/selections/quick-add":
                if not self.headers.get("Content-Type", "").startswith("application/json"):
                    raise ValueError("快速加入选品接口只接受JSON")
                result = self.repository.quick_add_selection_candidate(self._read_json())
                self._send_json({"ok": True, **result})
                return
            form = self._read_form()
            if path.startswith('/products/') and path.endswith('/price-pool'):
                self.repository.price_pool_action({
                    'product_id': int(path.split('/')[2]), 'action': form.get('action'),
                    'action_key': form.get('action_key'), 'entry_id': form.get('entry_id'),
                    'price_cents': price_to_cents(form['price']) if form.get('action') == 'EDIT' else None,
                    'confirmed_by_user': True,
                })
                self._redirect('/products')
                return
            if path == "/selections":
                candidate_id = self.repository.create_selection_candidate(self._selection_form_data(form))
                self._redirect(f"/selections?message=created#{candidate_id}")
            elif path.startswith("/selections/") and path.endswith("/edit"):
                candidate_id = int(path.split("/")[2])
                self.repository.update_selection_candidate(candidate_id, self._selection_form_data(form))
                self._redirect(f"/selections?message=updated#{candidate_id}")
            elif path.startswith("/selections/") and path.endswith("/status"):
                candidate_id = int(path.split("/")[2])
                self.repository.set_selection_status(candidate_id, form.get("status", ""))
                return_to = form.get("return_to", "/selections")
                self._redirect(return_to if return_to.startswith("/selections") else "/selections")
            elif path.startswith("/selections/") and path.endswith("/delete"):
                candidate_id = int(path.split("/")[2])
                self.repository.delete_selection_candidate(candidate_id)
                self._redirect("/selections?message=deleted")
            elif path == "/purchases":
                todo_id = self.repository.create_purchase_todo(self._purchase_form_data(form))
                self._redirect(f"/purchases?message=created#{todo_id}")
            elif path.startswith("/purchases/") and path.endswith("/edit"):
                todo_id = int(path.split("/")[2])
                self.repository.update_purchase_todo(todo_id, self._purchase_form_data(form))
                self._redirect(f"/purchases?message=updated#{todo_id}")
            elif path.startswith("/purchases/") and path.endswith("/complete"):
                todo_id = int(path.split("/")[2])
                self.repository.complete_purchase_todo(todo_id)
                self._redirect("/purchases?message=completed")
            elif path.startswith("/purchases/") and path.endswith("/archive"):
                todo_id = int(path.split("/")[2])
                self.repository.archive_purchase_todo(todo_id)
                self._redirect("/purchases?message=archived")
            elif path == "/products":
                product_id = self.repository.create_product(form)
                self._redirect(f"/products/{product_id}")
            elif path.startswith("/products/") and path.endswith("/edit"):
                product_id = int(path.split("/")[2])
                self.repository.update_product(product_id, form)
                self._redirect(f"/products/{product_id}")
            elif path.startswith("/products/") and path.endswith("/delete"):
                product_id = int(path.split("/")[2])
                self.repository.delete_product(product_id)
                self._redirect("/products?message=deleted")
            elif path.startswith("/products/") and path.endswith("/prices"):
                product_id = int(path.split("/")[2])
                recorded = form.get("recorded_at", "").strip()
                recorded_at = parse_datetime(recorded).isoformat(timespec="seconds") if recorded else ""
                self.repository.add_price_record(
                    product_id,
                    {
                        **form,
                        "recorded_at": recorded_at,
                        "price_cents": price_to_cents(form.get("price", "")),
                    },
                )
                self._redirect(f"/products/{product_id}")
            elif path.startswith("/products/") and path.endswith("/market-records"):
                product_id = int(path.split("/")[2])
                recorded = form.get("recorded_at", "").strip()
                recorded_at = parse_datetime(recorded).isoformat(timespec="seconds") if recorded else ""
                self.repository.add_price_record(
                    product_id,
                    {
                        **form,
                        "recorded_at": recorded_at,
                        "price_cents": price_to_cents(form.get("price", "")),
                        "record_kind": "market",
                    },
                )
                self._redirect(f"/products/{product_id}#market-record")
            elif path.startswith("/products/") and path.endswith("/level"):
                product_id = int(path.split("/")[2])
                self.repository.update_level(product_id, form.get("watch_level", ""), form.get("reason", ""))
                self._redirect("/products#monitor-workbench")
            elif path.startswith("/products/") and path.endswith("/keywords"):
                product_id = int(path.split("/")[2])
                self.repository.update_keywords(product_id, form)
                self._redirect(f"/products/{product_id}#market-view")
            elif path.startswith("/products/") and path.endswith("/events"):
                product_id = int(path.split("/")[2])
                event_at = form.get("event_at", "").strip()
                if event_at:
                    form["event_at"] = parse_datetime(event_at).isoformat(timespec="seconds")
                self.repository.add_market_event(product_id, form)
                self._redirect(f"/products/{product_id}#timeline")
            elif path.startswith("/products/") and path.endswith("/reviews"):
                product_id = int(path.split("/")[2])
                self.repository.add_review(product_id, form)
                self._redirect(f"/products/{product_id}#reviews")
            elif path.startswith("/products/") and "/reviews/" in path:
                parts = path.split("/")
                product_id, review_id = int(parts[2]), int(parts[4])
                self.repository.update_review_result(product_id, review_id, form)
                self._redirect(f"/products/{product_id}#reviews")
            elif path.startswith("/reminders/") and path.endswith("/handle"):
                reminder_id = int(path.split("/")[2])
                self.repository.mark_reminder_handled(reminder_id)
                self._redirect("/reminders")
            elif path.startswith("/detections/") and path.endswith("/handle"):
                run_id = path.split("/")[2]
                self.repository.handle_detection_alert(run_id)
                self._redirect(form.get("return_to", "") or "/products#monitor-workbench")
            elif path.startswith("/issues/") and path.endswith("/handle"):
                run_id = path.split("/")[2]
                self.repository.handle_detection_issue(run_id, form.get("note", "人工标记已处理"))
                issue_kind = form.get("issue_kind", "")
                suffix = f"?kind={quote_plus(issue_kind)}&message=handled" if issue_kind else "?message=handled"
                self._redirect(f"/alerts{suffix}")
            elif path == "/backup":
                backup_database(label="manual")
                self._redirect("/products?message=backup")
            else:
                self._send_html("页面不存在", '<section class="panel"><h1>页面不存在</h1></section>', 404)
        except (ValueError, KeyError) as exc:
            self._send_html(
                "提交失败",
                f'<section class="panel error"><h1>提交失败</h1><p>{e(exc)}</p><p><a href="javascript:history.back()">返回修改</a></p></section>',
                400,
            )

    def _send_css(self, filename: str = "style.css") -> None:
        body = (STATIC_DIR / filename).read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "text/css; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_js(self) -> None:
        body = (STATIC_DIR / "app.js").read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "application/javascript; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _collector_json(self, filename: str, fallback: dict[str, Any]) -> dict[str, Any]:
        path = (self.collector_data_dir / filename).resolve()
        if not path.is_relative_to(self.collector_data_dir.resolve()):
            return fallback
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
            return payload if isinstance(payload, dict) else fallback
        except (OSError, ValueError):
            return fallback

    def _menu_totals(self) -> tuple[dict[str, int], dict[str, int]]:
        counts = {item: 0 for item in ("A", "B", "C")}
        alerts = {item: 0 for item in ("A", "B", "C")}
        products = self.repository.list_products()
        by_id = {int(item["id"]): item for item in products}
        for product in products:
            counts[product["watch_level"]] += 1
        seen_alert_products: set[int] = set()
        for event in self.repository.list_detection_events(limit=1000):
            product = by_id.get(int(event["product_id"])) if event["product_id"] is not None else None
            if product and event["alert_status"] == "OPEN" and int(product["id"]) not in seen_alert_products:
                alerts[product["watch_level"]] += 1
                seen_alert_products.add(int(product["id"]))
        return counts, alerts

    def _workbench_menu(
        self,
        workspace: str,
        level: str = "A",
        counts: dict[str, int] | None = None,
        alerts: dict[str, int] | None = None,
        product_name: str = "",
        search: str = "",
    ) -> str:
        counts, alerts = (counts, alerts) if counts is not None and alerts is not None else self._menu_totals()
        global_alerts = sum(alerts.values())
        open_purchases = sum(1 for item in self.repository.list_purchase_todos() if item["status"] == "OPEN")
        issue_counts = self.repository.open_detection_issue_counts()
        queue_state = self._collector_json("gate0-run-queue.json", {"reviews": []})
        reviews = [item for item in queue_state.get("reviews", []) if isinstance(item, dict)]
        pending_review_ids = {
            str(item.get("id")) for item in queue_state.get("reviews", [])
            if isinstance(item, dict) and item.get("status") == "PENDING_REVIEW" and item.get("id")
        }
        recovery_review_ids = {
            str(item.get("id")) for item in reviews
            if item.get("formalIngestStatus") == "BLOCKED_MISSING_VERIFIABLE_SOURCE" and item.get("id") and item.get("status") not in {"SUPERSEDED", "PENDING_REVIEW"}
        }
        linked_review_run_ids = {
            str(run_id) for item in reviews for run_id in item.get("runIds", []) if run_id
        }
        unlinked_pending_runs = {
            str(item["run_id"]) for item in self.repository.list_detection_events(limit=1000)
            if bool(item["pending_review"]) and str(item["run_id"]) not in linked_review_run_ids
        }
        pending_review_count = len(pending_review_ids) + len(unlinked_pending_runs)
        level_links: list[str] = []
        for item in ("A", "B", "C"):
            selected = workspace == "records" and item == level
            current_attr = ' aria-current="page"' if selected else ""
            search_suffix = f"&amp;search={quote_plus(search)}" if search else ""
            alert_badge = f"<b>{alerts.get(item, 0)}</b>" if alerts.get(item, 0) else ""
            level_links.append(
                f'<a class="level-menu-item {"active" if selected else ""}"{current_attr} '
                f'data-record-level="{item}" href="/products?level={item}{search_suffix}">'
                f'<span>{item}级</span><small>{counts.get(item, 0)}件</small>{alert_badge}</a>'
            )
        def current(name: str) -> str:
            return ' aria-current="page"' if workspace == name else ""

        collector_product = f"&amp;product={quote_plus(product_name)}" if product_name else ""
        selection_counts = self.repository.selection_status_counts()
        selection_pool_count = selection_counts["KEEP"] + selection_counts["FOCUS"]
        return f"""
        <aside class="workbench-side-menu" aria-label="监控工作台导航">
          <div class="workbench-brand"><span class="brand-mark">槐</span><span><strong>槐序工作台</strong><small>倒狗的日常</small></span></div>
          <div class="side-section-label">日常工作</div>
          <nav class="primary-navigation" aria-label="主要页面">
            <a class="side-menu-main {"active" if workspace == "home" else ""}" href="/home"{current("home")}>{nav_icon("home")}<span>今日工作台</span></a>
            <a class="side-menu-main {"active" if workspace == "alerts" else ""}" href="/alerts"{current("alerts")}>{nav_icon("alerts")}<span>待处理</span>{f'<b>{pending_review_count + len(recovery_review_ids) + sum(issue_counts.values())}</b>' if pending_review_count + len(recovery_review_ids) + sum(issue_counts.values()) else ''}</a>
          </nav>
          <section class="record-menu menu-group" data-menu-group="records">
            <div class="menu-parent-row">
              <a class="record-menu-parent side-menu-main {"active" if workspace == "records" else ""}" data-record-parent data-default-level="{e(level)}" href="/products?level={e(level)}"{current("records")}>{nav_icon("records")}<span>商品记录 <small data-record-current-level>{e(level)}级</small></span>{f'<b>{global_alerts}</b>' if global_alerts else ''}</a>
              <button class="menu-expand-toggle" type="button" aria-expanded="false" aria-controls="record-level-menu" aria-label="展开商品等级" title="展开商品等级"><span aria-hidden="true">⌄</span></button>
            </div>
            <nav id="record-level-menu" hidden>{"".join(level_links)}</nav>
          </section>
          <nav class="primary-navigation" aria-label="工作页面">
            <a class="side-menu-main {"active" if workspace == "collector" else ""}" href="/products?workspace=collector&amp;level={e(level)}{collector_product}"{current("collector")}>{nav_icon("collector")}<span>采集与审核</span></a>
            <a class="side-menu-main {"active" if workspace == "selection" else ""}" href="/selections"{current("selection")}>{nav_icon("selection")}<span>选品中心</span>{f'<b class="soft-badge">{selection_pool_count}</b>' if selection_pool_count else ''}</a>
            <a class="side-menu-main {"active" if workspace == "purchases" else ""}" href="/purchases"{current("purchases")}>{nav_icon("purchase")}<span>采购计划</span>{f'<b class="soft-badge">{open_purchases}</b>' if open_purchases else ''}</a>
          </nav>
          <details class="platform-menu"><summary aria-expanded="false" aria-controls="platform-menu-items">{nav_icon("platform")}<span>电商平台</span></summary><nav id="platform-menu-items">
            <a class="platform-menu-item platform-enabled" data-platform-open="pinduoduo" data-platform-label="拼多多" data-platform-active="false" aria-pressed="false" href="/desktop-action/open-platform?platform=pinduoduo"><span>拼多多</span><small data-platform-status data-platform-idle="当前可用">当前可用</small></a>
            <a class="platform-menu-item platform-enabled" data-platform-open="taobao" data-platform-label="淘宝" data-platform-active="false" aria-pressed="false" href="/desktop-action/open-platform?platform=taobao"><span>淘宝</span><small data-platform-status data-platform-idle="夹具可用·实网待验">夹具可用·实网待验</small></a>
            <a class="platform-menu-item platform-enabled" data-platform-open="douyin" data-platform-label="抖音" data-platform-active="false" aria-pressed="false" href="/desktop-action/open-platform?platform=douyin"><span>抖音</span><small data-platform-status data-platform-idle="夹具可用·实网待验">夹具可用·实网待验</small></a>
            <a class="platform-menu-item platform-enabled" data-platform-open="xiaohongshu" data-platform-label="小红书" data-platform-active="false" aria-pressed="false" href="/desktop-action/open-platform?platform=xiaohongshu"><span>小红书</span><small data-platform-status data-platform-idle="夹具可用·实网待验">夹具可用·实网待验</small></a>
          </nav></details>
          <div class="side-menu-spacer"></div>
          <details class="maintenance-menu"{' open' if workspace in {'account', 'api', 'ai', 'copy', 'image', 'video'} else ''}><summary>{nav_icon("settings")}<span>更多与设置</span></summary><nav>
            <a href="/account"{current("account")}>本机账户</a>
            <a href="/desktop-action/clear-session">浏览器登录数据</a>
            <form method="post" action="/backup">{csrf_field(self.csrf_token)}<button class="link-button" type="submit">立即备份</button></form>
            <span class="menu-subheading">规划功能</span>
            <a href="/products?workspace=api&amp;level={e(level)}"{current("api")}>API接口</a>
            <a href="/products?workspace=ai&amp;level={e(level)}"{current("ai")}>AI助手</a>
            <a href="/products?workspace=copy&amp;level={e(level)}"{current("copy")}>文案生成</a>
            <a href="/products?workspace=image&amp;level={e(level)}"{current("image")}>图片生成</a>
            <a href="/products?workspace=video&amp;level={e(level)}"{current("video")}>视频生成</a>
          </nav></details>
        </aside>
        """

    def _workbench_page(self, title: str, workspace: str, main_content: str, level: str = "A") -> None:
        content = f"""
        <section class="workbench-shell">
          {self._workbench_menu(workspace, level)}
          <div class="workbench-main">{main_content}</div>
        </section>
        """
        self._send_html(title, content)

    def _purchase_form_data(self, form: dict[str, str]) -> dict[str, Any]:
        target_price = form.get("target_price", "").strip()
        return {
            "product_id": form.get("product_id", ""),
            "item_name": form.get("item_name", ""),
            "note": form.get("note", ""),
            "target_price_cents": price_to_cents(target_price) if target_price else None,
            "planned_date": form.get("planned_date", ""),
        }

    def _selection_form_data(self, form: dict[str, str]) -> dict[str, Any]:
        def cents(field: str) -> int | None:
            value = form.get(field, "").strip()
            return price_to_cents(value) if value else None

        return {
            "name": form.get("name", ""),
            "primary_category": form.get("primary_category", ""),
            "secondary_category": form.get("secondary_category", ""),
            "pdd_url": form.get("pdd_url", ""),
            "purchase_price_cents": cents("purchase_price"),
            "xianyu_price_cents": cents("xianyu_price"),
            "shipping_cents": cents("shipping"),
            "coupon_required": form.get("coupon_required", "UNKNOWN"),
            "customized": form.get("customized", "UNKNOWN"),
            "niche_level": form.get("niche_level", "待判断"),
            "niche_tags": form.get("niche_tags", ""),
            "note": form.get("note", ""),
            "status": form.get("status", "RESEARCH"),
        }

    def _selections_page(self, query: dict[str, list[str]]) -> None:
        view = query.get("view", ["research"])[0]
        if view not in {"research", "keep", "focus", "pool", "rejected", "all"}:
            view = "research"
        search = query.get("search", [""])[0].strip()
        category = query.get("category", [""])[0].strip()
        status = query.get("status", [""])[0].strip().upper()
        candidates = self.repository.list_selection_candidates(search, category, status, view)
        categories = self.repository.selection_categories()
        counts = self.repository.selection_status_counts()
        status_labels = {"RESEARCH": "待研究", "KEEP": "保留", "FOCUS": "重点", "REJECT": "淘汰"}
        view_labels = {"research": "待研究", "keep": "保留", "focus": "重点", "rejected": "淘汰", "pool": "候选商品池", "all": "全部记录"}
        view_counts = {"research": counts["RESEARCH"], "keep": counts["KEEP"], "focus": counts["FOCUS"], "rejected": counts["REJECT"], "pool": counts["KEEP"] + counts["FOCUS"], "all": sum(counts.values())}
        query_values = {"view": view}
        if search:
            query_values["search"] = search
        if category:
            query_values["category"] = category
        if status:
            query_values["status"] = status
        return_to = f"/selections?{urlencode(query_values)}"

        def bool_text(value: Any) -> str:
            return "未判断" if value is None else "是" if bool(value) else "否"

        cards: list[str] = []
        for item in candidates:
            purchase = format_price(item["purchase_price_cents"]) if item["purchase_price_cents"] is not None else "待填写"
            xianyu = format_price(item["xianyu_price_cents"]) if item["xianyu_price_cents"] is not None else "待填写"
            shipping = format_price(item["shipping_cents"]) if item["shipping_cents"] is not None else "¥0.00（未填）"
            profit = format_price(item["rough_profit_cents"]) if item["rough_profit_cents"] is not None else "待填写"
            profit_class = "negative" if item["rough_profit_cents"] is not None and item["rough_profit_cents"] < 0 else ""
            source_entry = item["pdd_url"]
            web_url = pinduoduo_web_url(source_entry)
            if web_url:
                link = f'<a class="pdd-link" href="{e(web_url)}" target="_blank" rel="noopener">打开拼多多货源 ↗</a>'
            elif source_entry:
                link = (
                    f'<button class="pdd-link copy-source" type="button" data-copy-source="{e(source_entry)}" '
                    f'title="复制后粘贴到微信或拼多多打开">复制小程序入口</button>'
                    f'<span class="copy-source-status" aria-live="polite"></span>'
                )
            else:
                link = '<span class="pdd-link missing">待粘贴货源入口</span>'
            actions = "".join(
                f'<form method="post" action="/selections/{item["id"]}/status">{csrf_field(self.csrf_token)}'
                f'<input type="hidden" name="status" value="{value}"><input type="hidden" name="return_to" value="{e(return_to)}">'
                f'<button class="selection-action {css} {"current" if item["status"] == value else ""}" type="submit" {"disabled" if item["status"] == value else ""}>{label}</button></form>'
                for value, label, css in (
                    ("RESEARCH", "待研究", "research"), ("KEEP", "保留", "keep"),
                    ("FOCUS", "重点", "focus"), ("REJECT", "淘汰", "reject"),
                )
            )
            cards.append(f"""
            <article class="selection-card status-{e(item['status'].lower())}" data-selection-id="{item['id']}">
              <div class="selection-card-head">
                <div><span class="selection-source">{'预置候选' if item['source_kind'] == 'PRESET' else '手动添加'}</span><h2>{e(item['name'])}</h2><p>{e(item['primary_category'])} · {e(item['secondary_category'] or '未分二级类目')}</p></div>
                <span class="selection-status">{e(status_labels[item['status']])}</span>
              </div>
              <div class="selection-price-grid">
                <div><span>拼多多采购价</span><strong>{e(purchase)}</strong></div>
                <div><span>闲鱼拟售价</span><strong>{e(xianyu)}</strong></div>
                <div><span>运费</span><strong>{e(shipping)}</strong></div>
                <div class="profit {profit_class}"><span>粗略利润</span><strong>{e(profit)}</strong></div>
              </div>
              <div class="selection-meta"><span>依赖优惠券：{e(bool_text(item['coupon_required']))}</span><span>定制：{e(bool_text(item['customized']))}</span><span>冷门程度：{e(item['niche_level'])}</span><span>{e(item['niche_tags'] or '未加标签')}</span></div>
              <p class="selection-note">{e(item['note'] or '暂无备注')}</p>
              <div class="selection-card-footer"><div>{link}</div><div class="selection-actions">{actions}<a class="button secondary compact-button" href="/selections/{item['id']}/edit">编辑</a><form method="post" action="/selections/{item['id']}/delete" data-confirm="确定永久删除这条选品记录吗？淘汰仅隐藏，删除无法撤回。">{csrf_field(self.csrf_token)}<button class="danger compact-button" type="submit">删除</button></form></div></div>
            </article>
            """)

        message_labels = {"created": "选品记录已添加。", "updated": "选品记录已更新。", "deleted": "选品记录已永久删除。"}
        message = message_labels.get(query.get("message", [""])[0], "")
        category_options = ''.join(
            f'<option value="{e(item)}" {"selected" if item == category else ""}>{e(item)}</option>' for item in categories
        )
        status_options = ''.join(
            f'<option value="{value}" {"selected" if value == status else ""}>{label}</option>'
            for value, label in status_labels.items()
        )
        tabs = ''.join(
            f'<a class="selection-tab {"active" if item_view == view else ""}" href="/selections?view={item_view}">{label} · {view_counts[item_view]}</a>'
            for item_view, label in view_labels.items()
        )
        main_content = f"""
        {f'<div class="notice success">{e(message)}</div>' if message else ''}
        <header class="page-title-row selection-title"><div><p>拼多多找货 → 闲鱼卖货</p><h1>闲鱼选品工作台</h1><span>先记录，再由你亲自保留、重点或淘汰；预置候选均未验证。</span></div><a class="button" href="/selections/new">快速添加商品</a></header>
        <section class="selection-overview" aria-label="选品状态概览">
          <div><span>待研究</span><strong>{counts['RESEARCH']}</strong></div><div><span>已保留</span><strong>{counts['KEEP']}</strong></div><div><span>重点</span><strong>{counts['FOCUS']}</strong></div><div><span>已淘汰</span><strong>{counts['REJECT']}</strong></div>
        </section>
        <nav class="selection-tabs" aria-label="选品视图">{tabs}</nav>
        <form class="selection-filters" method="get" action="/selections">
          <input type="hidden" name="view" value="{e(view)}"><label><span>搜索</span><input type="search" name="search" value="{e(search)}" placeholder="商品、类目、标签或备注"></label>
          <label><span>一级类目</span><select name="category"><option value="">全部类目</option>{category_options}</select></label>
          <label><span>状态</span><select name="status"><option value="">按当前视图</option>{status_options}</select></label>
          <button type="submit">筛选</button><a class="button secondary" href="/selections?view={e(view)}">清空</a>
        </form>
        <div class="selection-result-line"><strong>{e(view_labels[view])}</strong><span>当前显示 {len(candidates)} 条</span></div>
        <section class="selection-list">{''.join(cards) if cards else '<div class="quiet-empty roomy selection-empty">当前筛选条件下没有商品。</div>'}</section>
        """
        self._workbench_page("闲鱼选品工作台", "selection", main_content)

    def _selection_form_page(self, candidate_id: int | None = None) -> None:
        candidate = self.repository.get_selection_candidate(candidate_id) if candidate_id else None
        if candidate_id and not candidate:
            raise ValueError("选品记录不存在")
        item = candidate or {
            "name": "", "primary_category": "", "secondary_category": "", "pdd_url": "",
            "purchase_price_cents": None, "xianyu_price_cents": None, "shipping_cents": None,
            "coupon_required": None, "customized": None, "niche_level": "待判断",
            "niche_tags": "", "note": "", "status": "RESEARCH",
        }
        categories = self.repository.selection_categories()
        category_options = ''.join(f'<option value="{e(value)}"></option>' for value in categories)

        def money(value: Any) -> str:
            return "" if value is None else f"{int(value) / 100:.2f}"

        def selected(value: Any, expected: Any) -> str:
            return " selected" if value == expected else ""

        action = f"/selections/{candidate_id}/edit" if candidate_id else "/selections"
        heading = "编辑选品记录" if candidate_id else "快速添加商品"
        main_content = f"""
        <header class="page-title-row"><div><p>闲鱼选品</p><h1>{heading}</h1><span>商品链接由你手动粘贴；系统不登录、不抓价、不自动发布。</span></div><a class="button secondary" href="/selections">返回选品工作台</a></header>
        <form class="selection-form" method="post" action="{action}" data-profit-form>
          {csrf_field(self.csrf_token)}
          <label><span>商品名称 *</span><input name="name" required value="{e(item['name'])}" placeholder="例如：3D打印机喷嘴"></label>
          <label><span>一级类目 *</span><input name="primary_category" list="selection-categories" required value="{e(item['primary_category'])}" placeholder="选择或输入一级类目"><datalist id="selection-categories">{category_options}</datalist></label>
          <label><span>二级类目</span><input name="secondary_category" value="{e(item['secondary_category'])}" placeholder="例如：喷嘴"></label>
          <label><span>状态</span><select name="status"><option value="RESEARCH"{selected(item['status'], 'RESEARCH')}>待研究</option><option value="KEEP"{selected(item['status'], 'KEEP')}>保留</option><option value="FOCUS"{selected(item['status'], 'FOCUS')}>重点</option><option value="REJECT"{selected(item['status'], 'REJECT')}>淘汰</option></select></label>
          <label class="wide"><span>拼多多货源入口</span><textarea name="pdd_url" rows="3" placeholder="可粘贴网页链接、完整分享文本或 #小程序://拼多多/…">{e(item['pdd_url'])}</textarea><small>网页链接可直接打开；小程序分享内容保存后可一键复制到微信或拼多多。</small></label>
          <label><span>拼多多采购价</span><input type="number" min="0" step="0.01" name="purchase_price" value="{money(item['purchase_price_cents'])}" placeholder="0.00" data-profit-purchase></label>
          <label><span>闲鱼拟售价</span><input type="number" min="0" step="0.01" name="xianyu_price" value="{money(item['xianyu_price_cents'])}" placeholder="0.00" data-profit-sale></label>
          <label><span>运费</span><input type="number" min="0" step="0.01" name="shipping" value="{money(item['shipping_cents'])}" placeholder="未填按 0 试算" data-profit-shipping></label>
          <div class="profit-preview"><span>粗略利润</span><strong data-profit-output>待填写采购价与拟售价</strong><small>拟售价 − 采购价 − 运费</small></div>
          <label><span>是否依赖优惠券</span><select name="coupon_required"><option value="UNKNOWN"{selected(item['coupon_required'], None)}>未判断</option><option value="YES"{selected(item['coupon_required'], 1)}>是</option><option value="NO"{selected(item['coupon_required'], 0)}>否</option></select></label>
          <label><span>是否定制</span><select name="customized"><option value="UNKNOWN"{selected(item['customized'], None)}>未判断</option><option value="YES"{selected(item['customized'], 1)}>是</option><option value="NO"{selected(item['customized'], 0)}>否</option></select></label>
          <label><span>冷门程度</span><select name="niche_level">{''.join(f'<option{selected(item["niche_level"], value)}>{value}</option>' for value in ('待判断', '低', '中', '高'))}</select></label>
          <label><span>冷门标签</span><input name="niche_tags" value="{e(item['niche_tags'])}" placeholder="例如：型号明确、小件、维修刚需"></label>
          <label class="wide"><span>备注</span><textarea name="note" rows="4" placeholder="记录为什么要研究、需要核对什么">{e(item['note'])}</textarea></label>
          <div class="wide selection-form-footer"><span>保存只写入本机选品库，不触发外部平台操作。</span><button type="submit">{'保存修改' if candidate_id else '加入待研究'}</button></div>
        </form>
        """
        self._workbench_page(heading, "selection", main_content)

    def _home_page(self) -> None:
        now = datetime.now().astimezone()
        day_text = now.date().isoformat()
        def is_today(value: Any) -> bool:
            try:
                return parse_datetime(str(value)).astimezone().date() == now.date()
            except (TypeError, ValueError):
                return False

        products = self.repository.list_products()
        events = self.repository.list_detection_events(limit=1000)
        queue_state = self._collector_json("gate0-run-queue.json", {"items": [], "reviews": []})
        task_state = self._collector_json("gate0-monitor-tasks.json", {"tasks": []})
        reviews = [item for item in queue_state.get("reviews", []) if isinstance(item, dict)]
        queue_items = [item for item in queue_state.get("items", []) if isinstance(item, dict)]
        tasks = [item for item in task_state.get("tasks", []) if isinstance(item, dict)]
        overdue_task_ids = {
            str(item.get("id")) for item in tasks
            if item.get("id") and item.get("intervalSchedule", {}).get("overdue") is True
        }

        pending_reviews = {
            str(item.get("id")) for item in reviews
            if item.get("status") == "PENDING_REVIEW" and item.get("id")
        }
        recovery_reviews = {
            str(item.get("id")) for item in reviews
            if item.get("formalIngestStatus") == "BLOCKED_MISSING_VERIFIABLE_SOURCE" and item.get("id") and item.get("status") not in {"SUPERSEDED", "PENDING_REVIEW"}
        }
        linked_review_run_ids = {
            str(run_id)
            for item in reviews
            for run_id in item.get("runIds", []) if run_id
        }
        unlinked_pending_runs = {
            str(item["run_id"]) for item in events
            if bool(item["pending_review"]) and str(item["run_id"]) not in linked_review_run_ids
        }
        pending_review_count = len(pending_reviews) + len(unlinked_pending_runs)
        open_alert_count = self.repository.open_detection_alert_count()
        queued_task_ids = {
            str(item.get("id")) for item in tasks
            if item.get("status") == "NOT_RUN" and item.get("enabled") is not False and item.get("id")
            and str(item.get("id")) not in overdue_task_ids
        }
        queued_task_ids.update(
            str(item.get("taskId")) for item in queue_items if item.get("status") == "QUEUED" and item.get("taskId")
        )
        anomaly_statuses = {"FAILED", "NO_VALID_CANDIDATE", "NEEDS_USER_AUTH", "LOGIN_REQUIRED", "CAPTCHA_REQUIRED", "COLLECTION_FAILED", "PARSE_ERROR", "OUT_OF_STOCK"}
        open_issues = self.repository.list_open_detection_issues()
        anomaly_keys = {f'run:{item["run_id"]}' for item in open_issues}

        today_products = [item for item in products if is_today(item["created_at"])]
        today_events = [item for item in events if is_today(item["completed_at"])]
        dynamics = {
            "new": len(today_products),
            "completed": len({str(item["run_id"]) for item in today_events}),
            "up": len({str(item["run_id"]) for item in today_events if item["price_change_status"] == "UP"}),
            "down": len({str(item["run_id"]) for item in today_events if item["price_change_status"] == "DOWN"}),
            "same": len({str(item["run_id"]) for item in today_events if item["price_change_status"] == "SAME"}),
            "exception": len({str(item["run_id"]) for item in open_issues if is_today(item["completed_at"])}),
        }

        activities = self.repository.list_dashboard_activity(day_text)
        review_status_labels = {
            "PENDING_REVIEW": "待人工审核",
            "REVIEW_CONFIRMED_PENDING_AUTHORIZATION": "审核已完成，等待自动入库或异常恢复",
            "REJECTED": "审核已拒绝",
            "CLOSED_PRICE_UNCHANGED": "审核已按价格持平关闭",
        }
        for item in reviews:
            updated_at = str(item.get("updatedAt") or "")
            if not is_today(updated_at):
                continue
            activities.append({
                "source": "review", "action": "审核更新", "occurred_at": updated_at,
                "source_key": f'review:{item.get("id")}',
                "title": str(item.get("standardProductName") or "未命名商品"),
                "detail": review_status_labels.get(str(item.get("status")), "审核状态已更新"),
            })
        deduped_activity: dict[str, dict[str, Any]] = {}
        for item in activities:
            deduped_activity[str(item["source_key"])] = item
        valid_activity: list[tuple[float, dict[str, Any]]] = []
        for item in deduped_activity.values():
            try:
                valid_activity.append((parse_datetime(str(item["occurred_at"])).timestamp(), item))
            except (TypeError, ValueError):
                continue
        activity_items = [item for _, item in sorted(valid_activity, key=lambda pair: pair[0], reverse=True)]
        activity_html = "".join(
            f'<li><time>{e(local_datetime_text(item["occurred_at"]).split(" ")[-1])}</time>'
            f'<span><strong>{e(item["action"])} · {e(item["title"])}</strong><small>{e(item["detail"])}</small></span></li>'
            for item in activity_items[:12]
        ) or '<li class="quiet-empty">今天还没有已记录的操作。</li>'

        purchases = [item for item in self.repository.list_purchase_todos() if item["status"] == "OPEN"]
        purchase_preview = "".join(
            f'<li><span><strong>{e(item["item_name"])}</strong><small>{e(item["planned_date"] or "未设计划日期")}</small></span>'
            f'<a href="/purchases/{item["id"]}/edit">查看</a></li>' for item in purchases[:5]
        ) or '<li class="quiet-empty">暂无开放采购待办。</li>'
        selection_counts = self.repository.selection_status_counts()
        selection_pool_count = selection_counts["KEEP"] + selection_counts["FOCUS"]
        selection_preview = "".join(
            f'<li><span><strong>{e(item["name"])}</strong><small>{e(item["primary_category"])} · {"重点" if item["status"] == "FOCUS" else "保留"}</small></span>'
            f'<a href="/selections/{item["id"]}/edit">查看</a></li>'
            for item in self.repository.list_selection_candidates(view="pool")[:4]
        ) or '<li class="quiet-empty">候选商品池还没有已保留商品。</li>'
        urgent_total = pending_review_count + len(recovery_reviews) + open_alert_count + len(queued_task_ids) + len(anomaly_keys) + len(overdue_task_ids)
        summary = "今天没有紧急事项，可以从商品记录继续查看。" if urgent_total == 0 else f"今天有 {urgent_total} 项需要你亲自处理。"
        main_content = f"""
        <header class="dashboard-heading"><div><p>{e(now.strftime('%Y年%m月%d日 · %A').replace('Monday','星期一').replace('Tuesday','星期二').replace('Wednesday','星期三').replace('Thursday','星期四').replace('Friday','星期五').replace('Saturday','星期六').replace('Sunday','星期日'))}</p><h1>今日工作台</h1><span>{e(summary)}</span></div><a class="button secondary" href="/products">查看商品记录</a></header>
        <section class="dashboard-section"><div class="section-heading compact"><div><h2>今日待办</h2><p>只统计已有明确状态的人工事项，不显示虚假到期倒计时。</p></div></div>
          <div class="dashboard-metrics">
            <a href="/products?workspace=collector&amp;tab=review"><span>待审核</span><strong>{pending_review_count}</strong><small>统一审核记录去重</small></a>
            <a href="/products?workspace=collector&amp;tab=review"><span>审核后待补价格</span><strong>{len(recovery_reviews)}</strong><small>不重复审核，可重采或人工核价</small></a>
            <a href="/products?focus=alerts"><span>上涨提醒</span><strong>{open_alert_count}</strong><small>尚未处理</small></a>
            <a href="/products?workspace=collector&amp;filter=queued"><span>待运行／排队</span><strong>{len(queued_task_ids)}</strong><small>不含定时到期</small></a>
            <a href="/products?workspace=collector&amp;filter=overdue"><span>定时到期</span><strong>{len(overdue_task_ids)}</strong><small>需人工点击补采</small></a>
            <a href="/alerts"><span>需处理异常</span><strong>{len(anomaly_keys)}</strong><small>同商品同类型只保留最新</small></a>
          </div>
        </section>
        <div class="dashboard-columns">
          <section class="dashboard-section"><div class="section-heading compact"><div><h2>商品动态</h2><p>候选没有可靠未读口径，因此不显示“新增候选”数字。</p></div></div>
            <div class="dynamic-summary"><a href="/products"><span>今日新增商品</span><strong>{dynamics['new']}</strong></a><a href="/products"><span>完成检测</span><strong>{dynamics['completed']}</strong></a><a class="up" href="/products?focus=alerts"><span>上涨</span><strong>{dynamics['up']}</strong></a><a class="down" href="/products"><span>下降</span><strong>{dynamics['down']}</strong></a><a href="/products"><span>持平</span><strong>{dynamics['same']}</strong></a><a class="warn" href="/alerts"><span>异常</span><strong>{dynamics['exception']}</strong></a></div>
          </section>
          <section class="dashboard-section"><div class="section-heading compact"><div><h2>采购待办</h2><p>仅作人工采购记录，不会自动下单。</p></div><a href="/purchases/new">新增</a></div><ul class="dashboard-list">{purchase_preview}</ul><a class="text-link" href="/purchases">查看全部 {len(purchases)} 项</a></section>
          <section class="dashboard-section"><div class="section-heading compact"><div><h2>闲鱼选品</h2><p>拼多多找货，手动筛选后再进入候选池。</p></div><a href="/selections">筛选</a></div><ul class="dashboard-list">{selection_preview}</ul><a class="text-link" href="/selections?view=pool">候选商品池 {selection_pool_count} 项</a></section>
          <section class="dashboard-section activity-section"><div class="section-heading compact"><div><h2>今天做了什么</h2><p>按已有时间字段聚合，缺失数据不猜。</p></div></div><ol class="activity-list">{activity_html}</ol></section>
          <section class="dashboard-section account-summary"><div class="section-heading compact"><div><h2>账号信息</h2><p>本机模式</p></div><span class="status-dot">仅本机</span></div><p>数据只保存在当前电脑，云端同步尚未启用。</p><button type="button" disabled>云端登录（规划中）</button><a class="text-link" href="/account">了解账号与团队规划</a></section>
        </div>
        """
        self._workbench_page("今日工作台", "home", main_content)

    def _purchases_page(self, query: dict[str, list[str]]) -> None:
        message_labels = {
            "created": "采购待办已新增。", "updated": "采购待办已更新。",
            "completed": "采购待办已标记完成。", "archived": "采购待办已归档。",
        }
        message = message_labels.get(query.get("message", [""])[0], "")
        todos = self.repository.list_purchase_todos()
        cards = []
        for item in todos:
            status_label = "待处理" if item["status"] == "OPEN" else "已完成"
            reference = format_price(item["latest_safe_price_cents"]) if item["latest_safe_price_cents"] is not None else "暂无安全有效价"
            target = format_price(item["target_price_cents"]) if item["target_price_cents"] is not None else "未设置"
            actions = f'<a class="button secondary compact-button" href="/purchases/{item["id"]}/edit">编辑</a>'
            if item["status"] == "OPEN":
                actions += f'<form method="post" action="/purchases/{item["id"]}/complete">{csrf_field(self.csrf_token)}<button class="compact-button" type="submit">标记完成</button></form>'
            actions += f'<form method="post" action="/purchases/{item["id"]}/archive">{csrf_field(self.csrf_token)}<button class="secondary compact-button" type="submit">归档</button></form>'
            cards.append(f"""
            <article class="purchase-row" id="{item['id']}"><div class="purchase-title"><span class="purchase-status {e(item['status'].lower())}">{status_label}</span><h2>{e(item['item_name'])}</h2><small>{e(item['linked_product_name'] or '未关联商品档案')}</small></div>
              <dl><div><dt>目标价</dt><dd>{e(target)}</dd></div><div><dt>当前安全参考价</dt><dd>{e(reference)}</dd></div><div><dt>计划日期</dt><dd>{e(item['planned_date'] or '未设置')}</dd></div></dl>
              <p>{e(item['note']) or '无备注'}</p><div class="purchase-actions">{actions}</div></article>
            """)
        main_content = f"""
        {f'<div class="notice success">{e(message)}</div>' if message else ''}
        <header class="page-title-row"><div><p>人工记录</p><h1>采购待办</h1><span>只记录你的采购计划，所有动作均需亲自点击。</span></div><a class="button" href="/purchases/new">新增采购待办</a></header>
        <div class="manual-only-notice"><strong>不会自动下单</strong><span>本页不连接购物车、支付、定时购买或任何外部平台写操作。</span></div>
        <section class="purchase-list">{''.join(cards) if cards else '<div class="quiet-empty roomy">暂无采购待办。需要时再人工新增即可。</div>'}</section>
        """
        self._workbench_page("采购待办", "purchases", main_content)

    def _purchase_form_page(self, todo_id: int | None = None) -> None:
        todo = self.repository.get_purchase_todo(todo_id) if todo_id is not None else None
        if todo_id is not None and not todo:
            raise ValueError("采购待办不存在或已经归档")
        products = self.repository.list_products()
        latest_prices: dict[int, int] = {}
        for event in self.repository.list_detection_events(limit=1000):
            if event["product_id"] is None or event["lowest_safe_price_cents"] is None or bool(event["pending_review"]):
                continue
            if event["run_result"] not in {"COMPLETED", "PRICE_UNCHANGED"}:
                continue
            latest_prices.setdefault(int(event["product_id"]), int(event["lowest_safe_price_cents"]))
        selected_product = int(todo["product_id"]) if todo and todo["product_id"] is not None else None
        product_options = ['<option value="">不关联，手工填写名称</option>']
        for product in products:
            product_id = int(product["id"])
            reference = format_price(latest_prices[product_id]) if product_id in latest_prices else "暂无安全价"
            selected = " selected" if selected_product == product_id else ""
            product_options.append(f'<option value="{product_id}"{selected}>{e(product["watch_level"])}级 · {e(product["name"])} · 参考 {e(reference)}</option>')
        target_price = "" if not todo or todo["target_price_cents"] is None else f'{int(todo["target_price_cents"]) / 100:.2f}'
        action = f'/purchases/{todo_id}/edit' if todo_id is not None else "/purchases"
        main_content = f"""
        <header class="page-title-row"><div><p>纯人工待办</p><h1>{'编辑采购待办' if todo else '新增采购待办'}</h1><span>关联商品只用于显示安全参考价，不会自动填目标价或触发采购。</span></div><a class="button secondary" href="/purchases">返回列表</a></header>
        <form class="purchase-form" method="post" action="{action}">{csrf_field(self.csrf_token)}
          <label>关联现有商品（可选）<select name="product_id">{''.join(product_options)}</select><small>选项中的价格仅供参考。</small></label>
          <label>商品名称<input name="item_name" value="{e(todo['item_name'] if todo else '')}" placeholder="未关联商品时必填"></label>
          <label>目标价（可选）<input name="target_price" inputmode="decimal" value="{e(target_price)}" placeholder="例如 299.00"></label>
          <label>计划日期（可选）<input name="planned_date" type="date" value="{e(todo['planned_date'] if todo else '')}"></label>
          <label class="wide">备注<textarea name="note" rows="5" placeholder="记录购买条件、渠道或需要确认的事项">{e(todo['note'] if todo else '')}</textarea></label>
          <div class="wide manual-form-footer"><span>保存只会写入本机采购待办。</span><button type="submit">{'保存修改' if todo else '新增待办'}</button></div>
        </form>
        """
        self._workbench_page("采购待办", "purchases", main_content)

    def _account_page(self) -> None:
        main_content = """
        <header class="page-title-row"><div><p>账号中心</p><h1>本机模式</h1><span>当前没有云端账号，所有业务数据只保存在这台电脑。</span></div><span class="status-dot">本机运行</span></header>
        <section class="account-planning"><div><span class="planning-kicker">云端能力预留</span><h2>跨设备同步与团队权限</h2><p>未来可以扩展云端同步、成员角色与权限管理；当前没有账号数据库、团队邀请、网络同步或外部云服务。</p><button type="button" disabled>云端登录（规划中）</button></div><ul><li>不提供密码输入或真实登录表单</li><li>不上传本机商品、价格、采购或审核数据</li><li>平台浏览器登录数据与未来云端账号严格分离</li></ul></section>
        """
        self._workbench_page("账号中心", "account", main_content)

    def _alerts_page(self, query: dict[str, list[str]]) -> None:
        requested = query.get("kind", [""])[0].upper()
        groups = {
            "AUTH_REQUIRED": ({"LOGIN_REQUIRED", "CAPTCHA_REQUIRED"}, "登录／验证码"),
            "COLLECTION_FAILED": ({"COLLECTION_FAILED"}, "采集失败"),
            "PARSE_ERROR": ({"PARSE_ERROR"}, "解析异常"),
            "NO_VALID_CANDIDATE": ({"NO_VALID_CANDIDATE"}, "无候选"),
            "OUT_OF_STOCK": ({"OUT_OF_STOCK"}, "缺货"),
        }
        selected_kinds, title = groups.get(requested, (None, "全部异常"))
        issues = self.repository.list_open_detection_issues(selected_kinds)
        labels = {
            "LOGIN_REQUIRED": "需要登录", "CAPTCHA_REQUIRED": "需要验证码",
            "COLLECTION_FAILED": "采集失败", "PARSE_ERROR": "解析异常",
            "NO_VALID_CANDIDATE": "没有有效候选", "OUT_OF_STOCK": "商品缺货",
        }
        rows = []
        if not requested:
            queue = self._collector_json("gate0-run-queue.json", {"reviews": []})
            reviews = [item for item in queue.get("reviews", []) if isinstance(item, dict)]
            for review in reviews:
                pending = review.get("status") == "PENDING_REVIEW"
                recovery = review.get("formalIngestStatus") == "BLOCKED_MISSING_VERIFIABLE_SOURCE" and review.get("status") not in {"SUPERSEDED", "PENDING_REVIEW"}
                if not pending and not recovery:
                    continue
                target = f'/products?workspace=collector&tab=review&taskId={quote_plus(str(review.get("taskId", "")))}&reviewId={quote_plus(str(review.get("id", "")))}'
                if recovery:
                    run_ids = review.get("runIds", [])
                    target = f'/products?workspace=collector&filter=exception&taskId={quote_plus(str(review.get("taskId", "")))}&runId={quote_plus(str(run_ids[-1] if run_ids else ""))}'
                label = "进入审核" if pending else "查看商品处理入口"
                guide = "系统已留下候选，请打开商品核对价格，再选择通过、不通过或人工删除。" if pending else "旧轮已审核，但缺少可核实的链接或价格。可从运行队列重采或自愿手工补录。"
                rows.append(f'<article class="issue-row"><div><span class="issue-kind">{"待人工审核" if pending else "待补采集结果"}</span><h2>{e(review.get("standardProductName", "未命名商品"))}</h2></div><p>{guide}</p><div class="issue-actions"><a class="button primary" href="{e(target)}">{label}</a></div></article>')
            linked = {str(run_id) for review in reviews for run_id in review.get("runIds", [])}
            for event in self.repository.list_detection_events(limit=1000):
                if bool(event["pending_review"]) and str(event["run_id"]) not in linked:
                    target = f'/products?workspace=collector&filter=exception&runId={quote_plus(str(event["run_id"]))}&product={quote_plus(str(event["product_name"]))}'
                    rows.append(f'<article class="issue-row warning"><h2>{e(event["product_name"])}</h2><p>旧检测标记为待审核，但没有关联审核记录；请进入运行队列检查或重新采集，不必重复填价。</p><a href="{e(target)}">查看运行与原因</a></article>')
        for item in issues:
            level = str(item.get("watch_level") or "A")
            product_link = (
                f'<a href="/products?level={e(level)}&amp;search={quote_plus(str(item.get("matched_product_name") or item["product_name"]))}">查看商品记录</a>'
                if item.get("product_id") is not None else '<span class="muted">尚未关联商品档案</span>'
            )
            guide = {
                "LOGIN_REQUIRED": "先进入平台完成登录，再重采这件商品；无需自行填价。",
                "CAPTCHA_REQUIRED": "先在平台完成验证码，再重采这件商品；无需自行填价。",
                "COLLECTION_FAILED": "本轮采集未完成，下面是记录到的失败原因。可进入对应运行重采；手工补录是可选方式。",
                "PARSE_ERROR": "页面信息未能被可靠识别；已有链接时打开核对，没有链接时先重采。",
                "NO_VALID_CANDIDATE": "未找到符合条件的有效候选；可检查商品条件后重采，不需要为了完成提醒而编填价格。",
                "OUT_OF_STOCK": "本轮记录缺货；可稍后重新检查，也可确认后仅关闭提醒。",
            }.get(item["issue_kind"], "查看本次运行证据后决定是否重新采集。")
            rows.append(f"""
            <article class="issue-row warning"><div><span class="issue-kind">{e(labels.get(item['issue_kind'], '异常待核对'))}</span><h2>{e(item.get('matched_product_name') or item['product_name'])}</h2><small>{e(local_datetime_text(item['completed_at']))} · {e(item['run_id'])}</small></div>
              <p>失败原因：{e(item['exception_reason']) or '旧记录未保存具体原因，不能据此判断'}</p><p>{e(guide)}</p><div class="issue-actions">{product_link}<a href="/products?workspace=collector&amp;filter=exception&amp;runId={quote_plus(str(item['run_id']))}&amp;product={quote_plus(str(item['product_name']))}">定位该次运行并处理</a>
              <form method="post" action="/issues/{quote(str(item['run_id']), safe='')}/handle">{csrf_field(self.csrf_token)}<input type="hidden" name="issue_kind" value="{e(requested)}"><input type="hidden" name="note" value="人工标记已处理；证据保留"><button class="secondary compact-button" type="submit">我已处理，关闭此提醒</button></form></div></article>
            """)
        message = '<div class="notice success">提醒已处理，原始检测证据仍保留。</div>' if query.get("message", [""])[0] == "handled" else ""
        issue_counts = self.repository.open_detection_issue_counts()
        filters = [('<a href="/alerts" aria-current="page">全部待处理</a>' if not requested
                    else '<a href="/alerts">全部待处理</a>')]
        for kind, (_, label) in groups.items():
            current_attr = ' aria-current="page"' if requested == kind else ''
            filters.append(f'<a href="/alerts?kind={kind}"{current_attr}>{e(label)}'
                           f'<b>{issue_counts[kind]}</b></a>')
        main_content = f"""
        {message}<header class="page-title-row"><div><p>当前需要你处理</p><h1>{e(title) if requested else '待处理'}</h1><span>关闭提醒不批准候选、不写正式价格，也不删除检测证据。</span></div>{'<a class="button secondary" href="/alerts">返回全部</a>' if requested else ''}</header>
        <nav class="issue-filters" aria-label="按问题类型筛选">{''.join(filters)}</nav>
        <section class="issue-list">{''.join(rows) if rows else '<div class="quiet-empty roomy">当前没有这类待处理异常。</div>'}</section>
        <nav class="issue-related" aria-label="其他待办入口"><a href="/products?workspace=collector&amp;tab=review">打开审核工作台</a><a href="/products?level=A&amp;focus=alerts">查看上涨商品</a><a href="/products?workspace=collector&amp;filter=overdue">查看到期采集</a><a href="/purchases">查看采购计划</a></nav>
        """
        self._workbench_page("待办与异常", "alerts", main_content)

    def _price_pool_markup(self, product_id: int) -> str:
        pool = self.repository.get_price_pool(product_id)
        rows = []
        for entry in pool['entries']:
            rows.append(f'''<form method="post" action="/products/{product_id}/price-pool" class="price-pool-row">
              {csrf_field(self.csrf_token)}<input type="hidden" name="action_key" value="{secrets.token_hex(16)}">
              <input type="hidden" name="entry_id" value="{e(entry['id'])}">
              <a href="{e(entry['source_url'])}" target="_blank" rel="noopener">{e(entry['source_platform'])}来源</a>
              <input aria-label="价格（元）" name="price" type="number" min="0.01" step="0.01" value="{entry['price_cents']/100:.2f}">
              <button name="action" value="EDIT">编辑价格</button><button name="action" value="DELETE">删除价格</button></form>''')
        return '<section class="formal-history-compact"><h3>有效价格池（最多3价）</h3>' + (''.join(rows) or '<p>暂无有效价格</p>') + '</section>'

    def _product_history_api(self, query: dict[str, list[str]]) -> None:
        """供本机监控工作区只读展示正式价格历史。"""
        name = query.get("name", [""])[0].strip()
        task_id = query.get("monitor_task_id", [""])[0].strip()
        if not name and not task_id:
            raise ValueError("缺少监控任务ID或标准商品名称")
        products = self.repository.list_products(search=name if not task_id else "")
        exact_matches = ([item for item in products if item["monitor_task_id"] == task_id]
                         if task_id else [item for item in products if item["name"] == name])
        if len(exact_matches) != 1:
            self._send_json({"matched": False, "product": None, "records": []})
            return
        product = exact_matches[0]
        records = self.repository.list_price_records(product["id"])
        safe_records = [
            {
                "id": item["id"],
                "recorded_at": item["recorded_at"],
                "price_cents": item["price_cents"],
                "currency": item["currency"],
                "source_platform": item["source_platform"],
                "market_status": item["market_status"],
                "source_url": item["source_url"],
                "note": item["note"],
                "record_kind": item.get("record_kind", "price"),
            }
            for item in records
        ]
        self._send_json({
            "matched": True,
            "product": {"id": product["id"], "name": product["name"]},
            "records": safe_records,
            "pricePool": self.repository.get_price_pool(int(product['id'])),
        })

    def _products_page(self, query: dict[str, list[str]]) -> None:
        requested_level = query.get("level", [""])[0].upper()
        search = query.get("search", [""])[0].strip()
        workspace = query.get("workspace", ["records"])[0]
        if workspace not in {"records", "collector", "api", "ai", "copy", "image", "video"}:
            workspace = "records"
        all_products = self.repository.list_products()
        matching_products = self.repository.list_products(search=search)
        matching_levels = [
            item for item in ("A", "B", "C")
            if any(product["watch_level"] == item for product in matching_products)
        ]
        if requested_level in {"A", "B", "C"}:
            level = requested_level
        elif search and matching_levels:
            level = matching_levels[0]
        else:
            level = "A"
        if search and matching_levels and level not in matching_levels:
            level = matching_levels[0]
        products = [product for product in matching_products if product["watch_level"] == level]
        detection_events = self.repository.list_detection_events(limit=1000)
        events_by_product: dict[int, list[dict[str, Any]]] = {}
        for event in detection_events:
            if event["product_id"] is not None:
                events_by_product.setdefault(int(event["product_id"]), []).append(event)
        if query.get("focus", [""])[0] == "alerts":
            products = [
                product for product in products
                if any(event["alert_status"] == "OPEN" for event in events_by_product.get(int(product["id"]), []))
            ]
        today = datetime.now().astimezone().date()
        calendar_dates = [today - timedelta(days=offset) for offset in range(29, -1, -1)]
        valid_price_statuses = {"PRICE_UNCHANGED", "COMPLETED"}
        run_result_labels = {
            "COMPLETED": "检测完成",
            "PRICE_UNCHANGED": "价格持平",
            "AWAITING_REVIEW": "观察价待人工审核",
            "SKU_PROBED_REVIEW_REQUIRED": "待人工审核",
            "TOPK_REVIEW_READY": "候选待审核",
            "NO_VALID_CANDIDATE": "无有效候选",
            "OUT_OF_STOCK": "商品缺货",
            "LOGIN_REQUIRED": "需要登录",
            "CAPTCHA_REQUIRED": "需要验证码",
            "COLLECTION_FAILED": "采集失败",
            "PARSE_ERROR": "解析异常",
        }
        stock_status_labels = {
            "IN_STOCK_CONFIRMED": "有现货",
            "IN_STOCK_LOW": "低库存",
            "OUT_OF_STOCK": "已售罄",
            "UNKNOWN": "库存待核对",
        }
        product_models: list[dict[str, Any]] = []
        for product in products:
            product_events = events_by_product.get(int(product["id"]), [])
            latest_event = product_events[0] if product_events else None
            latest_safe = next((
                item for item in product_events
                if item["lowest_safe_price_cents"] is not None
                and item["run_result"] in valid_price_statuses
                and not bool(item["pending_review"])
            ), None)
            latest_observation = next((
                item for item in product_events if item["lowest_safe_price_cents"] is not None
            ), None)
            open_alert = next((item for item in product_events if item["alert_status"] == "OPEN"), None)
            open_alerts = [open_alert] if open_alert else []
            events_by_day: dict[str, dict[str, Any]] = {}
            for item in product_events:
                events_by_day.setdefault(str(item["completed_at"])[:10], item)
            calendar_cells: list[str] = []
            calendar_summary: list[str] = []
            for day in calendar_dates:
                item = events_by_day.get(day.isoformat())
                if not item:
                    calendar_cells.append(f'<span class="calendar-cell blank" title="{day.isoformat()} 未采集">{day.day}</span>')
                    calendar_summary.append(f'<span class="calendar-summary-cell blank" title="{day.isoformat()} 未采集"></span>')
                    continue
                direction = item["price_change_status"] if item["price_change_status"] in {"UP", "DOWN", "SAME"} else "UNKNOWN"
                css = {"UP": "up", "DOWN": "down", "SAME": "same"}.get(direction, "unknown")
                arrow = {"UP": "↑", "DOWN": "↓", "SAME": "→"}.get(direction, "·")
                price = format_price(item["lowest_safe_price_cents"]) if item["lowest_safe_price_cents"] is not None else "无安全有效价"
                calendar_cells.append(
                    f'<details class="calendar-cell {css}"><summary title="{day.isoformat()} {e(direction)}">{day.day}{arrow}</summary>'
                    f'<div class="calendar-popover"><strong>当天记录 · {e(day.isoformat())} · {e(price)}</strong><span>{e(run_result_labels.get(item["run_result"], "状态待核对"))}</span>'
                    f'<span>{e(item["exception_reason"]) or "检测完成"}</span><code>{e(item["run_id"])}</code></div></details>'
                )
                calendar_summary.append(
                    f'<span class="calendar-summary-cell {css}" title="{day.isoformat()} {e(price)} {e(direction)}"></span>'
                )
            change = latest_safe["price_change_status"] if latest_safe else "UNCOMPARABLE"
            change_css = {"UP": "up", "DOWN": "down", "SAME": "same"}.get(change, "unknown")
            change_text = {"UP": "↑ 上涨", "DOWN": "↓ 下降", "SAME": "— 持平"}.get(change, "· 暂无趋势")
            formal_records = self.repository.list_price_records(int(product["id"]))
            formal_latest = formal_records[-1] if formal_records else None
            display_event = latest_safe or latest_observation
            display_price = format_price(display_event["lowest_safe_price_cents"]) if display_event else "—"
            if latest_observation and bool(latest_observation["pending_review"]) and latest_safe:
                pending_price = format_price(latest_observation["lowest_safe_price_cents"])
                price_caption = f"已核验观察价 · 待审 {pending_price}"
            elif latest_observation and bool(latest_observation["pending_review"]):
                price_caption = "待审观察价"
            elif latest_observation:
                price_caption = "已核验观察价"
            else:
                price_caption = "尚无观察价"
            formal_caption = format_price(formal_latest["price_cents"], formal_latest["currency"]) if formal_latest else "尚无正式基准"
            current_pool = self.repository.get_price_pool(int(product['id']))
            if current_pool['managed']:
                formal_caption = format_price(current_pool['formal_price_cents']) if current_pool['entries'] else '暂无有效价格（价格池为空）'
            latest_event_is_safe = latest_event is not None and latest_safe is not None and latest_event["run_id"] == latest_safe["run_id"]
            source_link = (
                f'<a class="compact-link" href="{e(latest_safe["lowest_safe_candidate_url"])}" target="_blank" rel="noopener">查看商品</a>'
                if latest_event_is_safe and latest_safe["lowest_safe_candidate_url"] else '<span class="muted">无可用链接</span>'
            )
            product_type = product["version"] or product["series"] or product["scale"] or "未填写类型"
            status_text = run_result_labels.get(latest_event["run_result"], "状态待核对") if latest_event else "尚未检测"
            reason_text = latest_event["exception_reason"] if latest_event else "等待首次监控结果"
            alert_action = ""
            if open_alerts:
                alert_action = (
                    f'<form method="post" action="/detections/{e(open_alerts[0]["run_id"])}/handle">{csrf_field(self.csrf_token)}'
                    f'<button class="secondary compact-button" type="submit">处理上涨提醒（{len(open_alerts)}）</button></form>'
                )
            latest_safe_time = str(latest_safe["completed_at"]) if latest_safe else ""
            needs_review = any(bool(item["pending_review"]) for item in product_events)
            formal_history = "".join(
                f'<li><strong>{e(format_price(record["price_cents"], record["currency"]))}</strong>'
                f'<span>{e(local_datetime_text(record["recorded_at"]))} · {e(record["source_platform"] or "未标注平台")}</span></li>'
                for record in reversed(formal_records[-5:])
            ) or '<li class="muted">尚无正式价格记录</li>'
            collector_query = (
                f'/products?workspace=collector&amp;level={e(level)}&amp;product={quote_plus(str(product["name"]))}'
            )
            rank = 0 if open_alerts else 1 if change == "UP" else 2 if change == "SAME" else 4 if change == "DOWN" else 3
            product_models.append({
                "product": product, "events": product_events, "latest_event": latest_event,
                "latest_safe": latest_safe, "open_alerts": open_alerts, "change": change,
                "change_css": change_css, "change_text": change_text, "display_price": display_price,
                "price_caption": price_caption, "formal_caption": formal_caption,
                "source_link": source_link, "product_type": product_type, "status_text": status_text,
                "reason_text": reason_text, "alert_action": alert_action,
                "calendar": "".join(calendar_cells), "calendar_summary": "".join(calendar_summary),
                "latest_safe_time": latest_safe_time, "rank": rank, "needs_review": needs_review,
                "formal_history": formal_history, "collector_query": collector_query,
            })
        product_models.sort(key=lambda item: (
            item["rank"],
            -parse_datetime(item["latest_safe_time"]).timestamp() if item["latest_safe_time"] else 0,
            int(item["product"]["id"]),
        ))
        all_level_counts = {item: 0 for item in ("A", "B", "C")}
        all_level_alerts = {item: 0 for item in ("A", "B", "C")}
        for product in all_products:
            item_level = product["watch_level"]
            all_level_counts[item_level] = all_level_counts.get(item_level, 0) + 1
            all_level_alerts[item_level] = all_level_alerts.get(item_level, 0) + int(any(
                event["alert_status"] == "OPEN" for event in events_by_product.get(int(product["id"]), [])
            ))
        items_html: list[str] = []
        for model in product_models:
            product = model["product"]
            latest_event = model["latest_event"]
            latest_safe = model["latest_safe"]
            highlight = " search-hit" if search else ""
            review_action = (
                f'<a class="button compact-button review-entry" href="{model["collector_query"]}&amp;tab=review">人工审核</a>'
                if model["needs_review"] else ""
            )
            items_html.append(f"""
            <details class="monitor-product-row change-{model['change_css']}{highlight}" name="monitor-product" data-product-id="{product['id']}">
              <summary>
                <span class="row-product"><strong>{e(product['name'])}</strong><small>{e(product['brand']) or '未填品牌'} · {e(model['product_type'])}</small></span>
                <span class="row-price"><strong>{e(model['display_price'])}</strong><small>{e(model['price_caption'])} · 正式 {e(model['formal_caption'])}</small></span>
                <span class="change-indicator {model['change_css']}">{e(model['change_text'])}</span>
                <span class="row-state"><strong>{e(stock_status_labels.get(latest_safe['stock_status'], '库存待核对')) if latest_safe else '库存未知'}</strong><small>{e(model['status_text'])}</small></span>
                <span class="row-link">{model['source_link']}</span>
                <time>{e(local_datetime_text(latest_event['completed_at'] if latest_event else None))}</time>
                <span class="calendar-summary" aria-label="最近30天检测记录摘要">{model['calendar_summary']}</span>
                {f'<b class="alert-badge">{len(model["open_alerts"])}</b>' if model['open_alerts'] else ''}
              </summary>
              <div class="monitor-inline-detail">
                <div class="detail-status-line"><strong>{e(product['brand']) or '未填品牌'} · {e(product['name'])}</strong><span>{e(model['reason_text'])}</span></div>
                <div class="detail-actions">{model['alert_action']}
                  <form method="post" action="/products/{product['id']}/level">{csrf_field(self.csrf_token)}
                    <label>调整等级<select name="watch_level">{''.join(f'<option {"selected" if value == product["watch_level"] else ""}>{value}</option>' for value in ("A", "B", "C"))}</select></label>
                    <input type="hidden" name="reason" value="监控工作台手工调整"><button class="secondary compact-button" type="submit">移动等级</button>
                  </form>
                  <a class="button compact-button" href="{model['collector_query']}">发起采集</a>{review_action}
                  <details class="low-frequency-actions"><summary>⋯</summary><div>
                    <a href="{model['collector_query']}&amp;mode=edit">编辑／暂停监控</a>
                    <form method="post" action="/products/{product['id']}/delete" data-confirm="确定永久删除该商品及关联记录吗？删除前会自动备份。">{csrf_field(self.csrf_token)}<button class="danger compact-button" type="submit">删除商品</button></form>
                  </div></details>
                </div>
                {self._price_pool_markup(int(product['id']))}
                <section class="formal-history-compact"><h3>历史价格记录</h3><p>当前正式价：{e(model['formal_caption'])}。下方旧记录仅用于追溯。</p><ul>{model['formal_history']}</ul></section>
                <div class="calendar-section"><strong>最近30天检测记录</strong><span class="calendar-rule">按最低安全有效价相对当次正式价格基线比较；红↑上涨、绿↓下降、灰—持平、空白未采集。</span>
                  <div class="price-calendar" aria-label="最近30天检测记录">{model['calendar']}</div>
                </div>
              </div>
            </details>
            """)
        message = query.get("message", [""])[0]
        page_message = ""
        if message == "backup":
            page_message = '<div class="notice success">本地备份已创建。</div>'
        elif message == "deleted":
            page_message = '<div class="notice success">商品及其关联记录已删除，删除前备份已创建。</div>'
        search_hint = ""
        if search:
            search_hint = (
                f'搜索“{e(search)}”共命中 {len(matching_products)} 件；当前显示 {e(level)}级。'
                if matching_products else f'没有找到包含“{e(search)}”的品牌或商品。'
            )
        menu = self._workbench_menu(
            workspace,
            level,
            all_level_counts,
            all_level_alerts,
            str(query.get("product", [""])[0]),
            search,
        )
        if workspace == "collector":
            main_content = f"""
            <section class="collector-host" aria-label="采集与审核载入状态" data-collector-product="{e(query.get('product', [''])[0])}" data-collector-mode="{e(query.get('mode', [''])[0])}" data-collector-tab="{e(query.get('tab', [''])[0])}">
              <span class="collector-loading">正在载入安全审核界面…</span>
            </section>
            """
        elif workspace in {"api", "ai", "copy", "image", "video"}:
            planning = {
                "api": ("API接口", "尚未接入", "本页不提供端口、服务地址、API Key、Token、连接或测试调用。"),
                "ai": ("AI助手", "规划中，尚未启用", "本页没有模型调用、聊天输入、任务队列或网络请求。"),
                "copy": ("文案生成", "规划中，尚未启用", "本页不会生成文案，不调用模型，也不创建任何假数据。"),
                "image": ("图片生成", "规划中，尚未启用", "本页没有生成程序、上传入口、任务队列或外部服务调用。"),
                "video": ("视频生成", "规划中，尚未启用", "本页没有生成程序、上传入口、任务队列或外部服务调用。"),
            }[workspace]
            main_content = f"""
            <section class="generation-planning-page" data-planning-workspace="{e(workspace)}">
              <span class="planning-kicker">功能预留</span>
              <h1>{e(planning[0])}</h1>
              <p>{e(planning[1])}</p>
              <small>{e(planning[2])} 后续将单独开发、单独验收。</small>
              <a class="button secondary" href="/products?level={e(level)}">返回商品记录 · {e(level)}级</a>
            </section>
            """
        else:
            main_content = f"""
            <header class="workbench-title"><div><h1>商品记录 · {e(level)}级</h1><p>{e(search_hint) if search_hint else '只显示当前等级；从左侧导航切换A/B/C。'}</p></div></header>
            <section id="monitor-workbench" class="monitor-workbench single-level">{''.join(items_html) if items_html else '<p class="empty panel">当前等级没有符合条件的商品。</p>'}</section>
            """
        search_bar = f"""
            <form method="get" action="/products" class="workbench-search"><input type="hidden" name="level" value="{e(level)}"><input type="search" name="search" value="{e(search)}" placeholder="搜索品牌名或商品名" aria-label="搜索品牌名或商品名"><button type="submit" aria-label="搜索">搜索</button></form>
        """ if workspace == "records" else ""
        content = f"""
        {page_message}
        <section class="workbench-shell">
          {menu}
          <div class="workbench-main">
            {search_bar}
            {main_content}
          </div>
        </section>
        """
        self._send_html("监控工作台", content)

    def _ledger_page(self) -> None:
        products = self.repository.list_products()
        summary_items: list[tuple[float, str]] = []
        for product in products:
            records = self.repository.list_price_records(product["id"])
            trend3 = calculate_trend(records, 3)
            latest = records[-1] if records else None
            if trend3.available and latest:
                baseline_cents = int(latest["price_cents"]) - trend3.amount_cents
                summary_html = f"""
                <tr>
                  <td><span class="level-badge">{e(product['watch_level'])}级</span></td>
                  <td><a href="/products/{product['id']}">{e(product['name'])}</a></td>
                  <td>{e(format_price(baseline_cents, latest['currency']))}</td>
                  <td>{e(format_price(latest['price_cents'], latest['currency']))}</td>
                  <td>{trend_badge(trend3)}</td>
                  <td>{e(local_datetime_text(trend3.latest_at))}</td>
                </tr>
                """
                score = abs(float(trend3.percent or 0))
            else:
                summary_html = f"""
                <tr>
                  <td><span class="level-badge">{e(product['watch_level'])}级</span></td>
                  <td><a href="/products/{product['id']}">{e(product['name'])}</a></td>
                  <td>—</td><td>{e(format_price(latest['price_cents'], latest['currency'])) if latest else '尚未记录'}</td>
                  <td><span class="trend neutral">数据不足</span></td>
                  <td>{e(local_datetime_text(latest['recorded_at'])) if latest else '从未记录'}</td>
                </tr>
                """
                score = -1
            summary_items.append((score, summary_html))
        summary_items.sort(key=lambda item: item[0], reverse=True)

        ledger_rows = []
        for row in self.repository.list_price_ledger():
            previous = row["previous_price_cents"]
            if previous is None:
                change = '<span class="trend neutral">首次记录</span>'
            else:
                difference = int(row["price_cents"]) - int(previous)
                percent = 0 if int(previous) == 0 else difference * 100 / int(previous)
                css = "up" if difference > 0 else "down" if difference < 0 else "neutral"
                direction = "上涨" if difference > 0 else "下降" if difference < 0 else "平稳"
                change = f'<span class="trend {css}">{direction} {percent:+.1f}%</span>'
            ledger_rows.append(
                f"""
                <tr>
                  <td>{e(local_datetime_text(row['recorded_at']))}</td>
                  <td><span class="level-badge">{e(row['watch_level'])}级</span></td>
                  <td><a href="/products/{row['product_id']}">{e(row['product_name'])}</a></td>
                  <td>{e(format_price(row['price_cents'], row['currency']))}</td>
                  <td>{change}</td>
                  <td>{e(row['source_platform']) or '未注明'}</td>
                  <td>{e(row['market_status']) or '—'}</td>
                  <td class="note-cell">{e(row['note']) or '—'}</td>
                </tr>
                """
            )
        generated_at = datetime.now().astimezone().strftime("%Y-%m-%d %H:%M")
        content = f"""
        <header class="page-header"><div><p><a href="/products">← 返回商品记录</a></p><h1>价格台账与三日汇总</h1><p>每次记录都会新增一行，不覆盖旧价格。汇总时间：{e(generated_at)}</p></div></header>
        <section class="panel table-wrap"><div class="section-heading"><div><h2>最近3天变化汇总</h2><p>以当前时间向前滚动3天，每次打开页面自动重新计算。</p></div></div>
          <table class="ledger-table"><thead><tr><th>等级</th><th>商品</th><th>3日前基准</th><th>最新价格</th><th>3天变化</th><th>最后记录</th></tr></thead><tbody>{''.join(item[1] for item in summary_items) if summary_items else '<tr><td colspan="6">尚无观察商品</td></tr>'}</tbody></table>
        </section>
        <section class="panel table-wrap ledger-history"><div class="section-heading"><div><h2>全部价格记录</h2><p>按记录时间倒序排列，最多显示最近1000条。</p></div></div>
          <table class="ledger-table"><thead><tr><th>记录时间</th><th>等级</th><th>商品</th><th>价格</th><th>较上次</th><th>平台</th><th>状态</th><th>备注</th></tr></thead><tbody>{''.join(ledger_rows) if ledger_rows else '<tr><td colspan="8">尚无价格记录</td></tr>'}</tbody></table>
        </section>
        """
        self._send_html("价格台账", content)

    def _price_import_page(self) -> None:
        content = f"""
        <header class="page-header"><div><p><a href="/products">← 返回商品记录</a></p><h1>旧批量表功能</h1><p>该兼容能力不在日常工作台开放。</p></div></header>
        <section class="two-columns import-layout">
          <form class="panel import-dropzone" method="post" action="/imports/prices" enctype="multipart/form-data">
            {csrf_field(self.csrf_token)}
            <h2>选择价格表</h2>
            <input type="file" name="price_file" accept=".xlsx,.csv,.tsv" required>
            <p class="muted">支持 XLSX、CSV、TSV，文件不超过10MB。旧版XLS请先另存为XLSX。</p>
            <button type="submit">识别并导入</button>
          </form>
          <div class="panel"><h2>表格字段</h2><p>至少需要以下两列，列名可使用常见同义词：</p>
            <dl class="details"><dt>商品名称</dt><dd>商品名称 / 产品名称 / 商品 / name</dd><dt>价格</dt><dd>价格 / 当前价格 / 售价 / price</dd></dl>
            <p>推荐增加：记录时间、平台、链接、状态、低价数量和备注。</p>
            <div class="notice">只有高置信度唯一匹配的行才会自动写入；未匹配或存在歧义的行会跳过并显示原因。</div>
          </div>
        </section>
        """
        self._send_html("旧批量表功能", content)

    def _import_price_sheet(self, filename: str, file_content: bytes) -> None:
        rows = read_table(filename, file_content)
        if len(rows) > 2000:
            raise ValueError("单次最多导入2000行")
        products = self.repository.list_products_for_matching()
        if not products:
            raise ValueError("商品记录为空，请先新增监控商品")
        if self.repository.auto_backup:
            backup_database(source_path=self.repository.database_path, label="pre_import")
        imported = 0
        skipped = 0
        result_rows = []
        for row in rows:
            product, score, reason = match_product(row, products)
            status = "跳过"
            detail = reason
            matched_name = product["name"] if product else "—"
            try:
                price_text = str(row.get("price", "")).replace(",", "").replace("¥", "").replace("￥", "").replace("元", "").strip()
                price_cents = price_to_cents(price_text)
                raw_time = excel_date_text(row.get("recorded_at", ""))
                recorded_at = parse_datetime(raw_time).isoformat(timespec="seconds") if raw_time else datetime.now().astimezone().isoformat(timespec="seconds")
                if not product:
                    skipped += 1
                elif self.repository.price_record_exists(
                    int(product["id"]), recorded_at, price_cents, row.get("source_platform", "")
                ):
                    skipped += 1
                    detail = "相同商品、时间、价格和平台的记录已存在"
                else:
                    low_count = row.get("low_price_count", "").strip()
                    if low_count:
                        low_count = str(int(float(low_count)))
                    note_parts = [str(row.get("note", "")).strip(), f"批量导入：{filename}"]
                    self.repository.add_price_record(
                        int(product["id"]),
                        {
                            "price_cents": price_cents,
                            "recorded_at": recorded_at,
                            "source_platform": row.get("source_platform", ""),
                            "source_url": row.get("source_url", ""),
                            "market_status": row.get("market_status", ""),
                            "low_price_count": low_count,
                            "note": "；".join(part for part in note_parts if part),
                            "record_kind": "price",
                        },
                    )
                    imported += 1
                    status = "已导入"
                    detail = f"{reason}，匹配度{score * 100:.0f}%"
            except (ValueError, KeyError) as exc:
                skipped += 1
                detail = str(exc)
            css = "success-text" if status == "已导入" else "muted"
            result_rows.append(
                f"<tr><td>{e(row['row_number'])}</td><td>{e(row.get('product_name') or row.get('official_no'))}</td><td>{e(row.get('price'))}</td><td>{e(matched_name)}</td><td class=\"{css}\">{e(status)}</td><td>{e(detail)}</td></tr>"
            )
        content = f"""
        <header class="page-header"><div><p><a href="/imports/prices">← 继续导入</a></p><h1>导入结果</h1><p>文件：{e(filename)}</p></div><a class="button" href="/ledger">查看价格台账</a></header>
        <section class="score-grid import-score"><div class="metric"><span>表格行数</span><strong>{len(rows)}</strong></div><div class="metric"><span>成功导入</span><strong>{imported}</strong></div><div class="metric"><span>跳过</span><strong>{skipped}</strong></div></section>
        <section class="panel table-wrap"><table><thead><tr><th>行号</th><th>原商品名称/编号</th><th>价格</th><th>匹配商品</th><th>结果</th><th>说明</th></tr></thead><tbody>{''.join(result_rows)}</tbody></table></section>
        """
        self._send_html("导入结果", content)

    def _new_product_page(self, query: dict[str, list[str]] | None = None) -> None:
        query = query or {}
        suggested_name = query.get("name", [""])[0]
        suggested_url = query.get("source_url", [""])[0]
        suggested_platform = query.get("source_platform", [""])[0]
        content = f"""
        <header class="page-header"><div><h1>添加商品</h1><p>先建立身份档案，资料可以逐步补充。</p></div></header>
        <form class="panel form-grid" method="post" action="/products">
          {csrf_field(self.csrf_token)}
          <label class="wide">商品名称*<input name="name" required value="{e(suggested_name)}" placeholder="例如：INART Batman 1/6 BvS"></label>
          <label>观察等级<select name="watch_level"><option>A</option><option>B</option><option selected>C</option></select></label>
          <label>品牌<input name="brand" placeholder="INART"></label>
          <label>IP<input name="ip_name" placeholder="DC"></label>
          <label>角色<input name="character_name" placeholder="Batman"></label>
          <label>系列<input name="series"></label>
          <label>版本<input name="version" placeholder="BvS"></label>
          <label>比例<input name="scale" placeholder="1/6"></label>
          <label>工作室<input name="studio"></label>
          <label>厂家<input name="manufacturer"></label>
          <label>官方编号<input name="official_no"></label>
          <label>来源平台<input name="source_platform" value="{e(suggested_platform)}" placeholder="淘宝/品牌官网/线下"></label>
          <label class="wide">商品链接<input type="url" name="source_url" value="{e(suggested_url)}" placeholder="https://"></label>
          <label class="wide">官方网站链接<input type="url" name="official_url" placeholder="https://"></label>
          <label class="wide">图片链接<input type="url" name="image_url" placeholder="https://"></label>
          <div class="wide form-actions"><button type="submit">保存商品档案</button><a class="button secondary" href="/products">取消</a></div>
        </form>
        """
        self._send_html("添加商品", content)

    def _edit_product_page(self, product_id: int) -> None:
        product = self.repository.get_product(product_id)
        if not product:
            self._send_html("商品不存在", '<section class="panel"><h1>商品不存在</h1></section>', 404)
            return
        level_options = "".join(
            f'<option value="{item}" {"selected" if product["watch_level"] == item else ""}>{item}</option>'
            for item in ("A", "B", "C")
        )
        content = f"""
        <header class="page-header"><div><p><a href="/products/{product_id}">← 返回商品详情</a></p><h1>修改商品档案</h1><p>修改不会删除已有价格、事件和复盘记录。</p></div></header>
        <form class="panel form-grid" method="post" action="/products/{product_id}/edit">
          {csrf_field(self.csrf_token)}
          <label class="wide">商品名称*<input name="name" required value="{e(product['name'])}"></label>
          <label>观察等级<select name="watch_level">{level_options}</select></label>
          <label>品牌<input name="brand" value="{e(product['brand'])}"></label>
          <label>IP<input name="ip_name" value="{e(product['ip_name'])}"></label>
          <label>角色<input name="character_name" value="{e(product['character_name'])}"></label>
          <label>系列<input name="series" value="{e(product['series'])}"></label>
          <label>版本<input name="version" value="{e(product['version'])}"></label>
          <label>比例<input name="scale" value="{e(product['scale'])}"></label>
          <label>工作室<input name="studio" value="{e(product['studio'])}"></label>
          <label>厂家<input name="manufacturer" value="{e(product['manufacturer'])}"></label>
          <label>官方编号<input name="official_no" value="{e(product['official_no'])}"></label>
          <label>来源平台<input name="source_platform" value="{e(product['source_platform'])}"></label>
          <label class="wide">商品链接<input type="url" name="source_url" value="{e(product['source_url'])}"></label>
          <label class="wide">官方网站链接<input type="url" name="official_url" value="{e(product['official_url'])}"></label>
          <label class="wide">图片链接<input type="url" name="image_url" value="{e(product['image_url'])}"></label>
          <div class="wide form-actions"><button type="submit">保存修改</button><a class="button secondary" href="/products/{product_id}">取消</a></div>
        </form>
        """
        self._send_html("修改商品档案", content)

    def _product_detail(self, product_id: int) -> None:
        product = self.repository.get_product(product_id)
        if not product:
            self._send_html("商品不存在", '<section class="panel"><h1>商品不存在</h1></section>', 404)
            return
        records = self.repository.list_price_records(product_id)
        changes = self.repository.list_level_changes(product_id)
        keywords = self.repository.get_keywords(product_id)
        events = self.repository.list_market_events(product_id)
        reviews = self.repository.list_reviews(product_id)
        market_records = [row for row in records if row.get("record_kind") == "market"]
        trend7 = calculate_trend(records, 7)
        trend30 = calculate_trend(records, 30)
        market_change = compare_market_records(market_records)
        latest = records[-1] if records else None
        points = chart_polyline(records)
        query = terms_to_query(keywords["primary_terms"])
        encoded_query = quote_plus(query)
        encoded_path_query = quote(query, safe="")
        platform_links = [
            ("拼多多查看", f"https://mobile.yangkeduo.com/search_result.html?search_key={encoded_query}"),
            ("淘宝查看", f"https://s.taobao.com/search?q={encoded_query}"),
            ("京东查看", f"https://search.jd.com/Search?keyword={encoded_query}"),
            ("抖音查看", f"https://www.douyin.com/search/{encoded_path_query}"),
        ]
        platform_buttons = "".join(
            f'<a class="button market-link" href="{e(url)}" target="_blank" rel="noopener">{e(label)}</a>'
            for label, url in platform_links
        )
        official_url = product.get("official_url") or product.get("source_url")
        if official_url:
            platform_buttons += f'<a class="button market-link official" href="{e(official_url)}" target="_blank" rel="noopener">官方网站/原始链接</a>'

        timeline: list[dict[str, str]] = [
            {"at": product["created_at"], "type": "建立档案", "content": "商品进入商品记录"}
        ]
        for row in records:
            label = "市场记录" if row.get("record_kind") == "market" else "价格记录"
            details = [format_price(row["price_cents"], row["currency"])]
            if row.get("low_price_count") is not None:
                details.append(f"低价数量：{row['low_price_count']}")
            if row.get("market_status"):
                details.append(f"人工状态：{row['market_status']}")
            if row.get("note"):
                details.append(row["note"])
            timeline.append({"at": row["recorded_at"], "type": label, "content": " · ".join(details)})
        for row in changes:
            timeline.append(
                {
                    "at": row["changed_at"],
                    "type": "等级调整",
                    "content": f"{row['old_level'] or '新建'} → {row['new_level']} · {row['reason']}",
                }
            )
        for row in events:
            timeline.append({"at": row["event_at"], "type": row["event_type"], "content": row["content"]})
        for row in reviews:
            timeline.append(
                {
                    "at": row["created_at"],
                    "type": "人工判断",
                    "content": f"{row['judgment']} · {row['expected_result'] or '未填写依据'} · 结果：{row['result_status']}",
                }
            )
        timeline.sort(key=lambda item: item["at"], reverse=True)
        timeline_html = "".join(
            f'<li><time>{e(local_datetime_text(item["at"]))}</time><div><strong>{e(item["type"])}</strong><p>{e(item["content"])}</p></div></li>'
            for item in timeline
        )

        rows = "".join(
            f"""
            <tr><td>{e(local_datetime_text(row['recorded_at']))}</td><td>{e(format_price(row['price_cents'], row['currency']))}</td>
            <td>{'市场记录' if row.get('record_kind') == 'market' else '价格记录'}</td><td>{e(row['source_platform']) or '未填写'}</td>
            <td>{e(row['low_price_count']) if row.get('low_price_count') is not None else '—'}</td><td>{'人工记录：' + e(row['market_status']) if row['market_status'] else '—'}</td><td>{e(row['note']) or '—'}</td></tr>
            """
            for row in reversed(records)
        )
        change_rows = "".join(
            f"<li><strong>{e(row['old_level'] or '新建')} → {e(row['new_level'])}</strong><span>{e(local_datetime_text(row['changed_at']))} · {e(row['reason'])}</span></li>"
            for row in changes
        )
        chart = (
            f'<svg class="price-chart" viewBox="0 0 760 220" role="img" aria-label="价格历史曲线"><line x1="18" y1="202" x2="742" y2="202"/><polyline points="{points}"/></svg>'
            if records else '<div class="empty">记录价格后显示曲线</div>'
        )
        source_link = f'<a href="{e(product["source_url"])}" target="_blank" rel="noopener">打开商品页面</a>' if product["source_url"] else "未保存链接"
        now_input = datetime.now().astimezone().strftime("%Y-%m-%dT%H:%M")
        if market_change.available:
            count_text = "—"
            if market_change.low_count_change is not None:
                count_text = f"{market_change.low_count_change:+d}"
            market_summary = f"""
            <div class="market-summary {'attention' if market_change.changed else ''}">
              <div><span>最近两次间隔</span><strong>{e(market_change.elapsed_days)}天</strong></div>
              <div><span>最低价变化</span><strong>{e(market_change.price_direction)} {e(market_change.price_percent_text)}</strong></div>
              <div><span>低价数量变化</span><strong>{e(count_text)}</strong></div>
              <div><span>需要关注</span><strong>{'是' if market_change.changed else '否'}</strong></div>
            </div>
            """
        else:
            market_summary = '<div class="notice">至少记录两次市场查看结果后，才会显示阶段变化。</div>'

        review_cards = "".join(
            f"""
            <article class="review-card"><div><span class="level-badge">{e(row['result_status'])}</span><h3>{e(row['judgment'])}</h3><p>{e(row['expected_result']) or '未填写判断依据'}</p><small>{e(local_datetime_text(row['created_at']))}</small></div>
            <form method="post" action="/products/{product_id}/reviews/{row['id']}">{csrf_field(self.csrf_token)}
              <select name="result_status"><option {'selected' if row['result_status']=='待确认' else ''}>待确认</option><option {'selected' if row['result_status']=='正确' else ''}>正确</option><option {'selected' if row['result_status']=='错误' else ''}>错误</option></select>
              <input name="actual_result" value="{e(row['actual_result'])}" placeholder="填写后续实际结果"><button class="secondary" type="submit">保存复盘</button>
            </form></article>
            """
            for row in reviews
        )
        correct_count = sum(1 for row in reviews if row["result_status"] == "正确")
        wrong_count = sum(1 for row in reviews if row["result_status"] == "错误")
        content = f"""
        <header class="page-header"><div><p><a href="/products">← 返回商品记录</a></p><h1>{e(product['name'])}</h1><p>{e(product['brand'])} · {e(product['ip_name'])} · {e(product['character_name'])}</p></div><div class="header-actions"><a class="button secondary" href="/products/{product_id}/edit">修改商品</a><span class="hero-level level-{e(product['watch_level'])}">{e(product['watch_level'])}级</span></div></header>
        <section class="score-grid">
          <div class="metric"><span>当前等级</span><strong>{e(product['watch_level'])}级</strong></div>
          <div class="metric"><span>最新人工价格</span><strong>{e(format_price(latest['price_cents'], latest['currency'])) if latest else '尚未记录'}</strong></div>
          <div class="metric"><span>7天趋势</span><strong>{trend_badge(trend7)}</strong></div>
          <div class="metric"><span>30天趋势</span><strong>{trend_badge(trend30)}</strong></div>
          <div class="metric"><span>最近检查</span><strong>{e(local_datetime_text(product['last_checked_at']))}</strong></div>
          <div class="metric"><span>历史判断</span><strong>{correct_count}次正确 / {wrong_count}次错误</strong></div>
        </section>
        <section id="market-view" class="panel market-view"><div class="section-heading"><div><h2>市场查看</h2><p>按钮只打开搜索页面，不登录、不读取、不保存平台账号信息。</p></div></div>
          <div class="market-buttons">{platform_buttons}</div>
          <div class="keyword-query"><span>当前搜索语句</span><strong>{e(query) or '请先补充关键词'}</strong></div>
          <details><summary>调整搜索关键词</summary>
            <form class="form-grid keyword-form" method="post" action="/products/{product_id}/keywords">{csrf_field(self.csrf_token)}
              <label>主要关键词<textarea name="primary_terms" rows="5">{e(keywords['primary_terms'])}</textarea></label>
              <label>扩展关键词<textarea name="extended_terms" rows="5">{e(keywords['extended_terms'])}</textarea></label>
              <label class="wide">人工排除关键词<textarea name="excluded_terms" rows="3">{e(keywords['excluded_terms'])}</textarea></label>
              <button class="wide" type="submit">保存搜索关键词</button>
            </form>
          </details>
        </section>
        <section id="market-record" class="two-columns">
          <form class="panel form-grid" method="post" action="/products/{product_id}/market-records">
            {csrf_field(self.csrf_token)}<h2 class="wide">记录本次市场查看</h2>
            <label>最低人工观察价*<input name="price" type="number" min="0" step="0.01" required></label>
            <label>查看时间<input name="recorded_at" type="datetime-local" value="{now_input}"></label>
            <label>平台<select name="source_platform"><option>拼多多</option><option>淘宝</option><option>京东</option><option>抖音</option><option>官方网站</option><option>其他</option></select></label>
            <label>商品状态<select name="market_status"><option>有货</option><option>缺货</option><option>下架</option><option>预售</option><option>低价减少</option><option>新出现低价</option><option>补货</option></select></label>
            <label>低价数量<input name="low_price_count" type="number" min="0" step="1" placeholder="例如5"></label>
            <label>来源链接<input type="url" name="source_url" placeholder="粘贴你刚查看的页面"></label>
            <label class="wide">备注<textarea name="note" rows="3" placeholder="低价链接减少、卖家减少、出现补货……"></textarea></label>
            <button class="wide" type="submit">保存人工市场记录</button>
          </form>
          <div class="panel"><h2>最近市场变化</h2>{market_summary}<p class="muted">这里只比较用户人工记录，不代表真实库存或成交。</p></div>
        </section>
        <section class="panel"><h2>价格曲线</h2>{chart}</section>
        <section class="two-columns">
          <form id="record" class="panel form-grid" method="post" action="/products/{product_id}/prices">
            {csrf_field(self.csrf_token)}<h2 class="wide">记录当前价格</h2>
            <label>价格*<input name="price" type="number" min="0" step="0.01" required></label>
            <label>时间<input name="recorded_at" type="datetime-local" value="{now_input}"></label>
            <label>来源平台<input name="source_platform" value="{e(product['source_platform'])}"></label>
            <label>人工观察状态<select name="market_status"><option value="">未记录</option><option>有货</option><option>无货</option><option>低价减少</option><option>新出现低价</option><option>补货</option><option>下架</option></select></label>
            <label class="wide">来源链接<input type="url" name="source_url" value="{e(product['source_url'])}"></label>
            <label class="wide">备注<textarea name="note" rows="3" placeholder="记录你看到的市场情况和判断"></textarea></label>
            <button class="wide" type="submit">保存本次人工记录</button>
          </form>
          <div class="panel"><h2>商品档案</h2><dl class="details">
            <dt>品牌</dt><dd>{e(product['brand']) or '—'}</dd><dt>IP</dt><dd>{e(product['ip_name']) or '—'}</dd>
            <dt>角色</dt><dd>{e(product['character_name']) or '—'}</dd><dt>版本/比例</dt><dd>{e(product['version']) or '—'} / {e(product['scale']) or '—'}</dd>
            <dt>工作室/厂家</dt><dd>{e(product['studio']) or '—'} / {e(product['manufacturer']) or '—'}</dd><dt>来源</dt><dd>{source_link}</dd>
          </dl></div>
        </section>
        <section class="two-columns">
          <form class="panel" method="post" action="/products/{product_id}/level">
            {csrf_field(self.csrf_token)}<h2>调整观察等级</h2>
            <label>新等级<select name="watch_level">{''.join(f'<option {"selected" if item == product["watch_level"] else ""}>{item}</option>' for item in ('A','B','C'))}</select></label>
            <label>调整原因<textarea name="reason" rows="3"></textarea></label><button type="submit">保存等级变化</button>
          </form>
          <div class="panel"><h2>等级变化记录</h2><ul class="timeline">{change_rows}</ul></div>
        </section>
        <section id="timeline" class="two-columns">
          <div class="panel"><h2>商品观察时间线</h2><ol class="research-timeline">{timeline_html}</ol></div>
          <form class="panel form-grid" method="post" action="/products/{product_id}/events">{csrf_field(self.csrf_token)}<h2 class="wide">新增市场事件</h2>
            <label>时间<input name="event_at" type="datetime-local" value="{now_input}"></label>
            <label>事件类型<select name="event_type"><option>官方消息</option><option>停产</option><option>补货</option><option>涨价</option><option>降价</option><option>缺货</option><option>IP热度变化</option><option>用户判断</option></select></label>
            <label class="wide">事件内容<textarea name="content" rows="4" required></textarea></label><label class="wide">证据链接<input type="url" name="source_url"></label><button class="wide" type="submit">保存市场事件</button>
          </form>
        </section>
        <section id="reviews" class="two-columns">
          <div class="panel"><h2>判断复盘</h2><div class="review-list">{review_cards or '<p class="muted">尚未记录人工判断。</p>'}</div></div>
          <form class="panel" method="post" action="/products/{product_id}/reviews">{csrf_field(self.csrf_token)}<h2>新增人工判断</h2>
            <label>我的判断<select name="judgment"><option>等待观察</option><option>可能上涨</option><option>可能下降</option></select></label>
            <label>判断依据<textarea name="expected_result" rows="5" placeholder="为什么这样判断？未来准备验证什么？"></textarea></label><button type="submit">保存判断</button>
          </form>
        </section>
        <section class="panel table-wrap"><h2>全部价格与市场记录</h2><table><thead><tr><th>时间</th><th>价格</th><th>类型</th><th>来源</th><th>低价数量</th><th>市场状态</th><th>备注</th></tr></thead><tbody>{rows or '<tr><td colspan="7">尚无记录</td></tr>'}</tbody></table></section>
        <section class="panel danger-zone"><div><h2>删除商品</h2><p>将永久删除该商品的价格、事件、提醒和复盘记录。系统会在删除前自动备份。</p></div><form method="post" action="/products/{product_id}/delete" data-confirm="确定要永久删除这个商品及其全部记录吗？删除前系统会自动备份。">{csrf_field(self.csrf_token)}<button class="danger" type="submit">永久删除</button></form></section>
        """
        self._send_html(product["name"], content)

    def _reminders_page(self) -> None:
        reminders = self.repository.list_reminders()
        cards = "".join(
            f"""
            <article class="reminder {e(item['severity'])}"><div><span class="level-badge">{e(item['watch_level'])}级</span><h2><a href="/products/{item['product_id']}">{e(item['product_name'])}</a></h2><p>{e(item['reason'])}</p><small>{e(local_datetime_text(item['created_at']))}</small></div>
            <form method="post" action="/reminders/{item['id']}/handle">{csrf_field(self.csrf_token)}<button class="secondary" type="submit">标记已处理</button></form></article>
            """
            for item in reminders
        )
        content = f"""
        <header class="page-header"><div><h1>提醒中心</h1><p>提醒只表示记录或状态发生变化，不代表买卖建议。</p></div></header>
        <section class="reminder-list">{cards if cards else '<div class="panel empty"><h2>当前没有待处理提醒</h2><p>继续保持你的观察节奏。</p></div>'}</section>
        """
        self._send_html("提醒中心", content)


def create_server(
    host: str = "127.0.0.1",
    port: int = 8765,
    database_path: Path | None = None,
    collector_data_dir: Path | None = None,
) -> ThreadingHTTPServer:
    migrate(database_path)
    repository = Repository(database_path=database_path)
    token = secrets.token_urlsafe(32)

    class BoundHandler(AppHandler):
        pass

    BoundHandler.repository = repository
    BoundHandler.csrf_token = token
    BoundHandler.collector_data_dir = Path(collector_data_dir or DEFAULT_COLLECTOR_DATA_DIR)
    return ThreadingHTTPServer((host, port), BoundHandler)
