"""Тесты get_current_shift(): границы смен и смещение −10 минут."""
import unittest
from datetime import datetime, timedelta

from tests.base import DbTestCase  # важно: импорт до app (задаёт тестовую БД)
import app as app_module  # noqa: E402


class ShiftTests(DbTestCase):
    def check(self, now):
        self.set_now(now)
        return app_module.get_current_shift()

    def test_day_shift(self):
        shift_type, end = self.check(datetime(2025, 6, 15, 12, 0))
        self.assertEqual(shift_type, "day")
        self.assertEqual(end, datetime(2025, 6, 15, 19, 50))

    def test_day_shift_start(self):
        shift_type, end = self.check(datetime(2025, 6, 15, 8, 0))
        self.assertEqual((shift_type, end), ("day", datetime(2025, 6, 15, 19, 50)))

    def test_night_before_boundary(self):
        """19:59 — ещё дневная смена."""
        shift_type, end = self.check(datetime(2025, 6, 15, 19, 59))
        self.assertEqual((shift_type, end), ("day", datetime(2025, 6, 15, 19, 50)))

    def test_night_start_same_day_evening(self):
        """20:00 — ночная, конец завтра в 08:00 − 10 мин."""
        shift_type, end = self.check(datetime(2025, 6, 15, 20, 0))
        self.assertEqual(shift_type, "night")
        self.assertEqual(end, datetime(2025, 6, 16, 7, 50))

    def test_night_after_midnight(self):
        shift_type, end = self.check(datetime(2025, 6, 16, 3, 30))
        self.assertEqual(shift_type, "night")
        self.assertEqual(end, datetime(2025, 6, 16, 7, 50))

    def test_night_end_boundary(self):
        """07:59 — ещё ночная."""
        shift_type, end = self.check(datetime(2025, 6, 16, 7, 59))
        self.assertEqual((shift_type, end), ("night", datetime(2025, 6, 16, 7, 50)))

    def test_month_rollover(self):
        """20:30 31.05 → конец 01.06 07:50 (переход через месяц)."""
        shift_type, end = self.check(datetime(2025, 5, 31, 20, 30))
        self.assertEqual(shift_type, "night")
        self.assertEqual(end, datetime(2025, 6, 1, 7, 50))

    def test_year_rollover(self):
        shift_type, end = self.check(datetime(2025, 12, 31, 23, 59))
        self.assertEqual(shift_type, "night")
        self.assertEqual(end, datetime(2026, 1, 1, 7, 50))

    def test_shift_length_is_11h50m(self):
        """Смещение −10 мин даёт длительность «рабочего окна» 11 ч 50 мин."""
        _, end = self.check(datetime(2025, 6, 15, 12, 0))
        start = end - timedelta(hours=11, minutes=50)
        self.assertEqual(start, datetime(2025, 6, 15, 8, 0))


if __name__ == "__main__":
    unittest.main()
