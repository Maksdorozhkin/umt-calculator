"""Тесты HTTP API: продукты, станки, простои, расчёт ленты, служебные маршруты."""
import unittest
from datetime import datetime

from tests.base import DbTestCase  # важно: импорт до app (задаёт тестовую БД)
import app as app_module  # noqa: E402


class ProductApiTests(DbTestCase):
    def payload(self, name="Стакан 250", cav=4, cycles=2.0, box=10, pallet=50):
        return {
            "name": name,
            "cavitations": cav,
            "cycles_per_minute": cycles,
            "pieces_per_box": box,
            "boxes_per_pallet": pallet,
        }

    def test_create_then_list(self):
        r = self.client.post("/api/products", json=self.payload())
        self.assertEqual(r.status_code, 200)
        body = r.get_json()
        self.assertTrue(body["success"])
        self.assertFalse(body["updated"])

        items = self.client.get("/api/products").get_json()
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["name"], "Стакан 250")
        self.assertEqual(items[0]["cavitations"], 4)

    def test_upsert_by_name(self):
        first = self.client.post("/api/products", json=self.payload()).get_json()
        second = self.client.post(
            "/api/products", json=self.payload(name="Стакан 250", cav=6)
        ).get_json()

        self.assertTrue(second["updated"])
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(
            self.client.get(f"/api/products/{first['id']}").get_json()["cavitations"], 6
        )

    def test_empty_name_rejected(self):
        r = self.client.post("/api/products", json=self.payload(name="   "))
        self.assertEqual(r.status_code, 400)
        self.assertFalse(r.get_json()["success"])
        self.assertEqual(app_module.Product.query.count(), 0)

    def test_numeric_strings_are_coerced(self):
        """Строки в числовых полях SQLAlchemy приводит к числам."""
        self.client.post(
            "/api/products",
            json=self.payload(cav="4", cycles="2.5", box="10", pallet="50"),
        )
        p = app_module.Product.query.one()
        self.assertEqual((p.cavitations, p.cycles_per_minute), (4, 2.5))

    @unittest.expectedFailure
    def test_missing_fields_return_400(self):
        """БАГ: нет обязательных полей → KeyError → 500 вместо 400."""
        r = self.client.post("/api/products", json={"name": "Без полей"})
        self.assertEqual(r.status_code, 400)

    @unittest.expectedFailure
    def test_non_positive_values_rejected(self):
        """БАГ: pieces_per_box=0 проходит, потом /api/calculate падает (ZeroDivisionError)."""
        r = self.client.post("/api/products", json=self.payload(box=0))
        self.assertEqual(r.status_code, 400)

        self.assign(1, app_module.Product.query.one().id)
        self.assertEqual(self.client.get("/api/calculate/1").status_code, 400)

    def test_get_missing_product_404(self):
        self.assertEqual(self.client.get("/api/products/999").status_code, 404)

    def test_new_fields_saved_and_returned(self):
        """Пакет/вкладыш, отходность и средний вес сохраняются и отдаются API."""
        payload = {
            **self.payload(),
            "packets_per_box": 4,
            "waste_percent": 7.5,
            "avg_weight": 12.3,
        }
        created = self.client.post("/api/products", json=payload).get_json()

        item = self.client.get(f"/api/products/{created['id']}").get_json()
        self.assertEqual(item["packets_per_box"], 4)
        self.assertEqual(item["waste_percent"], 7.5)
        self.assertEqual(item["avg_weight"], 12.3)

        listed = self.client.get("/api/products").get_json()[0]
        self.assertEqual(listed["waste_percent"], 7.5)

    def test_old_client_upsert_keeps_new_fields(self):
        """Upsert без новых ключей (старый клиент / офлайн-очередь) их не затирает."""
        created = self.client.post(
            "/api/products",
            json={**self.payload(), "waste_percent": 5.0, "avg_weight": 20.0},
        ).get_json()
        self.client.post("/api/products", json=self.payload(cav=6))

        item = self.client.get(f"/api/products/{created['id']}").get_json()
        self.assertEqual(item["cavitations"], 6)
        self.assertEqual(item["waste_percent"], 5.0)
        self.assertEqual(item["avg_weight"], 20.0)

    def test_empty_new_fields_are_null(self):
        """Пустые значения новых полей сохраняются как null."""
        self.client.post(
            "/api/products",
            json={
                **self.payload(),
                "packets_per_box": "",
                "waste_percent": "",
                "avg_weight": "",
            },
        )
        item = self.client.get("/api/products").get_json()[0]
        self.assertIsNone(item["packets_per_box"])
        self.assertIsNone(item["waste_percent"])
        self.assertIsNone(item["avg_weight"])

    def test_size_fields_saved_and_normalized(self):
        """Размеры короба/пакета сохраняются; русская «х» и пробелы нормализуются."""
        created = self.client.post(
            "/api/products",
            json={**self.payload(), "box_size": "600х390 х 430", "bag_size": "420х1100"},
        ).get_json()

        item = self.client.get(f"/api/products/{created['id']}").get_json()
        self.assertEqual(item["box_size"], "600x390x430")
        self.assertEqual(item["bag_size"], "420x1100")

    def test_rename_product_keeps_id(self):
        """Редактирование с old_name меняет имя, id и привязки станков остаются."""
        first = self.client.post("/api/products", json=self.payload()).get_json()
        self.assign(1, first["id"])

        second = self.client.post(
            "/api/products",
            json={**self.payload(name="Стакан 500", cav=6), "old_name": "Стакан 250"},
        ).get_json()

        self.assertTrue(second["updated"])
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(app_module.Product.query.count(), 1)
        self.assertEqual(
            self.client.get(f"/api/products/{first['id']}").get_json()["name"],
            "Стакан 500",
        )
        self.assertEqual(
            self.client.get("/api/machine/1/product").get_json()["name"], "Стакан 500"
        )

    def test_rename_to_existing_name_rejected(self):
        """Переименование в занятое имя отклоняется, запись не меняется."""
        self.client.post("/api/products", json=self.payload(name="А"))
        b = self.client.post("/api/products", json=self.payload(name="Б")).get_json()

        r = self.client.post(
            "/api/products", json={**self.payload(name="А"), "old_name": "Б"}
        )
        self.assertEqual(r.status_code, 400)
        self.assertFalse(r.get_json()["success"])
        self.assertEqual(app_module.Product.query.get(b["id"]).name, "Б")

    def test_machine_product_includes_new_fields(self):
        p = self.make_product()
        p.packets_per_box = 2
        p.waste_percent = 3.5
        p.avg_weight = 15.0
        app_module.db.session.commit()
        self.assign(5, p.id)

        body = self.client.get("/api/machine/5/product").get_json()
        self.assertEqual(body["packets_per_box"], 2)
        self.assertEqual(body["waste_percent"], 3.5)
        self.assertEqual(body["avg_weight"], 15.0)

    def test_delete_removes_machine_links(self):
        p = self.make_product()
        self.assign(3, p.id)

        r = self.client.delete(f"/api/products/{p.id}")
        self.assertTrue(r.get_json()["success"])
        self.assertEqual(app_module.Product.query.count(), 0)
        self.assertEqual(app_module.MachineProduct.query.count(), 0)

    def test_delete_missing_product_404(self):
        r = self.client.delete("/api/products/999")
        self.assertEqual(r.status_code, 404)
        self.assertFalse(r.get_json()["success"])


