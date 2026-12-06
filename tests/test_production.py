"""Тесты calculate_production(): прогноз выпуска с учётом простоев."""
import math
import unittest
from datetime import datetime

from tests.base import DbTestCase  # важно: импорт до app (задаёт тестовую БД)
import app as app_module  # noqa: E402

# NOW = 12:00 → дневная смена, конец 19:50 → осталось 470 минут.
REMAINING = 470.0


class CalculateProductionTests(DbTestCase):
    def test_no_downtime(self):
        p = self.make_product(cavitations=4, cycles=2.0,
                              pieces_per_box=10, boxes_per_pallet=50)
        # 470 × 2 × 4 = 3760 шт → 7 паллет (3500) + 26 коробок + 0 шт
        self.assertEqual(app_module.calculate_production(p, 1), (7, 26, 0))

    def test_finished_downtime_is_not_subtracted(self):
        """Завершённый простой (закончился ровно «сейчас») не вычитается."""
        p = self.make_product(cavitations=4, cycles=2.0)
        self.add_downtime(1, datetime(2025, 6, 15, 11, 53), 7, "roller_7")
        self.assertEqual(app_module.calculate_production(p, 1), (7, 26, 0))

    def test_active_downtime_subtracts_only_tail(self):
        """Простой 11:56 + 7 мин = конец 12:03 → вычитается только 3 минуты."""
        p = self.make_product(cavitations=4, cycles=2.0)
        self.add_downtime(1, datetime(2025, 6, 15, 11, 56), 7, "roller_7")
        # 467 × 8 = 3736 шт → 7 паллет (3500) + 23 коробки + 6 шт
        self.assertEqual(app_module.calculate_production(p, 1), (7, 23, 6))

    def test_future_downtime_is_ignored(self):
        p = self.make_product(cavitations=4, cycles=2.0)
        self.add_downtime(1, datetime(2025, 6, 15, 13, 0), 15, "custom")
        self.assertEqual(app_module.calculate_production(p, 1), (7, 26, 0))

    def test_only_latest_downtime_matters(self):
        """Старый завершённый простой игнорируется, считается только самый свежий."""
        p = self.make_product(cavitations=4, cycles=2.0)
        self.add_downtime(1, datetime(2025, 6, 15, 9, 0), 30, "custom")   # завершён
        self.add_downtime(1, datetime(2025, 6, 15, 11, 58), 5, "roller_7")  # активен, хвост 3 мин
        self.assertEqual(app_module.calculate_production(p, 1), (7, 23, 6))

    def test_downtime_from_other_machine_ignored(self):
        p = self.make_product(cavitations=4, cycles=2.0)
        self.add_downtime(2, datetime(2025, 6, 15, 11, 56), 7, "roller_7")
        self.assertEqual(app_module.calculate_production(p, 1), (7, 26, 0))

    def test_shift_already_ended(self):
        p = self.make_product(cavitations=4, cycles=2.0)
        self.set_now(datetime(2025, 6, 15, 19, 55))  # конец смены был в 19:50
        self.assertEqual(app_module.calculate_production(p, 1), (0, 0, 0))

    def test_long_active_downtime_leaves_little_time(self):
        """Простой закончится в 19:20 → остаётся 30 минут работы."""
        p = self.make_product(cavitations=2, cycles=1.0,
                              pieces_per_box=10, boxes_per_pallet=50)
        self.add_downtime(1, datetime(2025, 6, 15, 11, 0), 500, "custom")
        # 30 × 1 × 2 = 60 шт → 0 паллет, 6 коробок
        self.assertEqual(app_module.calculate_production(p, 1), (0, 6, 0))

    def test_downtime_swallowing_whole_shift(self):
        p = self.make_product(cavitations=4, cycles=2.0)
        self.add_downtime(1, datetime(2025, 6, 15, 11, 59), 600, "custom")
        self.assertEqual(app_module.calculate_production(p, 1), (0, 0, 0))

    def test_cascade_pallets_boxes_pieces(self):
        """Мелкая тара: 3 шт/коробка, 2 коробки/паллета (паллета = 6 шт)."""
        p = self.make_product(cavitations=1, cycles=1.0,
                              pieces_per_box=3, boxes_per_pallet=2)
        # 470 шт → 78 паллет (468) + 0 коробок + 2 шт
        self.assertEqual(app_module.calculate_production(p, 1), (78, 0, 2))

    def test_pieces_are_floored(self):
        p = self.make_product(cavitations=1, cycles=2.5,
                              pieces_per_box=10, boxes_per_pallet=50)
        # 470 × 2.5 = 1175 шт → 2 паллет (1000) + 17 коробок + 5 шт
        self.assertEqual(app_module.calculate_production(p, 1), (2, 17, 5))

    def test_result_is_integral(self):
        p = self.make_product(cavitations=3, cycles=0.7)
        pallets, boxes, pieces = app_module.calculate_production(p, 1)
        for value in (pallets, boxes, pieces):
            self.assertIsInstance(value, int)
        self.assertLess(pieces, p.pieces_per_box)
        self.assertLess(boxes, p.boxes_per_pallet)

        # ожидаемое число штук — по той же формуле и в том же порядке, что в app.py
        expected = math.floor(REMAINING * p.cycles_per_minute * p.cavitations)
        capacity = p.pieces_per_box * p.boxes_per_pallet
        total = pallets * capacity + boxes * p.pieces_per_box + pieces
        self.assertEqual(total, expected)


if __name__ == "__main__":
    unittest.main()
