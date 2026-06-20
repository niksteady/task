// Task State Management
let tasks = [];
let currentCategory = 'active'; // 'active', 'in-progress', 'deferred', 'completed'
let currentPriorityFilter = 'all'; // 'all', 'high', 'medium', 'low'
let searchText = '';
let editingTaskId = null; // Stores the ID of the task currently being edited inline

// App version (bump when shipping new features)
const APP_VERSION = '1.4.0';

// JSONBin.io cloud sync
const JSONBIN_BASE = 'https://api.jsonbin.io/v3';
const SYNC_DEBOUNCE_MS = 2500; // wait this long after the last change before auto-pushing
let syncPushTimer = null;
let isApplyingRemote = false; // guard: prevents auto-pull → save → auto-push loop

// Ukrainian Localization Constants
const MONTHS_GENITIVE_UA = [
    "січня", "лютого", "березня", "квітня", "травня", "червня", 
    "липня", "серпня", "вересня", "жовтня", "листопада", "грудня"
];

const STATUS_LABELS_UA = {
    todo: 'Треба зробити',
    'in-progress': 'В роботі',
    deferred: 'Відкладено',
    completed: 'Виконано'
};

// Initialize Application
document.addEventListener("DOMContentLoaded", () => {
    loadTheme();
    loadTasks();
    checkSnoozedTasks(); // Check if any snoozed tasks need to be unsnoozed
    renderTasks();
    setupEventListeners();
    // Auto-pull latest from cloud on app open (if sync is configured)
    autoPullFromCloud();
});

// ===== Theme (light / dark) =====
function loadTheme() {
    const saved = localStorage.getItem("bento_theme");
    if (saved === "dark") {
        document.body.classList.add("dark");
    }
    updateThemeLabel();
}

function toggleTheme() {
    const isDark = document.body.classList.toggle("dark");
    localStorage.setItem("bento_theme", isDark ? "dark" : "light");
    updateThemeLabel();
}

function updateThemeLabel() {
    const stateLabel = document.getElementById("theme-state-label");
    if (!stateLabel) return;
    stateLabel.textContent = document.body.classList.contains("dark") ? "Увімкнено" : "Вимкнено";
}

// ===== Export / Import =====
function exportTasks() {
    const payload = {
        version: 1,
        exportedAt: new Date().toISOString(),
        tasks: tasks
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const today = getLocalDateString(new Date());
    a.href = url;
    a.download = `bento-tasks-${today}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function importTasks(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
        try {
            const parsed = JSON.parse(e.target.result);
            // Accept either an array of tasks or {version, tasks: [...]}
            const incoming = Array.isArray(parsed) ? parsed : parsed.tasks;
            if (!Array.isArray(incoming)) {
                alert("Невірний формат файлу — очікувався масив завдань.");
                return;
            }
            // Validate at least one item shape
            const valid = incoming.every(t => t && typeof t === "object" && typeof t.title === "string");
            if (!valid) {
                alert("Файл містить некоректні дані.");
                return;
            }

            const replace = confirm(
                `Знайдено ${incoming.length} завдань.\n\n` +
                `OK — замінити поточний список цими завданнями.\n` +
                `Скасувати — об'єднати з поточними (без дублікатів за ID).`
            );

            if (replace) {
                tasks = incoming.map(normalizeImportedTask);
            } else {
                const existingIds = new Set(tasks.map(t => t.id));
                incoming.forEach(t => {
                    const normalized = normalizeImportedTask(t);
                    if (!existingIds.has(normalized.id)) {
                        tasks.push(normalized);
                        existingIds.add(normalized.id);
                    }
                });
            }

            saveTasks();
            checkSnoozedTasks();
            renderTasks();
        } catch (err) {
            console.error(err);
            alert("Не вдалось прочитати файл: " + err.message);
        }
    };
    reader.onerror = () => alert("Не вдалось відкрити файл.");
    reader.readAsText(file);
}

// ===== JSONBin.io Cloud Sync =====
function getSyncConfig() {
    return {
        apiKey: localStorage.getItem("bento_sync_key") || "",
        binId: localStorage.getItem("bento_sync_bin") || "",
        lastSync: localStorage.getItem("bento_sync_last") || ""
    };
}

function saveSyncConfig({ apiKey, binId, lastSync }) {
    if (apiKey !== undefined) {
        if (apiKey) localStorage.setItem("bento_sync_key", apiKey);
        else localStorage.removeItem("bento_sync_key");
    }
    if (binId !== undefined) {
        if (binId) localStorage.setItem("bento_sync_bin", binId);
        else localStorage.removeItem("bento_sync_bin");
    }
    if (lastSync !== undefined) {
        if (lastSync) localStorage.setItem("bento_sync_last", lastSync);
        else localStorage.removeItem("bento_sync_last");
    }
}