class MachineApiTests(DbTestCase):
    def test_assign_and_read(self):
        p = self.make_product()
        r = self.client.post("/api/machine/1/product", json={"product_id": p.id})
        self.assertTrue(r.get_json()["success"])

        body = self.client.get("/api/machine/1/product").get_json()
        self.assertEqual(body["id"], p.id)
        self.assertEqual(body["name"], p.name)

    def test_reassign_overwrites(self):
        p1 = self.make_product(name="A")
        p2 = self.make_product(name="B")
        self.client.post("/api/machine/2/product", json={"product_id": p1.id})
        self.client.post("/api/machine/2/product", json={"product_id": p2.id})

        self.assertEqual(app_module.MachineProduct.query.count(), 1)
        self.assertEqual(
            self.client.get("/api/machine/2/product").get_json()["id"], p2.id
        )

    def test_unassign(self):
        p = self.make_product()
        self.assign(4, p.id)
        self.client.post("/api/machine/4/product", json={"product_id": None})
        self.assertIn("error", self.client.get("/api/machine/4/product").get_json())

    def test_no_product_assigned(self):
        self.assertIn("error", self.client.get("/api/machine/7/product").get_json())


class CalculateApiTests(DbTestCase):
    def test_calculate_uses_shift_and_downtime(self):
        """NOW=12:00 → 470 мин; активный простой отнимает 3 минуты хвоста."""
        p = self.make_product(cavitations=4, cycles=2.0)
        self.assign(1, p.id)
        self.add_downtime(1, datetime(2025, 6, 15, 11, 56), 7, "roller_7")

        body = self.client.get("/api/calculate/1").get_json()
        self.assertEqual((body["pallets"], body["boxes"], body["pieces"]), (7, 23, 6))
        self.assertEqual(body["product_name"], p.name)

    def test_calculate_without_product(self):
        self.assertIn("error", self.client.get("/api/calculate/5").get_json())


