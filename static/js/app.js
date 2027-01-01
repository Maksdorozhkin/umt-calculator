// UMT Калькулятор формовки
let currentMachine = 1;
let productCache = [];
// Продукт, открытый в форме справочника для редактирования (null — новый)
let editingProduct = null;

//  (PWA) Реализация работы как приложения
const OFFLINE_QUEUE_KEY = "umt_offline_queue";

// Таймаут GET-запросов: «дырявая» сеть (долгий DNS, captive portal) не должна
// вешать UI — по таймауту вызывающий код упадёт в localStorage-кэш.
const GET_TIMEOUT_MS = 5000;
// Таймаут WRITE-запросов: на плохой связи fetch не падает, а висит — кнопки
// блокируются. Прерывание безопасно: все write-эндпоинты идемпотентны
// (листы и простои — клиентский id, продукты — upsert, DELETE — 404 не страшен),
// повтор из очереди не создаёт дублей.
const WRITE_TIMEOUT_MS = 10000;

// === localStorage кэш для офлайн-работы ===
const CACHE_PRODUCTS_KEY = "umt_products_cache";
const CACHE_MACHINE_PRODUCT_KEY = "umt_machine_product_cache";
const CACHE_DOWNTIME_KEY = "umt_downtime_cache";
const CACHE_BALANCE_KEY = "umt_balance_cache"; // { "1": 100, "3": 250 }
const CACHE_SHEETS_KEY = "umt_sheets_cache"; // маршрутные листы смены

// ==================== МАРШРУТНЫЕ ЛИСТЫ ====================
// Панели главной страницы — маршрутные листы смены. Номер М-N выдаёт сервер,
// id листа генерирует клиент (Date.now), поэтому простои можно ставить
// до подтверждения создания листа сервером (офлайн-режим).
let sheets = [];
let sheetsPromise = null;

// Эталон панели листа (клон первой серверной панели) — нужен, чтобы создать
// лист, когда в DOM не осталось ни одной панели (например, после удаления всех).
let sheetTemplate = null;
let sheetTemplateId = null;

// Id всех панелей машин, присутствующих в DOM (строки)
function machineIds() {
  return [
    ...document.querySelectorAll("main .tab-content[id^='machine']"),
  ].map((el) => el.id.slice(7));
}

// Номер листа М-N по id панели (для подписей в заявках)
function sheetNumber(machineId) {
  const panel = document.getElementById(`machine${machineId}`);
  const el = panel && panel.querySelector(".sheet-number");
  return el ? el.textContent : machineId;
}

/**
 * customFetch — wrapper around fetch().
 *  - GET  → обычный fetch (SW сделает network-first с кэшем).
 *  - POST/DELETE → при офлайн-ошибке:
 *      1. Ставит запрос в localStorage-очередь (FIFO)
 *      2. Возвращает { success:true, offline:true }
 *  - При появлении сети — автоматически проигрывает очередь (FIFO),
 *    а также проверяет очередь каждые 30 секунд.
 */
async function customFetch(url, options = {}) {
  const method = options.method || "GET";
  const isWrite = ["POST", "PUT", "PATCH", "DELETE"].includes(method);

  // Таймаут на оба вида: WRITE — потому что эндпоинты идемпотентны (см. выше)
  let timer = null;
  const ctrl = new AbortController();
  timer = setTimeout(() => ctrl.abort(), isWrite ? WRITE_TIMEOUT_MS : GET_TIMEOUT_MS);
  options = { ...options, signal: ctrl.signal };

  try {
    const response = await fetch(url, options);
    // Если ответ OK — при WRITE-запросе удаляем дубликаты из очереди
    if (isWrite && response.ok) {
      await replayOfflineQueue();
    }
    return response;
  } catch (err) {
    if (!isWrite) throw err; // GET — пробрасываем ошибку (SW или кэш справятся)

    // Офлайн при POST/DELETE — сохраняем в очередь
    const entry = {
      url,
      method: method,
      body: options.body ? JSON.parse(options.body) : undefined,
      headers: options.headers || { "Content-Type": "application/json" },
      timestamp: Date.now(),
    };
    enqueueOfflineRequest(entry); // он же запускает периодические попытки синхронизации

    // Возвращаем «успех офлайн» чтобы UI не ломался
    console.warn("[offline] queued request:", url, entry);
    return new Response(JSON.stringify({ success: true, offline: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getOfflineQueue() {
  try {
    return JSON.parse(localStorage.getItem(OFFLINE_QUEUE_KEY)) || [];
  } catch {
    return [];
  }
}

/** Поставить запрос в офлайн-очередь (FIFO). entry.key — заменить прежнюю
 * запись с тем же ключом (например, повторный запуск листа до реплея). */
function enqueueOfflineRequest(entry) {
  const queue = getOfflineQueue();
  if (entry.key) {
    const idx = queue.findIndex((q) => q.key === entry.key);
    if (idx !== -1) queue.splice(idx, 1);
  }
  queue.push(entry);
  localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
  updateSyncBadge();
  ensureSyncTimer();
}

/** Убрать из очереди запись с указанным ключом (успешная прямая отправка) */
function removeQueuedRequest(key) {
  const queue = getOfflineQueue();
  const idx = queue.findIndex((q) => q.key === key);
  if (idx === -1) return;
  queue.splice(idx, 1);
  localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
  updateSyncBadge();
}

/** Есть ли незаписанная правка поля листа (офлайн-очередь) — она новее
 * любого ответа/кэша сервера, в том числе сброшенное в null значение. */
function hasQueuedSheetWrite(sheetId, field) {
  const key = `sheet-${sheetId}-${field}`;
  return getOfflineQueue().some((q) => q.key === key);
}

/** Проиграть очередь FIFO — при успехе удаляем, при ошибке оставляем */
let _replayInProgress = false;
async function replayOfflineQueue() {
  // Не допускать параллельных прогонов (таймер + online + клик по бейджу)
  if (_replayInProgress) return;
  const queue = getOfflineQueue();
  if (queue.length === 0) return;

  _replayInProgress = true;
  let anySuccess = false;
  try {
    // Индексный обход: splice(текущего) не должен пропускать следующую запись
    let i = 0;
    while (i < queue.length) {
      const entry = queue[i];
      // Таймаут: на «дырявой» сети fetch может висеть вечно и блокировать очередь.
      // Повтор безопасен — write-эндпоинты идемпотентны.
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), WRITE_TIMEOUT_MS);
      try {
        const res = await fetch(entry.url, {
          method: entry.method,
          headers: entry.headers,
          body: entry.body ? JSON.stringify(entry.body) : undefined,
          signal: ctrl.signal,
        });
        if (res.ok || res.status === 404) {
          // Успех (или цель удалена — запись больше не нужна) — удаляем,
          // на следующий элемент НЕ переходим (он сдвинулся).
          // 404 НЕ бесконечный ретрай: лист/простой уже удалены.
          queue.splice(i, 1);
          anySuccess = true;
        } else {
          // Настоящий серверный error (400/500/502) — запись НЕ применена.
          // Оставляем в очереди и останавливаем раунд: иначе запись
          // «исчезнет», так и не долетев до сервера (FIFO сохраняется).
          break;
        }
      } catch {
        // Ошибка сети/таймаут — оставляем в очереди для следующей попытки
        break;
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    _replayInProgress = false;
  }

  localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
  updateSyncBadge();

  // Очередь не должна «засыпать»: если что-то осталось — гарантируем
  // периодические повторные попытки (даже на «дырявом» онлайн, где
  // navigator.onLine всегда true, а запросы падают).
  if (queue.length > 0) ensureSyncTimer();

  // После успешной синхронизации обновляем кэши с сервера
  if (anySuccess) {
    await reloadCachesAfterSync();
  }
}

/** Перезагрузка всех кэшей с сервера после синхронизации */
async function reloadCachesAfterSync() {
  try {
    await loadProductCache();
  } catch {
    // products не критичны
  }
  // Список листов мог измениться с другого телефона — обновляем панели
  sheetsPromise = null;
  try {
    await loadSheetsOnce();
  } catch {
    // sheets не критичны
  }
  for (const i of machineIds()) {
    // данные могли прийти с опозданием (реплей очереди) — подсвечиваем сразу
    renderRunState(i);
    try {
      await loadDowntimeLog(i);
    } catch {
      // downtime не критичен
    }
  }
}

let _syncTimer = null;
function ensureSyncTimer() {
  if (_syncTimer) return;
  _syncTimer = setInterval(async () => {
    // navigator.onLine не проверяем: на плохой сети он true, но запросы
    // падают, а в настоящем офлайне fetch отваливается мгновенно.
    await replayOfflineQueue();
    if (getOfflineQueue().length === 0) {
      clearInterval(_syncTimer);
      _syncTimer = null;
    }
  }, 30000); // каждые 30 секунд
}

// Индикатор несинхронизированных записей в шапке
function updateSyncBadge() {
  const badge = document.getElementById("syncBadge");
  if (!badge) return;
  const n = getOfflineQueue().length;
  if (n === 0) {
    badge.style.display = "none";
    return;
  }
  badge.style.display = "";
  badge.textContent = `☁️ Не отправлено: ${n}`;
}

// При восстановлении сети — мгновенная попытка синхронизации
window.addEventListener("online", () => {
  console.log("[offline] back online, syncing...");
  replayOfflineQueue();
  ensureSyncTimer();
});

// Service Worker → message: sync queue
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data && event.data.type === "SYNC_OFFLINE_QUEUE") {
      replayOfflineQueue();
    }
  });
}

// ==================== LOCALSTORAGE CACHE HELPERS ====================

/** Загрузить справочник из localStorage или вернуть [] */
function getCachedProducts() {
  try {
    return JSON.parse(localStorage.getItem(CACHE_PRODUCTS_KEY)) || [];
  } catch {
    return [];
  }
}

/** Сохранить справочник в localStorage */
function setCachedProducts(products) {
  localStorage.setItem(CACHE_PRODUCTS_KEY, JSON.stringify(products));
}

/** Получить кэш machine→product (объект { "1": {...}, "2": {...} }) */
function getCachedMachineProducts() {
  try {
    return JSON.parse(localStorage.getItem(CACHE_MACHINE_PRODUCT_KEY)) || {};
  } catch {
    return {};
  }
}

/** Сохранить mapping machine→product в localStorage */
function setCachedMachineProducts(cache) {
  localStorage.setItem(CACHE_MACHINE_PRODUCT_KEY, JSON.stringify(cache));
}

/** Получить кэш отчетов простоев для машины (объект { "1": [...], "2": [...] }) */
function getCachedDowntimes() {
  try {
    return JSON.parse(localStorage.getItem(CACHE_DOWNTIME_KEY)) || {};
  } catch {
    return {};
  }
}

/** Сохранить отчеты простоев в localStorage */
function setCachedDowntimes(cache) {
  localStorage.setItem(CACHE_DOWNTIME_KEY, JSON.stringify(cache));
}

//  INIT
document.addEventListener("DOMContentLoaded", function () {
  // Справочник из localStorage — сразу, чтобы UI инициализировался офлайн.
  productCache = getCachedProducts();

  setupTabs();
  setupSheets();
  setupTapeForm();
  setupReferencePanel();
  setupItemsCalculator();
  setupShiftOrder();
  setupSummaryOrder();
  wireAllMachines();
  updateShiftDisplay();
  setInterval(updateShiftDisplay, 60000);

  // Данные берём из кэшей (off-line safe), обновление с сервера — в фоне.
  // Раньше весь init ждал ответа от сервера: при слабой сети интерфейс
  // не инициализировался вообще.
  loadSheetsOnce().then(wireAllMachines);
  loadInitialData();
  loadProductCache();
  setupTapeAutocomplete();

  // Очередь офлайн-запросов, оставшаяся с прошлой сессии
  if (getOfflineQueue().length > 0) {
    replayOfflineQueue(); // при непустом остатке сам зациклит повторные попытки
  }
  updateSyncBadge();
  const syncBadge = document.getElementById("syncBadge");
  if (syncBadge) {
    syncBadge.addEventListener("click", async () => {
      syncBadge.textContent = "☁️ Отправляю…";
      await replayOfflineQueue();
    });
  }
});

// Определение смены (новая функция до 8:00)
function updateShiftDisplay() {
  const now = new Date();
  const hours = now.getHours();
  const minutes = now.getMinutes();
  const totalMinutes = hours * 60 + minutes;

  let isDayShift;
  // 480 мин = 08:00, 1200 мин = 20:00
  if (totalMinutes >= 480 && totalMinutes < 1200) {
    isDayShift = true; // Дневная смена
  } else {
    isDayShift = false; // Ночная смена
  }

  document.documentElement.setAttribute(
    "data-theme",
    isDayShift ? "light" : "dark",
  );

  const icon = document.getElementById("shiftIcon");
  const label = document.getElementById("shiftLabel");
  const time = document.getElementById("shiftTime"); // Этот элемент есть в коде, но пока не используется

  if (isDayShift) {
    icon.textContent = "☀️";
    label.textContent = "Дневная смена";
  } else {
    icon.textContent = "🌙";
    label.textContent = "Ночная смена";
  }

  // Расчет времени
  const remaining = getRemainingMinutes();
  time.textContent = `До конца: ${formatTimeShort(remaining)}`;

  // Обновление оставшегося времени и баланса для всех машин
  for (const i of machineIds()) {
    calculateShiftBalance(i);
  }
}

//  ОПРЕДЕЛЯЕМ КОНЕЦ СМЕНЫ
function getShiftEndMinutes() {
  const now = new Date();
  const totalMinutes = now.getHours() * 60 + now.getMinutes();

  // Дневная смена (с 8:00 до 20:00) -> закончится в 20:00 (1200 мин)
  if (totalMinutes >= 480 && totalMinutes < 1200) {
    return 1200;
  }

  // Ночная смена ДО полуночи (с 20:00 до 00:00) -> закончится в 8 утра следующего дня (1440 + 480 = 1920 мин)
  if (totalMinutes >= 1200) {
    return 1920;
  }

  // Ночная смена ПОСЛЕ полуночи ( Ground zero, с 00:00 до 8:00) -> закончится в 8 утра текущего дня (480 мин)
  return 480;
}

// 2. СЧИТАЕМ ОСТАТОК ВРЕМЕНИ (-10 минут)
function getRemainingMinutes() {
  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();

  const end = getShiftEndMinutes();
  const totalRemaining = end - nowMinutes;

  // Math.max не даст счетчику уйти в минус во время пересменки
  return Math.max(0, totalRemaining - 10);
}

function formatTimeShort(minutes) {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h === 0) return `${m} мин`;
  if (m === 0) return `${h} ч`;
  return `${h}ч ${m}мин`;
}

function updateAvailableTime(machineId) {
  // Обновляем ВСЕ машины, а не только одну
  for (const i of machineIds()) {
    // Выпуск за смену (паллеты + коробки)
    updateShiftOutput(i);

    // Производительность в час
    updateHourlyRate(i);

    // Время выпуска по плану
    updatePlanTime(i);

    // Обратный расчёт «за указанное время»
    updateTimeCalc(i);
  }
}

// Выпуск за смену целиком (710 мин = 11ч50м): паллеты + коробки
function updateShiftOutput(machineId) {
  const el = document.getElementById(`shiftOutput${machineId}`);
  if (!el) return;

  const cavitations =
    parseInt(document.getElementById(`cavitations${machineId}`)?.value) || 0;
  const cycles =
    parseFloat(document.getElementById(`cycles${machineId}`)?.value) || 0;
  const piecesPerBox =
    parseInt(document.getElementById(`piecesPerBox${machineId}`)?.value) || 1;
  const boxesPerPallet =
    parseInt(document.getElementById(`boxesPerPallet${machineId}`)?.value) || 1;

  if (cavitations === 0 || cycles === 0) {
    el.textContent = "--";
    return;
  }

  // Вся смена = 710 минут (11ч50м)
  const SHIFT_MINUTES = 710;
  const totalPieces = SHIFT_MINUTES * cycles * cavitations;
  const totalBoxes = Math.floor(totalPieces / piecesPerBox);
  const fullPallets = Math.floor(totalBoxes / boxesPerPallet);
  const leftoverBoxes = totalBoxes - fullPallets * boxesPerPallet;

  if (fullPallets > 0) {
    el.textContent = `${fullPallets}п. ${leftoverBoxes}кор.`;
  } else if (totalBoxes > 0) {
    el.textContent = `${totalBoxes}кор.`;
  } else {
    el.textContent = `${Math.floor(totalPieces)}шт.`;
  }
}

