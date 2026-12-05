"""启动“倒狗的日常”本地网页。"""

from __future__ import annotations

import argparse
import webbrowser
from pathlib import Path

from app.web import create_server


def main() -> None:
    parser = argparse.ArgumentParser(description="启动倒狗的日常")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址，默认仅限本机")
    parser.add_argument("--port", default=8765, type=int, help="监听端口")
    parser.add_argument("--no-browser", action="store_true", help="不自动打开浏览器")
    parser.add_argument("--database", type=Path, help="使用指定本地数据库（测试或迁移验收用）")
    parser.add_argument("--collector-data-dir", type=Path, help="使用指定采集状态目录（隔离验收用）")
    args = parser.parse_args()

    server = create_server(
        args.host,
        args.port,
        database_path=args.database,
        collector_data_dir=args.collector_data_dir,
    )
    address = f"http://{args.host}:{args.port}"
    print(f"倒狗的日常已启动：{address}")
    print("按 Ctrl+C 停止。")
    if not args.no_browser:
        webbrowser.open(address)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