class DowntimeApiTests(DbTestCase):
    def test_post_with_client_id_is_idempotent(self):
        """Повтор POST с тем же клиентским id (офлайн-очередь) не дублирует простой."""
        payload = {
            "id": 1766000000123,
            "machine_id": 1,
            "downtime_type": "custom",
            "duration_minutes": 10,
            "note": "",
        }
        r1 = self.client.post("/api/downtime", json=payload)
        r2 = self.client.post("/api/downtime", json=payload)
        self.assertEqual(r1.get_json()["id"], payload["id"])
        self.assertEqual(r2.get_json()["id"], payload["id"])
        self.assertEqual(app_module.DowntimeLog.query.count(), 1)

    def test_roller_is_logged_as_already_finished(self):
        """Для roller_7 timestamp ставится в прошлое → простой сразу «завершён»."""
        r = self.client.post(
            "/api/downtime",
            json={"machine_id": 1, "downtime_type": "roller_7",
                  "duration_minutes": 7, "note": "замена"},
        )
        self.assertTrue(r.get_json()["success"])

        item = self.client.get("/api/downtime/machine/1").get_json()[0]
        self.assertEqual(datetime.fromisoformat(item["timestamp"]),
                         datetime(2025, 6, 15, 11, 53))
        self.assertFalse(item["is_future"])

    def test_custom_downtime_keeps_current_time(self):
        self.client.post(
            "/api/downtime",
            json={"machine_id": 1, "downtime_type": "custom",
                  "duration_minutes": 25, "note": "обед"},
        )
        item = self.client.get("/api/downtime/machine/1").get_json()[0]
        self.assertEqual(datetime.fromisoformat(item["timestamp"]),
                         datetime(2025, 6, 15, 12, 0))
        self.assertTrue(item["is_future"])

    def test_sorted_desc_by_time(self):
        self.add_downtime(1, datetime(2025, 6, 15, 9, 0), 10)
        self.add_downtime(1, datetime(2025, 6, 15, 11, 0), 10)
        items = self.client.get("/api/downtime/machine/1").get_json()
        self.assertEqual([i["duration_minutes"] for i in items], [10, 10])
        self.assertLess(items[1]["timestamp"], items[0]["timestamp"])

    def test_old_records_are_cleaned_up(self):
        """Записи до начала предыдущей смены (07:50) удаляются из БД."""
        stale = self.add_downtime(1, datetime(2025, 6, 15, 7, 0), 10)
        dead_zone = self.add_downtime(1, datetime(2025, 6, 15, 7, 45), 10)
        current = self.add_downtime(1, datetime(2025, 6, 15, 8, 5), 10)

        items = self.client.get("/api/downtime/machine/1").get_json()
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["id"], current.id)

        ids = [r.id for r in app_module.DowntimeLog.query.all()]
        self.assertNotIn(stale.id, ids)
        self.assertNotIn(dead_zone.id, ids)

    def test_cleanup_does_not_touch_other_machines(self):
        other = self.add_downtime(2, datetime(2025, 6, 15, 7, 0), 10)
        self.client.get("/api/downtime/machine/1")
        self.assertIsNotNone(app_module.db.session.get(app_module.DowntimeLog, other.id))

    def test_delete(self):
        d = self.add_downtime(1, datetime(2025, 6, 15, 10, 0), 10)
        r = self.client.delete(f"/api/downtime/{d.id}")
        self.assertTrue(r.get_json()["success"])
        self.assertEqual(app_module.DowntimeLog.query.count(), 0)

    def test_delete_missing_404(self):
        r = self.client.delete("/api/downtime/999")
        self.assertEqual(r.status_code, 404)
        self.assertFalse(r.get_json()["success"])