// Производительность в час: кавитации × такты/мин × 60 = шт/час
// Формат: "2п. 4кор." / "14кор." / "38шт."
function updateHourlyRate(machineId) {
  const el = document.getElementById(`hourlyRate${machineId}`);
  if (!el) return;

  const cavitations =
    parseInt(document.getElementById(`cavitations${machineId}`)?.value) || 0;
  const cycles =
    parseFloat(document.getElementById(`cycles${machineId}`)?.value) || 0;
  const piecesPerBox =
    parseInt(document.getElementById(`piecesPerBox${machineId}`)?.value) || 1;
  const boxesPerPallet =
    parseInt(document.getElementById(`boxesPerPallet${machineId}`)?.value) || 1;

  if (cavitations === 0 || cycles === 0) {
    el.textContent = "--";
    return;
  }

  const piecesPerHour = cavitations * cycles * 60;
  const boxesPerHour = piecesPerHour / piecesPerBox;
  const pallets = Math.floor(boxesPerHour / boxesPerPallet);
  const boxes = Math.floor(boxesPerHour % boxesPerPallet);

  if (pallets > 0) {
    el.textContent = `${pallets}п. ${boxes}кор.`;
  } else if (boxesPerHour >= 1) {
    el.textContent = `${Math.floor(boxesPerHour)}кор.`;
  } else {
    el.textContent = `${Math.floor(piecesPerHour)}шт.`;
  }
}

// Время выпуска планового количества: план / (такты/мин × кавитации).
// Показывается плиткой «⏳ По плану» только когда «План, шт» заполнен.
function updatePlanTime(machineId) {
  const bar = document.getElementById(`planTimeBar${machineId}`);
  const el = document.getElementById(`planTime${machineId}`);
  if (!bar || !el) return;

  const plan = getPlannedQty(machineId);
  if (plan <= 0) {
    bar.style.display = "none";
    el.textContent = "--";
    return;
  }

  const cavitations =
    parseInt(document.getElementById(`cavitations${machineId}`)?.value) || 0;
  const cycles =
    parseFloat(document.getElementById(`cycles${machineId}`)?.value) || 0;

  if (cavitations === 0 || cycles === 0) {
    el.textContent = "—";
    bar.style.display = "";
    return;
  }

  const minutes = Math.ceil(plan / (cycles * cavitations));
  el.textContent = formatTimeShort(minutes);
  bar.style.display = "";
}

// Обратный расчёт: «ч» + «мин» в шапке листа -> паллеты/коробки/штуки.
// Со сменой НЕ связан: только темп станка (такты/мин x кавитации x минуты),
// простои и остаток смены не вычитаются.
function getCalcMinutes(machineId) {
  const hours =
    parseInt(document.getElementById(`calcHours${machineId}`)?.value) || 0;
  const minutes =
    parseInt(document.getElementById(`calcMinutes${machineId}`)?.value) || 0;
  return Math.max(0, hours * 60 + minutes);
}

function updateTimeCalc(machineId) {
  const bar = document.getElementById(`calcTimeBar${machineId}`);
  const label = document.getElementById(`calcTimeLabel${machineId}`);
  const out = document.getElementById(`calcTimeOut${machineId}`);
  if (!bar || !label || !out) return;

  const minutes = getCalcMinutes(machineId);
  if (minutes <= 0) {
    bar.style.display = "none";
    out.textContent = "--";
    return;
  }

  const cavitations =
    parseInt(document.getElementById(`cavitations${machineId}`)?.value) || 0;
  const cycles =
    parseFloat(document.getElementById(`cycles${machineId}`)?.value) || 0;

  label.textContent = `⏱ За ${formatTimeShort(minutes)}:`;
  if (cavitations === 0 || cycles === 0) {
    out.textContent = "—";
    bar.style.display = "";
    return;
  }

  const piecesPerBox =
    parseInt(document.getElementById(`piecesPerBox${machineId}`)?.value) || 1;
  const boxesPerPallet =
    parseInt(document.getElementById(`boxesPerPallet${machineId}`)?.value) || 1;

  // Тот же каскад, что в calculateProduction(): целые паллеты -> целые коробки
  const totalPieces = Math.floor(minutes * cycles * cavitations);
  const piecesPerPallet = piecesPerBox * boxesPerPallet;
  const pallets = Math.floor(totalPieces / piecesPerPallet);
  const restPieces = totalPieces % piecesPerPallet;
  const boxes = Math.floor(restPieces / piecesPerBox);

  out.textContent = `${pallets} пал · ${boxes} кор · ${totalPieces} шт`;
  bar.style.display = "";
}

// Переключение вкладок (делегирование — вкладки листов добавляются динамически)
function setupTabs() {
  document.addEventListener("click", function (e) {
    const tab = e.target.closest(".tab-btn[data-tab]");
    if (tab) activateTab(tab.dataset.tab);
  });
}

function activateTab(target) {
  document.querySelectorAll(".tab-btn").forEach((t) => t.classList.remove("active"));
  document.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));

  const tabBtn = document.querySelector(`.tab-btn[data-tab="${target}"]`);
  const targetContent = document.getElementById(target);
  if (tabBtn) tabBtn.classList.add("active");
  if (targetContent) targetContent.classList.add("active");

  if (target !== "tape" && target !== "reference" && target !== "items-calc") {
    currentMachine = target.replace("machine", "");
    loadMachineProduct(currentMachine);
    loadDowntimeLog(currentMachine);
    updateAvailableTime(currentMachine);
  } else if (target === "reference") {
    loadProductList();
  }
}

// загрузка кэша продуктов (localStorage → сервер)
async function loadProductCache() {
  // Сначала загружаем из localStorage (мгновенно, работает офлайн)
  const cached = getCachedProducts();
  if (cached.length > 0) {
    productCache = cached;
  }

  // Затем пытаемся обновить с сервера
  try {
    const response = await customFetch("/api/products");
    const fresh = await response.json();
    if (fresh.length > 0) {
      productCache = fresh;
      setCachedProducts(fresh);
    }
  } catch (error) {
    console.warn("[offline] Справочник не обновлён, используется кэш:", error.message);
    // productCache уже заполнен из localStorage
  }
}

// Автокомплит, экономит время
// Все per-machine обвязки идемпотентны: панель листа может быть добавлена
// в любой момент, повторная обвязка существующей панели не нужна.
const wiredMachines = new Set();

function wireMachine(i) {
  if (wiredMachines.has(String(i))) return;
  wiredMachines.add(String(i));
  wireMachineForm(i);
  wireMachineDowntime(i);
  wireMachineBalance(i);
  wireMachineAutocomplete(i);
  wirePlannedQty(i);
  wireCalcTime(i);
  wireSheetRun(i);
}

function wireAllMachines() {
  machineIds().forEach(wireMachine);
}

function wireMachineAutocomplete(i) {
  const input = document.getElementById(`productName${i}`);
  const list = document.getElementById(`autocomplete${i}`);
  if (!input || !list) return;

  input.addEventListener("input", function () {
    const query = this.value.toLowerCase().trim();
    if (!query) {
      list.classList.remove("show");
      return;
    }

    const matches = productCache.filter((p) =>
      p.name.toLowerCase().includes(query),
    );

    if (matches.length === 0) {
      list.classList.remove("show");
      return;
    }

    list.innerHTML = matches
      .map(
        (p) =>
          `<div class="autocomplete-item" data-id="${p.id}">${escapeHtml(p.name)}</div>`,
      )
      .join("");
    list.classList.add("show");
  });

  list.addEventListener("click", function (e) {
    const item = e.target.closest(".autocomplete-item");
    if (!item) return;

    const productId = item.dataset.id;
    const product = productCache.find((p) => p.id == productId);
    if (product) {
      input.value = product.name;
      fillProductData(i, product);
      list.classList.remove("show");
      showNotification(`Загружены данные для "${product.name}"`, "success");
    }
  });

  input.addEventListener("blur", function () {
    setTimeout(() => list.classList.remove("show"), 200);
  });

  input.addEventListener("focus", function () {
    if (this.value.trim()) this.dispatchEvent(new Event("input"));
  });
}

// Автокомплит в калькуляторе ленты: при выборе изделия подставляем
// средний вес и отходность из справочника (если заполнены).
function setupTapeAutocomplete() {
  const input = document.getElementById("tapeProductName");
  const list = document.getElementById("tapeAutocomplete");
  if (!input || !list) return;

  input.addEventListener("input", function () {
    const query = this.value.toLowerCase().trim();
    if (!query) {
      list.classList.remove("show");
      return;
    }

    const matches = productCache.filter((p) =>
      p.name.toLowerCase().includes(query),
    );

    if (matches.length === 0) {
      list.classList.remove("show");
      return;
    }

    list.innerHTML = matches
      .map(
        (p) =>
          `<div class="autocomplete-item" data-id="${p.id}">${escapeHtml(p.name)}</div>`,
      )
      .join("");
    list.classList.add("show");
  });

  list.addEventListener("click", function (e) {
    const item = e.target.closest(".autocomplete-item");
    if (!item) return;

    const product = productCache.find((p) => p.id == item.dataset.id);
    if (!product) return;

    input.value = product.name;
    list.classList.remove("show");

    const filled = [];
    if (product.avg_weight != null) {
      document.getElementById("avgWeight").value = product.avg_weight;
      filled.push("вес");
    }
    if (product.waste_percent != null) {
      document.getElementById("wastePercent").value = product.waste_percent;
      filled.push("отходность");
    }

    if (filled.length) {
      showNotification(`"${product.name}": подставлено ${filled.join(", ")}`, "success");
    } else {
      showNotification(
        `В справочнике нет веса/отходности для "${product.name}"`,
        "info",
      );
    }
  });

  input.addEventListener("blur", function () {
    setTimeout(() => list.classList.remove("show"), 200);
  });

  input.addEventListener("focus", function () {
    if (this.value.trim()) this.dispatchEvent(new Event("input"));
  });
}

function fillProductData(machineId, product) {
  document.getElementById(`cavitations${machineId}`).value =
    product.cavitations;
  document.getElementById(`cycles${machineId}`).value =
    product.cycles_per_minute;
  document.getElementById(`piecesPerBox${machineId}`).value =
    product.pieces_per_box;
  document.getElementById(`boxesPerPallet${machineId}`).value =
    product.boxes_per_pallet;
  updateHourlyRate(machineId);
  updatePlanTime(machineId);
  updateTimeCalc(machineId);
}

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

// ==================== PRODUCT FORMS ====================
function wireMachineForm(i) {
  const form = document.getElementById(`productForm${i}`);
  if (!form) return;

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    saveProduct(i);
  });

  // Кнопка расчета
  const calcBtn = document.querySelector(`.calc-btn[data-machine="${i}"]`);
  if (calcBtn) calcBtn.addEventListener("click", () => calculateProduction(i));

  // Кнопка сброса
  const resetBtn = document.querySelector(`.reset-btn[data-machine="${i}"]`);
  if (resetBtn) resetBtn.addEventListener("click", () => resetCalculator(i));

  // Кнопка добавления простоя
  const addBtn = document.querySelector(
    `.add-downtime-btn[data-machine="${i}"]`,
  );
  if (addBtn) addBtn.addEventListener("click", () => logDowntime(i));

  // Слушатели на поля формы для обновления "За смену" в реальном времени
  const fields = [
    `cavitations${i}`,
    `cycles${i}`,
    `piecesPerBox${i}`,
    `boxesPerPallet${i}`,
  ];
  fields.forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener("input", () => {
        updateShiftOutput(i);
        updatePlanTime(i);
        updateTimeCalc(i);
        calculateShiftBalance(i);
      });
      el.addEventListener("change", () => {
        updateShiftOutput(i);
        updatePlanTime(i);
        updateTimeCalc(i);
        calculateShiftBalance(i);
      });
    }
  });
}

// Видимость полей простоя
function wireMachineDowntime(i) {
  const select = document.getElementById(`downtimeType${i}`);
  const durationInput = document.getElementById(`downtimeDuration${i}`);
  if (!select || !durationInput) return;

  // Типы с фиксированной длительностью — скрываем поле ввода
  const fixedTypes = new Set(["roller_7", "roller_15"]);

  select.addEventListener("change", function () {
    if (fixedTypes.has(this.value)) {
      durationInput.style.display = "none";
      durationInput.required = false;
    } else {
      // Все остальные — ручной ввод
      durationInput.style.display = "block";
      durationInput.required = true;
    }
  });
}

// === Хелпер: штуки → паллеты + коробки (округление до целой коробки вниз) ===
function piecesToPalletsBoxes(pieces, piecesPerBox, boxesPerPallet) {
  const totalBoxes = Math.floor(pieces / piecesPerBox);
  const fullPallets = Math.floor(totalBoxes / boxesPerPallet);
  const leftoverBoxes = totalBoxes - fullPallets * boxesPerPallet;
  return { pallets: fullPallets, boxes: leftoverBoxes };
}

// Форматирование "Xп. Yкор." / "Yкор." / "0"
function formatPalletsBoxes(pallets, boxes) {
  if (pallets > 0) return `${pallets} п. ${boxes} кор.`;
  if (boxes > 0) return `${boxes} кор.`;
  return "0";
}

// === Баланс смены: инициализация + обработчики ввода факта выпуска ===
function wireMachineBalance(i) {
  const palletsInput = document.getElementById(`factPallets${i}`);
  const boxesInput = document.getElementById(`factBoxes${i}`);
  if (!palletsInput || !boxesInput) return;

  // Восстановить из кэша
  const cached = getBalanceCache();
  const saved = cached[String(i)];
  if (saved && (saved.pallets > 0 || saved.boxes > 0)) {
    palletsInput.value = saved.pallets;
    boxesInput.value = saved.boxes;
  }

  // Обработчики ввода для обоих полей
  const onInput = function () {
    const p = parseInt(stripSpaces(palletsInput.value)) || 0;
    const b = parseInt(stripSpaces(boxesInput.value)) || 0;
    setBalanceCache(i, { pallets: p, boxes: b });
    calculateShiftBalance(i);
  };
  palletsInput.addEventListener("input", onInput);
  boxesInput.addEventListener("input", onInput);
}

// localStorage helpers для баланса — теперь хранит { pallets, boxes }
function getBalanceCache() {
  try { return JSON.parse(localStorage.getItem(CACHE_BALANCE_KEY)) || {}; } catch { return {}; }
}
function setBalanceCache(machineId, value) {
  const cache = getBalanceCache();
  if (value.pallets > 0 || value.boxes > 0) {
    cache[String(machineId)] = value;
  } else {
    delete cache[String(machineId)];
  }
  localStorage.setItem(CACHE_BALANCE_KEY, JSON.stringify(cache));
}

// === Расчёт баланса смены (факт, должно быть и разница — в паллетах/коробках) ===
function calculateShiftBalance(machineId) {
  const palletsInput = document.getElementById(`factPallets${machineId}`);
  const boxesInput = document.getElementById(`factBoxes${machineId}`);
  const elapsedEl = document.getElementById(`elapsedTime${machineId}`);
  const expectedEl = document.getElementById(`expectedOutput${machineId}`);
  const diffEl = document.getElementById(`outputDiff${machineId}`);
  const unaccountedEl = document.getElementById(`unaccountedDowntime${machineId}`);
  const warningRow = document.getElementById(`unaccountedRow${machineId}`);
  const progressBar = document.getElementById(`progressBar${machineId}`);
  const progressText = document.getElementById(`progressText${machineId}`);

  if (!palletsInput || !boxesInput || !elapsedEl) return;

  // Время работы листа с учётом запуска/остановки (без них — с начала смены)
  const elapsedMinutes = getSheetWorkMinutes(machineId);
  const elapsedH = Math.floor(elapsedMinutes / 60);
  const elapsedM = Math.round(elapsedMinutes % 60);
  elapsedEl.textContent = `${elapsedH}ч ${elapsedM}мин`;

  // Параметры продукта
  const cavitations = parseInt(document.getElementById(`cavitations${machineId}`)?.value) || 0;
  const cyclesPerMin = parseFloat(document.getElementById(`cycles${machineId}`)?.value) || 0;
  const piecesPerBox = parseInt(document.getElementById(`piecesPerBox${machineId}`)?.value) || 1;
  const boxesPerPallet = parseInt(document.getElementById(`boxesPerPallet${machineId}`)?.value) || 1;

  if (cavitations === 0 || cyclesPerMin === 0) {
    expectedEl.textContent = "0";
    diffEl.textContent = "—";
    unaccountedEl.textContent = "—";
    progressBar.style.width = "0%";
    progressText.textContent = "0%";
    return;
  }

  // Записанные простои (все)
  const totalDowntime = getTotalDowntimeAllForMachine(machineId);

  // Должно быть: (прошло_времени - простои) × такты × кавитации → штуки → паллеты/коробки
  const effectiveMinutes = Math.max(0, elapsedMinutes - totalDowntime);
  const expectedPieces = Math.floor(effectiveMinutes * cyclesPerMin * cavitations);
  const expectedPB = piecesToPalletsBoxes(expectedPieces, piecesPerBox, boxesPerPallet);
  expectedEl.textContent = formatPalletsBoxes(expectedPB.pallets, expectedPB.boxes);

  // Факт выпуска: паллеты + коробки → штуки (для расчётов)
  const factPallets = parseInt(stripSpaces(palletsInput.value)) || 0;
  const factBoxes = parseInt(stripSpaces(boxesInput.value)) || 0;
  const factPieces = factPallets * boxesPerPallet * piecesPerBox + factBoxes * piecesPerBox;

  // Разница: факт - расчёт (в штуках для точности, выводим в паллетах/коробках)
  const diffPieces = factPieces - expectedPieces;
  const diffPB = piecesToPalletsBoxes(Math.abs(diffPieces), piecesPerBox, boxesPerPallet);
  const diffSign = diffPieces >= 0 ? "+" : "-";
  diffEl.textContent = `${diffSign}${formatPalletsBoxes(diffPB.pallets, diffPB.boxes)}`;

  // Неучтённый простой (минуты)
  const piecesPerMin = cyclesPerMin * cavitations; // штук в минуту при полной работе
  let unaccountedMinutes = 0;
  if (diffPieces < 0 && piecesPerMin > 0) {
    unaccountedMinutes = Math.round(Math.abs(diffPieces) / piecesPerMin);
  }
  unaccountedEl.textContent = `${unaccountedMinutes} мин`;

  // Прогресс-бар: факт / должно_быть (в процентах)
  let percent = 0;
  if (expectedPieces > 0) {
    percent = Math.round((factPieces / expectedPieces) * 100);
  }
  progressBar.style.width = `${Math.min(percent, 100)}%`;
  progressText.textContent = `${percent}%`;

  // Цветовая индикация
  const balanceContainer = document.getElementById(`shiftBalance${machineId}`);
  if (!balanceContainer) return;
  balanceContainer.classList.remove("status-ok", "status-warning", "status-danger");

  if (factPieces === 0) {
    // Не ввели факт — нейтральный
    return;
  }

  const tolerance = Math.max(expectedPieces * 0.05, 1); // ±5%
  if (Math.abs(diffPieces) <= tolerance) {
    balanceContainer.classList.add("status-ok");
    diffEl.textContent += " ✔";
  } else if (diffPieces < -tolerance) {
    balanceContainer.classList.add("status-danger");
    warningRow.style.display = "flex";
  } else {
    balanceContainer.classList.add("status-warning");
    warningRow.style.display = "none";
  }
}

