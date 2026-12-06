"""Пакет тестов Production Calculator (stdlib unittest, без внешних зависимостей).

Запуск из корня проекта:
    python -m unittest discover -s tests -t .
"""
import atexit
import os
import tempfile
import warnings

# Flask-SQLAlchemy создаёт engine сразу при SQLAlchemy(app), поэтому тестовый URI
# нужно задать ДО импорта app.py. Так тесты физически не могут открыть production.db.
TEST_DB = os.path.join(tempfile.gettempdir(), "umt-test-db.sqlite3")
os.environ["UMT_DATABASE_URL"] = "sqlite:///" + TEST_DB.replace("\\", "/")

# Flask отдаёт файлы через send_from_directory и не закрывает handle — шум не по теме тестов
warnings.filterwarnings("ignore", category=ResourceWarning)


@atexit.register
def _remove_test_db():
    for suffix in ("", "-journal", "-wal", "-shm"):
        try:
            os.remove(TEST_DB + suffix)
        except OSError:
            pass


# регистрируется позже → по LIFO отработает ДО удаления файла БД
@atexit.register
def _dispose_engine():
    try:
        import app as app_module

        with app_module.app.app_context():
            app_module.db.session.remove()
            app_module.db.engine.dispose()
    except Exception:
        pass