class TapeApiTests(DbTestCase):
    def test_pieces_to_tape(self):
        """10 г × 1000 шт = 10 кг чистого; 10% отхода; коэф. 1.05."""
        r = self.client.post(
            "/api/tape-calculation",
            json={"avg_weight": 10, "waste_percent": 10, "required_pieces": 1000},
        )
        body = r.get_json()
        self.assertEqual(body["tape_needed"], 11.67)
        self.assertEqual(body["droblenka_output"], 1.67)
        self.assertEqual(body["tape_plus_10"], 12.83)
        self.assertEqual(app_module.TapeCalculation.query.count(), 1)

    def test_tape_to_pieces(self):
        r = self.client.post(
            "/api/tape-calculation",
            json={"avg_weight": 10, "waste_percent": 10, "tape_available": 11.67},
        )
        body = r.get_json()
        self.assertEqual(body["pieces_possible"], 1000)
        self.assertEqual(body["droblenka_output"], 1.67)

    def test_zero_waste(self):
        r = self.client.post(
            "/api/tape-calculation",
            json={"avg_weight": 100, "waste_percent": 0, "required_pieces": 100},
        )
        # 10 кг чистого × 1.05 = 10.5 кг, дробленка 0.5 кг, +10% = 11.55
        self.assertEqual(r.get_json()["tape_needed"], 10.5)
        self.assertEqual(r.get_json()["droblenka_output"], 0.5)
        self.assertEqual(r.get_json()["tape_plus_10"], 11.55)

    def test_missing_both_params_400(self):
        r = self.client.post(
            "/api/tape-calculation", json={"avg_weight": 10, "waste_percent": 10}
        )
        self.assertEqual(r.status_code, 400)

    def test_invalid_numbers_currently_return_500(self):
        """ТЕКУЩЕЕ поведение: невалидные числа → 500 (после валидации должно быть 400)."""
        r = self.client.post(
            "/api/tape-calculation",
            json={"avg_weight": "abc", "waste_percent": 10, "required_pieces": 10},
        )
        self.assertEqual(r.status_code, 500)
        self.assertFalse(r.get_json()["success"])


class RouteSheetApiTests(DbTestCase):
    def test_get_creates_first_sheet(self):
        body = self.client.get("/api/sheets").get_json()
        self.assertEqual(len(body), 1)
        self.assertEqual(body[0]["number"], 1)

    def test_post_with_client_id_is_idempotent(self):
        self.client.get("/api/sheets")  # создаёт М-1
        r1 = self.client.post("/api/sheets", json={"id": 1234567890123}).get_json()
        self.assertEqual(r1["id"], 1234567890123)
        self.assertEqual(r1["number"], 2)  # М-1 уже занят
        r2 = self.client.post("/api/sheets", json={"id": 1234567890123}).get_json()
        self.assertEqual(r2["id"], 1234567890123)
        self.assertEqual(app_module.RouteSheet.query.count(), 2)

    def test_number_increments(self):
        self.client.get("/api/sheets")
        r = self.client.post("/api/sheets", json={}).get_json()
        self.assertEqual(r["number"], 2)

    def test_patch_fields(self):
        sheet = self.client.get("/api/sheets").get_json()[0]
        p = self.make_product()
        body = self.client.patch(
            f"/api/sheets/{sheet['id']}",
            json={"product_id": p.id, "required_qty": 50000},
        ).get_json()
        self.assertEqual(body["product_id"], p.id)
        self.assertEqual(body["product_name"], p.name)
        self.assertEqual(body["required_qty"], 50000)
        # required_qty можно сбросить
        body = self.client.patch(
            f"/api/sheets/{sheet['id']}", json={"required_qty": None}
        ).get_json()
        self.assertIsNone(body["required_qty"])

    def test_patch_run_times(self):
        sheet = self.client.get("/api/sheets").get_json()[0]
        body = self.client.patch(
            f"/api/sheets/{sheet['id']}",
            json={"started_at": "2025-06-15T14:30"},
        ).get_json()
        self.assertEqual(body["started_at"], "2025-06-15T14:30:00")
        self.assertIsNone(body["stopped_at"])
        body = self.client.patch(
            f"/api/sheets/{sheet['id']}",
            json={"stopped_at": "2025-06-15T18:15"},
        ).get_json()
        self.assertEqual(body["started_at"], "2025-06-15T14:30:00")
        self.assertEqual(body["stopped_at"], "2025-06-15T18:15:00")
        # запуск/остановку можно сбросить — лист снова работает всю смену
        body = self.client.patch(
            f"/api/sheets/{sheet['id']}",
            json={"started_at": None, "stopped_at": ""},
        ).get_json()
        self.assertIsNone(body["started_at"])
        self.assertIsNone(body["stopped_at"])

    def test_patch_run_time_invalid_400(self):
        sheet = self.client.get("/api/sheets").get_json()[0]
        r = self.client.patch(
            f"/api/sheets/{sheet['id']}", json={"started_at": "не время"}
        )
        self.assertEqual(r.status_code, 400)

    def test_index_renders_run_state_highlighted(self):
        """Подсветка запуска/стопа — сразу в серверном HTML, чтобы после
        перезагрузки не зависеть от ответа /api/sheets (SW-кэш, слабый сеть)."""
        sheet = self.client.get("/api/sheets").get_json()[0]
        self.client.patch(
            f"/api/sheets/{sheet['id']}",
            json={"started_at": "2025-06-15T14:30", "stopped_at": "2025-06-15T18:15"},
        )
        html = self.client.get("/").get_data(as_text=True)
        self.assertIn("start-btn set", html)
        self.assertIn("stop-btn set", html)
        self.assertIn("run-status-start set", html)
        self.assertIn("run-status-stop set", html)
        self.assertIn("с 14:30", html)
        self.assertIn("в 18:15", html)
        # вкладка остановленного листа — красная (класс .stopped)
        self.assertIn('class="tab-btn active stopped"', html)

    def test_delete_keeps_downtime_history(self):
        sheet = self.client.get("/api/sheets").get_json()[0]
        self.add_downtime(sheet["id"], datetime(2025, 6, 15, 10, 0), 10)
        r = self.client.delete(f"/api/sheets/{sheet['id']}")
        self.assertTrue(r.get_json()["success"])
        self.assertEqual(app_module.RouteSheet.query.count(), 0)
        self.assertEqual(app_module.DowntimeLog.query.count(), 1)

    def test_delete_missing_404(self):
        r = self.client.delete("/api/sheets/999999")
        self.assertEqual(r.status_code, 404)