// Прошло времени с начала смены (минуты)
// Начало текущей смены (08:00/20:00) — локальный аналог get_shift_start().
function getShiftStartDate() {
  const now = new Date();
  const hour = now.getHours();
  let shiftStart;

  if (hour >= 8 && hour < 20) {
    // Дневная: началась сегодня в 08:00
    shiftStart = new Date(now);
    shiftStart.setHours(8, 0, 0, 0);
  } else if (hour >= 20) {
    // Ночная (вечер): началась сегодня в 20:00
    shiftStart = new Date(now);
    shiftStart.setHours(20, 0, 0, 0);
  } else {
    // Ночная (утро): началась вчера в 20:00
    shiftStart = new Date(now);
    shiftStart.setDate(shiftStart.getDate() - 1);
    shiftStart.setHours(20, 0, 0, 0);
  }
  return shiftStart;
}

function getElapsedShiftMinutes() {
  return Math.max(0, (Date.now() - getShiftStartDate().getTime()) / 60000);
}

// ==================== ЗАПУСК/ОСТАНОВКА ЛИСТА (этап 1) ====================
// started_at/stopped_at живут на сервере в RouteSheet (общие для всех
// телефонов), NULL — лист работает всю смену как раньше.

function findSheet(machineId) {
  return sheets.find((s) => String(s.id) === String(machineId));
}

function fmtClockTime(date) {
  return date.toLocaleTimeString("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ISO без смещения («2026-12-31T14:30») — сервер хранит naive datetime.
function isoLocal(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}`;
}

// Введённые ч/мин без AM/PM приводятся к текущей смене:
// дневная (08–20): 2:30 → 14:30; ночная (20–08): 2:30 → 02:30.
// null — поля пустые (кнопка = «сейчас»), NaN — некорректный ввод.
function runTimeFromInputs(hoursEl, minutesEl) {
  const hasH = hoursEl.value.trim() !== "";
  const hasM = minutesEl.value.trim() !== "";
  if (!hasH && !hasM) return null;
  const h = parseInt(hoursEl.value) || 0;
  const m = parseInt(minutesEl.value) || 0;
  if (h < 0 || h > 23 || m < 0 || m > 59) return NaN;
  const shiftStart = getShiftStartDate();
  let off =
    h * 60 + m - (shiftStart.getHours() * 60 + shiftStart.getMinutes());
  while (off < 0) off += 720; // длина смены — 12 ч
  return new Date(shiftStart.getTime() + off * 60000);
}

// Минуты работы листа: от max(начало смены, запуск) до min(сейчас, остановка)
/**
 * Окно работы листа: max(начало смены, запуск) → min(сейчас, остановка).
 * Нет запуска — начало смены; нет остановки — «сейчас».
 */
function getRunWindow(machineId) {
  const sheet = findSheet(machineId);
  let from = getShiftStartDate();
  let to = new Date();
  if (sheet && sheet.started_at) {
    const st = new Date(sheet.started_at);
    if (st > from) from = st;
  }
  if (sheet && sheet.stopped_at) {
    const sp = new Date(sheet.stopped_at);
    if (sp < to) to = sp;
  }
  if (to < from) to = from;
  return { from, to };
}

function getSheetWorkMinutes(machineId) {
  const { from, to } = getRunWindow(machineId);
  return Math.max(0, (to.getTime() - from.getTime()) / 60000);
}

function renderRunState(machineId) {
  const startEl = document.getElementById(`startStatus${machineId}`);
  const stopEl = document.getElementById(`stopStatus${machineId}`);
  if (!startEl || !stopEl) return;
  startEl.textContent = "";
  stopEl.textContent = "";
  startEl.classList.remove("set");
  stopEl.classList.remove("set");
  const startBtn = document.querySelector(`.start-btn[data-machine="${machineId}"]`);
  const stopBtn = document.querySelector(`.stop-btn[data-machine="${machineId}"]`);
  if (startBtn) startBtn.classList.remove("set");
  if (stopBtn) stopBtn.classList.remove("set");
  const tabBtn = document.querySelector(`#tabNav [data-tab="machine${machineId}"]`);
  const sheet = findSheet(machineId);
  if (tabBtn) tabBtn.classList.toggle("stopped", !!(sheet && sheet.stopped_at));
  if (!sheet) return;
  // Предзаполнение полей временем, если они пустые (после загрузки листов
  // или кэшированного HTML — иначе время «теряется» на глазах).
  const fillRunInputs = (hEl, mEl, iso) => {
    if (!hEl || !mEl || hEl.value || mEl.value) return;
    const d = new Date(iso);
    hEl.value = d.getHours();
    mEl.value = d.getMinutes();
  };
  if (sheet.started_at) {
    fillRunInputs(
      document.getElementById(`startHours${machineId}`),
      document.getElementById(`startMinutes${machineId}`),
      sheet.started_at,
    );
  }
  if (sheet.stopped_at) {
    fillRunInputs(
      document.getElementById(`stopHours${machineId}`),
      document.getElementById(`stopMinutes${machineId}`),
      sheet.stopped_at,
    );
  }
  if (sheet.started_at) {
    startEl.textContent = `с ${fmtClockTime(new Date(sheet.started_at))}`;
    startEl.classList.add("set");
    if (startBtn) startBtn.classList.add("set");
  }
  if (sheet.stopped_at) {
    stopEl.textContent = `в ${fmtClockTime(new Date(sheet.stopped_at))}`;
    stopEl.classList.add("set");
    if (stopBtn) stopBtn.classList.add("set");
  }
}

async function setSheetRun(machineId, patch) {
  const sheet = findSheet(machineId);
  if (sheet) {
    Object.assign(sheet, patch);
    localStorage.setItem(CACHE_SHEETS_KEY, JSON.stringify(sheets));
  }
  // Write-through: PATCH ложится в очередь ДО отправки — закрытие приложения
  // или таймаут записи не потеряют запуск/остановку (PATCH идемпотентен,
  // повтор при реплее безопасен). При успехе запись убираем из очереди.
  // Ключ — на КАЖДОЕ поле: иначе зависший в очереди «⏹ Стоп» не перетрётся
  // записью сброса и при реплее вернёт остановку обратно.
  const url = `/api/sheets/${machineId}`;
  const headers = { "Content-Type": "application/json" };
  const entries = Object.entries(patch).map(([field, value]) => ({
    key: `sheet-${machineId}-${field}`,
    url,
    method: "PATCH",
    body: { [field]: value },
    headers,
    timestamp: Date.now(),
  }));
  entries.forEach(enqueueOfflineRequest);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), WRITE_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "PATCH",
      headers,
      body: JSON.stringify(patch),
      signal: ctrl.signal,
    });
    if (response.ok) {
      entries.forEach((entry) => removeQueuedRequest(entry.key));
      void replayOfflineQueue(); // заодно продвинуть остальную очередь
    }
  } catch {
    // Офлайн/таймаут — запись осталась в очереди, реплей повторит
  } finally {
    clearTimeout(timer);
  }
  renderRunState(machineId);
  calculateShiftBalance(machineId);
}

async function applyRun(machineId, kind) {
  const hoursEl = document.getElementById(`${kind}Hours${machineId}`);
  const minutesEl = document.getElementById(`${kind}Minutes${machineId}`);
  if (!hoursEl || !minutesEl) return;

  let when = runTimeFromInputs(hoursEl, minutesEl);
  if (Number.isNaN(when)) {
    showNotification("Укажите корректное время: часы 0–23, минуты 0–59", "error");
    return;
  }
  if (when === null) when = new Date(); // поля пустые — «сейчас»

  const sheet = findSheet(machineId);
  if (kind === "start") {
    if (sheet && sheet.stopped_at && when >= new Date(sheet.stopped_at)) {
      showNotification("Время запуска позже времени остановки", "error");
      return;
    }
    await setSheetRun(machineId, { started_at: isoLocal(when) });
    showNotification(`М-${sheetNumber(machineId)}: запуск в ${fmtClockTime(when)}`, "success");
  } else {
    if (sheet && sheet.started_at && when <= new Date(sheet.started_at)) {
      showNotification("Время остановки раньше времени запуска", "error");
      return;
    }
    await setSheetRun(machineId, { stopped_at: isoLocal(when) });
    showNotification(`М-${sheetNumber(machineId)}: остановка в ${fmtClockTime(when)}`, "success");
  }
}

// Отмена ошибочного «▶ Запуск»/«⏹ Стоп»: null → лист снова работает всю смену.
function clearSheetRun(machineId) {
  for (const kind of ["start", "stop"]) {
    const hoursEl = document.getElementById(`${kind}Hours${machineId}`);
    const minutesEl = document.getElementById(`${kind}Minutes${machineId}`);
    if (hoursEl) hoursEl.value = "";
    if (minutesEl) minutesEl.value = "";
  }
  // setSheetRun меняет локальное состояние синхронно (до первого await),
  // поэтому следующие за ним перерасчёты уже видят сброшенное окно работы.
  void setSheetRun(machineId, { started_at: null, stopped_at: null });
}

function wireSheetRun(i) {
  const startBtn = document.querySelector(`.start-btn[data-machine="${i}"]`);
  const stopBtn = document.querySelector(`.stop-btn[data-machine="${i}"]`);
  if (!startBtn || !stopBtn) return;

  startBtn.addEventListener("click", () => applyRun(i, "start"));
  stopBtn.addEventListener("click", () => applyRun(i, "stop"));
  renderRunState(i);
}



// Аккордеоны панелей (делегирование — работает и для новых листов)
document.addEventListener("click", (e) => {
  const accBtn = e.target.closest(
    ".downtime-accordion-btn, .balance-accordion-btn",
  );
  if (!accBtn) return;
  const machineId = accBtn.dataset.machine;
  const isBalance = accBtn.classList.contains("balance-accordion-btn");
  const prefix = isBalance ? "balanceAccordion" : "downtimeAccordion";
  const label = isBalance ? "⚖️ Баланс смены" : "⏱ Простои";
  const content = document.getElementById(`${prefix}${machineId}`);
  if (content) {
    content.classList.toggle("collapsed");
    accBtn.textContent = `${label} ${content.classList.contains("collapsed") ? "▾" : "▴"}`;
  }
});

// Форма калькулятора ленты
function setupTapeForm() {
  const form = document.getElementById("tapeForm");
  if (!form) return;

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    calculateTape();
  });

  form.addEventListener("reset", function () {
    setTimeout(() => {
      // Скрыть все результаты
      document.getElementById("tapeResults").style.display = "none";
      document.getElementById("forwardResults").style.display = "none";
      document.getElementById("reverseResults").style.display = "none";
      document.getElementById("droblenkaCard").style.display = "none";
      document.getElementById("rollWeightCard").style.display = "none";
      // Обнулить значения
      document.getElementById("tapeNeeded").textContent = "0";
      document.getElementById("tapePlus10").textContent = "0";
      document.getElementById("piecesPossible").textContent = "0";
      document.getElementById("droblenkaValue").textContent = "0";
      document.getElementById("rollWeightValue").textContent = "0";
    }, 10);
  });

  // Автоформатирование поля «Требуемое количество изделий»
  const requiredPiecesInput = document.getElementById("requiredPieces");
  if (requiredPiecesInput) {
    requiredPiecesInput.addEventListener("input", () => {
      formatInputValue(requiredPiecesInput);
    });
  }
}

