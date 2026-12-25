#!/usr/bin/env python3
"""Онлайн-бэкап базы данных SQLite (production.db).

Снимок делается через Online Backup API sqlite3 (``sqlite3.Connection.backup``):
копия получается согласованной, даже если в этот момент gunicorn пишет в базу.
Сервис останавливать не нужно, ``cp`` базы использовать нельзя (копия может
оказаться نصف записанной).

Каждый снимок проходит ``PRAGMA integrity_check`` и появляется в каталоге
тогда, когда он целый (запись в ``*.part``, затем атомарный ``os.replace``).

Запуск из cron (почасовой бэкап):
    17 * * * * /opt/umt-calculator/.venv/bin/python3 \\
        /opt/umt-calculator/scripts/backup_db.py \\
        >> /opt/umt-calculator/backups/backup.log 2>&1

Восстановление (остановив сервис):
    systemctl stop umt-calculator
    cp /opt/umt-calculator/backups/hourly/production-YYYY-MM-DD_HHMM.db \\
       /opt/umt-calculator/instance/production.db
    systemctl start umt-calculator
"""
from __future__ import annotations

import os
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

# Путь к файлу базы (не SQLAlchemy URL): по умолчанию как в systemd-юните.
DB_PATH = Path(os.environ.get("UMT_SQLITE_PATH", "/opt/umt-calculator/instance/production.db"))
BACKUP_DIR = Path(os.environ.get("UMT_BACKUP_DIR", "/opt/umt-calculator/backups"))

KEEP_HOURLY = 48  # почасовые снимки: двое суток
KEEP_DAILY = 31  # ежедневные снимки: месяц

BUSY_TIMEOUT_S = 30  # пока база занята чужой транзакцией — ждём, а не падаем


def snapshot(db_path: Path, dest_path: Path) -> Path:
    """Согласованный снимок ``db_path`` в ``dest_path``. Бросает ошибку, если копия повреждена."""
    if not db_path.exists():
        raise FileNotFoundError(f"база не найдена: {db_path}")

    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest_path.with_name(dest_path.name + ".part")
    tmp_path.unlink(missing_ok=True)

    src = sqlite3.connect(db_path, timeout=BUSY_TIMEOUT_S)
    dst = sqlite3.connect(tmp_path, timeout=BUSY_TIMEOUT_S)
    try:
        src.backup(dst)
        check = dst.execute("PRAGMA integrity_check").fetchone()
        if not check or check[0] != "ok":
            raise RuntimeError(f"integrity_check провален: {check[0] if check else 'нет ответа'}")
    finally:
        dst.close()
        src.close()

    os.replace(tmp_path, dest_path)
    return dest_path


def prune(directory: Path, keep: int) -> list[Path]:
    """Удаляет старые снимки в ``directory``, оставляя ``keep`` самых свежих.

    Имена ``production-ГГГГ-ММ-ДД_ЧЧММ.db`` сортируются как время, поэтому
    достаточно лексической сортировки.
    """
    if not directory.is_dir():
        return []
    files = sorted(directory.glob("production-*.db"))
    stale = files if keep <= 0 else files[:-keep]
    removed = []
    for path in stale:
        path.unlink(missing_ok=True)
        removed.append(path)
    return removed


def main(now: datetime | None = None) -> int:
    now = now or datetime.now()

    hourly = BACKUP_DIR / "hourly" / f"production-{now:%Y-%m-%d_%H%M}.db"
    daily = BACKUP_DIR / "daily" / f"production-{now:%Y-%m-%d}.db"

    snapshot(DB_PATH, hourly)
    made_daily = False
    if not daily.exists():  # первый запуск суток — ещё одна копия «на день»
        snapshot(DB_PATH, daily)
        made_daily = True

    prune(hourly.parent, KEEP_HOURLY)
    prune(daily.parent, KEEP_DAILY)

    extra = " (+ ежедневный)" if made_daily else ""
    print(f"{now:%Y-%m-%d %H:%M:%S} бэкап {hourly.name}{extra}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # cron: одна понятная строка в логе
        print(f"бэкап не выполнен: {exc}", file=sys.stderr)
        sys.exit(1)
