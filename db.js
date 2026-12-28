/* Offline on-device database layer: IndexedDB v3 with localStorage fallback */
(function (global) {
  const DB_NAME = 'jee_21day_planner_db';
  const DB_VERSION = 3;
  const LS_KEY = 'jee_21day_planner_fallback_v2';

  const VALID_PYQ_STATUSES = new Set(['todo', 'done', 'review', 'skipped']);
  const PYQ_OPTION_MAX = 128;
  const PYQ_NOTES_MAX = 2000;

  const DEFAULT_SETTINGS = {
    startDate: '2026-12-31',
    targets: { physics: 73, chemistry: 60, maths: 76 },
    theme: 'light',
    lastBackupAt: null,
    syncCode: '',
    updatedAt: '2026-12-31T00:00:00.000Z',
  };
  const LEGACY_START_DATE = '2026-12-28';
  const LEGACY_DEFAULT_UPDATED_AT = '2026-12-28T00:00:00.000Z';

  // Pre-seeded 9-mock schedule (3 mocks per week: Tue/Thu/Sun -> D2,4,7 | D9,11,14 | D16,18,21)
  const SCHEDULED_MOCKS = [
    {
      id: 'sched_m1',
      scheduledDay: 2,
      week: 1,
      slot: 1,
      title: '21 Jan 2026, Shift 2',
      category: 'Easy',
      type: 'PYQ Paper',
      p99: 171,
      tagNote: 'Confidence opener',
    },
    {
      id: 'sched_m2',
      scheduledDay: 4,
      week: 1,
      slot: 2,
      title: '23 Jan 2025, Shift 1',
      category: 'Moderate',
      type: 'PYQ Paper',
      p99: 177,
      tagNote: 'Standard 2025 benchmark',
    },
    {
      id: 'sched_m3',
      scheduledDay: 7,
      week: 1,
      slot: 3,
      title: '31 Jan 2024, Shift 1',
      category: 'Critical Thinking',
      type: 'PYQ Paper',
      p99: 169,
      tagNote: 'Concept & careful-read drill',
    },
    {
      id: 'sched_m4',
      scheduledDay: 9,
      week: 2,
      slot: 1,
      title: '9 Apr 2024, Shift 1',
      category: 'Hard',
      type: 'PYQ Paper',
      p99: 186,
      tagNote: 'Stamina & skipping drill',
    },
    {
      id: 'sched_m5',
      scheduledDay: 11,
      week: 2,
      slot: 2,
      title: '6 Apr 2024, Shift 1 (Chemistry Trap)',
      category: 'Easy',
      type: 'PYQ Paper',
      p99: 213,
      tagNote: 'Chemistry trap — read every option',
    },
    {
      id: 'sched_m6',
      scheduledDay: 14,
      week: 2,
      slot: 3,
      title: '2 Apr 2025, Shift 1',
      category: 'Moderate',
      type: 'PYQ Paper',
      p99: 171,
      tagNote: 'Mid-plan balance check',
    },
    {
      id: 'sched_m7',
      scheduledDay: 16,
      week: 3,
      slot: 1,
      title: '28 Jan 2025, Shift 1',
      category: 'Hard',
      type: 'PYQ Paper',
      p99: 148,
      tagNote: 'Toughest shift — stay calm',
    },
    {
      id: 'sched_m8',
      scheduledDay: 18,
      week: 3,
      slot: 2,
      title: '8 Apr 2025, Shift 2',
      category: 'Critical Thinking',
      type: 'PYQ Paper',
      p99: 184,
      tagNote: 'Multi-concept precision test',
    },
    {
      id: 'sched_m9',
      scheduledDay: 21,
      week: 3,
      slot: 3,
      title: '8 Apr 2026, Shift 2',
      category: 'Moderate',
      type: 'PYQ Paper',
      p99: 165,
      tagNote: 'Final dress rehearsal',
    },
  ];

  let db = null;
  let useFallback = false;
  let fallbackState = null;

  function sanitizeDetails(val) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
    try {
      return JSON.parse(JSON.stringify(val));
    } catch (_) {
      return {};
    }
  }

  function toNullableInt(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }

  function normalizeMock(m, preserveUpdatedAt = false) {
    const physics = toNullableInt(m && m.physics);
    const chemistry = toNullableInt(m && m.chemistry);
    const maths = toNullableInt(m && m.maths);
    let total = toNullableInt(m && m.total);
    if (total === null && (physics !== null || chemistry !== null || maths !== null)) {
      total = (physics ?? 0) + (chemistry ?? 0) + (maths ?? 0);
    }
    const isScheduled = Boolean(m && m.isScheduled);
    const attempted = isScheduled ? Boolean(m && m.attempted) : (Boolean(m && m.attempted) || total !== null);
    return {
      ...(m || {}),
      id: String((m && m.id) || `mock_${Date.now()}`),
      title: (m && typeof m.title === 'string' && m.title.trim()) ? m.title : 'Mock Test',
      category: (m && m.category) || 'Moderate',
      type: (m && m.type) || 'PYQ Paper',
      p99: toNullableInt(m && m.p99),
      scheduledDay: toNullableInt(m && m.scheduledDay),
      week: toNullableInt(m && m.week),
      slot: toNullableInt(m && m.slot),
      isScheduled,
      attempted,
      date: (m && typeof m.date === 'string') ? m.date : '',
      physics,
      chemistry,
      maths,
      total,
      negative: toNullableInt(m && m.negative),
      notes: (m && typeof m.notes === 'string') ? m.notes : '',
      tagNote: (m && typeof m.tagNote === 'string') ? m.tagNote : '',
      details: sanitizeDetails(m && m.details),
      createdAt: (m && m.createdAt) || new Date().toISOString(),
      updatedAt: preserveUpdatedAt ? ((m && m.updatedAt) || new Date().toISOString()) : new Date().toISOString(),
    };
  }

  function makeScheduledRecord(spec) {
    return {
      ...spec,
      isScheduled: true,
      attempted: false,
      date: '',
      physics: null,
      chemistry: null,
      maths: null,
      total: null,
      negative: null,
      notes: '',
      details: {},
      createdAt: `2026-12-31T00:00:0${spec.slot}.000Z`,
      updatedAt: '2026-12-31T00:00:00.000Z',
    };
  }

  function buildSeedMocksMap() {
    const map = {};
    for (const spec of SCHEDULED_MOCKS) {
      map[spec.id] = makeScheduledRecord(spec);
    }
    return map;
  }

  function loadFallback() {
    try {
      const raw = localStorage.getItem(LS_KEY) || localStorage.getItem('jee_21day_planner_fallback_v1');
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          days: parsed.days || {},
          mocks: parsed.mocks || buildSeedMocksMap(),
          meta: parsed.meta || { settings: { ...DEFAULT_SETTINGS, targets: { ...DEFAULT_SETTINGS.targets } } },
          pyqProgress: parsed.pyqProgress && typeof parsed.pyqProgress === 'object' ? parsed.pyqProgress : {},
        };
      }
    } catch (_) {
      // ignore parse errors
    }
    return {
      days: {},
      mocks: buildSeedMocksMap(),
      meta: { settings: { ...DEFAULT_SETTINGS, targets: { ...DEFAULT_SETTINGS.targets } } },
      pyqProgress: {},
    };
  }

  function persistFallback() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(fallbackState));
    } catch (_) {
      // ignore quota errors
    }
  }

  function idbOpen() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in global)) {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (event) => {
        const database = event.target.result;
        if (!database.objectStoreNames.contains('days')) {
          database.createObjectStore('days', { keyPath: 'day' });
        }
        if (!database.objectStoreNames.contains('mocks')) {
          database.createObjectStore('mocks', { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains('meta')) {
          database.createObjectStore('meta', { keyPath: 'key' });
        }
        if (!database.objectStoreNames.contains('pyq_progress')) {
          database.createObjectStore('pyq_progress', { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
  }

  function txOp(storeName, mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let req;
      try {
        req = fn(store);
      } catch (err) {
        reject(err);
        return;
      }
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error || (req && req.error));
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  }

  function makeEmptyDay(day) {
    return {
      day,
      physics: { done: 0, checked: false },
      chemistry: { done: 0, checked: false },
      maths: { done: 0, checked: false },
      extras: [],
      note: '',
      updatedAt: '2026-12-31T00:00:00.000Z',
    };
  }

  // Ensures all 9 scheduled mocks exist without overwriting already-attempted ones
  async function ensureScheduledMocks() {
    if (useFallback) {
      let changed = false;
      for (const spec of SCHEDULED_MOCKS) {
        if (!fallbackState.mocks[spec.id]) {
          fallbackState.mocks[spec.id] = makeScheduledRecord(spec);
          changed = true;
        }
      }
      if (changed) persistFallback();
      return;
    }
    const existing = (await txOp('mocks', 'readonly', (s) => s.getAll())) || [];
    const existingIds = new Set(existing.map((m) => m.id));
    const missing = SCHEDULED_MOCKS.filter((spec) => !existingIds.has(spec.id));
    if (missing.length > 0) {
      await txOp('mocks', 'readwrite', (s) => {
        for (const spec of missing) s.put(makeScheduledRecord(spec));
      });
    }
  }

  async function init() {
    try {
      db = await idbOpen();
      useFallback = false;
    } catch (_) {
      useFallback = true;
      fallbackState = loadFallback();
    }
    await ensureScheduledMocks();
    return { engine: useFallback ? 'localStorage (fallback)' : 'IndexedDB' };
  }

  async function getSettings() {
    let saved = null;
    if (useFallback) {
      saved = fallbackState.meta.settings;
    } else {
      const row = await txOp('meta', 'readonly', (s) => s.get('settings'));
      saved = row ? row.value : null;
    }
    const merged = {
      ...DEFAULT_SETTINGS,
      ...(saved || {}),
      targets: {
        ...DEFAULT_SETTINGS.targets,
        ...((saved && saved.targets) || {}),
      },
    };
    // Migrate untouched legacy 2026-12-28 default cleanly without altering custom user dates
    if (merged.startDate === LEGACY_START_DATE && merged.updatedAt === LEGACY_DEFAULT_UPDATED_AT) {
      merged.startDate = DEFAULT_SETTINGS.startDate;
      merged.updatedAt = DEFAULT_SETTINGS.updatedAt;
      await saveSettings({ ...merged, preserveUpdatedAt: true });
    }
    return merged;
  }

  async function saveSettings(settings) {
    const clean = {
      startDate: settings.startDate || DEFAULT_SETTINGS.startDate,
      targets: {
        physics: Math.max(1, parseInt(settings.targets.physics, 10) || DEFAULT_SETTINGS.targets.physics),
        chemistry: Math.max(1, parseInt(settings.targets.chemistry, 10) || DEFAULT_SETTINGS.targets.chemistry),
        maths: Math.max(1, parseInt(settings.targets.maths, 10) || DEFAULT_SETTINGS.targets.maths),
      },
      theme: settings.theme === 'dark' ? 'dark' : 'light',
      lastBackupAt: settings.lastBackupAt || null,
      syncCode: typeof settings.syncCode === 'string' ? settings.syncCode.trim() : '',
      updatedAt: settings.preserveUpdatedAt ? (settings.updatedAt || new Date().toISOString()) : new Date().toISOString(),
    };
    if (useFallback) {
      fallbackState.meta.settings = clean;
      persistFallback();
    } else {
      await txOp('meta', 'readwrite', (s) => s.put({ key: 'settings', value: clean }));
    }
    return clean;
  }

  async function getAllDays() {
    let rows = [];
    if (useFallback) {
      rows = Object.values(fallbackState.days);
    } else {
      rows = (await txOp('days', 'readonly', (s) => s.getAll())) || [];
    }
    const map = {};
    for (let d = 1; d <= 21; d++) map[d] = makeEmptyDay(d);
    for (const r of rows) {
      if (r && r.day >= 1 && r.day <= 21) {
        map[r.day] = {
          ...makeEmptyDay(r.day),
          ...r,
          physics: { done: 0, checked: false, ...(r.physics || {}) },
          chemistry: { done: 0, checked: false, ...(r.chemistry || {}) },
          maths: { done: 0, checked: false, ...(r.maths || {}) },
          extras: Array.isArray(r.extras) ? r.extras : [],
          note: typeof r.note === 'string' ? r.note : '',
        };
      }
    }
    return map;
  }

  async function saveDay(dayObj, preserveUpdatedAt = false) {
    const rec = {
      ...dayObj,
      updatedAt: preserveUpdatedAt ? (dayObj.updatedAt || new Date().toISOString()) : new Date().toISOString(),
    };
    if (useFallback) {
      fallbackState.days[rec.day] = rec;
      persistFallback();
    } else {
      await txOp('days', 'readwrite', (s) => s.put(rec));
    }
    return rec;
  }

  async function getAllMocks() {
    let rows = [];
    if (useFallback) {
      rows = Object.values(fallbackState.mocks);
    } else {
      rows = (await txOp('mocks', 'readonly', (s) => s.getAll())) || [];
    }
    const normalized = rows.filter((m) => m && m.id).map((m) => normalizeMock(m, true));
    // Sort: scheduled mocks ordered by scheduledDay ascending, then custom mocks newest first
    return normalized.sort((a, b) => {
      if (a.isScheduled && b.isScheduled) return (a.scheduledDay || 0) - (b.scheduledDay || 0);
      if (a.isScheduled) return -1;
      if (b.isScheduled) return 1;
      return (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || '');
    });
  }

  async function saveMock(mock, preserveUpdatedAt = false) {
    const rec = normalizeMock(mock, preserveUpdatedAt);
    if (useFallback) {
      fallbackState.mocks[rec.id] = rec;
      persistFallback();
    } else {
      await txOp('mocks', 'readwrite', (s) => s.put(rec));
    }
    return rec;
  }

  async function deleteMock(id) {
    if (useFallback) {
      delete fallbackState.mocks[id];
      persistFallback();
    } else {
      await txOp('mocks', 'readwrite', (s) => s.delete(id));
    }
  }

  async function clearMockAttempt(id) {
    const spec = SCHEDULED_MOCKS.find((s) => s.id === id);
    if (!spec) {
      await deleteMock(id);
      return;
    }
    await saveMock(makeScheduledRecord(spec));
  }

  function normalizePyqProgress(record, preserveUpdatedAt = false) {
    if (!record || typeof record !== 'object') {
      throw new Error('Invalid PYQ progress record');
    }
    const rawId = record.id !== undefined ? record.id : record.questionId;
    const id = String(rawId || '').trim();
    if (!id) {
      throw new Error('PYQ progress record requires id');
    }
    const rawStatus = typeof record.status === 'string' ? record.status.trim().toLowerCase() : 'todo';
    const status = VALID_PYQ_STATUSES.has(rawStatus) ? rawStatus : 'todo';
    const rawOpt = record.selectedOption;
    const selectedOption =
      rawOpt === null || rawOpt === undefined || String(rawOpt).trim() === ''
        ? null
        : String(rawOpt).trim().slice(0, PYQ_OPTION_MAX);
    const notes = typeof record.notes === 'string' ? record.notes.slice(0, PYQ_NOTES_MAX) : '';
    const keepTs = preserveUpdatedAt || Boolean(record.preserveUpdatedAt);
    const updatedAt = keepTs
      ? (record.updatedAt || new Date().toISOString())
      : new Date().toISOString();
    return {
      id,
      status,
      selectedOption,
      answerRevealed: Boolean(record.answerRevealed),
      notes,
      updatedAt,
    };
  }

  function extractPyqRecords(input) {
    if (Array.isArray(input)) return input;
    if (input && typeof input === 'object') {
      return Object.entries(input).map(([key, val]) => ({
        ...(val && typeof val === 'object' ? val : {}),
        id: (val && (val.id || val.questionId)) || key,
      }));
    }
    return [];
  }

  async function getAllPyqProgress() {
    let rows = [];
    if (useFallback) {
      if (!fallbackState.pyqProgress || typeof fallbackState.pyqProgress !== 'object') {
        fallbackState.pyqProgress = {};
      }
      rows = Object.values(fallbackState.pyqProgress);
    } else {
      rows = (await txOp('pyq_progress', 'readonly', (s) => s.getAll())) || [];
    }
    const map = {};
    for (const r of rows) {
      if (r && (r.id || r.questionId)) {
        const norm = normalizePyqProgress(r, true);
        map[norm.id] = norm;
      }
    }
    return map;
  }

  async function getPyqProgress(questionId) {
    const id = String(questionId || '').trim();
    if (!id) return null;
    let row = null;
    if (useFallback) {
      row = fallbackState.pyqProgress ? fallbackState.pyqProgress[id] || null : null;
    } else {
      row = (await txOp('pyq_progress', 'readonly', (s) => s.get(id))) || null;
    }
    return row ? normalizePyqProgress(row, true) : null;
  }

  async function savePyqProgress(record, preserveUpdatedAt = false) {
    const rec = normalizePyqProgress(record, preserveUpdatedAt);
    if (useFallback) {
      if (!fallbackState.pyqProgress || typeof fallbackState.pyqProgress !== 'object') {
        fallbackState.pyqProgress = {};
      }
      fallbackState.pyqProgress[rec.id] = rec;
      persistFallback();
    } else {
      await txOp('pyq_progress', 'readwrite', (s) => s.put(rec));
    }
    return rec;
  }

  async function bulkSavePyqProgress(records, preserveUpdatedAt = true) {
    const items = extractPyqRecords(records);
    const normalized = [];
    for (const item of items) {
      if (item && (item.id || item.questionId)) {
        normalized.push(normalizePyqProgress(item, preserveUpdatedAt));
      }
    }
    if (normalized.length === 0) return [];
    if (useFallback) {
      if (!fallbackState.pyqProgress || typeof fallbackState.pyqProgress !== 'object') {
        fallbackState.pyqProgress = {};
      }
      for (const rec of normalized) {
        fallbackState.pyqProgress[rec.id] = rec;
      }
      persistFallback();
    } else {
      await txOp('pyq_progress', 'readwrite', (s) => {
        for (const rec of normalized) s.put(rec);
      });
    }
    return normalized;
  }

  async function exportAll() {
    const [settings, daysMap, mocks, pyqMap] = await Promise.all([
      getSettings(),
      getAllDays(),
      getAllMocks(),
      getAllPyqProgress(),
    ]);
    return {
      schema: 'jee-21day-planner',
      version: 3,
      exportedAt: new Date().toISOString(),
      settings,
      days: Object.values(daysMap),
      mocks,
      pyqProgress: Object.values(pyqMap),
    };
  }

  async function importAll(payload) {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Invalid backup JSON');
    }
    if (payload.settings && typeof payload.settings === 'object') {
      await saveSettings({ ...payload.settings, preserveUpdatedAt: true });
    }
    if (Array.isArray(payload.days)) {
      const normalizedDays = payload.days
        .filter((d) => d && Number(d.day) >= 1 && Number(d.day) <= 21)
        .map((d) => {
          const dayNum = Number(d.day);
          const base = makeEmptyDay(dayNum);
          return {
            ...base,
            ...d,
            day: dayNum,
            physics: { done: Math.max(0, Number(d.physics && d.physics.done) || 0), checked: Boolean(d.physics && d.physics.checked) },
            chemistry: { done: Math.max(0, Number(d.chemistry && d.chemistry.done) || 0), checked: Boolean(d.chemistry && d.chemistry.checked) },
            maths: { done: Math.max(0, Number(d.maths && d.maths.done) || 0), checked: Boolean(d.maths && d.maths.checked) },
            extras: Array.isArray(d.extras) ? d.extras : [],
            note: typeof d.note === 'string' ? d.note : '',
            updatedAt: d.updatedAt || new Date().toISOString(),
          };
        });
      if (useFallback) {
        fallbackState.days = {};
        for (const d of normalizedDays) fallbackState.days[d.day] = d;
        persistFallback();
      } else {
        await txOp('days', 'readwrite', (s) => {
          s.clear();
          for (const d of normalizedDays) s.put(d);
        });
      }
    }
    if (Array.isArray(payload.mocks)) {
      const normalizedMocks = payload.mocks
        .filter((m) => m && m.id)
        .map((m) => normalizeMock(m, true));
      if (useFallback) {
        fallbackState.mocks = {};
        for (const m of normalizedMocks) fallbackState.mocks[m.id] = m;
        persistFallback();
      } else {
        await txOp('mocks', 'readwrite', (s) => {
          s.clear();
          for (const m of normalizedMocks) s.put(m);
        });
      }
    }
    if (payload.pyqProgress && (Array.isArray(payload.pyqProgress) || typeof payload.pyqProgress === 'object')) {
      const records = extractPyqRecords(payload.pyqProgress)
        .filter((r) => r && (r.id || r.questionId))
        .map((r) => normalizePyqProgress(r, true));
      if (useFallback) {
        fallbackState.pyqProgress = {};
        for (const rec of records) fallbackState.pyqProgress[rec.id] = rec;
        persistFallback();
      } else {
        await txOp('pyq_progress', 'readwrite', (s) => {
          s.clear();
          for (const rec of records) s.put(rec);
        });
      }
    }
    await ensureScheduledMocks();
  }

  async function resetAll() {
    if (useFallback) {
      fallbackState = {
        days: {},
        mocks: buildSeedMocksMap(),
        meta: { settings: { ...DEFAULT_SETTINGS, targets: { ...DEFAULT_SETTINGS.targets } } },
        pyqProgress: {},
      };
      persistFallback();
    } else {
      await Promise.all([
        txOp('days', 'readwrite', (s) => s.clear()),
        txOp('mocks', 'readwrite', (s) => s.clear()),
        txOp('meta', 'readwrite', (s) => s.clear()),
        txOp('pyq_progress', 'readwrite', (s) => s.clear()),
      ]);
      await ensureScheduledMocks();
    }
  }

  async function checkPersistStatus() {
    if (navigator.storage && navigator.storage.persisted) {
      try {
        return await navigator.storage.persisted();
      } catch (_) {
        return null;
      }
    }
    return null;
  }

  async function requestPersist() {
    if (navigator.storage && navigator.storage.persist) {
      try {
        return await navigator.storage.persist();
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  global.PlannerDB = {
    DEFAULT_SETTINGS,
    SCHEDULED_MOCKS,
    makeEmptyDay,
    sanitizeDetails,
    normalizeMock,
    init,
    getSettings,
    saveSettings,
    getAllDays,
    saveDay,
    getAllMocks,
    saveMock,
    deleteMock,
    clearMockAttempt,
    getAllPyqProgress,
    getPyqProgress,
    savePyqProgress,
    bulkSavePyqProgress,
    exportAll,
    importAll,
    resetAll,
    checkPersistStatus,
    requestPersist,
  };
})(window);