// Окно добавления продукта
function parseOptionalNumber(value, cast) {
  // Пустая строка -> null (поле не заполнено), иначе приведение типа
  if (value === null || value === undefined || String(value).trim() === "") {
    return null;
  }
  const parsed = cast(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function setupReferencePanel() {
  const addBtn = document.getElementById("addProductBtn");
  const modal = document.getElementById("addProductModal");
  const closeBtn = document.getElementById("closeModal");
  const cancelBtn = document.getElementById("cancelAdd");
  const form = document.getElementById("addProductForm");
  const titleEl = document.getElementById("productModalTitle");
  const submitBtn = document.getElementById("saveProductBtn");
  const searchInput = document.getElementById("referenceSearch");

  const setField = (id, value) => {
    document.getElementById(id).value = value == null ? "" : value;
  };

  // product === null — новый продукт, иначе редактирование существующего
  const openModal = (product) => {
    editingProduct = product || null;
    form.reset();
    if (product) {
      setField("newProductName", product.name);
      setField("newBoxSize", product.box_size);
      setField("newBagSize", product.bag_size);
      setField("newCavitations", product.cavitations);
      setField("newCycles", product.cycles_per_minute);
      setField("newPiecesPerBox", product.pieces_per_box);
      setField("newBoxesPerPallet", product.boxes_per_pallet);
      setField("newPacketsPerBox", product.packets_per_box);
      setField("newWastePercent", product.waste_percent);
      setField("newAvgWeight", product.avg_weight);
    }
    if (titleEl) titleEl.textContent = product ? "Редактировать продукт" : "Новый продукт";
    if (submitBtn) submitBtn.textContent = product ? "Сохранить" : "Добавить";
    modal.style.display = "flex";
  };

  const closeModal = () => {
    modal.style.display = "none";
    form.reset();
    editingProduct = null;
  };

  // Вызывается из списка справочника (onclick в разметке)
  window.editProductFromRef = function (productId) {
    const product = productCache.find((p) => p.id === productId);
    if (product) openModal(product);
  };

  if (addBtn) {
    addBtn.addEventListener("click", () => openModal(null));
  }
  // Поиск по справочнику — фильтрация уже загруженного списка (офлайн)
  if (searchInput) {
    searchInput.addEventListener("input", () => loadProductList());
  }
  if (closeBtn) {
    closeBtn.addEventListener("click", closeModal);
  }
  if (cancelBtn) {
    cancelBtn.addEventListener("click", closeModal);
  }

  // Закрытие модального окна при клике на оверлей
  if (modal) {
    modal.addEventListener("click", function (e) {
      if (e.target === modal) closeModal();
    });
  }

  if (form) {
    form.addEventListener("submit", async function (e) {
      e.preventDefault();
      const name = document.getElementById("newProductName").value.trim();
      if (!name) {
        showNotification("Введите наименование", "error");
        return;
      }

      const productData = {
        name: name,
        box_size: document.getElementById("newBoxSize").value.trim() || null,
        bag_size: document.getElementById("newBagSize").value.trim() || null,
        cavitations: parseInt(document.getElementById("newCavitations").value),
        cycles_per_minute: parseFloat(
          document.getElementById("newCycles").value,
        ),
        pieces_per_box: parseInt(
          document.getElementById("newPiecesPerBox").value,
        ),
        boxes_per_pallet: parseInt(
          document.getElementById("newBoxesPerPallet").value,
        ),
        // Необязательные поля: пустое значение -> null
        packets_per_box: parseOptionalNumber(
          document.getElementById("newPacketsPerBox").value,
          parseInt,
        ),
        waste_percent: parseOptionalNumber(
          document.getElementById("newWastePercent").value,
          parseFloat,
        ),
        avg_weight: parseOptionalNumber(
          document.getElementById("newAvgWeight").value,
          parseFloat,
        ),
      };
      // Переименование: сервер ищет запись по старому имени
      if (editingProduct) productData.old_name = editingProduct.name;

      try {
        const response = await customFetch("/api/products", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(productData),
        });

        const result = await response.json();
        if (result.success) {
          await loadProductCache();
          loadProductList();
          const action = editingProduct ? "обновлён" : "добавлен";
          showNotification(`"${name}" ${action} в справочнике`, "success");
          closeModal();
        } else {
          showNotification(result.error || "Ошибка сохранения", "error");
        }
      } catch (error) {
        showNotification("Ошибка сохранения", "error");
      }
    });
  }
}

async function loadProductList() {
  const list = document.getElementById("productList");
  if (!list) return;

  try {
    await loadProductCache();
  } catch (e) {
    /* ignore */
  }

  if (productCache.length === 0) {
    list.innerHTML = `
            <div class="empty-state">
                <div class="empty-icon">📦</div>
                <p>Справочник пуст</p>
                <p style="font-size: 0.8rem; margin-top: 4px;">Добавьте первый продукт</p>
            </div>
        `;
    return;
  }

  const searchEl = document.getElementById("referenceSearch");
  const query = (searchEl && searchEl.value.trim().toLowerCase()) || "";
  // Подстрока по наименованию без учёта регистра
  const items = query
    ? productCache.filter((p) => p.name.toLowerCase().includes(query))
    : productCache;

  if (items.length === 0) {
    list.innerHTML = `
            <div class="empty-state">
                <div class="empty-icon">🔍</div>
                <p>Ничего не найдено</p>
                <p style="font-size: 0.8rem; margin-top: 4px;">Попробуйте другой запрос</p>
            </div>
        `;
    return;
  }

  list.innerHTML = items
    .map(
      (p) => `
        <div class="product-item">
            <div class="product-info">
                <div class="product-name">${escapeHtml(p.name)}</div>
                <div class="product-details">
                    ${p.cavitations} кавит. · ${p.cycles_per_minute} такт/мин · ${p.pieces_per_box} шт/кор · ${p.boxes_per_pallet} кор/палл
                    ${p.packets_per_box != null ? ` · ${p.packets_per_box} пак/кор` : ""}
                    ${p.waste_percent != null ? ` · отход ${p.waste_percent}%` : ""}
                    ${p.avg_weight != null ? ` · ${p.avg_weight} г` : ""}
                    ${p.box_size ? ` · короб ${escapeHtml(p.box_size)}` : ""}
                    ${p.bag_size ? ` · пакет ${escapeHtml(p.bag_size)}` : ""}
                </div>
            </div>
            <button class="btn btn-secondary" onclick="editProductFromRef(${p.id})" title="Редактировать">✏️</button>
            <button class="btn btn-danger" onclick="deleteProductFromRef(${p.id})" title="Удалить">✕</button>
        </div>
    `,
    )
    .join("");
}

// ==================== СОСТОЯНИЕ МАРШРУТНЫХ ЛИСТОВ ====================

/** Обновить локальный список листов (изделие/количество) и persist */
function setSheetProduct(machineId, productId, productName) {
  const sheet = sheets.find((s) => String(s.id) === String(machineId));
  if (!sheet) return;
  if (productId !== undefined) sheet.product_id = productId;
  if (productName !== undefined) sheet.product_name = productName;
  localStorage.setItem(CACHE_SHEETS_KEY, JSON.stringify(sheets));
}

/** Один промис загрузки листов на сессию (init и loadMachineProduct делят его) */
function loadSheetsOnce() {
  if (!sheetsPromise) sheetsPromise = loadSheets();
  return sheetsPromise;
}

/** Листы: сначала localStorage (офлайн), затем сервер; синхронизируем панели */
async function loadSheets() {
  try {
    sheets = JSON.parse(localStorage.getItem(CACHE_SHEETS_KEY)) || [];
  } catch {
    sheets = [];
  }
  try {
    const response = await customFetch("/api/sheets");
    const fresh = await response.json();
    if (Array.isArray(fresh) && fresh.length > 0) {
      // При «дырявом» интернете SW может отдать устаревший кэш ответа
      // /api/sheets (без запуска/остановки) — не теряем их из локального
      // состояния. Исключение: поле правили локально и запись ещё в очереди
      // (в т.ч. сброс в null) — локальное значение новее кэша, не затираем.
      const known = new Map(sheets.map((s) => [String(s.id), s]));
      fresh.forEach((s) => {
        const old = known.get(String(s.id));
        if (!old) return;
        for (const f of ["started_at", "stopped_at"]) {
          // Правка поля ещё в офлайн-очереди → локальное значение новее
          // ответа/кэша (в т.ч. сброс в null); иначе не теряем запуск/
          // остановку, если SW отдал устаревший ответ без них.
          if (hasQueuedSheetWrite(s.id, f) || (!s[f] && old[f])) s[f] = old[f];
        }
      });
      sheets = fresh;
      localStorage.setItem(CACHE_SHEETS_KEY, JSON.stringify(fresh));
    }
  } catch (error) {
    console.warn("[offline] Листы смены не обновлены, использую кэш:", error.message);
  }
  syncSheetPanels();
  return sheets;
}

/** Добавляем панели недостающих листов (сервер создал лист с другого телефона).
 * Ничего не удаляем и не перезаписываем введённое. */
function syncSheetPanels() {
  for (const sheet of sheets) {
    if (!document.getElementById(`machine${sheet.id}`)) {
      addSheetPanel(sheet.id, sheet.number, sheet.required_qty);
    } else {
      updateSheetNumber(sheet.id, sheet.number);
    }
    wireMachine(sheet.id);
    // Панели могли быть обвязаны ДО прихода листов (wiredMachines не
    // перевязывает) — подсветку запуска/остановки перерисовываем всегда.
    renderRunState(sheet.id);
  }
}

function updateSheetNumber(machineId, number) {
  if (!number) return;
  const tabBtn = document.querySelector(`.tab-btn[data-tab="machine${machineId}"]`);
  if (tabBtn) tabBtn.textContent = `М-${number}`;
  const panel = document.getElementById(`machine${machineId}`);
  const span = panel && panel.querySelector(".sheet-number");
  if (span) span.textContent = number;
}

/** Захватываем эталон панели, пока она есть в DOM (сервер всегда рендерит М-1). */
function captureSheetTemplate() {
  if (sheetTemplate) return;
  const first = document.querySelector("main .tab-content[id^='machine']");
  if (!first) return;
  sheetTemplateId = first.id.slice(7);
  sheetTemplate = first.cloneNode(true);
}

/** Клон последней панели (или эталона) → новая панель листа со сбросом значений. */
function addSheetPanel(sheetId, number, requiredQty) {
  const panels = document.querySelectorAll("main .tab-content[id^='machine']");
  const last = panels[panels.length - 1];

  // Источник клона: живая панель, иначе эталон (если все листы удалили).
  const source = last || sheetTemplate;
  if (!source) return null;
  const oldId = (last ? last.id : `machine${sheetTemplateId}`).slice(7);

  const clone = source.cloneNode(true);
  clone.id = `machine${sheetId}`;
  clone.classList.remove("active");

  clone.querySelectorAll("[id]").forEach((el) => {
    if (el.id.endsWith(oldId)) {
      el.id = el.id.slice(0, el.id.length - oldId.length) + sheetId;
    }
  });
  clone.querySelectorAll("[data-machine]").forEach((el) => {
    if (el.dataset.machine === oldId) el.dataset.machine = String(sheetId);
  });
  clone.querySelectorAll("[onclick]").forEach((el) => {
    el.setAttribute(
      "onclick",
      el.getAttribute("onclick").split(oldId).join(String(sheetId)),
    );
  });

  // Вставляем клон В DOM ДО сброса — иначе getElementById ниже не найдёт его
  // элементы (клон вне документа) и бросит исключение, панель не появится.
  if (last) last.insertAdjacentElement("afterend", clone);
  else document.querySelector("main").appendChild(clone);

  // Обязательный сброс: клон тащит значения, логи и баланс панели-источника
  clearForm(sheetId);
  document.getElementById(`pallets${sheetId}`).textContent = "0";
  document.getElementById(`boxes${sheetId}`).textContent = "0";
  document.getElementById(`pieces${sheetId}`).textContent = "0";
  document.getElementById(`results${sheetId}`).style.display = "none";
  document.getElementById(`factPallets${sheetId}`).value = "";
  document.getElementById(`factBoxes${sheetId}`).value = "";
  document.getElementById(`downtimeNote${sheetId}`).value = "";
  const durationInput = document.getElementById(`downtimeDuration${sheetId}`);
  if (durationInput) {
    durationInput.value = "";
    durationInput.style.display = "none";
    durationInput.required = false;
  }
  const typeSelect = document.getElementById(`downtimeType${sheetId}`);
  if (typeSelect) typeSelect.value = "roller_7";
  document.getElementById(`downtimeLog${sheetId}`).innerHTML = "";
  const autoComplete = document.getElementById(`autocomplete${sheetId}`);
  if (autoComplete) {
    autoComplete.innerHTML = "";
    autoComplete.classList.remove("show");
  }
  const qtyInput = document.getElementById(`requiredQty${sheetId}`);
  if (qtyInput) qtyInput.value = requiredQty || "";
  updatePlanTime(sheetId);
  // Обратный расчёт — клон тащит время панели-источника, обнуляем
  const calcHours = document.getElementById(`calcHours${sheetId}`);
  const calcMinutes = document.getElementById(`calcMinutes${sheetId}`);
  if (calcHours) calcHours.value = "";
  if (calcMinutes) calcMinutes.value = "";
  updateTimeCalc(sheetId);
  // Запуск/остановка — состояние листа, клон тащит значения источника
  ["startHours", "startMinutes", "stopHours", "stopMinutes"].forEach((p) => {
    const el = document.getElementById(`${p}${sheetId}`);
    if (el) el.value = "";
  });
  ["startStatus", "stopStatus"].forEach((p) => {
    const el = document.getElementById(`${p}${sheetId}`);
    if (el) {
      el.textContent = "";
      el.classList.remove("set");
    }
  });
  clone.querySelectorAll(".start-btn, .stop-btn").forEach((b) => b.classList.remove("set"));

  // Вкладка «М-N» перед кнопкой «＋»
  const tabBtn = document.createElement("button");
  tabBtn.className = "tab-btn";
  tabBtn.dataset.tab = `machine${sheetId}`;
  tabBtn.textContent = `М-${number}`;
  document.getElementById("addSheetBtn").before(tabBtn);

  // Номер в шапке панели — иначе клон тащит номер панели-источника
  const numSpan = clone.querySelector(".sheet-number");
  if (numSpan) numSpan.textContent = number;

  return clone;
}

/** Новый лист: id генерируем здесь (< 2^53, работает офлайн), номер — max+1.
 * Ответ сервера уточняет номер, если параллельно лист создал другой телефон. */
async function addSheet() {
  const id = Date.now() + Math.floor(Math.random() * 1000);
  const number = sheets.reduce((m, s) => Math.max(m, s.number || 0), 0) + 1;
  const sheet = {
    id,
    number,
    product_id: null,
    product_name: null,
    required_qty: null,
  };
  sheets.push(sheet);
  localStorage.setItem(CACHE_SHEETS_KEY, JSON.stringify(sheets));

  addSheetPanel(id, number, null);
  wireMachine(id);
  activateTab(`machine${id}`);
  const input = document.getElementById(`productName${id}`);
  if (input) input.focus();

  try {
    const response = await customFetch("/api/sheets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const saved = await response.json();
    if (saved && saved.id) {
      const local = sheets.find((s) => String(s.id) === String(id));
      if (local) {
        local.number = saved.number;
        updateSheetNumber(id, saved.number);
        localStorage.setItem(CACHE_SHEETS_KEY, JSON.stringify(sheets));
      }
    }
  } catch {
    // Офлайн — POST уйдёт в очередь, id тот же, сервер вернёт этот же лист
  }
}

/** Удаление листа; простои остаются в БД как история смены */
async function deleteSheet(machineId) {
  const wasActive =
    document.querySelector(".tab-btn.active")?.dataset.tab ===
    `machine${machineId}`;
  if (!confirm(`Удалить маршрутный лист М-${sheetNumber(machineId)}?`)) return;

  try {
    await customFetch(`/api/sheets/${machineId}`, { method: "DELETE" });
  } catch {
    // Офлайн — удаление уйдёт в очередь
  }

  const panel = document.getElementById(`machine${machineId}`);
  if (panel) panel.remove();
  const tabBtn = document.querySelector(`.tab-btn[data-tab="machine${machineId}"]`);
  if (tabBtn) tabBtn.remove();

  sheets = sheets.filter((s) => String(s.id) !== String(machineId));
  localStorage.setItem(CACHE_SHEETS_KEY, JSON.stringify(sheets));

  if (machineIds().length === 0) {
    addSheet(); // смена всегда хотя бы с одним листом
    return;
  }
  if (wasActive) activateTab(`machine${machineIds()[0]}`);
}

function setupSheets() {
  captureSheetTemplate();
  document.getElementById("addSheetBtn").addEventListener("click", addSheet);
  document.addEventListener("click", (e) => {
    const btn = e.target.closest(".sheet-del-btn");
    if (btn) deleteSheet(btn.dataset.machine);
  });
}

// Загрузка начальных данных
async function loadInitialData() {
  for (const i of machineIds()) {
    await loadMachineProduct(i);
    await loadDowntimeLog(i);
    updateAvailableTime(i);
  }
}

// Изделие листа смены: серверный список листов → карточка справочника.
// Если справочник ещё не подтянут, используем product_name из ответа сервера.
async function loadMachineProduct(machineId) {
  let sheet = sheets.find((s) => String(s.id) === String(machineId));
  if (!sheet) {
    try {
      await loadSheetsOnce();
      sheet = sheets.find((s) => String(s.id) === String(machineId));
    } catch {
      // офлайн — остаёмся с локальными данными
    }
  }
  if (!sheet) {
    clearForm(machineId);
    return;
  }

  const product =
    productCache.find((p) => p.id === sheet.product_id) ||
    (sheet.product_name ? { name: sheet.product_name } : null);
  if (!product) {
    clearForm(machineId);
    return;
  }

  document.getElementById(`productName${machineId}`).value = product.name;
  if (product.cavitations !== undefined) {
    document.getElementById(`cavitations${machineId}`).value =
      product.cavitations;
    document.getElementById(`cycles${machineId}`).value =
      product.cycles_per_minute;
    document.getElementById(`piecesPerBox${machineId}`).value =
      product.pieces_per_box;
    document.getElementById(`boxesPerPallet${machineId}`).value =
      product.boxes_per_pallet;
  }

  updateShiftOutput(machineId);
  updateHourlyRate(machineId);
  calculateShiftBalance(machineId);
}

function clearForm(machineId) {
  document.getElementById(`productName${machineId}`).value = "";
  document.getElementById(`cavitations${machineId}`).value = "1";
  document.getElementById(`cycles${machineId}`).value = "";
  document.getElementById(`piecesPerBox${machineId}`).value = "1";
  document.getElementById(`boxesPerPallet${machineId}`).value = "1";
  updateShiftOutput(machineId);
  updateHourlyRate(machineId);
}

// Привязка выбранного изделия к листу (без правки справочника):
// вызывается из «Посчитать», чтобы выбор переживал перезагрузку.
// Ищем изделие в справочнике по точному имени; своего имени не создаём —
// это задача «Сохранить».
async function bindMachineProduct(machineId) {
  try {
    const name = document.getElementById(`productName${machineId}`).value.trim();
    if (!name) return;

    const product = productCache.find(
      (p) => p.name.toLowerCase() === name.toLowerCase(),
    );
    if (!product) {
      showNotification(
        `"${name}" нет в справочнике — выбор листа не сохранён (добавь через «Сохранить»)`,
        "info",
      );
      return;
    }

    const sheet = sheets.find((s) => String(s.id) === String(machineId));
    if (sheet && sheet.product_id === product.id) return; // уже привязано

    setSheetProduct(machineId, product.id);

    await customFetch(`/api/sheets/${machineId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product_id: product.id }),
    });
  } catch (error) {
    console.warn("[bind] не удалось сохранить привязку:", error);
  }
}

// Сохранение продукта
async function saveProduct(machineId) {
  const name = document.getElementById(`productName${machineId}`).value.trim();
  if (!name) {
    showNotification("Введите наименование продукции", "error");
    return;
  }

  const productData = {
    name: name,
    machine_id: machineId,
    cavitations: parseInt(
      document.getElementById(`cavitations${machineId}`).value,
    ),
    cycles_per_minute: parseFloat(
      document.getElementById(`cycles${machineId}`).value,
    ),
    pieces_per_box: parseInt(
      document.getElementById(`piecesPerBox${machineId}`).value,
    ),
    boxes_per_pallet: parseInt(
      document.getElementById(`boxesPerPallet${machineId}`).value,
    ),
  };

  try {
    const response = await customFetch("/api/products", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(productData),
    });

    const result = await response.json();
    if (result.success) {
      // Изделие листа = новое изделие справочника
      setSheetProduct(machineId, result.id);

      try {
        await customFetch(`/api/sheets/${machineId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ product_id: result.id }),
        });
      } catch {
        // Офлайн — привязка листа обновится при синхронизации
      }

      await loadProductCache();
      const action = result.updated ? "обновлены" : "сохранены";
      showNotification(`Данные "${name}" ${action}`, "success");
      updateShiftOutput(machineId);
      updateHourlyRate(machineId);
    }
  } catch (error) {
    // Офлайн-режим: показываем предупреждение, привязка листа — локально
    console.warn("[offline] Сохранение в очередь, сервер недоступен");
    setSheetProduct(machineId, null, name);
    showNotification(`"${name}" сохранён офлайн`, "info");
    updateShiftOutput(machineId);
    updateHourlyRate(machineId);
  }
}