function setSyncStatus(message, type) {
    const el = document.getElementById("sync-status");
    if (!el) return;
    el.textContent = message;
    el.className = "settings-sync-status" + (type ? " " + type : "");
}

function formatSyncTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    const date = `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}`;
    const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return `${date} о ${time}`;
}

function renderSyncStatus() {
    const { apiKey, binId, lastSync } = getSyncConfig();
    if (!apiKey) {
        setSyncStatus("Не налаштовано — введіть API ключ", "");
        return;
    }
    if (!binId) {
        setSyncStatus("Натисніть «Завантажити в хмару», щоб створити новий bin", "");
        return;
    }
    if (lastSync) {
        setSyncStatus("Остання синхронізація: " + formatSyncTime(lastSync), "success");
    } else {
        setSyncStatus("Налаштовано, ще не синхронізовано", "");
    }
}

// Create a brand-new private bin. Only available when Bin ID is empty —
// this guarantees we can't accidentally overwrite an existing bin.
async function createNewBin() {
    const apiKeyInput = document.getElementById("sync-api-key");
    const binIdInput = document.getElementById("sync-bin-id");
    const apiKey = (apiKeyInput && apiKeyInput.value.trim()) || "";
    const existingBinId = (binIdInput && binIdInput.value.trim()) || "";

    if (!apiKey) {
        setSyncStatus("Спочатку введіть API ключ", "error");
        return;
    }
    if (existingBinId) {
        setSyncStatus("Bin ID вже вказано — створення нового скасовано", "error");
        return;
    }

    saveSyncConfig({ apiKey });
    setSyncStatus("Створюю новий bin...", "loading");

    const payload = {
        version: 1,
        updatedAt: new Date().toISOString(),
        tasks: tasks
    };

    try {
        const res = await fetch(`${JSONBIN_BASE}/b`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Master-Key": apiKey,
                "X-Bin-Private": "true",
                "X-Bin-Name": "Bento Tasks"
            },
            body: JSON.stringify(payload)
        });

        if (!res.ok) {
            const text = await res.text();
            throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
        }

        const data = await res.json();
        const newBinId = data.metadata && data.metadata.id ? data.metadata.id : "";

        if (binIdInput) binIdInput.value = newBinId;
        const nowIso = new Date().toISOString();
        saveSyncConfig({ binId: newBinId, lastSync: nowIso });
        setSyncStatus(`Створено новий bin. Авто-синхронізація увімкнена.`, "success");
        updateCreateBinVisibility();
    } catch (err) {
        console.error("Create bin error:", err);
        setSyncStatus("Помилка: " + err.message, "error");
    }
}

// Show "Створити новий bin" link only when Bin ID is empty
function updateCreateBinVisibility() {
    const btn = document.getElementById("btn-create-bin");
    const binIdInput = document.getElementById("sync-bin-id");
    if (!btn || !binIdInput) return;
    btn.hidden = !!binIdInput.value.trim();
}

async function pullFromCloud() {
    const apiKeyInput = document.getElementById("sync-api-key");
    const binIdInput = document.getElementById("sync-bin-id");
    const apiKey = (apiKeyInput && apiKeyInput.value.trim()) || "";
    const binId = (binIdInput && binIdInput.value.trim()) || "";

    if (!apiKey || !binId) {
        setSyncStatus("Введіть і API ключ, і Bin ID", "error");
        return;
    }

    if (!confirm("Це замінить ваш поточний список завдань тими, що в хмарі. Продовжити?")) {
        return;
    }

    saveSyncConfig({ apiKey, binId });
    setSyncStatus("Завантажую з хмари...", "loading");

    try {
        const res = await fetch(`${JSONBIN_BASE}/b/${binId}/latest`, {
            headers: { "X-Master-Key": apiKey }
        });

        if (!res.ok) {
            const text = await res.text();
            throw new Error(`HTTP ${res.status}: ${text || res.statusText}`);
        }

        const data = await res.json();
        const record = data.record;
        // Accept either {tasks: [...]} or plain array
        const incoming = Array.isArray(record) ? record : record.tasks;

        if (!Array.isArray(incoming)) {
            throw new Error("Невірний формат у хмарі");
        }

        tasks = incoming.map(normalizeImportedTask);
        saveTasks();
        checkSnoozedTasks();
        renderTasks();

        const nowIso = new Date().toISOString();
        saveSyncConfig({ lastSync: nowIso });
        setSyncStatus(`Завантажено ${tasks.length} зав. з хмари. ${formatSyncTime(nowIso)}`, "success");
    } catch (err) {
        console.error("Pull error:", err);
        setSyncStatus("Помилка: " + err.message, "error");
    }
}

// ===== Auto Sync (background, debounced) =====

