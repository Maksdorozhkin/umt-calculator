"""Общая инфраструктура тестов: отдельная БД и фиксированные часы."""
import os
import sys
import unittest
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from unittest import mock

from tests import TEST_DB  # задаёт UMT_DATABASE_URL до импорта app

import app as app_module


class FrozenDatetime(datetime):
    """Подмена datetime для app.get_current_shift()/calculate_production()."""

    _frozen = None

    @classmethod
    def now(cls, tz=None):
        if cls._frozen is None:
            raise RuntimeError("Часы не установлены: вызовите set_now()")
        return cls._frozen


class DbTestCase(unittest.TestCase):
    """БД — отдельный файл в temp, время — под контролем теста."""

    NOW = datetime(2025, 6, 15, 12, 0, 0)  # дневная смена, 470 мин до конца

    def setUp(self):
        with app_module.app.app_context():
            url = str(app_module.db.engine.url)
        if "umt-test-db" not in url:
            raise RuntimeError(f"Тесты указывают не на тестовую БД: {url}")

        self._clock = mock.patch.object(app_module, "datetime", FrozenDatetime)
        self._clock.start()
        FrozenDatetime._frozen = self.NOW

        self._ctx = app_module.app.app_context()
        self._ctx.push()
        app_module.db.drop_all()
        app_module.db.create_all()

        self.client = app_module.app.test_client()

    def tearDown(self):
        app_module.db.session.remove()
        self._ctx.pop()
        self._clock.stop()
        FrozenDatetime._frozen = None

    # ── помощь ────────────────────────────────────────────────
    def set_now(self, dt):
        """Сместить «сейчас» на dt."""
        FrozenDatetime._frozen = dt
        return dt

    def make_product(self, name="Стакан 250", cavitations=4, cycles=2.0,
                     pieces_per_box=10, boxes_per_pallet=50):
        p = app_module.Product(
            name=name,
            cavitations=cavitations,
            cycles_per_minute=cycles,
            pieces_per_box=pieces_per_box,
            boxes_per_pallet=boxes_per_pallet,
        )
        app_module.db.session.add(p)
        app_module.db.session.commit()
        return p

    def assign(self, machine_id, product_id):
        mp = app_module.MachineProduct(machine_id=machine_id, product_id=product_id)
        app_module.db.session.add(mp)
        app_module.db.session.commit()
        return mp

    def add_downtime(self, machine_id, ts, duration, downtime_type="custom", note=""):
        d = app_module.DowntimeLog(
            machine_id=machine_id,
            downtime_type=downtime_type,
            duration_minutes=duration,
            timestamp=ts,
            note=note,
        )
        app_module.db.session.add(d)
        app_module.db.session.commit()
        return d