/**
 * Работает полностью офлайн.
 * Плитка результатов убрана: расчёт «за смену» — в отчёте «📦 Заказ на смену»,
 * здесь остаётся проверка данных и обновление времени/чипов.
 */
function calculateProduction(machineId) {
  const cavitations = parseInt(document.getElementById(`cavitations${machineId}`).value) || 0;
  const cyclesPerMin = parseFloat(document.getElementById(`cycles${machineId}`).value) || 0;
  const piecesPerBox = parseInt(document.getElementById(`piecesPerBox${machineId}`).value) || 1;
  const boxesPerPallet = parseInt(document.getElementById(`boxesPerPallet${machineId}`).value) || 1;

  if (cavitations <= 0 || cyclesPerMin <= 0) {
    showNotification(
      "Заполните кавитации и такты/мин (или выберите изделие из справочника)",
      "error",
    );
    document.getElementById(`pallets${machineId}`).textContent = "0";
    document.getElementById(`boxes${machineId}`).textContent = "0";
    document.getElementById(`pieces${machineId}`).textContent = "0";
    return;
  }

  // «Посчитать» запоминает выбор: привязываем изделие к машине, не трогая
  // справочник («Сохранить» — для правки базы).
  bindMachineProduct(machineId);

  // Определяем оставшееся время до конца смены (дублирует get_current_shift из app.py)
  const remainingMinutes = getRemainingShiftMinutes();
  if (remainingMinutes <= 0) {
    showNotification("Смена окончена — считать нечего", "info");
    document.getElementById(`pallets${machineId}`).textContent = "0";
    document.getElementById(`boxes${machineId}`).textContent = "0";
    document.getElementById(`pieces${machineId}`).textContent = "0";
    return;
  }

  // === СИНХРОНИЗИРОВАННАЯ ЛОГИКА ТЕКУЩЕГО ПРОСТОЯ ===
  let currentDowntimeMinutes = 0;
  const now = new Date();

  const allDowntimes = getDowntimeListForMachine(machineId) || [];

  allDowntimes.forEach(d => {
    const downtimeStart = new Date(d.timestamp);
    const duration = Number(d.duration_minutes || 0);
    const downtimeEnd = new Date(downtimeStart.getTime() + duration * 60 * 1000);

    if (downtimeStart <= now && downtimeEnd > now) {
      const remainingDowntimeForThisLog = (downtimeEnd - now) / 1000 / 60;
      currentDowntimeMinutes = Math.min(remainingMinutes, remainingDowntimeForThisLog);
    }
  });

  const effectiveTime = Math.max(0, remainingMinutes - currentDowntimeMinutes);

  // === ТОЧНЫЙ КАСКАДНЫЙ РАСЧЕТ (без float-ошибок) ===
  const totalPieces = Math.floor(effectiveTime * cyclesPerMin * cavitations);

  const piecesPerPallet = piecesPerBox * boxesPerPallet;

  // 1. Считаем целые паллеты
  const fullPallets = Math.floor(totalPieces / piecesPerPallet);
  const remPiecesAfterPallets = totalPieces % piecesPerPallet;

  // 2. Из остатка штук считаем целые коробки
  const remainingBoxes = Math.floor(remPiecesAfterPallets / piecesPerBox);
  // 3. Оставшиеся штуки, которые не поместились в целую коробку
  const remainingPieces = remPiecesAfterPallets % piecesPerBox;

  document.getElementById(`pallets${machineId}`).textContent = fullPallets;
  document.getElementById(`boxes${machineId}`).textContent = Math.max(0, remainingBoxes);
  document.getElementById(`pieces${machineId}`).textContent = remainingPieces;

  // Показать результаты
  const resultsPanel = document.getElementById(`results${machineId}`);
  if (resultsPanel) resultsPanel.style.display = "grid";

  updateAvailableTime(machineId);
}

/**
 * Оставшиеся минуты до конца смены (с учётом -10 мин смещения).
 * Дублирует get_current_shift() из app.py.
 * День: 8:00–20:00, Ночь: 20:00–8:00
 */
function getRemainingShiftMinutes() {
  const now = new Date();
  const hour = now.getHours();
  let targetEnd;

  if (hour >= 8 && hour < 20) {
    // Дневная смена → конец сегодня в 20:00
    targetEnd = new Date(now);
    targetEnd.setHours(20, 0, 0, 0);
  } else if (hour >= 20) {
    // Ночная смена (вечер) → конец завтра в 8:00
    targetEnd = new Date(now);
    targetEnd.setDate(targetEnd.getDate() + 1);
    targetEnd.setHours(8, 0, 0, 0);
  } else {
    // Ночная смена (утро) → конец сегодня в 8:00
    targetEnd = new Date(now);
    targetEnd.setHours(8, 0, 0, 0);
  }

  const diffMs = targetEnd.getTime() - now.getTime();
  // -10 минут как в серверном коде
  return Math.max(0, Math.floor(diffMs / 60000) - 10);
}

function resetCalculator(machineId) {
  // Запуск/остановку тоже сбрасываем (ошибочные «▶»/«⏹»), но спрашиваем:
  // без подтверждения легко потерять окно работы легитимного листа.
  const sheet = findSheet(machineId);
  let runCleared = false;
  if (sheet && (sheet.started_at || sheet.stopped_at)) {
    runCleared = confirm(
      "Сбросить время запуска/остановки листа?\n" +
        "Иначе время работы листа останется, сбросится только калькулятор.",
    );
  }
  if (runCleared) clearSheetRun(machineId);

  clearForm(machineId);
  document.getElementById(`pallets${machineId}`).textContent = "0";
  document.getElementById(`boxes${machineId}`).textContent = "0";
  document.getElementById(`pieces${machineId}`).textContent = "0";
  const resultsPanel = document.getElementById(`results${machineId}`);
  if (resultsPanel) resultsPanel.style.display = "none";
  updateAvailableTime(machineId);
  showNotification(
    runCleared
      ? "Калькулятор сброшен, запуск/остановка сняты"
      : "Калькулятор сброшен",
    "success",
  );
}

// === Заказ на смену (коробки/пакеты из данных справочника) ===
// Вся смена = 11ч50м; заказ фиксируется на начало смены, простои не вычитаются:
// материалы заказываются на полную смену.
const FULL_SHIFT_MINUTES = 710;

// === Требуемое количество (план) по машине ===
// Если поле «Кол-во, шт» в панели машины заполнено — «Заказ на смену» и
// «Сводная заявка» считают тару по нему, а не по всей смене. Пусто — прежнее
// поведение. Прогноз «до конца смены» это поле не учитывает.
function getPlannedQty(machineId) {
  const el = document.getElementById(`requiredQty${machineId}`);
  if (!el) return 0;
  const qty = parseInt(el.value);
  return qty > 0 ? qty : 0;
}

// Значения переживают перезагрузку страницы (как остальные локальные кэши).
// Основное хранение — сервер (поле листа required_qty), кэш — страховка офлайн.
const PLANNED_QTY_CACHE = "umt_planned_qty_cache";