class MiscRoutesTests(DbTestCase):
    def test_index_renders_route_sheet_and_day_theme(self):
        html = self.client.get("/").get_data(as_text=True)
        # М-1 создаётся автоматически, панель рендерится по номеру листа
        self.assertIn("М-1", html)
        self.assertIn("Лист М-", html)
        self.assertIn("addSheetBtn", html)
        # плитка «⏳ По плану» (время выпуска планового количества)
        self.assertIn("planTimeBar", html)
        self.assertNotIn("total-downtime-bar", html)
        # обратный расчёт «⏱ За время» (поля ч/мин в шапке + строка результата)
        self.assertIn("calcHours", html)
        self.assertIn("calcMinutes", html)
        self.assertIn("calcTimeBar", html)
        # поиск по справочнику во вкладке «Справочник»
        self.assertIn("referenceSearch", html)
        # ряды кнопок листа (Сбросить|Сохранить, Заказ на смену|Посчитать)
        self.assertIn("sheet-actions", html)
        self.assertNotIn("order-panel", html)
        # запуск/остановка листа в работу (поля ч/мин + кнопки)
        self.assertIn("startHours", html)
        self.assertIn("stopHours", html)
        self.assertIn("start-btn", html)
        self.assertIn("stop-btn", html)
        # индикатор несохранённых офлайн-запросов
        self.assertIn("syncBadge", html)
        # NOW = 12:00 → дневная смена → светлая тема
        self.assertIn('data-theme="light"', html)
        self.assertIn("Дневная", html)

    def test_index_uses_night_theme_for_night_shift(self):
        self.set_now(datetime(2025, 6, 15, 23, 0))
        html = self.client.get("/").get_data(as_text=True)
        self.assertIn('data-theme="dark"', html)
        self.assertIn("Ночная", html)

    def test_service_worker_headers(self):
        r = self.client.get("/sw.js")
        self.assertEqual(r.status_code, 200)
        self.assertIn("application/javascript", r.headers["Content-Type"])
        self.assertIn("no-cache", r.headers["Cache-Control"])

    def test_manifest_content_type(self):
        r = self.client.get("/manifest.json")
        self.assertEqual(r.status_code, 200)
        self.assertIn("manifest", r.headers["Content-Type"])

    def test_about_page(self):
        r = self.client.get("/about")
        self.assertEqual(r.status_code, 200)
        self.assertIn("UMT", r.get_data(as_text=True))

    def test_reset_database(self):
        self.make_product()
        self.add_downtime(1, datetime(2025, 6, 15, 10, 0), 10)
        r = self.client.post("/api/reset-database")
        self.assertTrue(r.get_json()["success"])
        for model in (app_module.Product, app_module.DowntimeLog,
                      app_module.MachineProduct, app_module.TapeCalculation,
                      app_module.RouteSheet):
            self.assertEqual(model.query.count(), 0)


if __name__ == "__main__":
    unittest.main()
