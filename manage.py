"""数据库初始化、检查和备份命令。"""

from __future__ import annotations

import argparse
import sqlite3
import subprocess
import sys
import zipfile
from datetime import datetime
from pathlib import Path

from app.database import BACKUP_DIR, DATABASE_PATH, backup_database, migrate
from app.repository import Repository


def main() -> None:
    parser = argparse.ArgumentParser(description="倒狗的日常管理工具")
    parser.add_argument(
        "command",
        choices=[
            "init", "check", "backup", "workspace-backup",
            "reminders", "notify", "install-reminder",
        ],
    )
    parser.add_argument("--time", default="09:00", help="每日提醒时间，格式HH:MM")
    args = parser.parse_args()

    if args.command == "init":
        versions = migrate()
        print(f"数据库已初始化：{DATABASE_PATH}")
        print(f"本次迁移：{versions or '无'}")
    elif args.command == "check":
        migrate()
        with sqlite3.connect(DATABASE_PATH) as connection:
            result = connection.execute("PRAGMA integrity_check").fetchone()[0]
        print(f"数据库完整性：{result}")
    elif args.command == "backup":
        migrate()
        print(f"备份已创建：{backup_database(label='manual')}")
    elif args.command == "workspace-backup":
        migrate()
        project_root = Path(__file__).resolve().parent
        database_snapshot = backup_database(label="workspace_source")
        timestamp = datetime.now().astimezone().strftime("%Y%m%d_%H%M%S")
        archive = (BACKUP_DIR / f"daogou_workspace_{timestamp}.zip").resolve()
        excluded_directories = {
            "Cache", "Code Cache", "GPUCache", "DawnCache",
            "node_modules", "__pycache__", "dist", "collector-smoke",
        }
        skipped_files: list[str] = []
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as output:
            output.write(database_snapshot, "data/daogou.sqlite3")
            for folder_name in (
                "browser-profile", "attachments", "data/collector",
                "app", "assets", "desktop", "modules", "tests",
            ):
                folder = project_root / folder_name
                if not folder.exists():
                    continue
                for item in folder.rglob("*"):
                    if not item.is_file() or any(part in excluded_directories for part in item.parts):
                        continue
                    if "smoke" in item.name.lower() or item.suffix.lower() in {".pyc", ".pyo"}:
                        continue
                    try:
                        output.write(item, item.relative_to(project_root).as_posix())
                    except PermissionError:
                        skipped_files.append(item.relative_to(project_root).as_posix())
            for filename in (
                ".gitignore", "README.md", "requirements.txt", "run.py", "manage.py", "启动倒狗的日常.cmd",
            ):
                item = project_root / filename
                if item.exists():
                    output.write(item, filename)
        print(f"完整工作台备份已创建：{archive}")
        if skipped_files:
            print(f"运行中被占用的临时文件已跳过：{len(skipped_files)}个")
    elif args.command == "reminders":
        migrate()
        count = Repository().generate_due_reminders()
        print(f"新增提醒：{count}条")
    elif args.command == "notify":
        migrate()
        repository = Repository()
        repository.generate_due_reminders()
        reminders = repository.list_reminders()
        if not reminders:
            print("当前没有待处理提醒。")
            return
        message = f"你有{len(reminders)}条收藏品观察提醒，请打开“倒狗的日常”检查。"
        print(message)
        if sys.platform == "win32":
            import ctypes

            ctypes.windll.user32.MessageBoxW(0, message, "倒狗的日常", 0x40)
    elif args.command == "install-reminder":
        try:
            datetime_parts = args.time.split(":")
            if len(datetime_parts) != 2 or not (0 <= int(datetime_parts[0]) <= 23 and 0 <= int(datetime_parts[1]) <= 59):
                raise ValueError
        except ValueError as exc:
            raise SystemExit("--time必须使用HH:MM格式，例如09:00") from exc
        script = Path(__file__).resolve()
        task_command = f'"{sys.executable}" "{script}" notify'
        result = subprocess.run(
            [
                "schtasks", "/Create", "/F", "/SC", "DAILY", "/ST", args.time,
                "/TN", "倒狗的日常提醒", "/TR", task_command,
            ],
            check=False,
            capture_output=True,
            text=True,
        )
        if result.returncode != 0:
            raise SystemExit(f"提醒任务安装失败：{result.stderr.strip() or result.stdout.strip()}")
        print(f"每日提醒任务已安装：{args.time}")


if __name__ == "__main__":
    main()