function wirePlannedQty(i) {
  const el = document.getElementById(`requiredQty${i}`);
  if (!el) return;

  // Серверное значение уже в value (риендер index.html / клон панели);
  // локальный кэш — только если значение не удалось получить с сервера
  if (!el.value) {
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(PLANNED_QTY_CACHE)) || {};
    } catch {
      saved = {};
    }
    if (saved[String(i)] > 0) el.value = saved[String(i)];
  }

  el.addEventListener("input", () => {
    const cache = JSON.parse(localStorage.getItem(PLANNED_QTY_CACHE) || "{}");
    const qty = parseInt(el.value);
    if (qty > 0) cache[String(i)] = qty;
    else delete cache[String(i)];
    localStorage.setItem(PLANNED_QTY_CACHE, JSON.stringify(cache));
    updatePlanTime(i);
  });

  el.addEventListener("change", () => {
    const qty = parseInt(el.value);
    const sheet = sheets.find((s) => String(s.id) === String(i));
    if (sheet) {
      sheet.required_qty = qty > 0 ? qty : null;
      localStorage.setItem(CACHE_SHEETS_KEY, JSON.stringify(sheets));
    }
    customFetch(`/api/sheets/${i}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ required_qty: qty > 0 ? qty : null }),
    }).catch(() => {});
  });

  // Плитка «По плану» сразу актуальна (значение из серверного value или кэша)
  updatePlanTime(i);
}

// Время обратного расчёта живёт только в браузере (на сервер не идёт):
// это локальная прикидка темпа, а не состояние маршрутного листа.
const CALC_TIME_CACHE = "umt_calc_time_cache";

function wireCalcTime(i) {
  const hours = document.getElementById(`calcHours${i}`);
  const minutes = document.getElementById(`calcMinutes${i}`);
  if (!hours || !minutes) return;

  if (!hours.value && !minutes.value) {
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(CALC_TIME_CACHE)) || {};
    } catch {
      saved = {};
    }
    const savedValue = saved[String(i)];
    if (savedValue) {
      hours.value = savedValue.h || "";
      minutes.value = savedValue.m || "";
    }
  }

  const handle = () => {
    let cache = {};
    try {
      cache = JSON.parse(localStorage.getItem(CALC_TIME_CACHE)) || {};
    } catch {
      cache = {};
    }
    if (getCalcMinutes(i) > 0) {
      cache[String(i)] = {
        h: parseInt(hours.value) || 0,
        m: parseInt(minutes.value) || 0,
      };
    } else {
      delete cache[String(i)];
    }
    localStorage.setItem(CALC_TIME_CACHE, JSON.stringify(cache));
    updateTimeCalc(i);
  };

  [hours, minutes].forEach((el) => el.addEventListener("input", handle));

  updateTimeCalc(i);
}

let orderMachineId = null;

function setupShiftOrder() {
  const modal = document.getElementById("shiftOrderModal");
  if (!modal) return;

  const closeModal = () => {
    modal.style.display = "none";
    orderMachineId = null;
  };

  document.addEventListener("click", (e) => {
    const btn = e.target.closest(".order-btn");
    if (btn) openShiftOrder(btn.dataset.machine);
  });

  document.getElementById("closeShiftOrder").addEventListener("click", closeModal);
  document.getElementById("closeShiftOrderBtn").addEventListener("click", closeModal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal();
  });

  document.getElementById("orderBatchInput").addEventListener("input", () => {
    renderShiftOrder();
  });

  document.getElementById("copyOrderBtn").addEventListener("click", copyShiftOrder);
}

// Данные машины для отчёта: параметры из формы + справочник по наименованию
function getOrderData(machineId = orderMachineId) {
  const name = document.getElementById(`productName${machineId}`).value.trim();
  const product = productCache.find((p) => p.name === name) || null;
  return {
    name,
    product,
    cavitations: parseInt(document.getElementById(`cavitations${machineId}`).value) || 0,
    cycles: parseFloat(document.getElementById(`cycles${machineId}`).value) || 0,
    piecesPerBox: parseInt(document.getElementById(`piecesPerBox${machineId}`).value) || 1,
    boxesPerPallet: parseInt(document.getElementById(`boxesPerPallet${machineId}`).value) || 1,
  };
}

// Ключевые числа заказа на заданное количество штук
function computeOrder(pieces, d) {
  const boxes = Math.ceil(pieces / d.piecesPerBox);
  // Лента (кг) — та же формула, что в калькуляторе ленты (/api/tape-calculation):
  // чистый вес партии / (1 − отходность) × техн. коэффициент 1.05.
  let tapeKg = null;
  if (
    d.product &&
    d.product.avg_weight != null &&
    d.product.waste_percent != null &&
    d.product.waste_percent < 100
  ) {
    const pureKg = (d.product.avg_weight * pieces) / 1000;
    tapeKg = (pureKg / (1 - d.product.waste_percent / 100)) * 1.05;
  }
  return {
    pieces,
    boxes,
    fullPallets: Math.floor(boxes / d.boxesPerPallet),
    leftoverBoxes: boxes % d.boxesPerPallet,
    packets:
      d.product && d.product.packets_per_box != null
        ? boxes * d.product.packets_per_box
        : null,
    tapeKg,
  };
}

function fmtNum(n) {
  return n.toLocaleString("ru-RU");
}

function fmtKg(n) {
  return n.toLocaleString("ru-RU", { maximumFractionDigits: 1 });
}

function sizeNote(value) {
  if (value) return ` \u00b7 размер ${escapeHtml(value)}`;
  return ' \u00b7 <span class="order-muted">размер не указан в справочнике</span>';
}

// HTML-строки одного блока (за смену или на партию)
function orderBlockLines(order, d, title) {
  const lines = [];
  lines.push(`<div class="order-section-title">${title}</div>`);

  let line = `Коробки: <b>${fmtNum(order.boxes)} шт</b>`;
  if (d.product) {
    line += sizeNote(d.product.box_size);
  } else {
    line += ' \u00b7 <span class="order-muted">нет карточки в справочнике</span>';
  }
  lines.push(`<div class="order-line">${line}</div>`);

  if (order.packets != null) {
    lines.push(
      `<div class="order-line">Пакеты/вкладыши: <b>${fmtNum(order.packets)} шт</b>${sizeNote(d.product.bag_size)}</div>`,
    );
  } else {
    lines.push(
      '<div class="order-line"><span class="order-muted">Пакеты/вкладыши: поле не заполнено в справочнике</span></div>',
    );
  }

  let palletLine = `Паллеты: ${fmtNum(order.fullPallets)} полн.`;
  if (order.leftoverBoxes > 0) palletLine += ` + ${fmtNum(order.leftoverBoxes)} кор.`;
  lines.push(`<div class="order-line">${palletLine}</div>`);

  if (order.tapeKg != null) {
    lines.push(
      `<div class="order-line">Лента: <b>${fmtKg(order.tapeKg)} кг</b> \u00b7 <span class="order-muted">вес ${d.product.avg_weight} г, отход ${d.product.waste_percent}%</span></div>`,
    );
  } else {
    lines.push(
      '<div class="order-line"><span class="order-muted">Лента: в справочнике нет среднего веса/отходности</span></div>',
    );
  }

  return lines;
}

function renderShiftOrder() {
  const d = getOrderData();

  document.getElementById("shiftOrderProduct").textContent = `Изделие: ${d.name}`;

  const shiftPieces = Math.floor(FULL_SHIFT_MINUTES * d.cycles * d.cavitations);
  const qty = getPlannedQty(orderMachineId);
  const planPieces = qty > 0 ? qty : shiftPieces;
  const planOrder = computeOrder(planPieces, d);
  const planTitle =
    qty > 0
      ? `По плану — ${fmtNum(planPieces)} шт`
      : `За смену (${FULL_SHIFT_MINUTES} мин \u00d7 ${d.cycles} такт/мин \u00d7 ${d.cavitations} кав.) \u2014 ${fmtNum(shiftPieces)} шт`;
  document.getElementById("shiftOrderShiftBlock").innerHTML = orderBlockLines(
    planOrder,
    d,
    planTitle,
  ).join("");

  const batchRaw = parseInt(document.getElementById("orderBatchInput").value);
  const batchBlock = document.getElementById("shiftOrderBatchBlock");
  if (batchRaw > 0) {
    const batchOrder = computeOrder(batchRaw, d);
    batchBlock.innerHTML = orderBlockLines(
      batchOrder,
      d,
      `На партию ${fmtNum(batchRaw)} шт`,
    ).join("");
    batchBlock.style.display = "block";
  } else {
    batchBlock.innerHTML = "";
    batchBlock.style.display = "none";
  }
}

function openShiftOrder(machineId) {
  const name = document.getElementById(`productName${machineId}`).value.trim();
  if (!name) {
    showNotification("Сначала выберите продукт для машины", "error");
    return;
  }
  orderMachineId = machineId;
  document.getElementById("shiftOrderTitle").textContent = `\ud83d\udce6 Заказ на смену \u2014 М-${sheetNumber(machineId)}`;
  document.getElementById("orderBatchInput").value = "";
  renderShiftOrder();
  document.getElementById("shiftOrderModal").style.display = "flex";
}

// Текстовая версия отчёта — для вставки в чат/заявку на склад
function buildOrderText() {
  const d = getOrderData();
  const lines = [];
  lines.push(`Заказ на смену \u2014 М-${sheetNumber(orderMachineId)}`);
  lines.push(`Изделие: ${d.name}`);

  const pushBlock = (order, title) => {
    lines.push("");
    lines.push(title);
    let line = `Коробки: ${fmtNum(order.boxes)} шт`;
    if (d.product && d.product.box_size) line += ` (размер ${d.product.box_size})`;
    lines.push(line);
    if (order.packets != null) {
      let packLine = `Пакеты/вкладыши: ${fmtNum(order.packets)} шт`;
      if (d.product && d.product.bag_size) packLine += ` (размер ${d.product.bag_size})`;
      lines.push(packLine);
    }
    let palletLine = `Паллеты: ${fmtNum(order.fullPallets)} полн.`;
    if (order.leftoverBoxes > 0) palletLine += ` + ${fmtNum(order.leftoverBoxes)} кор.`;
    lines.push(palletLine);
    if (order.tapeKg != null) lines.push(`Лента: ${fmtKg(order.tapeKg)} кг`);
  };

  const qty = getPlannedQty(orderMachineId);
  const shiftPieces =
    qty > 0 ? qty : Math.floor(FULL_SHIFT_MINUTES * d.cycles * d.cavitations);
  const blockTitle =
    qty > 0
      ? `По плану \u2014 ${fmtNum(shiftPieces)} шт`
      : `За смену \u2014 ${fmtNum(shiftPieces)} шт`;
  pushBlock(computeOrder(shiftPieces, d), blockTitle);

  const batchRaw = parseInt(document.getElementById("orderBatchInput").value);
  if (batchRaw > 0) {
    pushBlock(computeOrder(batchRaw, d), `На партию \u2014 ${fmtNum(batchRaw)} шт`);
  }

  return lines.join("\n");
}

async function copyShiftOrder() {
  await copyTextToClipboard(buildOrderText());

  const btn = document.getElementById("copyOrderBtn");
  btn.textContent = "\u2705 Скопировано";
  setTimeout(() => (btn.textContent = "\ud83d\udccb Копировать"), 1500);
}

// Копирование с фолбэком через скрытый textarea — работает и по http,
// и в старых вебвью, где navigator.clipboard недоступен.
async function copyTextToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    document.body.removeChild(textarea);
  }
}

// ── Сводная заявка на склад по всем 7 машинам ────────────────────────
// Тара (короба по размерам, пакеты по размерам, паллеты). Лента здесь
// НЕ считается — она остаётся только в «Заказе на смену» отдельной машины.
function setupSummaryOrder() {
  const modal = document.getElementById("summaryOrderModal");
  if (!modal) return;

  const closeModal = () => {
    modal.style.display = "none";
  };

  document.getElementById("summaryOrderBtn").addEventListener("click", () => {
    renderSummaryOrder();
    modal.style.display = "flex";
  });
  document
    .getElementById("closeSummaryOrder")
    .addEventListener("click", closeModal);
  document
    .getElementById("closeSummaryOrderBtn")
    .addEventListener("click", closeModal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal();
  });

  document
    .getElementById("copySummaryBtn")
    .addEventListener("click", copySummaryOrder);
}

// Обход всех листов смены: суммируем тару, группируя её по размерам из справочника.
function collectSummary() {
  const boxesBySize = new Map();
  const packetsBySize = new Map();
  const rows = [];
  const noPacketMachines = [];
  const emptyMachines = [];
  const noRateMachines = [];
  let fullPallets = 0;
  let leftoverBoxes = 0;

  for (const i of machineIds()) {
    if (!document.getElementById(`productName${i}`)) continue;
    const label = `М-${sheetNumber(i)}`;

    const d = getOrderData(i);
    if (!d.name) {
      emptyMachines.push(label);
      continue;
    }

    const qty = getPlannedQty(i);
    // Штуки: есть план по количеству — считаем по нему, иначе вся смена (вниз)
    const pieces =
      qty > 0 ? qty : Math.floor(FULL_SHIFT_MINUTES * d.cycles * d.cavitations);
    if (pieces <= 0) {
      noRateMachines.push(label);
      continue;
    }
    const o = computeOrder(pieces, d);
    const boxSize = d.product && d.product.box_size ? d.product.box_size : "";
    const bagSize = d.product && d.product.bag_size ? d.product.bag_size : "";

    boxesBySize.set(boxSize, (boxesBySize.get(boxSize) || 0) + o.boxes);
    if (o.packets != null) {
      packetsBySize.set(bagSize, (packetsBySize.get(bagSize) || 0) + o.packets);
    } else {
      noPacketMachines.push(label);
    }

    fullPallets += o.fullPallets;
    leftoverBoxes += o.leftoverBoxes;

    rows.push({
      number: sheetNumber(i),
      name: d.name,
      pieces,
      boxes: o.boxes,
      packets: o.packets,
      fullPallets: o.fullPallets,
      leftoverBoxes: o.leftoverBoxes,
    });
  }

  return {
    boxesBySize,
    packetsBySize,
    rows,
    noPacketMachines,
    emptyMachines,
    noRateMachines,
    fullPallets,
    leftoverBoxes,
  };
}

function summarySizeLine(kind, size, qty) {
  const label = size ? `${kind} ${escapeHtml(size)}` : `${kind} <span class="order-muted">(размер не указан)</span>`;
  return `<div class="order-line">${label}: <b>${fmtNum(qty)} шт</b></div>`;
}

function renderSummaryOrder() {
  const s = collectSummary();
  const parts = [];

  parts.push('<div class="order-section-title">Итого заказать со склада (на смену)</div>');

  if (s.rows.length === 0) {
    const why = [];
    if (s.noRateMachines.length)
      why.push(`не заданы такты/кавитации: ${s.noRateMachines.join(", ")}`);
    if (s.emptyMachines.length)
      why.push(`продукт не выбран: ${s.emptyMachines.join(", ")}`);
    const msg = why.length
      ? `Считать нечего · ${why.join(" · ")}`
      : "Ни на одном листе не выбрано изделие — заполните калькуляторы или добавьте лист кнопкой «＋».";
    parts.push(
      `<div class="order-line"><span class="order-muted">${msg}</span></div>`,
    );
  } else {
    for (const [size, qty] of s.boxesBySize) {
      parts.push(summarySizeLine("Короба", size, qty));
    }
    for (const [size, qty] of s.packetsBySize) {
      parts.push(summarySizeLine("Пакеты", size, qty));
    }

    let palletLine = `Паллеты: <b>${fmtNum(s.fullPallets)} полн.</b>`;
    if (s.leftoverBoxes > 0) palletLine += ` + ${fmtNum(s.leftoverBoxes)} кор.`;
    parts.push(`<div class="order-line">${palletLine}</div>`);

    const notes = [];
    if (s.noPacketMachines.length)
      notes.push(
        `пакеты не заполнены в справочнике: ${s.noPacketMachines.join(", ")}`,
      );
    if (s.emptyMachines.length)
      notes.push(`продукт не выбран: ${s.emptyMachines.join(", ")}`);
    if (s.noRateMachines.length)
      notes.push(
        `не заданы такты/кавитации: ${s.noRateMachines.join(", ")}`,
      );
    if (notes.length)
      parts.push(
        `<div class="order-line"><span class="order-muted">${notes.join(" · ")}</span></div>`,
      );

    parts.push('<div class="order-section-title order-gap">По листам</div>');
    for (const r of s.rows) {
      // Штуки не показываем: сводная заявка — про тару, выпуск виден в калькуляторе.
      let line = `М-${r.number}: ${escapeHtml(r.name)} — кор. <b>${fmtNum(r.boxes)}</b>`;
      line += r.packets != null ? `, пак. ${fmtNum(r.packets)}` : ", пак. —";
      line += `, пал. ${fmtNum(r.fullPallets)}`;
      if (r.leftoverBoxes > 0) line += ` + ${fmtNum(r.leftoverBoxes)} кор.`;
      parts.push(`<div class="order-line">${line}</div>`);
    }
  }

  document.getElementById("summaryOrderBody").innerHTML = parts.join("");
}

// Текстовая версия сводной заявки — для вставки в чат/заявку на склад
function buildSummaryText() {
  const s = collectSummary();
  const lines = ["Сводная заявка на склад — все листы смены", ""];

  if (s.rows.length === 0) {
    lines.push("Считать нечего: продукт не выбран или не заданы такты/кавитации.");
    return lines.join("\n");
  }

  lines.push("Итого заказать со склада (на смену):");
  for (const [size, qty] of s.boxesBySize)
    lines.push(`Короба${size ? ` ${size}` : " (размер не указан)"}: ${fmtNum(qty)} шт`);
  for (const [size, qty] of s.packetsBySize)
    lines.push(`Пакеты${size ? ` ${size}` : " (размер не указан)"}: ${fmtNum(qty)} шт`);

  let palletLine = `Паллеты: ${fmtNum(s.fullPallets)} полн.`;
  if (s.leftoverBoxes > 0) palletLine += ` + ${fmtNum(s.leftoverBoxes)} кор.`;
  lines.push(palletLine);

  if (s.noPacketMachines.length)
    lines.push(
      `Пакеты не заполнены в справочнике: ${s.noPacketMachines.join(", ")}`,
    );
  if (s.emptyMachines.length)
    lines.push(`Продукт не выбран: ${s.emptyMachines.join(", ")}`);
  if (s.noRateMachines.length)
    lines.push(
      `Не заданы такты/кавитации: ${s.noRateMachines.join(", ")}`,
    );

  lines.push("", "По листам:");
  for (const r of s.rows) {
    let line = `М-${r.number}: ${r.name} — кор. ${fmtNum(r.boxes)}`;
    line += r.packets != null ? `, пак. ${fmtNum(r.packets)}` : "";
    line += `, пал. ${fmtNum(r.fullPallets)}`;
    if (r.leftoverBoxes > 0) line += ` + ${fmtNum(r.leftoverBoxes)} кор.`;
    lines.push(line);
  }

  return lines.join("\n");
}

async function copySummaryOrder() {
  await copyTextToClipboard(buildSummaryText());

  const btn = document.getElementById("copySummaryBtn");
  btn.textContent = "\u2705 Скопировано";
  setTimeout(() => (btn.textContent = "\ud83d\udccb Копировать"), 1500);
}

/**
 * Получить список объектов простоев машины (исходный массив, а не сумма минут).
 * Источник — кэш localStorage (те же данные, что отдаёт сервер /api/downtime),
 * поэтому работает и офлайн. Каждый элемент: { id, downtime_type,
 * duration_minutes, note, timestamp (ISO), is_future }.
 */
function getDowntimeListForMachine(machineId) {
  const cachedAll = getCachedDowntimes();
  return cachedAll[String(machineId)] || [];
}

// Получение общего времени простоя для машины (только БУДУЩИЕ простои)
function getTotalDowntimeForMachine(machineId) {
  const logContainer = document.getElementById(`downtimeLog${machineId}`);
  if (!logContainer) return 0;

  // Считаем только простои с timestamp >= сейчас (будущие)
  const entries = logContainer.querySelectorAll(
    '.downtime-entry[data-future="true"] .downtime-duration',
  );
  let total = 0;
  entries.forEach((el) => {
    const text = el.textContent;
    const match = text.match(/(\d+)/);
    if (match) total += parseInt(match[1]);
  });
  return total;
}

// Получение ВСЕГО времени простоя за смену (и прошедшие, и будущие)
function getTotalDowntimeAllForMachine(machineId) {
  const logContainer = document.getElementById(`downtimeLog${machineId}`);
  if (!logContainer) return 0;

  const entries = logContainer.querySelectorAll(".downtime-duration");
  let total = 0;
  entries.forEach((el) => {
    const text = el.textContent;
    const match = text.match(/(\d+)/);
    if (match) total += parseInt(match[1]);
  });
  return total;
}

async function logDowntime(machineId) {
  const downtimeType = document.getElementById(
    `downtimeType${machineId}`,
  ).value;
  let duration = 0;

  // Фиксированные типы
  const fixedDurations = { roller_7: 7, roller_15: 15 };

  if (fixedDurations[downtimeType] !== undefined) {
    duration = fixedDurations[downtimeType];
  } else {
    // Все остальные — ручной ввод
    duration = parseInt(
      document.getElementById(`downtimeDuration${machineId}`).value,
    );
    if (!duration || duration <= 0) {
      showNotification("Укажите длительность простоя", "error");
      return;
    }
  }

  const note = document.getElementById(`downtimeNote${machineId}`).value;

  // Id генерирует клиент (как у листов) — POST идемпотентен, повтор из
  // офлайн-очереди не создаёт дубль простоя.
  const downtimeId = Date.now() + Math.floor(Math.random() * 1000);
  const downtimeData = {
    id: downtimeId,
    machine_id: machineId,
    downtime_type: downtimeType,
    duration_minutes: duration,
    note: note,
  };

  try {
    const response = await customFetch("/api/downtime", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(downtimeData),
    });

    const result = await response.json();
    if (result.success) {
      document.getElementById(`downtimeNote${machineId}`).value = "";
      if (result.offline) {
        // Сервер не подтвердил — показываем локально сразу; очередь отправит
        // тот же id, при синхронизации серверные данные заменят кэш.
        addLocalDowntime(machineId, downtimeId, downtimeType, duration, note);
        showNotification("Простой сохранён офлайн", "info");
      } else {
        showNotification("Простой добавлен", "success");
        await loadDowntimeLog(machineId);
      }
      updateAvailableTime(machineId);
      calculateShiftBalance(machineId);
    }
  } catch (error) {
    // customFetch при write не бросает (ставит в очередь); на всякий случай
    console.warn("[offline] Простой сохранён офлайн");
    document.getElementById(`downtimeNote${machineId}`).value = "";
    addLocalDowntime(machineId, downtimeId, downtimeType, duration, note);
    updateAvailableTime(machineId);
    calculateShiftBalance(machineId);
    showNotification("Простой добавлен офлайн", "info");
  }
}

/** Добавить простой в локальный кэш и перерисовать лог.
 * Фиксированные типы «отматывают» timestamp назад — как делает сервер. */
function addLocalDowntime(machineId, id, type, duration, note) {
  const backdated = type === "roller_7" || type === "roller_15";
  const entry = {
    id,
    downtime_type: type,
    duration_minutes: duration,
    note,
    timestamp: new Date(
      Date.now() - (backdated ? duration * 60000 : 0),
    ).toISOString(),
    is_future: !backdated,
  };
  const cachedAll = getCachedDowntimes();
  const key = String(machineId);
  if (!Array.isArray(cachedAll[key])) cachedAll[key] = [];
  if (!cachedAll[key].some((d) => d.id === id)) cachedAll[key].push(entry);
  setCachedDowntimes(cachedAll);
  renderDowntimeLog(machineId, cachedAll[key]);
}

/** Рендер списка простоев в DOM */
function renderDowntimeLog(machineId, downtimes) {
  const logContainer = document.getElementById(`downtimeLog${machineId}`);
  if (!logContainer) return;

  if (downtimes.length === 0) {
    logContainer.innerHTML =
      '<div class="empty-state" style="padding: 20px;"><p style="font-size: 0.85rem; color: var(--text-muted);">Нет записей</p></div>';
    updateAvailableTime(machineId);
    return;
  }

  const typeNames = {
    roller_7: "Замена ролика (7 мин)",
    roller_15: "Замена ролика (15 мин)",
    scrap_tape: "Брак ленты / дробилка",
    breakdown: "Поломка",
    setup: "Настройка / дробилка",
    custom: "Произвольный",
  };

  logContainer.innerHTML = downtimes
    .map((d) => {
      const time = new Date(d.timestamp).toLocaleTimeString("ru-RU", {
        hour: "2-digit",
        minute: "2-digit",
      });
      const isFuture = d.is_future === true;
      return `
              <div class="downtime-entry" data-future="${isFuture}">
                  <div class="downtime-info">
                      <span class="downtime-type">${typeNames[d.downtime_type] || d.downtime_type}</span>
                      <span class="downtime-detail">${time}${d.note ? " · " + escapeHtml(d.note) : ""}${!isFuture ? " <em class='past-badge'>(прошедший)</em>" : ""}</span>
                  </div>
                  <span class="downtime-duration">${d.duration_minutes} мин</span>
                  <button class="btn btn-danger" onclick="deleteDowntime(${machineId}, ${d.id})" title="Удалить">✕</button>
              </div>
          `;
    })
    .join("");

  updateAvailableTime(machineId);
}

async function loadDowntimeLog(machineId) {
  let downtimes = null;

  // Сначала загружаем из localStorage (мгновенно, работает офлайн)
  const cachedAll = getCachedDowntimes();
  const cached = cachedAll[String(machineId)] || [];
  if (cached.length > 0) {
    renderDowntimeLog(machineId, cached);
  }

  // Затем пытаемся обновить с сервера
  try {
    const response = await customFetch(`/api/downtime/machine/${machineId}`);
    downtimes = await response.json();
    // SW при офлайне без кэша отдаёт {offline:true} — не массив, не пишем в кэш
    if (!Array.isArray(downtimes)) throw new Error("offline");
    // Всегда обновляем кэш и рендер — даже при пустом ответе (сброс после смены)
    const cachedAll = getCachedDowntimes();
    cachedAll[String(machineId)] = downtimes;
    setCachedDowntimes(cachedAll);
    renderDowntimeLog(machineId, downtimes);
  } catch (error) {
    console.warn(`[offline] Отчет простоев М-${machineId} не обновлён, использую кэш`)
    // Уже отрендерен из localStorage выше
  }
}

// === Расчёт веса рулона ===
// ПП (обычная): заводская Excel-формула, D_шпули = 18 см
//   вес = ((t×2 + 18)² - 324) × w / 1413
// ПП (железная шпуля): D_шпули = 16 см
//   вес = ((t×2 + 16)² - 256) × w / 1413
// ПЭТ (шпуля 17 см):
//   вес = π × ((t + 8.5)² - 72.25) × w × 0.00552
// t — толщина намотки от края втулки до внешнего края рулона (см)

function getSelectedTapeType() {
  const isPet = document.getElementById("isPetTape").checked;
  return isPet ? "pet" : "pp";
}

function getIronSpoolChecked() {
  const ironSpool = document.getElementById("isIronSpool");
  return ironSpool ? ironSpool.checked : false;
}

function calculateRollWeight(thicknessCm, widthCm, tapeType = "pp") {
  if (!thicknessCm || !widthCm || thicknessCm <= 0 || widthCm <= 0) {
    return null;
  }

  let weightKg;
  const ironSpool = getIronSpoolChecked();

  if (tapeType === "pp" && !ironSpool) {
    // Заводская формула из Excel для ПП (D_шпули = 18 см)
    const outerDiameterSquared = Math.pow(thicknessCm * 2 + 18, 2);
    const netVolumeFactor = outerDiameterSquared - 324; // 324 = 18²
    weightKg = (netVolumeFactor * widthCm) / 1413;
  } else if (tapeType === "pp" && ironSpool) {
    // ПП с железной шпулей: D_шпули = 16 см
    const outerDiameterSquared = Math.pow(thicknessCm * 2 + 16, 2);
    const netVolumeFactor = outerDiameterSquared - 256; // 256 = 16²
    weightKg = (netVolumeFactor * widthCm) / 1413;
  } else {
    // ПЭТ (шпуля 17 см)
    // HACK: нужно протестировать расчеты, Максим Б. сказал что плотность ПЭТ лучше считать по 0,00140
    weightKg =
      Math.PI * (Math.pow(thicknessCm + 8.5, 2) - 72.25) * widthCm * 0.00131;
  }

  return parseFloat(weightKg.toFixed(2));
}

// Калькулятор ленты
async function calculateTape() {
  const avgWeight = parseFloat(document.getElementById("avgWeight").value);
  const wastePercent = parseFloat(
    document.getElementById("wastePercent").value,
  );
  const requiredPieces = parseInt(stripSpaces(document.getElementById("requiredPieces").value));
  const tapeAvailable = parseFloat(
    document.getElementById("tapeAvailable").value,
  );

  const thicknessCm = parseFloat(document.getElementById("outerRadius").value);
  const widthCm = parseFloat(document.getElementById("tapeWidth").value);

  const hasPieces = requiredPieces && requiredPieces > 0;
  const hasTape = tapeAvailable && tapeAvailable > 0;
  const hasRollDims = thicknessCm && thicknessCm > 0 && widthCm && widthCm > 0;

  // Убираем предыдущий результат: карточка другого режима (или прошлого
  // расчёта при ошибке валидации) не должна оставаться на экране.
  ["forwardResults", "reverseResults", "droblenkaCard", "rollWeightCard"].forEach(
    (id) => (document.getElementById(id).style.display = "none"),
  );

  // Если заполнены только толщина/ширина — режим расчёта веса рулона
  if (
    !avgWeight &&
    isNaN(wastePercent) &&
    !hasPieces &&
    !hasTape &&
    hasRollDims
  ) {
    const tapeType = getSelectedTapeType();
    const rollWeight = calculateRollWeight(thicknessCm, widthCm, tapeType);
    if (rollWeight !== null) {
      document.getElementById("rollWeightValue").textContent =
        rollWeight.toLocaleString("ru-RU", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
      document.getElementById("rollWeightCard").style.display = "block";
    }
    document.getElementById("forwardResults").style.display = "none";
    document.getElementById("reverseResults").style.display = "none";
    document.getElementById("droblenkaCard").style.display = "none";
    document.getElementById("tapeResults").style.display = "grid";
    showNotification("Расчет веса рулона выполнен", "success");
    return;
  }

  // Обычный режим: нужен вес, отходность и одно из (изделия / лента)
  if (!avgWeight || isNaN(wastePercent)) {
    showNotification("Заполните вес и отходность", "error");
    return;
  }
  if (!hasPieces && !hasTape) {
    showNotification("Введите количество изделий или доступную ленту", "error");
    return;
  }
  if (hasPieces && hasTape) {
    showNotification("Заполни что то одно дубина!", "error");
    return;
  }

  if (wastePercent >= 100) {
    showNotification("Отходность должна быть меньше 100%", "error");
    return;
  }

  // Расчёт выполняется в браузере (формула идентична /api/tape-calculation),
  // поэтому работает мгновенно и без интернета.
  const round2 = (n) => Math.round(n * 100) / 100;
  const forwardEl = document.getElementById("forwardResults");
  const reverseEl = document.getElementById("reverseResults");

  if (hasPieces) {
    // Прямой расчёт: изделия → лента
    const pureKg = (avgWeight * requiredPieces) / 1000;
    const tapeNeeded = (pureKg / (1 - wastePercent / 100)) * 1.05;

    document.getElementById("tapeNeeded").textContent =
      round2(tapeNeeded).toLocaleString("ru-RU");
    document.getElementById("tapePlus10").textContent =
      round2(tapeNeeded * 1.1).toLocaleString("ru-RU");
    document.getElementById("droblenkaValue").textContent =
      round2(tapeNeeded - pureKg).toLocaleString("ru-RU");
    forwardEl.style.display = "block";
    reverseEl.style.display = "none";
  } else {
    // Обратный расчёт: лента → изделия
    const pureKg = (tapeAvailable / 1.05) * (1 - wastePercent / 100);
    const piecesPossible = Math.floor((pureKg * 1000) / avgWeight);

    document.getElementById("piecesPossible").textContent =
      piecesPossible.toLocaleString("ru-RU");
    document.getElementById("droblenkaValue").textContent =
      round2(tapeAvailable - (piecesPossible * avgWeight) / 1000).toLocaleString(
        "ru-RU",
      );
    forwardEl.style.display = "none";
    reverseEl.style.display = "block";
  }
  document.getElementById("droblenkaCard").style.display = "block";

  // Вес рулона (если заполнены толщина намотки и ширина)
  const tapeType = getSelectedTapeType();
  const rollWeight = calculateRollWeight(thicknessCm, widthCm, tapeType);
  if (rollWeight !== null) {
    document.getElementById("rollWeightValue").textContent =
      rollWeight.toLocaleString("ru-RU", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    document.getElementById("rollWeightCard").style.display = "block";
  } else {
    document.getElementById("rollWeightCard").style.display = "none";
  }

  document.getElementById("tapeResults").style.display = "grid";
  showNotification("Расчет выполнен", "success");

  // История расчётов (только прямой расчёт) пишется на сервер в фоне:
  // не ждём ответ, при отсутствии сети запись просто не сохраняется.
  if (hasPieces) {
    try {
      fetch("/api/tape-calculation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          avg_weight: avgWeight,
          waste_percent: wastePercent,
          required_pieces: requiredPieces,
        }),
      }).catch(() => {});
    } catch (_) {
      /* логирование не должно влиять на расчёт */
    }
  }
}

//
function showNotification(message, type = "info") {
  document.querySelectorAll(".notification").forEach((n) => n.remove());

  const notification = document.createElement("div");
  notification.className = `notification ${type}`;
  notification.textContent = message;
  document.body.appendChild(notification);

  requestAnimationFrame(() => notification.classList.add("show"));

  setTimeout(() => {
    notification.classList.remove("show");
    setTimeout(() => notification.remove(), 400);
  }, 2500);
}

// ==================== GLOBAL FUNCTIONS ====================
window.deleteDowntime = async function (machineId, downtimeId) {
  if (!confirm("Удалить эту запись о простое?")) return;

  // Оптимистично: убираем из локального кэша и лога сразу
  const cachedAll = getCachedDowntimes();
  if (cachedAll[String(machineId)]) {
    cachedAll[String(machineId)] = cachedAll[String(machineId)].filter(
      (d) => d.id !== downtimeId,
    );
    setCachedDowntimes(cachedAll);
    renderDowntimeLog(machineId, cachedAll[String(machineId)]);
    updateAvailableTime(machineId);
    calculateShiftBalance(machineId);
  }

  try {
    const response = await customFetch(`/api/downtime/${downtimeId}`, {
      method: "DELETE",
    });
    const result = await response.json();
    if (result.success) {
      showNotification("Запись удалена", result.offline ? "info" : "success");
    } else {
      // 404 — на сервере этой записи нет (её POST ещё в очереди).
      // Ставим DELETE в очередь сам: FIFO отправит его после POST,
      // иначе после синхронизации простой «воскреснет».
      enqueueOfflineRequest({
        url: `/api/downtime/${downtimeId}`,
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        timestamp: Date.now(),
      });
      showNotification("Запись удалена офлайн", "info");
    }
  } catch (error) {
    // customFetch при write не бросает (ставит в очередь); на всякий случай
    console.warn("[offline] Удаление простоя офлайн");
    showNotification("Запись удалена офлайн", "info");
  }
};

window.deleteProductFromRef = async function (productId) {
  if (!confirm("Удалить этот продукт из справочника?")) return;

  try {
    const response = await customFetch(`/api/products/${productId}`, {
      method: "DELETE",
    });
    const result = await response.json();

    if (result.success) {
      await loadProductCache();
      loadProductList();
      showNotification("Продукт удалён", "success");
    } else {
      showNotification(result.error || "Ошибка удаления", "error");
    }
  } catch (error) {
    // Офлайн: удаляем из локального кэша
    console.warn("[offline] Удаление продукта офлайн");
    const cached = getCachedProducts();
    productCache = cached.filter((p) => p.id !== productId);
    setCachedProducts(productCache);
    loadProductList();
    showNotification("Продукт удалён офлайн", "info");
  }
};

window.resetDatabase = async function () {
  if (!confirm("ВНИМАНИЕ! Это удалит ВСЕ данные. Продолжить?")) return;
  if (!confirm("Точно удалить все данные? Это действие нельзя отменить."))
    return;

  try {
    const response = await customFetch("/api/reset-database", {
      method: "POST",
    });
    const result = await response.json();

    if (result.success) {
      showNotification("База данных очищена", "success");
      setTimeout(() => location.reload(), 1000);
    } else {
      showNotification(
        "Ошибка: " + (result.error || "Неизвестная ошибка"),
        "error",
      );
    }
  } catch (error) {
    showNotification("Ошибка подключения к серверу", "error");
  }
};

// Убрать пробелы из строки перед парсингом числа
function stripSpaces(str) {
  return str.replace(/\s/g, "");
}

// Форматировать число в поле ввода с сохранением позиции курсора
function formatInputValue(input) {
  const cursorPos = input.selectionStart;
  const raw = stripSpaces(input.value);
  if (!raw || raw === "-") return;

  const num = parseFloat(raw);
  if (isNaN(num)) return;

  const isNegative = raw.startsWith("-");
  const formatted = Math.abs(num).toLocaleString("ru-RU").replace(/\s/g, " ");
  input.value = isNegative ? "-" + formatted : formatted;

  // Восстановить позицию курсора (с учётом добавленных пробелов)
  const digitsBefore = raw.substring(0, cursorPos).replace(/[^0-9]/g, "").length;
  let newPos = 0;
  let digitCount = 0;
  for (let i = 0; i < input.value.length; i++) {
    if (input.value[i] >= "0" && input.value[i] <= "9") {
      digitCount++;
    }
    newPos = i + 1;
    if (digitCount === digitsBefore) break;
  }
  input.setSelectionRange(newPos, newPos);
}

// Калькулятор изделий
function setupItemsCalculator() {
  const totalOrderInput = document.getElementById("totalOrder");
  const remainingInput = document.getElementById("remainingItems");
  const itemsPerBoxInput = document.getElementById("itemsPerBox");
  const boxesPerPalletInput = document.getElementById("boxesPerPallet");

  // Форматирование числа с пробелами-разделителями: 1000000 -> 1 000 000
  function formatNumber(num) {
    return num.toLocaleString("ru-RU").replace(/\s/g, " ");
  }

  // Конвертировать штуки в паллеты + коробки
  function toPalletsBoxes(totalPieces, itemsPerBox, boxesPerPallet) {
    const totalBoxes = Math.floor(totalPieces / itemsPerBox);
    const fullPallets = Math.floor(totalBoxes / boxesPerPallet);
    const leftoverBoxes = totalBoxes - fullPallets * boxesPerPallet;
    return { pallets: fullPallets, boxes: leftoverBoxes };
  }

  function updateItemsCalc() {
    const totalOrder = parseFloat(stripSpaces(totalOrderInput.value)) || 0;
    const remainingRaw = stripSpaces(remainingInput.value.trim());
    const itemsPerBox = parseInt(itemsPerBoxInput.value) || 0;
    const boxesPerPallet = parseInt(boxesPerPalletInput.value) || 0;

    // Если поле «осталось» пустое — считаем от всего заказа
    const remainingIsEmpty = remainingRaw === "";
    const remaining = parseFloat(remainingRaw) || 0;

    const fivePercent = Math.round(totalOrder * 0.05);

    let baseRemaining, remainingPlusFive, remainingMinusFive;

    if (remainingIsEmpty) {
      // Не ввели «осталось» — считаем от всего заказа
      baseRemaining = totalOrder;
      remainingPlusFive = totalOrder + fivePercent;
      remainingMinusFive = Math.max(0, totalOrder - fivePercent);
    } else if (remaining < 0) {
      // Осталось доделать |remaining| штук (например -1000)
      baseRemaining = Math.abs(remaining);
      remainingPlusFive = baseRemaining + fivePercent;
      remainingMinusFive = Math.max(0, baseRemaining - fivePercent);
    } else {
      // Заказ выполнен + сверх (remaining штук сверх заказа)
      baseRemaining = 0;
      remainingPlusFive = Math.max(0, fivePercent - remaining);
      remainingMinusFive = 0;
    }

    document.getElementById("fivePercent").textContent =
      formatNumber(fivePercent);
    document.getElementById("remainingPlusFive").textContent =
      formatNumber(remainingPlusFive);
    document.getElementById("remainingMinusFive").textContent =
      formatNumber(remainingMinusFive);

    // Если заполнены оба поля упаковки — показываем разбивку по паллетам/коробкам
    const hasPackingData = itemsPerBox > 0 && boxesPerPallet > 0;

    const plusSection = document.getElementById("palletResults");
    const minusSection = document.getElementById("palletResultsMinus");
    const baseSection = document.getElementById("palletResultsBase");

    if (hasPackingData) {
      plusSection.style.display = "block";
      minusSection.style.display = "block";
      baseSection.style.display = "block";

      // Базовый остаток
      const baseBreakdown = toPalletsBoxes(
        baseRemaining,
        itemsPerBox,
        boxesPerPallet,
      );
      document.getElementById("basePallets").textContent = formatNumber(
        baseBreakdown.pallets,
      );
      document.getElementById("baseBoxes").textContent = formatNumber(
        baseBreakdown.boxes,
      );

      const plusBreakdown = toPalletsBoxes(
        remainingPlusFive,
        itemsPerBox,
        boxesPerPallet,
      );
      document.getElementById("plusFivePallets").textContent = formatNumber(
        plusBreakdown.pallets,
      );
      document.getElementById("plusFiveBoxes").textContent = formatNumber(
        plusBreakdown.boxes,
      );

      const minusBreakdown = toPalletsBoxes(
        remainingMinusFive,
        itemsPerBox,
        boxesPerPallet,
      );
      document.getElementById("minusFivePallets").textContent = formatNumber(
        minusBreakdown.pallets,
      );
      document.getElementById("minusFiveBoxes").textContent = formatNumber(
        minusBreakdown.boxes,
      );
    } else {
      plusSection.style.display = "none";
      minusSection.style.display = "none";
    }
  }

  if (totalOrderInput) {
    totalOrderInput.addEventListener("input", () => {
      formatInputValue(totalOrderInput);
      updateItemsCalc();
    });
  }
  if (remainingInput) {
    remainingInput.addEventListener("input", () => {
      formatInputValue(remainingInput);
      updateItemsCalc();
    });
  }
  if (itemsPerBoxInput) {
    itemsPerBoxInput.addEventListener("input", updateItemsCalc);
  }
  if (boxesPerPalletInput) {
    boxesPerPalletInput.addEventListener("input", updateItemsCalc);
  }
}

// Pull-to-Refresh
document.addEventListener("DOMContentLoaded", () => {
  // Показываем тост после успешного обновления
  if (sessionStorage.getItem("ptr_refreshed") === "true") {
    sessionStorage.removeItem("ptr_refreshed");
    setTimeout(() => showNotification("✓ Обновлено", "success"), 400);
  }

  const ptrOverlay = document.getElementById("ptrOverlay");
  const pullHint = document.getElementById("pullHint");
  if (!ptrOverlay) return;

  // Текстовый элемент внутри оверлея
  const ptrText = ptrOverlay.querySelector("span");

  let startY = 0;
  let pulling = false;
  let refreshing = false;
  // Реальная дистанция тяги. Отдельно от высоты оверлея: высота визуально
  // ограничена 80px, а порог срабатывания — 100px, поэтому по высоте
  // условие «дотянули» не выполнилось никогда.
  let pullDistance = 0;
  const THRESHOLD = 100;

  document.addEventListener(
    "touchstart",
    (e) => {
      if (window.scrollY > 0 || refreshing) return;
      startY = e.touches[0].clientY;
      pulling = true;
    },
    { passive: true },
  );

  document.addEventListener(
    "touchmove",
    (e) => {
      if (!pulling || window.scrollY > 0 || refreshing) return;
      const dy = e.touches[0].clientY - startY;
      if (dy > 20) {
        pullDistance = dy;
        ptrOverlay.classList.add("active");
        ptrOverlay.style.height = Math.min(dy, 80) + "px";
        if (pullHint) pullHint.classList.add("hidden");

        // Меняем текст в зависимости от прогресса
        if (dy >= THRESHOLD && ptrText) {
          ptrText.textContent = "Отпустите для обновления";
          ptrOverlay.classList.add("ready");
        } else if (ptrText) {
          ptrText.textContent = "Потяните ↓";
          ptrOverlay.classList.remove("ready");
        }
      }
    },
    { passive: true },
  );

  document.addEventListener("touchend", () => {
    if (!pulling || refreshing) return;
    pulling = false;
    const reached = pullDistance >= THRESHOLD;
    pullDistance = 0;

    if (reached) {
      // Фаза обновления: спиннер + текст
      refreshing = true;
      ptrOverlay.classList.add("active");
      ptrOverlay.classList.remove("ready");
      ptrOverlay.style.height = "48px";
      if (ptrText) ptrText.textContent = "Обновление…";

      // Запоминаем и перезагружаем. Небольшая пауза, чтобы спиннер
      // реально успел показаться: без неё reload выглядит как «ничего не произошло».
      sessionStorage.setItem("ptr_refreshed", "true");
      setTimeout(() => window.location.reload(), 250);
    } else {
      // Не дотянули — плавно скрываем
      ptrOverlay.classList.remove("active");
      ptrOverlay.classList.remove("ready");
      ptrOverlay.style.height = "0";
      if (ptrText) ptrText.textContent = "Обновление…";
      if (pullHint) pullHint.classList.remove("hidden");
    }
  });
});

// ==================== DOWNTIME REPORT ====================

// Открыть вкладку отчета
async function openReportTab(machineId) {
  // Переключить на вкладку отчета
  const reportTab = document.getElementById("downtime-report");

  // Убрать active со всех вкладок
  document
    .querySelectorAll(".tab-btn")
    .forEach((t) => t.classList.remove("active"));
  document
    .querySelectorAll(".tab-content")
    .forEach((c) => c.classList.remove("active"));

  // Активировать вкладку отчета
  if (reportTab) reportTab.classList.add("active");

  // Загрузить и показать отчет
  await loadReportData(machineId);
}

const DOWNTIME_TYPE_NAMES = {
  roller_7: "Замена ролика (7 мин)",
  roller_15: "Замена ролика (15 мин)",
  scrap_tape: "Брак ленты / дробилка",
  breakdown: "Поломка",
  setup: "Настройка / дробилка",
  custom: "Произвольный",
};

/**
 * Единая хронология листа: строки запуска/остановки + простои,
 * отсортированные по времени.
 */
function buildReportEntries(machineId, downtimes) {
  const sheet = findSheet(machineId);
  const items = [];
  if (sheet && sheet.started_at)
    items.push({
      t: new Date(sheet.started_at).getTime(),
      label: "▶ Запуск листа в работу",
      duration: null,
      note: "",
      run: true,
    });
  if (sheet && sheet.stopped_at)
    items.push({
      t: new Date(sheet.stopped_at).getTime(),
      label: "⏹ Остановка листа",
      duration: null,
      note: "",
      run: true,
    });
  for (const d of downtimes || []) {
    items.push({
      t: new Date(d.timestamp).getTime(),
      label: DOWNTIME_TYPE_NAMES[d.downtime_type] || d.downtime_type,
      duration: d.duration_minutes,
      note: d.note || "",
      run: false,
    });
  }
  items.sort((a, b) => a.t - b.t);
  return items;
}

function reportRowsHtml(items) {
  return items
    .map(
      (it) => `
                    <tr${it.run ? ' class="report-run-row"' : ""}>
                        <td>${fmtClockTime(new Date(it.t))}</td>
                        <td>${escapeHtml(it.label)}</td>
                        <td class="duration-cell">${it.duration === null ? "—" : it.duration + " мин"}</td>
                        <td class="note-cell">${escapeHtml(it.note)}</td>
                    </tr>`,
    )
    .join("");
}

function reportRowsText(items) {
  const lines = [];
  for (const it of items) {
    let line = `${fmtClockTime(new Date(it.t))}  ${it.label}`;
    if (it.duration !== null) line += ` (${it.duration} мин)`;
    lines.push(line);
    if (it.note) lines.push(`   Примечание: ${it.note}`);
  }
  return lines;
}

/**
 * Сводка для отчёта: период работы, эффективное время (простои в окне
 * вычитаются), предполагаемый выпуск по темпу из панели листа.
 * Выпуск — только для справки, никуда не сохраняется.
 */
function buildRunSummary(machineId, downtimes) {
  const { from, to } = getRunWindow(machineId);
  const periodMin = Math.max(
    0,
    Math.round((to.getTime() - from.getTime()) / 60000),
  );
  let dtInWindow = 0;
  for (const d of downtimes || []) {
    const ds = new Date(d.timestamp).getTime();
    const s = Math.max(ds, from.getTime());
    const e = Math.min(ds + d.duration_minutes * 60000, to.getTime());
    if (e > s) dtInWindow += (e - s) / 60000;
  }
  dtInWindow = Math.round(dtInWindow);
  const workMin = Math.max(0, periodMin - dtInWindow);

  let outputText = "— (не задан темп)";
  const cavitations =
    parseInt(document.getElementById(`cavitations${machineId}`)?.value) || 0;
  const cycles =
    parseFloat(document.getElementById(`cycles${machineId}`)?.value) || 0;
  if (cavitations > 0 && cycles > 0) {
    const piecesPerBox =
      parseInt(document.getElementById(`piecesPerBox${machineId}`)?.value) || 1;
    const boxesPerPallet =
      parseInt(document.getElementById(`boxesPerPallet${machineId}`)?.value) ||
      1;
    const totalPieces = Math.floor(workMin * cycles * cavitations);
    const pb = piecesToPalletsBoxes(totalPieces, piecesPerBox, boxesPerPallet);
    outputText = `${pb.pallets} пал · ${pb.boxes} кор · ${totalPieces} шт`;
  }
  return { from, to, periodMin, dtInWindow, workMin, outputText };
}

function renderReportSummary(summary) {
  const box = document.getElementById("reportRunSummary");
  if (!box) return;
  box.style.display = "flex";
  const p = document.getElementById("reportRunPeriod");
  const e = document.getElementById("reportRunEffective");
  const o = document.getElementById("reportRunOutput");
  if (p) p.textContent = `${fmtClockTime(summary.from)} → ${fmtClockTime(summary.to)}`;
  if (e)
    e.textContent = `${summary.workMin} мин (${summary.periodMin} мин − ${summary.dtInWindow} мин простоев)`;
  if (o) o.textContent = summary.outputText;
}

// Загрузить данные отчета
async function loadReportData(machineId) {
  const reportTitle = document.getElementById("reportTitle");
  const reportSummary = document.getElementById("reportSummaryBadge");
  const reportContent = document.getElementById("reportContent");
  const reportEmpty = document.getElementById("reportEmpty");
  const tableBody = document.getElementById("reportTableBody");

  // Показать заголовок с номером листа и изделием
  const sheet = findSheet(machineId);
  const product = sheet && sheet.product_name ? ` · ${sheet.product_name}` : "";
  reportTitle.textContent = `📊 Отчет — М-${sheetNumber(machineId)}${product}`;

  // Показать контент
  reportContent.style.display = "block";

  // Загрузить данные
  try {
    const response = await customFetch(`/api/downtime/machine/${machineId}`);
    const downtimes = await response.json();
    if (!Array.isArray(downtimes)) throw new Error("bad response");

    // Сводка над таблицей (период / эффективно / выпуск)
    renderReportSummary(buildRunSummary(machineId, downtimes));

    const totalMinutes = downtimes.reduce(
      (sum, d) => sum + d.duration_minutes,
      0,
    );
    reportSummary.textContent = `Простои: ${totalMinutes} мин`;

    // Единая хронология: запуск/остановка + простои по времени
    const rows = reportRowsHtml(buildReportEntries(machineId, downtimes));
    if (rows) {
      tableBody.innerHTML = rows;
      reportEmpty.style.display = "none";
    } else {
      tableBody.innerHTML = "";
      reportEmpty.style.display = "block";
    }
  } catch (error) {
    console.error("Ошибка загрузки отчета:", error);
    const box = document.getElementById("reportRunSummary");
    if (box) box.style.display = "none";
    tableBody.innerHTML = "";
    reportSummary.textContent = "Простои: 0 мин";
    reportEmpty.style.display = "block";
    reportEmpty.innerHTML = `
            <div class="empty-icon">⚠️</div>
            <p>Ошибка загрузки данных</p>
        `;
  }
}

// ==================== COPY DOWNTIME REPORT ====================

window.copyDowntimeReport = async function (machineId) {
  try {
    const response = await customFetch(`/api/downtime/machine/${machineId}`);
    const downtimes = await response.json();
    if (!Array.isArray(downtimes)) throw new Error("bad response");

    const entries = buildReportEntries(machineId, downtimes);
    if (entries.length === 0) {
      showNotification("Нет записей для копирования", "info");
      return;
    }

    // Формируем текстовый отчёт (та же структура, что на экране)
    const now = new Date();
    const dateStr = now.toLocaleDateString("ru-RU");
    const summary = buildRunSummary(machineId, downtimes);

    const sheet = findSheet(machineId);
    const product = sheet && sheet.product_name ? ` · ${sheet.product_name}` : "";

    let lines = [];
    lines.push(`Отчет — М-${sheetNumber(machineId)}${product}`);
    lines.push(`Дата: ${dateStr}`);
    lines.push(
      `Период работы: ${fmtClockTime(summary.from)} → ${fmtClockTime(summary.to)}`,
    );
    lines.push(
      `Эффективно: ${summary.workMin} мин (${summary.periodMin} мин − ${summary.dtInWindow} мин простоев)`,
    );
    lines.push(`Выпуск: ${summary.outputText}`);

    const totalMinutes = downtimes.reduce(
      (sum, d) => sum + d.duration_minutes,
      0,
    );
    lines.push(`Всего простоев: ${totalMinutes} мин`);
    lines.push("");

    lines.push(...reportRowsText(entries));

    const text = lines.join("\n");

    // Копируем в буфер (с fallback для старых браузеров)
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback: временный textarea
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
    }

    // Визуальный фидбек
    const btn = document.querySelector(
      `.btn-copy-downtime[data-machine="${machineId}"]`,
    );
    if (btn) {
      btn.classList.add("copied");
      btn.textContent = "✅";
      setTimeout(() => {
        btn.classList.remove("copied");
        btn.textContent = "📋 Копировать";
      }, 1500);
    }

    showNotification("Отчет скопирован", "success");
  } catch (error) {
    console.error("Ошибка копирования:", error);
    showNotification("Ошибка копирования", "error");
  }
};

if ("serviceWorker" in navigator) {
  // Обновление — по явному нажатию пользователя: тихая перезагрузка на PWA
  // зацикливалась, когда новый воркер не мог активироваться.
  let applyingUpdate = false;

  // Был ли воркер-контроллер на момент загрузки страницы. Если нет — это
  // первая установка, баннер «есть обновление» показывать не нужно.
  const hadControllerAtLoad = !!navigator.serviceWorker.controller;
  let swRegistration = null;

  /**
   * Версия воркера: спрашиваем у самого SW (единое место — CACHE_NAME в sw.js,
   * дублировать версию в app.js не нужно). Ответ приходит только в порт того
   * воркера, которому адресован запрос: waiting — новая версия, controller —
   * текущая. Старый воркер в поле обработчика GET_VERSION не имеет → null.
   */
  function askWorkerVersion(worker, timeoutMs = 1200) {
    return new Promise((resolve) => {
      if (!worker) return resolve(null);
      let done = false;
      const finish = (version) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(version);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      const channel = new MessageChannel();
      channel.port1.onmessage = (e) =>
        finish((e.data && e.data.version) || null);
      channel.port1.onmessageerror = () => finish(null);
      try {
        worker.postMessage({ type: "GET_VERSION" }, [channel.port2]);
      } catch {
        finish(null);
      }
    });
  }

  function showUpdateBanner() {
    if (document.getElementById("updateBanner")) return;

    const banner = document.createElement("div");
    banner.id = "updateBanner";
    banner.className = "update-banner";

    const text = document.createElement("span");
    text.textContent = "Доступна новая версия";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-primary";
    btn.textContent = "Обновить";
    btn.addEventListener("click", () => {
      const worker = swRegistration && swRegistration.waiting;
      if (worker) {
        applyingUpdate = true;
        worker.postMessage({ type: "SKIP_WAITING" });
      } else {
        window.location.reload();
      }
    });

    banner.appendChild(text);
    banner.appendChild(btn);
    document.body.appendChild(banner);

    // Подписываем версии, когда воркер ответит: «Доступна новая версия v3.60
    // (сейчас v3.59)». Кнопку не удлиняем — на телефоне баннер узкий.
    const waiting = swRegistration && swRegistration.waiting;
    const current = navigator.serviceWorker.controller;
    Promise.all([askWorkerVersion(current), askWorkerVersion(waiting)]).then(
      ([from, to]) => {
        if (!to) return; // воркер не ответил — оставляем нейтральный текст
        text.textContent =
          from && from !== to
            ? `Доступна новая версия ${to} (сейчас ${from})`
            : `Доступна новая версия ${to}`;
      },
    );
  }

  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then((reg) => {
        swRegistration = reg;
        console.log("SW зарегистрирован успешно");

        // Проверяем наличие обновлений SW на сервере каждые 5 минут
        setInterval(
          () => {
            reg.update();
          },
          1000 * 60 * 5,
        );

        // Chrome троттлит setInterval в фоновых вкладках: проверяем
        // обновление сразу, когда пользователь возвращается к вкладке.
        document.addEventListener("visibilitychange", () => {
          if (!document.hidden) reg.update();
        });

        // Новый воркер уже дожидается активации с прошлого визита
        if (reg.waiting && hadControllerAtLoad) showUpdateBanner();

        // Появился новый воркер: ждём завершения установки
        reg.addEventListener("updatefound", () => {
          const worker = reg.installing;
          if (!worker) return;
          worker.addEventListener("statechange", () => {
            if (worker.state === "installed" && hadControllerAtLoad) {
              showUpdateBanner();
            }
          });
        });
      })
      .catch((err) => console.error("Ошибка регистрации SW:", err));
  });

  // Перезагружаем страницу только когда пользователь сам нажал «Обновить»
  // (воркер получил SKIP_WAITING и активировался).
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (applyingUpdate) window.location.reload();
  });
}