// Update the small dot indicator in the card header
function setSyncIndicator(state, message) {
    const el = document.getElementById("sync-indicator");
    if (!el) return;
    el.className = "sync-indicator " + state;

    const titles = {
        idle: "Синхронізовано з хмарою",
        pending: "Очікую змін перед синхронізацією...",
        syncing: "Синхронізую...",
        error: "Помилка синхронізації" + (message ? ": " + message : ""),
        disabled: "Синхронізація не налаштована"
    };
    el.title = titles[state] || "";
}

// Debounced auto-push: every saveTasks() resets the timer.
// After SYNC_DEBOUNCE_MS of inactivity, push goes through.
function scheduleAutoSync() {
    // Don't push while we're applying a remote update (prevents pull→save→push loop)
    if (isApplyingRemote) return;

    const { apiKey, binId } = getSyncConfig();
    if (!apiKey || !binId) {
        setSyncIndicator("disabled");
        return;
    }

    if (syncPushTimer) clearTimeout(syncPushTimer);
    setSyncIndicator("pending");
    syncPushTimer = setTimeout(() => {
        syncPushTimer = null;
        autoPushToCloud();
    }, SYNC_DEBOUNCE_MS);
}

// Silent push triggered by the debounce timer.
// Reports state via the dot indicator, NOT via the modal status text.
async function autoPushToCloud() {
    const { apiKey, binId } = getSyncConfig();
    if (!apiKey || !binId) return;

    setSyncIndicator("syncing");

    try {
        const payload = {
            version: 1,
            updatedAt: new Date().toISOString(),
            tasks: tasks
        };
        const res = await fetch(`${JSONBIN_BASE}/b/${binId}`, {
            method: "PUT",
            headers: {
                "Content-Type": "application/json",
                "X-Master-Key": apiKey
            },
            body: JSON.stringify(payload)
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        saveSyncConfig({ lastSync: new Date().toISOString() });
        setSyncIndicator("idle");
    } catch (err) {
        console.error("Auto-push error:", err);
        setSyncIndicator("error", err.message);
    }
}

// Silent pull on app open. Failures are non-fatal — we just keep local data.
async function autoPullFromCloud() {
    const { apiKey, binId } = getSyncConfig();
    if (!apiKey || !binId) {
        setSyncIndicator("disabled");
        return;
    }

    setSyncIndicator("syncing");

    try {
        const res = await fetch(`${JSONBIN_BASE}/b/${binId}/latest`, {
            headers: { "X-Master-Key": apiKey }
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json();
        const record = data.record;
        const incoming = Array.isArray(record) ? record : record.tasks;

        if (Array.isArray(incoming)) {
            // Apply remote → local, but suppress the auto-push trigger
            isApplyingRemote = true;
            try {
                tasks = incoming.map(normalizeImportedTask);
                localStorage.setItem("bento_tasks", JSON.stringify(tasks));
                checkSnoozedTasks();
                renderTasks();
            } finally {
                isApplyingRemote = false;
            }
        }

        saveSyncConfig({ lastSync: new Date().toISOString() });
        setSyncIndicator("idle");
    } catch (err) {
        console.error("Auto-pull error:", err);
        setSyncIndicator("error", err.message);
    }
}

// Ensure imported tasks have all required fields, generate IDs if missing
function normalizeImportedTask(t) {
    return {
        id: t.id ? String(t.id) : (Date.now().toString() + Math.random().toString(36).slice(2, 6)),
        title: String(t.title || ""),
        notes: String(t.notes || ""),
        priority: ["low", "medium", "high"].includes(t.priority) ? t.priority : "medium",
        due: t.due || null,
        completed: !!t.completed,
        snoozed: !!t.snoozed,
        snoozedUntil: t.snoozedUntil || null,
        status: ["todo", "in-progress", "deferred", "completed"].includes(t.status) ? t.status : (t.completed ? "completed" : "todo"),
        recurrence: Array.isArray(t.recurrence) ? t.recurrence : null
    };
}

// Load tasks from LocalStorage
function loadTasks() {
    const stored = localStorage.getItem("bento_tasks");
    if (stored) {
        try {
            tasks = JSON.parse(stored);
            // Ensure all loaded tasks have a status property
            tasks.forEach(task => {
                if (!task.status) {
                    if (task.completed) task.status = 'completed';
                    else if (task.snoozed) task.status = 'deferred';
                    else task.status = 'todo';
                }
            });
        } catch (e) {
            console.error("Помилка читання localStorage", e);
            tasks = [];
        }
    } else {
        // First-time user: start with an empty list
        tasks = [];
    }
}

// Save tasks to LocalStorage (and schedule a cloud sync if enabled)
function saveTasks() {
    localStorage.setItem("bento_tasks", JSON.stringify(tasks));
    scheduleAutoSync();
}

// Helper to get local date format YYYY-MM-DD
function getLocalDateString(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

// Check if any snoozed tasks have reached their target date
function checkSnoozedTasks() {
    const todayStr = getLocalDateString(new Date());
    let updated = false;
    
    tasks.forEach(task => {
        if (task.snoozed && task.snoozedUntil) {
            // Compare dates lexicographically (YYYY-MM-DD)
            if (task.snoozedUntil <= todayStr) {
                task.snoozed = false;
                task.snoozedUntil = null;
                task.status = 'todo';
                updated = true;
            }
        }
    });
    
    if (updated) {
        saveTasks();
    }
}

// Filter and Render Tasks
function renderTasks() {
    const listContainer = document.getElementById("task-list");
    listContainer.innerHTML = "";
    
    // Get filter states
    const filteredTasks = tasks.filter(task => {
        // Category Filter
        if (currentCategory === 'active') {
            if (task.status !== 'todo' && task.status !== 'in-progress') return false;
        } else if (currentCategory === 'in-progress') {
            if (task.status !== 'in-progress') return false;
        } else if (currentCategory === 'deferred') {
            if (task.status !== 'deferred') return false;
        } else if (currentCategory === 'completed') {
            if (task.status !== 'completed' && !task.completed) return false;
        }
        
        // Priority Filter
        if (currentPriorityFilter !== 'all' && task.priority !== currentPriorityFilter) {
            return false;
        }
        
        // Search Filter
        if (searchText && !task.title.toLowerCase().includes(searchText.toLowerCase())) {
            return false;
        }
        
        return true;
    });

    // Update Title based on states
    const titleEl = document.getElementById("task-manager-title");
    if (currentCategory === 'completed') {
        titleEl.textContent = "Виконані справи";
    } else if (currentCategory === 'in-progress') {
        titleEl.textContent = "Справи в роботі";
    } else if (currentCategory === 'deferred') {
        titleEl.textContent = "Відкладені справи";
    } else {
        titleEl.textContent = "Активні справи";
    }
    
    // Update Badges / Counts in Nav List
    const activeCount = tasks.filter(t => t.status === 'todo' || t.status === 'in-progress').length;
    const inProgressCount = tasks.filter(t => t.status === 'in-progress').length;
    const snoozedCount = tasks.filter(t => t.status === 'deferred').length;
    const completedCount = tasks.filter(t => t.status === 'completed' || t.completed).length;
    
    document.getElementById("badge-active-count").textContent = activeCount;
    document.getElementById("badge-in-progress-count").textContent = inProgressCount;
    document.getElementById("badge-snoozed-count-nav").textContent = snoozedCount;
    document.getElementById("badge-completed-count").textContent = completedCount;

    // Render Empty State if no tasks match
    if (filteredTasks.length === 0) {
        listContainer.appendChild(createEmptyState());
        return;
    }
    
    // Sort tasks: high priority first, then due date
    filteredTasks.sort((a, b) => {
        const priorityVal = { high: 3, medium: 2, low: 1 };
        if (priorityVal[b.priority] !== priorityVal[a.priority]) {
            return priorityVal[b.priority] - priorityVal[a.priority];
        }
        return (a.due || '').localeCompare(b.due || '');
    });
    
    // Append task cards
    filteredTasks.forEach(task => {
        listContainer.appendChild(createTaskElement(task));
    });
}

// Create individual HTML task card
function createTaskElement(task) {
    const item = document.createElement("div");
    item.dataset.id = task.id;
    
    // Check if this task is currently in inline editing mode
    if (task.id === editingTaskId) {
        item.className = "task-item editing";

        const priorityOptionsHtml = [
            { v: 'low', l: 'Низький' },
            { v: 'medium', l: 'Середній' },
            { v: 'high', l: 'Високий' }
        ].map(p => `<option value="${p.v}" ${task.priority === p.v ? 'selected' : ''}>${p.l}</option>`).join('');

        item.innerHTML = `
            <div class="task-content" style="width: 100%;">
                <input type="text" class="task-edit-title" value="${escapeHTML(task.title)}" placeholder="Назва завдання..." required>
                <textarea class="task-edit-notes" placeholder="Опис / Додаткові нотатки до завдання...">${escapeHTML(task.notes || '')}</textarea>
                <div class="task-edit-controls">
                    <label class="composer-control" title="Пріоритет">
                        <svg class="composer-control-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line><line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line><line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line><line x1="1" y1="14" x2="7" y2="14"></line><line x1="9" y1="8" x2="15" y2="8"></line><line x1="17" y1="16" x2="23" y2="16"></line></svg>
                        <select class="task-edit-priority composer-select">
                            ${priorityOptionsHtml}
                        </select>
                    </label>
                </div>
            </div>
            <div class="task-actions" style="opacity: 1; align-self: flex-start; margin-top: 6px;">
                <button class="btn-task-action btn-task-save" title="Зберегти">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>
                </button>
                <button class="btn-task-action btn-task-cancel" title="Скасувати">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                </button>
            </div>
        `;
        
        // Auto-grow the edit notes textarea to fit its content
        const editNotes = item.querySelector(".task-edit-notes");
        if (editNotes) {
            const grow = () => {
                editNotes.style.height = "auto";
                editNotes.style.height = Math.max(editNotes.scrollHeight, 60) + "px";
            };
            editNotes.addEventListener("input", grow);
            // Set initial height after the textarea is in the DOM
            requestAnimationFrame(grow);
        }

        // Add Event Listeners for inline edit mode
        const btnSave = item.querySelector(".btn-task-save");
        const btnCancel = item.querySelector(".btn-task-cancel");

        btnSave.addEventListener("click", () => {
            const newTitle = item.querySelector(".task-edit-title").value.trim();
            const newNotes = item.querySelector(".task-edit-notes").value.trim();
            const prioritySelect = item.querySelector(".task-edit-priority");
            const newPriority = prioritySelect ? prioritySelect.value : task.priority;
            if (newTitle) {
                task.title = newTitle;
                task.notes = newNotes;
                task.priority = newPriority;
                saveTasks();
                editingTaskId = null;
                renderTasks();
            } else {
                alert("Назва завдання не може бути порожньою!");
            }
        });
        
        btnCancel.addEventListener("click", () => {
            editingTaskId = null;
            renderTasks();
        });
        
        return item;
    }
    
    item.className = `task-item ${task.completed ? 'completed' : ''}`;
    
    // Priority Translation
    const priorityLabels = { high: 'Високий', medium: 'Середній', low: 'Низький' };
    
    // Format due date elegantly
    let dueHtml = "";
    if (task.due) {
        const todayStr = getLocalDateString(new Date());
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        const tomorrowStr = getLocalDateString(tomorrow);
        
        let dueLabel = task.due;
        if (task.due === todayStr) {
            dueLabel = "Сьогодні";
        } else if (task.due === tomorrowStr) {
            dueLabel = "Завтра";
        } else {
            const d = new Date(task.due);
            dueLabel = `${d.getDate()} ${MONTHS_GENITIVE_UA[d.getMonth()]}`;
        }
        
        dueHtml = `
            <span class="task-due-date" title="Термін виконання">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>
                ${dueLabel}
            </span>
        `;
    }

    // Recurrence label
    let recurrenceHtml = "";
    if (task.recurrence && task.recurrence.length > 0) {
        const daysShort = ["Нд", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
        const sortedDays = [...task.recurrence].sort((a, b) => {
            const valA = a === 0 ? 7 : a;
            const valB = b === 0 ? 7 : b;
            return valA - valB;
        });
        const dayLabels = sortedDays.map(d => daysShort[d]).join(", ");
        recurrenceHtml = `
            <span class="task-recurrence-tag" title="Повторюється по: ${dayLabels}">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 2px;"><polyline points="23 4 23 10 17 10"></polyline><polyline points="1 20 1 14 7 14"></polyline><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path></svg>
                ${dayLabels}
            </span>
        `;
    }
    
    // Status Badge
    const statusVal = task.status || (task.completed ? 'completed' : 'todo');
    const statusHtml = `
        <span class="task-status-tag ${statusVal}" title="Натисніть, щоб змінити статус (Треба зробити <-> В роботі)">${STATUS_LABELS_UA[statusVal]}</span>
    `;
    
    // Notes block (display description if present)
    let notesHtml = "";
    if (task.notes) {
        notesHtml = `
            <p class="task-notes">${escapeHTML(task.notes)}</p>
        `;
    }
    
    // Actions block: inline snooze options, edit, delete
    let actionsHtml = "";
    if (task.status === 'deferred') {
        actionsHtml = `
            <button class="btn-task-action btn-unsnooze" title="Повернути до активних">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><polyline points="1 20 1 14 7 14"></polyline><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path></svg>
            </button>
            <button class="btn-task-action btn-task-delete" title="Видалити">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>
            </button>
        `;
    } else {
        actionsHtml = `
            ${!task.completed ? `
                <button class="btn-snooze-inline" data-days="1">На завтра</button>
                <button class="btn-snooze-inline" data-days="3">На 3 дні</button>
                <button class="btn-snooze-inline" data-days="7">На 1 тиждень</button>
                <button class="btn-snooze-inline" data-days="14">На 2 тижні</button>
                <button class="btn-snooze-inline" data-custom="true">Обрати дату...</button>
            ` : ''}
            <button class="btn-task-action btn-task-edit" title="Редагувати">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 1 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>
            </button>
            <button class="btn-task-action btn-task-delete" title="Видалити">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>
            </button>
        `;
    }
    
    item.innerHTML = `
        <div class="task-main">
            <div class="task-checkbox-wrapper">
                <input type="checkbox" class="task-checkbox" ${task.completed ? 'checked' : ''}>
            </div>
            <div class="task-content">
                <span class="task-title">${escapeHTML(task.title)}</span>
                ${notesHtml}
            </div>
            <div class="task-actions">
                ${actionsHtml}
            </div>
        </div>
        <div class="task-meta">
            ${statusHtml}
            <span class="task-priority-tag ${task.priority}">${priorityLabels[task.priority]}</span>
            ${dueHtml}
            ${recurrenceHtml}
        </div>
    `;
    
    // Add Event Listeners to this item
    const checkbox = item.querySelector(".task-checkbox");
    checkbox.addEventListener("change", () => {
        toggleTaskCompletion(task.id);
    });
    
    const btnDelete = item.querySelector(".btn-task-delete");
    btnDelete.addEventListener("click", () => {
        deleteTask(task.id);
    });
    
    // Status Click Toggle Listener (for todo <-> in-progress only)
    const statusTag = item.querySelector(".task-status-tag");
    statusTag.addEventListener("click", () => {
        if (task.status === 'todo') {
            task.status = 'in-progress';
            saveTasks();
            renderTasks();
        } else if (task.status === 'in-progress') {
            task.status = 'todo';
            saveTasks();
            renderTasks();
        }
    });
    
    // Unsnooze / Restore handler (only for deferred tasks)
    const btnUnsnz = item.querySelector(".btn-unsnooze");
    if (btnUnsnz) {
        btnUnsnz.addEventListener("click", () => {
            unsnoozeTask(task.id);
        });
    }

    // Edit button handler
    const btnEdit = item.querySelector(".btn-task-edit");
    if (btnEdit) {
        btnEdit.addEventListener("click", () => {
            editingTaskId = task.id;
            renderTasks();
        });
    }
    
    // Inline Snooze options click handlers
    if (!task.completed && task.status !== 'deferred') {
        const snoozeBtns = item.querySelectorAll(".btn-snooze-inline");
        snoozeBtns.forEach(btn => {
            btn.addEventListener("click", () => {
                const days = btn.dataset.days;
                const isCustom = btn.dataset.custom;
                
                if (days) {
                    snoozeTask(task.id, parseInt(days));
                } else if (isCustom) {
                    const inputDate = prompt("Оберіть дату у форматі РРРР-ММ-ДД (наприклад, 2026-06-30):");
                    if (inputDate) {
                        if (/^\d{4}-\d{2}-\d{2}$/.test(inputDate)) {
                            snoozeTaskToDate(task.id, inputDate);
                        } else {
                            alert("Неправильний формат дати. Будь ласка, використовуйте РРРР-ММ-ДД.");
                        }
                    }
                }
            });
        });
    }
    
    return item;
}

// Create Empty State HTML (intentionally blank)
function createEmptyState() {
    const el = document.createElement("div");
    el.className = "empty-state";
    return el;
}

// Escape HTML to prevent XSS
function escapeHTML(str) {
    return str.replace(/[&<>'"]/g, 
        tag => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            "'": '&#39;',
            '"': '&quot;'
        }[tag] || tag)
    );
}

// Setup Event Listeners
function setupEventListeners() {
    // Composer options toggle (show/hide priority/date/recurrence)
    const composerToolbar = document.querySelector(".composer-toolbar");
    const composerToggleBtn = document.getElementById("btn-composer-toggle");
    const priorityInput = document.getElementById("new-task-priority");
    const dueInput = document.getElementById("new-task-due");

    if (composerToggleBtn && composerToolbar) {
        composerToggleBtn.addEventListener("click", () => {
            const isOpen = composerToolbar.classList.toggle("expanded");
            composerToggleBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");
        });
    }

    // Recurrence weekday buttons toggling
    const weekdayButtons = document.querySelectorAll("#new-task-recurrence .weekday-btn");
    weekdayButtons.forEach(btn => {
        btn.addEventListener("click", (e) => {
            e.preventDefault();
            btn.classList.toggle("active");
            updateComposerToggleIndicator();
        });
    });

    // Show a small dot on the toggle whenever the user picked non-default values
    function updateComposerToggleIndicator() {
        if (!composerToggleBtn) return;
        const priorityChanged = priorityInput && priorityInput.value !== "medium";
        const dueChanged = dueInput && !!dueInput.value;
        const recurrenceChanged = document.querySelectorAll("#new-task-recurrence .weekday-btn.active").length > 0;
        composerToggleBtn.classList.toggle("has-changes", priorityChanged || dueChanged || recurrenceChanged);
    }

    if (priorityInput) priorityInput.addEventListener("change", updateComposerToggleIndicator);
    if (dueInput) dueInput.addEventListener("change", updateComposerToggleIndicator);

    // Auto-grow the notes textarea as the user types
    const notesInput = document.getElementById("new-task-notes");
    function autoGrowNotes() {
        if (!notesInput) return;
        notesInput.style.height = "auto";
        notesInput.style.height = notesInput.scrollHeight + "px";
    }
    if (notesInput) {
        notesInput.addEventListener("input", autoGrowNotes);
    }

    // Add Task Form submission
    const form = document.getElementById("add-task-form");
    form.addEventListener("submit", (e) => {
        e.preventDefault();
        
        const title = document.getElementById("new-task-title").value.trim();
        const notes = document.getElementById("new-task-notes").value.trim();
        const priority = document.getElementById("new-task-priority").value;
        let due = document.getElementById("new-task-due").value;
        
        const activeWeekdayButtons = document.querySelectorAll("#new-task-recurrence .weekday-btn.active");
        const recurrence = Array.from(activeWeekdayButtons).map(btn => parseInt(btn.dataset.day));
        
        if (!due) {
            due = getLocalDateString(new Date()); // default is today
        }
        
        if (title) {
            const newTask = {
                id: Date.now().toString(),
                title: title,
                notes: notes || "",
                priority: priority,
                due: due,
                completed: false,
                snoozed: false,
                status: "todo",
                recurrence: recurrence.length > 0 ? recurrence : null
            };
            
            tasks.push(newTask);
            saveTasks();
            
            // Reset form
            form.reset();

            // Reset notes textarea height
            if (notesInput) notesInput.style.height = "";

            // Clear active weekday buttons
            weekdayButtons.forEach(btn => btn.classList.remove("active"));

            // Collapse the options panel and reset the indicator
            if (composerToolbar) composerToolbar.classList.remove("expanded");
            if (composerToggleBtn) {
                composerToggleBtn.setAttribute("aria-expanded", "false");
                composerToggleBtn.classList.remove("has-changes");
            }

            // Re-render
            renderTasks();
        }
    });

    // Navigation Toggles
    const navItems = {
        active: document.getElementById("btn-show-active"),
        'in-progress': document.getElementById("btn-show-in-progress"),
        deferred: document.getElementById("btn-show-deferred"),
        completed: document.getElementById("btn-show-completed")
    };

    Object.keys(navItems).forEach(cat => {
        const btn = navItems[cat];
        if (btn) {
            btn.addEventListener("click", () => {
                // Remove active class from all buttons
                Object.values(navItems).forEach(b => b && b.classList.remove("active"));
                // Add active class to clicked button
                btn.classList.add("active");
                currentCategory = cat;
                renderTasks();
            });
        }
    });

    // Search Input keyup
    const search = document.getElementById("search-input");
    if (search) {
        search.addEventListener("input", (e) => {
            searchText = e.target.value.trim();
            renderTasks();
        });
    }

    // Priority filter tabs click
    const filterTabs = document.querySelectorAll(".filter-tab");
    filterTabs.forEach(tab => {
        tab.addEventListener("click", () => {
            filterTabs.forEach(t => t.classList.remove("active"));
            tab.classList.add("active");
            currentPriorityFilter = tab.dataset.priority;
            renderTasks();
        });
    });

    // Render app version inside the modal
    const versionEl = document.getElementById("app-version");
    if (versionEl) versionEl.textContent = APP_VERSION;

    // Settings modal open / close
    const settingsOverlay = document.getElementById("settings-modal-overlay");
    const openSettingsBtn = document.getElementById("btn-open-settings");
    const closeSettingsBtn = document.getElementById("btn-close-settings");

    function openSettings() {
        if (settingsOverlay) settingsOverlay.classList.add("open");
        // Pre-fill sync inputs from localStorage every time the modal opens
        const { apiKey, binId } = getSyncConfig();
        const apiKeyInput = document.getElementById("sync-api-key");
        const binIdInput = document.getElementById("sync-bin-id");
        if (apiKeyInput) apiKeyInput.value = apiKey;
        if (binIdInput) binIdInput.value = binId;
        renderSyncStatus();
        updateCreateBinVisibility();
    }
    function closeSettings() {
        if (settingsOverlay) settingsOverlay.classList.remove("open");
    }

    if (openSettingsBtn) openSettingsBtn.addEventListener("click", openSettings);
    if (closeSettingsBtn) closeSettingsBtn.addEventListener("click", closeSettings);
    if (settingsOverlay) {
        settingsOverlay.addEventListener("click", (e) => {
            // Close only if user clicked the overlay backdrop, not the modal itself
            if (e.target === settingsOverlay) closeSettings();
        });
    }
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && settingsOverlay && settingsOverlay.classList.contains("open")) {
            closeSettings();
        }
    });

    // Theme toggle
    const themeBtn = document.getElementById("btn-toggle-theme");
    if (themeBtn) {
        themeBtn.addEventListener("click", toggleTheme);
    }

    // Export tasks to JSON file
    const exportBtn = document.getElementById("btn-export-tasks");
    if (exportBtn) {
        exportBtn.addEventListener("click", exportTasks);
    }

    // Import tasks from JSON file (button triggers hidden file input)
    const importBtn = document.getElementById("btn-import-tasks");
    const importInput = document.getElementById("import-file-input");
    if (importBtn && importInput) {
        importBtn.addEventListener("click", () => importInput.click());
        importInput.addEventListener("change", (e) => {
            const file = e.target.files && e.target.files[0];
            if (file) importTasks(file);
            // Reset so the same file can be re-selected later
            e.target.value = "";
        });
    }

    // Cloud sync buttons
    const createBinBtn = document.getElementById("btn-create-bin");
    const pullBtn = document.getElementById("btn-sync-pull");
    if (createBinBtn) createBinBtn.addEventListener("click", createNewBin);
    if (pullBtn) pullBtn.addEventListener("click", pullFromCloud);

    // Save api key / bin id whenever the user blurs out of the input
    const apiKeyInput = document.getElementById("sync-api-key");
    const binIdInput = document.getElementById("sync-bin-id");
    if (apiKeyInput) {
        apiKeyInput.addEventListener("change", () => {
            saveSyncConfig({ apiKey: apiKeyInput.value.trim() });
            renderSyncStatus();
            refreshIndicator();
            updateCreateBinVisibility();
        });
    }
    if (binIdInput) {
        binIdInput.addEventListener("change", () => {
            saveSyncConfig({ binId: binIdInput.value.trim() });
            renderSyncStatus();
            refreshIndicator();
            updateCreateBinVisibility();
        });
    }
    // Also update visibility when user is typing (not just on blur)
    if (binIdInput) {
        binIdInput.addEventListener("input", updateCreateBinVisibility);
    }

    // Helper: reflect current sync config in the dot indicator
    function refreshIndicator() {
        const { apiKey, binId, lastSync } = getSyncConfig();
        if (!apiKey || !binId) {
            setSyncIndicator("disabled");
        } else {
            setSyncIndicator("idle");
        }
    }
}

// Helper to calculate the next occurrence date for recurring tasks
function getNextOccurringDate(baseDateStr, daysArray) {
    if (!daysArray || daysArray.length === 0) {
        const next = new Date();
        next.setDate(next.getDate() + 1);
        return getLocalDateString(next);
    }
    
    const [year, month, day] = baseDateStr.split("-").map(Number);
    const baseDate = new Date(year, month - 1, day);
    
    for (let i = 1; i <= 7; i++) {
        const checkDate = new Date(baseDate);
        checkDate.setDate(baseDate.getDate() + i);
        const dayOfWeek = checkDate.getDay();
        
        if (daysArray.includes(dayOfWeek)) {
            return getLocalDateString(checkDate);
        }
    }
    
    const fallback = new Date(baseDate);
    fallback.setDate(baseDate.getDate() + 1);
    return getLocalDateString(fallback);
}

// Action: Toggle Completed State
function toggleTaskCompletion(id) {
    const task = tasks.find(t => t.id === id);
    if (task) {
        task.completed = !task.completed;
        
        if (task.completed) {
            task.status = 'completed';
            
            // Spawn the next instance if task completed has recurrence
            if (task.recurrence && task.recurrence.length > 0) {
                const nextDue = getNextOccurringDate(task.due || getLocalDateString(new Date()), task.recurrence);
                const nextTask = {
                    id: (Date.now() + 1).toString(),
                    title: task.title,
                    notes: task.notes || "",
                    priority: task.priority,
                    due: nextDue,
                    completed: false,
                    snoozed: false,
                    status: "todo",
                    recurrence: [...task.recurrence]
                };
                tasks.push(nextTask);
                
                // Remove recurrence settings from completed instance so it doesn't duplicate if toggled
                task.recurrence = null;
            }
        } else {
            task.status = 'todo';
        }
        
        saveTasks();
        renderTasks();
    }
}

// Action: Delete Task
function deleteTask(id) {
    tasks = tasks.filter(t => t.id !== id);
    saveTasks();
    renderTasks();
}

// Action: Snooze Task by adding X number of days
function snoozeTask(id, days) {
    const targetDate = new Date();
    targetDate.setDate(targetDate.getDate() + days);
    snoozeTaskToDate(id, getLocalDateString(targetDate));
}

// Action: Snooze Task directly to target YYYY-MM-DD
function snoozeTaskToDate(id, targetDateStr) {
    const task = tasks.find(t => t.id === id);
    if (task) {
        task.snoozed = true;
        task.snoozedUntil = targetDateStr;
        task.due = targetDateStr; // update due date as well
        task.status = 'deferred';
        saveTasks();
        renderTasks();
    }
}

// Action: Unsnooze (return to active right now)
function unsnoozeTask(id) {
    const task = tasks.find(t => t.id === id);
    if (task) {
        task.snoozed = false;
        task.snoozedUntil = null;
        task.status = 'todo';
        task.due = getLocalDateString(new Date()); // bring back to today
        saveTasks();
        renderTasks();
    }
}
