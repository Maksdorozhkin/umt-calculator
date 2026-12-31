import markdown
import math
import os
import sqlite3
from datetime import datetime, timedelta

from flask import (
    Flask,
    jsonify,
    render_template,
    render_template_string,
    request,
    send_from_directory,
)
from flask_sqlalchemy import SQLAlchemy
from sqlalchemy.exc import IntegrityError, OperationalError

app = Flask(__name__)
# URI можно переопределить через окружение (тесты используют отдельную БД)
app.config["SQLALCHEMY_DATABASE_URI"] = os.environ.get(
    "UMT_DATABASE_URL", "sqlite:///production.db"
)
app.config["SQLALCHEMY_TRACK_MODIFICATIONS"] = False
app.config["SECRET_KEY"] = "production-calculator-2024"

db = SQLAlchemy(app)


# Модели базы данных
class Product(db.Model):
    """Общий справочник продукции"""

    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(100), nullable=False, unique=True)
    cavitations = db.Column(db.Integer, nullable=False)
    cycles_per_minute = db.Column(db.Float, nullable=False)
    pieces_per_box = db.Column(db.Integer, nullable=False)
    boxes_per_pallet = db.Column(db.Integer, nullable=False)
    # Новые поля справочника (могут быть пустыми у старых записей)
    packets_per_box = db.Column(db.Integer)  # пакет/вкладыш в коробе, шт
    waste_percent = db.Column(db.Float)  # отходность, %
    avg_weight = db.Column(db.Float)  # средний вес изделия, г
    box_size = db.Column(db.String(30))  # размер короба, мм (600x390x430)
    bag_size = db.Column(db.String(30))  # размер пакета, мм (420x1100)
    created_at = db.Column(db.DateTime, default=datetime.now)


class MachineProduct(db.Model):
    """Связь машины с текущим продуктом"""

    id = db.Column(db.Integer, primary_key=True)
    machine_id = db.Column(db.Integer, nullable=False, unique=True)
    product_id = db.Column(db.Integer, db.ForeignKey("product.id"), nullable=True)


