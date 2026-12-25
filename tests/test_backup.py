"""Тесты скрипта бэкапа ``scripts/backup_db.py`` (внешние зависимости не нужны)."""
import os
import sqlite3
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

from scripts import backup_db


def _make_db(path: Path) -> None:
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE product (id INTEGER PRIMARY KEY, name TEXT)")
    conn.execute("INSERT INTO product (name) VALUES ('Стакан 250')")
    conn.commit()
    conn.close()


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.db = self.tmp / "production.db"
        _make_db(self.db)

    def tearDown(self):
        self._tmp.cleanup()

    def test_snapshot_copies_data(self):
        dest = backup_db.snapshot(self.db, self.tmp / "backups" / "hourly" / "production-2026-12-25_0800.db")

        self.assertTrue(dest.exists())
        conn = sqlite3.connect(dest)
        try:
            rows = conn.execute("SELECT name FROM product").fetchall()
        finally:
            conn.close()
        self.assertEqual(rows, [("Стакан 250",)])

    def test_snapshot_leaves_no_part_file(self):
        backup_db.snapshot(self.db, self.tmp / "b" / "production-2026-12-25_0800.db")

        leftovers = list((self.tmp / "b").glob("*.part"))
        self.assertEqual(leftovers, [])

    def test_snapshot_missing_db_raises(self):
        with self.assertRaises(FileNotFoundError):
            backup_db.snapshot(self.tmp / "нет-такой-базы.db", self.tmp / "b" / "x.db")

    def test_snapshot_of_db_being_written(self):
        """Пишем в базу во время снимка — копия всё равно согласованная и целая."""
        writer = sqlite3.connect(self.db)
        dest = backup_db.snapshot(self.db, self.tmp / "b" / "production-2026-12-25_0800.db")
        writer.execute("INSERT INTO product (name) VALUES ('Крышка')")
        writer.commit()
        writer.close()

        conn = sqlite3.connect(dest)
        try:
            ok = conn.execute("PRAGMA integrity_check").fetchone()[0]
            count = conn.execute("SELECT count(*) FROM product").fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(ok, "ok")
        self.assertIn(count, (1, 2))


class PruneTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)

    def tearDown(self):
        self._tmp.cleanup()

    def test_prune_keeps_freshest(self):
        names = [f"production-2026-12-24_{10 + i:02d}00.db" for i in range(5)]
        for name in names:
            (self.tmp / name).write_text("x")

        removed = backup_db.prune(self.tmp, keep=2)

        left = sorted(p.name for p in self.tmp.glob("production-*.db"))
        self.assertEqual(left, names[-2:])
        self.assertEqual(sorted(p.name for p in removed), names[:-2])

    def test_prune_missing_dir_is_noop(self):
        self.assertEqual(backup_db.prune(self.tmp / "нет-каталога", keep=3), [])


class MainTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.db = self.tmp / "production.db"
        _make_db(self.db)
        self.backups = self.tmp / "backups"
        patcher = mock.patch.multiple(
            backup_db, DB_PATH=self.db, BACKUP_DIR=self.backups
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        self._tmp.cleanup()

    def test_main_makes_hourly_then_reuses_daily(self):
        first = datetime(2026, 12, 25, 8, 0)
        second = datetime(2026, 12, 25, 9, 0)

        self.assertEqual(backup_db.main(first), 0)
        self.assertEqual(backup_db.main(second), 0)

        hourly = sorted(p.name for p in (self.backups / "hourly").glob("*.db"))
        daily = sorted(p.name for p in (self.backups / "daily").glob("*.db"))
        self.assertEqual(hourly, ["production-2026-12-25_0800.db", "production-2026-12-25_0900.db"])
        self.assertEqual(daily, ["production-2026-12-25.db"])

    def test_main_prunes_old_hourly(self):
        old = self.backups / "hourly"
        old.mkdir(parents=True)
        for i in range(backup_db.KEEP_HOURLY):
            (old / f"production-2026-12-20_{i:04d}.db").write_text("x")

        self.assertEqual(backup_db.main(datetime(2026, 12, 25, 8, 0)), 0)

        left = sorted(p.name for p in old.glob("*.db"))
        self.assertEqual(len(left), backup_db.KEEP_HOURLY)
        self.assertEqual(left[-1], "production-2026-12-25_0800.db")

    def test_main_fails_without_db(self):
        os.remove(self.db)

        with self.assertRaises(FileNotFoundError):
            backup_db.main(datetime(2026, 12, 25, 8, 0))


if __name__ == "__main__":
    unittest.main()