class DowntimeLog(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    machine_id = db.Column(db.Integer, nullable=False)
    downtime_type = db.Column(db.String(50), nullable=False)
    duration_minutes = db.Column(db.Integer, nullable=False)
    timestamp = db.Column(db.DateTime, default=datetime.now)
    note = db.Column(db.String(200), default="")


class TapeCalculation(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    avg_weight = db.Column(db.Float, nullable=False)
    waste_percent = db.Column(db.Float, nullable=False)
    required_pieces = db.Column(db.Integer, nullable=False)
    result_tape = db.Column(db.Float, nullable=False)
    result_tape_plus_10 = db.Column(db.Float, nullable=False)
    timestamp = db.Column(db.DateTime, default=datetime.now)


class RouteSheet(db.Model):
    """Маршрутный лист смены.

    id выдаёт клиент (Date.now-based, < 2^53) — это позволяет ставить простои
    на лист до подтверждения его создания сервером. Номер М-N выдаёт сервер
    (max+1 в рамках смены), чтобы два телефона не создали лист с одним номером.
    """

    id = db.Column(db.Integer, primary_key=True)
    shift_start = db.Column(db.DateTime, nullable=False, index=True)
    number = db.Column(db.Integer, nullable=False)
    product_id = db.Column(db.Integer, db.ForeignKey("product.id"), nullable=True)
    required_qty = db.Column(db.Integer)  # «Кол-во, шт» плана листа
    # Запуск/остановка листа в работу (этап 1). NULL — работает всю смену.
    started_at = db.Column(db.DateTime, nullable=True)
    stopped_at = db.Column(db.DateTime, nullable=True)
    __table_args__ = (db.UniqueConstraint("shift_start", "number"),)


MACHINES = [1, 2, 3, 4, 5, 6, 7]

def normalize_size(value):
    """Приводит размер к виду 600x390x430: убирает пробелы, русскую «х» -> «x».

    Размеры вводят с телефона вручную, нормализация нужна, чтобы строки
    можно было парсить при дальнейших расчётах.
    """
    s = str(value).strip().replace(" ", "")
    return s.replace("х", "x").replace("Х", "x")


# Необязательные поля продукта: имя -> приведение типа
PRODUCT_OPTIONAL_FIELDS = {
    "packets_per_box": int,
    "waste_percent": float,
    "avg_weight": float,
    "box_size": normalize_size,
    "bag_size": normalize_size,
}


def product_to_dict(product):
    """Единая сериализация продукта для всех API-ответов."""
    return {
        "id": product.id,
        "name": product.name,
        "cavitations": product.cavitations,
        "cycles_per_minute": product.cycles_per_minute,
        "pieces_per_box": product.pieces_per_box,
        "boxes_per_pallet": product.boxes_per_pallet,
        "packets_per_box": product.packets_per_box,
        "waste_percent": product.waste_percent,
        "avg_weight": product.avg_weight,
        "box_size": product.box_size,
        "bag_size": product.bag_size,
    }


def ensure_product_columns():
    """Добавляет новые колонки к существующей таблице product (SQLite).

    db.create_all() создаёт только отсутствующие таблицы и не меняет
    уже существующие, поэтому старые БД обновляются через ALTER TABLE.
    """
    desired = {
        "packets_per_box": "INTEGER",
        "waste_percent": "REAL",
        "avg_weight": "REAL",
        "box_size": "VARCHAR(30)",
        "bag_size": "VARCHAR(30)",
    }
    with db.engine.begin() as conn:
        rows = conn.exec_driver_sql("PRAGMA table_info(product)").fetchall()
        existing = {row[1] for row in rows}
        for column, sql_type in desired.items():
            if column not in existing:
                try:
                    conn.exec_driver_sql(
                        f"ALTER TABLE product ADD COLUMN {column} {sql_type}"
                    )
                except OperationalError:
                    # колонку добавил параллельный воркер — повторяем не нужно
                    pass


def ensure_sheet_columns():
    """Добавляет колонки started_at/stopped_at к таблице route_sheet (SQLite).

    db.create_all() не меняет существующие таблицы, поэтому старые БД
    обновляются через ALTER TABLE.
    """
    desired = {
        "started_at": "DATETIME",
        "stopped_at": "DATETIME",
    }
    with db.engine.begin() as conn:
        rows = conn.exec_driver_sql("PRAGMA table_info(route_sheet)").fetchall()
        existing = {row[1] for row in rows}
        for column, sql_type in desired.items():
            if column not in existing:
                try:
                    conn.exec_driver_sql(
                        f"ALTER TABLE route_sheet ADD COLUMN {column} {sql_type}"
                    )
                except OperationalError:
                    pass


# Таблицы и миграция схемы выполняются при импорте модуля: так они гарантированно
# работают при любом способе запуска (python app.py, gunicorn, systemd),
# а не только в блоке __main__.
with app.app_context():
    db.create_all()
    ensure_product_columns()
    ensure_sheet_columns()


def get_current_shift():
    """Определяет текущую смену (День/Ночь) и рассчитывает время окончания с учетом смещения в -10 минут."""
    now = datetime.now()
    BOUNDARY_HOUR = 20  # Конец дня / начало ночи (20:00)
    SHIFT_END_ADJUSTMENT = timedelta(minutes=10)

    hour = now.hour

    if 8 <= hour < BOUNDARY_HOUR:
        # Дневная смена: началась сегодня в 08:00, закончится сегодня в 20:00
        shift_type = "day"
        target_end = now.replace(hour=BOUNDARY_HOUR, minute=0, second=0, microsecond=0)
    else:
        # Ночная смена
        shift_type = "night"
        if hour >= BOUNDARY_HOUR:
            # Время от 20:00 до 23:59. Смена закончится ЗАВТРА в 08:00.
            # Используем timedelta(days=1) вместо now.day + 1, чтобы не сломать конец месяца
            tomorrow = now + timedelta(days=1)
            target_end = tomorrow.replace(hour=8, minute=0, second=0, microsecond=0)
        else:
            # Время от 00:00 до 07:59 (ваше "под утро"). Смена закончится СЕГОДНЯ в 08:00.
            target_end = now.replace(hour=8, minute=0, second=0, microsecond=0)

    shift_end = target_end - SHIFT_END_ADJUSTMENT
    return shift_type, shift_end


def get_shift_start():
    """Начало текущей смены (08:00 или 20:00) — ключ смены для маршрутных листов."""
    now = datetime.now()
    if 8 <= now.hour < 20:
        return now.replace(hour=8, minute=0, second=0, microsecond=0)
    if now.hour >= 20:
        return now.replace(hour=20, minute=0, second=0, microsecond=0)
    return (now - timedelta(days=1)).replace(hour=20, minute=0, second=0, microsecond=0)


def sheet_to_dict(sheet):
    """Единая сериализация маршрутного листа."""
    product = db.session.get(Product, sheet.product_id) if sheet.product_id else None
    return {
        "id": sheet.id,
        "number": sheet.number,
        "product_id": sheet.product_id,
        "product_name": product.name if product else None,
        "required_qty": sheet.required_qty,
        "started_at": sheet.started_at.isoformat() if sheet.started_at else None,
        "stopped_at": sheet.stopped_at.isoformat() if sheet.stopped_at else None,
    }


def ensure_first_sheet(shift_start):
    """Гарантирует наличие М-1 в начале смены.

    Два телефона могут открыть главную одновременно — unique(shift_start, number)
    тогда ловит гонку, и вторая вставка молча откатывается.
    """
    if RouteSheet.query.filter_by(shift_start=shift_start).first():
        return
    try:
        create_sheet(shift_start)
    except IntegrityError:
        db.session.rollback()


def create_sheet(shift_start, sheet_id=None):
    """Создаёт лист смены с следующим свободным номером (max+1)."""
    max_number = (
        db.session.query(db.func.max(RouteSheet.number))
        .filter(RouteSheet.shift_start == shift_start)
        .scalar()
        or 0
    )
    sheet = RouteSheet(shift_start=shift_start, number=max_number + 1)
    if sheet_id is not None:
        sheet.id = sheet_id
    db.session.add(sheet)
    db.session.commit()
    return sheet


def calculate_production(product, machine_id):
    """Рассчитывает прогноз выпуска со станка до конца смены.

    Учитывает только «хвост» текущей активной операции (замена ролика/телеги).
    Прошедшие простои игнорируются. Возвращает: (паллеты, коробки_остаток,
    штуки_остаток)
    """
    shift_type, shift_end = get_current_shift()
    now = datetime.now()

    # 1. Время до конца смены в минутах
    time_remaining = (shift_end - now).total_seconds() / 60
    if time_remaining <= 0:
        return 0, 0, 0

    # 2. Ищем самый свежий простой, который начался до или в текущий момент времени
    latest_downtime = (
        DowntimeLog.query.filter(
            DowntimeLog.machine_id == machine_id, DowntimeLog.timestamp <= now
        )
        .order_by(DowntimeLog.timestamp.desc())
        .first()
    )

    current_downtime_minutes = 0

    if latest_downtime and latest_downtime.duration_minutes:
        # Вычисляем время планового окончания текущего простоя
        downtime_end = latest_downtime.timestamp + timedelta(
            minutes=latest_downtime.duration_minutes
        )

        # Если операция ЕЩЕ ИДЕТ прямо сейчас (закончится в будущем)
        if downtime_end > now:
            # Вычитаем только остаток минут, который «откусывает» от будущего времени смены
            current_downtime_minutes = (downtime_end - now).total_seconds() / 60

    # 3. Чистое эффективное время работы
    effective_time = max(0.0, time_remaining - current_downtime_minutes)

    # 4. Точный каскадный расчет штук, коробок и паллет (без float-ошибок)
    total_pieces = math.floor(
        effective_time * product.cycles_per_minute * product.cavitations
    )

    pieces_per_box = product.pieces_per_box
    pieces_per_pallet = pieces_per_box * product.boxes_per_pallet

    # Считаем целые паллеты
    full_pallets = total_pieces // pieces_per_pallet
    rem_pieces_after_pallets = total_pieces % pieces_per_pallet

    # Из остатка штук считаем целые коробки
    remaining_boxes = rem_pieces_after_pallets // pieces_per_box
    # Оставшиеся штуки, которые не поместились в целую коробку
    remaining_pieces = rem_pieces_after_pallets % pieces_per_box

    return full_pallets, remaining_boxes, remaining_pieces


# PWA routes — Service Worker и Manifest


@app.route("/sw.js")
def service_worker():
    """Serve the PWA Service Worker with correct MIME type"""
    resp = send_from_directory(
        app.static_folder, "sw.js", mimetype="application/javascript"
    )
    # SW должен всегда отдаваться свежим, иначе браузер не увидит обновление
    resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    resp.headers["Pragma"] = "no-cache"
    resp.headers["Expires"] = "0"
    return resp


@app.route("/manifest.json")
def manifest():
    """Serve the PWA manifest"""
    return send_from_directory(
        app.static_folder, "manifest.json", mimetype="application/manifest+json"
    )


# Маршруты


@app.route("/")
def index():
    shift_type, _ = get_current_shift()
    # Панели главной страницы — маршрутные листы текущей смены.
    # М-1 создаётся сразу, если смена ещё пуста.
    shift_start = get_shift_start()
    ensure_first_sheet(shift_start)
    machines = []
    for sheet in RouteSheet.query.filter_by(shift_start=shift_start).order_by(RouteSheet.number):
        current_product = (
            db.session.get(Product, sheet.product_id) if sheet.product_id else None
        )
        machines.append(
            {
                "id": sheet.id,
                "number": sheet.number,
                "required_qty": sheet.required_qty,
                "started_at": sheet.started_at,
                "stopped_at": sheet.stopped_at,
                "current_product": current_product,
            }
        )

    all_products = Product.query.order_by(Product.name).all()
    return render_template(
        "index.html",
        machines=machines,
        shift_type=shift_type,
        all_products=all_products,
    )


@app.route("/api/products", methods=["GET"])
def get_all_products():
    products = Product.query.order_by(Product.name).all()
    return jsonify([product_to_dict(p) for p in products])


@app.route("/api/products", methods=["POST"])
def save_product():  # Функция без проверки типов данных
    try:
        data = request.json
        name = data["name"].strip()
        if not name:
            return jsonify({"success": False, "error": "Введите наименование"}), 400

        # Редактирование с переименованием: клиент присылает старое имя (old_name)
        lookup_name = str(data.get("old_name") or "").strip() or name
        product = Product.query.filter_by(name=lookup_name).first()
        if product is None and lookup_name != name:
            product = Product.query.filter_by(name=name).first()
        if product:
            if product.name != name:
                if Product.query.filter_by(name=name).first():
                    return (
                        jsonify({"success": False, "error": "Такое наименование уже есть"}),
                        400,
                    )
                product.name = name
            product.cavitations = data["cavitations"]
            product.cycles_per_minute = data["cycles_per_minute"]
            product.pieces_per_box = data["pieces_per_box"]
            product.boxes_per_pallet = data["boxes_per_pallet"]
            # Новое поле не трогаем, если ключ не прислан (старый клиент,
            # офлайн-очередь); пустое значение означает «сбросить»
            for field, cast in PRODUCT_OPTIONAL_FIELDS.items():
                if field in data:
                    value = data[field]
                    setattr(
                        product,
                        field,
                        None if value is None or value == "" else cast(value),
                    )
            db.session.commit()
            return jsonify({"success": True, "id": product.id, "updated": True})
        else:
            product = Product(
                name=name,
                cavitations=data["cavitations"],
                cycles_per_minute=data["cycles_per_minute"],
                pieces_per_box=data["pieces_per_box"],
                boxes_per_pallet=data["boxes_per_pallet"],
            )
            for field, cast in PRODUCT_OPTIONAL_FIELDS.items():
                value = data.get(field)
                if value is not None and value != "":
                    setattr(product, field, cast(value))
            db.session.add(product)
            db.session.commit()
            return jsonify({"success": True, "id": product.id, "updated": False})
    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/products/<int:id>")
def get_product(id):
    product = db.session.get(Product, id)
    if not product:
        return jsonify({"error": "Продукт не найден"}), 404
    return jsonify(product_to_dict(product))


@app.route("/api/products/<int:id>", methods=["DELETE"])
def delete_product(id):
    try:
        product = db.session.get(Product, id)
        if not product:
            return jsonify({"success": False, "error": "Продукт не найден"}), 404
        MachineProduct.query.filter_by(product_id=id).delete()
        db.session.delete(product)
        db.session.commit()
        return jsonify({"success": True})
    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/machine/<int:machine_id>/product", methods=["POST"])
def assign_product_to_machine(machine_id):
    try:
        data = request.json
        product_id = data.get("product_id")
        machine_product = MachineProduct.query.filter_by(machine_id=machine_id).first()
        if machine_product:
            machine_product.product_id = product_id
        else:
            machine_product = MachineProduct(
                machine_id=machine_id, product_id=product_id
            )
            db.session.add(machine_product)
        db.session.commit()
        return jsonify({"success": True})
    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/machine/<int:machine_id>/product")
def get_machine_product(machine_id):
    machine_product = MachineProduct.query.filter_by(machine_id=machine_id).first()
    if machine_product and machine_product.product_id:
        product = db.session.get(Product, machine_product.product_id)
        if product:
            return jsonify(product_to_dict(product))
    return jsonify({"error": "Нет назначенного продукта"})


# ── Маршрутные листы смены ──────────────────────────────────────


@app.route("/api/sheets")
def get_sheets():
    shift_start = get_shift_start()
    ensure_first_sheet(shift_start)
    sheets = (
        RouteSheet.query.filter_by(shift_start=shift_start)
        .order_by(RouteSheet.number)
        .all()
    )
    return jsonify([sheet_to_dict(s) for s in sheets])


@app.route("/api/sheets", methods=["POST"])
def add_sheet():
    """Создаёт лист. id присылает клиент (для офлайна); если он уже есть —
    возвращает существующий лист (идемпотентно при повторной отправке очереди)."""
    try:
        shift_start = get_shift_start()
        data = request.get_json(silent=True) or {}
        sheet_id = data.get("id")
        if sheet_id is not None:
            existing = db.session.get(RouteSheet, int(sheet_id))
            if existing:
                return jsonify(sheet_to_dict(existing))
        sheet = create_sheet(shift_start, sheet_id)
        return jsonify(sheet_to_dict(sheet))
    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/sheets/<int:sheet_id>", methods=["PATCH"])
def update_sheet(sheet_id):
    """Меняет поля листа: product_id, required_qty (присутствующие в теле)."""
    try:
        sheet = db.session.get(RouteSheet, sheet_id)
        if not sheet:
            return jsonify({"success": False, "error": "Лист не найден"}), 404
        data = request.get_json(silent=True) or {}
        if "product_id" in data:
            sheet.product_id = data["product_id"]
        if "required_qty" in data:
            value = data["required_qty"]
            sheet.required_qty = int(value) if value not in (None, "") else None
        for field in ("started_at", "stopped_at"):
            if field in data:
                value = data[field]
                if value in (None, ""):
                    setattr(sheet, field, None)
                else:
                    try:
                        setattr(sheet, field, datetime.fromisoformat(value))
                    except (ValueError, TypeError):
                        return jsonify({"success": False, "error": f"Некорректное {field}"}), 400
        db.session.commit()
        return jsonify(sheet_to_dict(sheet))
    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/sheets/<int:sheet_id>", methods=["DELETE"])
def delete_sheet(sheet_id):
    """Удаляет только лист; простои остаются в БД как история смены."""
    try:
        sheet = db.session.get(RouteSheet, sheet_id)
        if not sheet:
            return jsonify({"success": False, "error": "Лист не найден"}), 404
        db.session.delete(sheet)
        db.session.commit()
        return jsonify({"success": True})
    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/downtime", methods=["POST"])
def log_downtime():
    try:
        data = request.json
        # Идемпотентность (как у листов): id генерирует клиент, повтор из
        # офлайн-очереди возвращает существующую запись, а не дублирует простой.
        dt_id = data.get("id")
        if dt_id is not None:
            existing = db.session.get(DowntimeLog, int(dt_id))
            if existing:
                return jsonify({"success": True, "id": existing.id})
        now = datetime.now()
        # Для фиксированных простоев timestamp = now - duration,
        # чтобы они сразу считались «прошедшими» (как будто только что закончились).
        # Произвольный простой остаётся с текущим timestamp.
        if data["downtime_type"] in ("roller_7", "roller_15"):
            ts = now - timedelta(minutes=data["duration_minutes"])
        else:
            ts = now
        downtime = DowntimeLog(
            machine_id=data["machine_id"],
            downtime_type=data["downtime_type"],
            duration_minutes=data["duration_minutes"],
            note=data.get("note", ""),
            timestamp=ts,
        )
        if dt_id is not None:
            downtime.id = int(dt_id)
        db.session.add(downtime)
        db.session.commit()
        return jsonify({"success": True, "id": downtime.id})
    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/downtime/machine/<int:machine_id>")
def get_machine_downtime(machine_id):
    try:
        shift_type, shift_end = get_current_shift()
        shift_start = shift_end - timedelta(hours=11, minutes=50)
        now = datetime.now()
        # Буфер 10 сек: простои добавленные прямо сейчас считаются "будущими"
        cutoff = now - timedelta(seconds=10)

        # Очистка старых записей: всё что не попадает в текущую смену
        # Это включает записи старше shift_start И записи из «мёртвой зоны»
        # между предыдущей и текущей сменой (10-минутный буфер конца смены)
        previous_shift_end = shift_start - timedelta(minutes=10)
        old_records = DowntimeLog.query.filter(
            DowntimeLog.machine_id == machine_id,
            DowntimeLog.timestamp < previous_shift_end,
        ).all()
        for r in old_records:
            db.session.delete(r)
        if old_records:
            db.session.commit()

        downtimes = (
            DowntimeLog.query.filter(
                DowntimeLog.machine_id == machine_id,
                DowntimeLog.timestamp >= shift_start,
                DowntimeLog.timestamp <= shift_end,
            )
            .order_by(DowntimeLog.timestamp.desc())
            .all()
        )

        return jsonify(
            [
                {
                    "id": d.id,
                    "downtime_type": d.downtime_type,
                    "duration_minutes": d.duration_minutes,
                    "timestamp": d.timestamp.isoformat(),
                    "note": d.note,
                    "is_future": d.timestamp >= cutoff,
                }
                for d in downtimes
            ]
        )
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/downtime/<int:id>", methods=["DELETE"])
def delete_downtime(id):
    try:
        downtime = db.session.get(DowntimeLog, id)
        if not downtime:
            return jsonify({"success": False, "error": "Запись не найдена"}), 404
        db.session.delete(downtime)
        db.session.commit()
        return jsonify({"success": True})
    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/calculate/<int:machine_id>")
def calculate_machine_production(machine_id):
    try:
        machine_product = MachineProduct.query.filter_by(machine_id=machine_id).first()
        if not machine_product or not machine_product.product_id:
            return jsonify({"error": "Нет назначенного продукта"})

        product = db.session.get(Product, machine_product.product_id)
        if not product:
            return jsonify({"error": "Продукт не найден"})

        pallets, boxes, pieces = calculate_production(product, machine_id)
        return jsonify(
            {
                "pallets": pallets,
                "boxes": boxes,
                "pieces": pieces,
                "product_name": product.name,
            }
        )
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/api/tape-calculation", methods=["POST"])
def calculate_tape():
    try:
        data = request.json
        avg_weight = float(data["avg_weight"])
        waste_percent = float(data["waste_percent"])

        # Прямой расчёт: изделия → лента
        if "required_pieces" in data:
            required_pieces = int(data["required_pieces"])

            # 1. Вычисляем чистый вес всей готовой партии в кг
            pure_total_weight_kg = (avg_weight * required_pieces) / 1000

            # 2. Рассчитываем базовую потребность по формуле баланса массы
            base_tape_needed = pure_total_weight_kg / (1 - (waste_percent / 100))

            # 3. Применяем скрытый технологический коэффициент 1.05
            tape_needed = base_tape_needed * 1.05

            # 4. Считаем выход дробленки
            droblenka_output = tape_needed - pure_total_weight_kg

            # 5. надбавка +10% поверх заводского норматива
            tape_plus_10 = tape_needed * 1.1

            # Сохраняем расчет в базу данных
            calc = TapeCalculation(
                avg_weight=avg_weight,
                waste_percent=waste_percent,
                required_pieces=required_pieces,
                result_tape=round(tape_needed, 2),
                result_tape_plus_10=round(tape_plus_10, 2),
            )
            db.session.add(calc)
            db.session.commit()

            return jsonify(
                {
                    "tape_needed": round(tape_needed, 2),
                    "droblenka_output": round(droblenka_output, 2),
                    "tape_plus_10": round(tape_plus_10, 2),
                }
            )

        # Обратный расчёт: лента → изделия
        elif "tape_available" in data:
            tape_available = float(data["tape_available"])

            # 1. Убираем технологический коэффициент
            base_tape = tape_available / 1.05

            # 2. Чистый вес готовой продукции
            pure_weight_kg = base_tape * (1 - (waste_percent / 100))

            # 3. Количество изделий
            pieces_possible = int(pure_weight_kg * 1000 / avg_weight)

            # 4. Дробленка (отход) при использовании всей доступной ленты
            droblenka_output = tape_available - (pieces_possible * avg_weight / 1000)

            return jsonify(
                {
                    "pieces_possible": pieces_possible,
                    "droblenka_output": round(droblenka_output, 2),
                }
            )

        else:
            return jsonify({"error": "Укажите required_pieces или tape_available"}), 400

    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/about")
def about():
    """Страница с README.md, отрендеренным через markdown"""
    readme_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "README.md")
    with open(readme_path, "r", encoding="utf-8") as f:
        md_text = f.read()
    html_body = markdown.markdown(md_text, extensions=["tables"])
    return render_template_string(
        """
        <!doctype html>
        <html lang="ru">
        <head>
            <meta charset="UTF-8"/>
            <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
            <title>UMT — О приложении</title>
            <link rel="stylesheet" href="/static/css/style.css"/>
        </head>
        <body>
            <div class="about-page">
                <a href="/" class="about-back">← Назад</a>
                {{ content|safe }}
            </div>
        </body>
        </html>
        """,
        content=html_body,
    )


@app.route("/api/reset-database", methods=["POST"])
def reset_database():
    """Очистить все данные в базе"""
    try:
        DowntimeLog.query.delete()
        MachineProduct.query.delete()
        Product.query.delete()
        TapeCalculation.query.delete()
        RouteSheet.query.delete()
        db.session.commit()
        return jsonify({"success": True, "message": "База данных очищена"})
    except Exception as e:
        db.session.rollback()
        return jsonify({"success": False, "error": str(e)}), 500


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000, debug=False)
