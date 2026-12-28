/* Offline-first Supabase REST Sync using Private Sync Code (SHA-256 RLS) */
(function (global) {
  const SUPABASE_URL = 'https://nrrhgrysmwkxovkpnzyh.supabase.co';
  const PUBLISHABLE_KEY = 'sb_publishable_U31yzw-Jpt8NwqSpThruqQ_tRa27a71';
  const REST_BASE = `${SUPABASE_URL}/rest/v1`;
  const PYQ_BATCH_SIZE = 200;
  const PYQ_PAGE_SIZE = 500;
  const PYQ_MAX_PAGES = 10;
  const PYQ_DEBOUNCE_MS = 1200;
  const VALID_PYQ_STATUSES = new Set(['todo', 'done', 'review', 'skipped']);

  // Debounced queue for rapid individual PYQ status updates
  const pendingPyqQueue = new Map(); // questionId -> { syncCode, record }
  let pyqFlushTimer = null;
  let pyqFlushWaiters = [];
  let scheduledSyncTimer = null;
  let pyqTableMissingWarned = false;

  function isMissingPyqTableError(err) {
    const msg = String((err && err.message) || '');
    return msg.includes('HTTP 404') || msg.includes('PGRST205');
  }

  function warnMissingPyqTable() {
    if (pyqTableMissingWarned) return;
    pyqTableMissingWarned = true;
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[CloudSync] public.planner_pyq_progress not deployed yet (404/PGRST205); PYQ progress kept local.');
    }
  }

  async function hashCode(syncCode) {
    const clean = String(syncCode || '').trim();
    const enc = new TextEncoder().encode(clean);
    const buf = await crypto.subtle.digest('SHA-256', enc);
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function generateSyncCode() {
    const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
    return `jee27-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
  }

  function isValidCode(code) {
    return String(code || '').trim().length >= 8;
  }

  async function rest(method, path, syncCode, body = null, prefer = null, extraOpts = null) {
    const headers = {
      apikey: PUBLISHABLE_KEY,
      'x-sync-code': String(syncCode).trim(),
      'Content-Type': 'application/json',
    };
    if (prefer) headers.Prefer = prefer;
    const fetchOpts = {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      ...(extraOpts || {}),
    };
    const resp = await fetch(`${REST_BASE}${path}`, fetchOpts);
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`Supabase HTTP ${resp.status}${errText ? ': ' + errText.slice(0, 120) : ''}`);
    }
    const text = await resp.text();
    return text ? JSON.parse(text) : null;
  }

  /* ---- Row mappers (local camelCase <-> Postgres snake_case) ---- */
  const PBKDF2_ITERATIONS = 100000;

  function normalizeUsername(username) {
    return String(username || '').trim().toLowerCase().replace(/\s+/g, '');
  }

  async function deriveAccountSyncCode(username, password) {
    const cleanUser = normalizeUsername(username);
    const cleanPass = String(password ?? '');
    if (cleanUser.length < 3) {
      throw new Error('Username must be at least 3 characters');
    }
    if (cleanPass.length < 8) {
      throw new Error('Password must be at least 8 characters');
    }
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      enc.encode(cleanPass),
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: enc.encode(`jee-21day-v1:${cleanUser}`),
        iterations: PBKDF2_ITERATIONS,
        hash: 'SHA-256',
      },
      keyMaterial,
      192 // 24 bytes -> 48 hex chars
    );
    const hex = Array.from(new Uint8Array(bits))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    return `acct-${hex}`;
  }

  async function checkAccountExists(syncCode) {
    if (!isValidCode(syncCode)) return false;
    const cleanCode = String(syncCode).trim();
    const [rSettings, rDays, rMocks, rPyqRows] = await Promise.all([
      rest('GET', '/planner_settings?select=sync_id&limit=1', cleanCode),
      rest('GET', '/planner_days?select=day&limit=1', cleanCode),
      rest('GET', '/planner_mocks?select=id&limit=1', cleanCode),
      rest('GET', '/planner_pyq_progress?select=question_id&limit=1', cleanCode).catch((err) => {
        if (isMissingPyqTableError(err)) return [];
        throw err;
      }),
    ]);
    return Boolean(
      (Array.isArray(rSettings) && rSettings.length > 0)
      || (Array.isArray(rDays) && rDays.length > 0)
      || (Array.isArray(rMocks) && rMocks.length > 0)
      || (Array.isArray(rPyqRows) && rPyqRows.length > 0)
    );
  }

  function toRemoteSettings(syncId, s) {
    return {
      sync_id: syncId,
      start_date: s.startDate || '2026-12-31',
      targets: s.targets || { physics: 73, chemistry: 60, maths: 76 },
      theme: s.theme === 'dark' ? 'dark' : 'light',
      updated_at: s.updatedAt || new Date().toISOString(),
    };
  }

  function fromRemoteSettings(r, localSyncCode, lastBackupAt) {
    return {
      startDate: r.start_date || '2026-12-31',
      targets: {
        physics: Math.max(1, parseInt(r.targets && r.targets.physics, 10) || 73),
        chemistry: Math.max(1, parseInt(r.targets && r.targets.chemistry, 10) || 60),
        maths: Math.max(1, parseInt(r.targets && r.targets.maths, 10) || 76),
      },
      theme: r.theme === 'dark' ? 'dark' : 'light',
      lastBackupAt: lastBackupAt || null,
      syncCode: localSyncCode || '',
      updatedAt: r.updated_at || new Date().toISOString(),
    };
  }

  function toRemoteDay(syncId, d) {
    return {
      sync_id: syncId,
      day: Number(d.day),
      physics: d.physics || { done: 0, checked: false },
      chemistry: d.chemistry || { done: 0, checked: false },
      maths: d.maths || { done: 0, checked: false },
      extras: Array.isArray(d.extras) ? d.extras : [],
      note: typeof d.note === 'string' ? d.note : '',
      updated_at: d.updatedAt || new Date().toISOString(),
    };
  }

  function fromRemoteDay(r) {
    return {
      day: Number(r.day),
      physics: { done: 0, checked: false, ...(r.physics || {}) },
      chemistry: { done: 0, checked: false, ...(r.chemistry || {}) },
      maths: { done: 0, checked: false, ...(r.maths || {}) },
      extras: Array.isArray(r.extras) ? r.extras : [],
      note: typeof r.note === 'string' ? r.note : '',
      updatedAt: r.updated_at || new Date().toISOString(),
    };
  }

  function sanitizeDetails(val) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
    try {
      return JSON.parse(JSON.stringify(val));
    } catch (_) {
      return {};
    }
  }

  function toRemoteMock(syncId, m) {
    return {
      sync_id: syncId,
      id: m.id,
      title: m.title || 'Mock Test',
      category: m.category || 'Moderate',
      type: m.type || 'PYQ Paper',
      p99: m.p99 ?? null,
      scheduled_day: m.scheduledDay ?? null,
      week: m.week ?? null,
      slot: m.slot ?? null,
      is_scheduled: Boolean(m.isScheduled),
      attempted: Boolean(m.attempted),
      exam_date: m.date || null,
      physics: m.physics ?? null,
      chemistry: m.chemistry ?? null,
      maths: m.maths ?? null,
      total: m.total ?? null,
      negative: m.negative ?? null,
      notes: m.notes || '',
      tag_note: m.tagNote || '',
      details: sanitizeDetails(m.details),
      created_at: m.createdAt || new Date().toISOString(),
      updated_at: m.updatedAt || new Date().toISOString(),
    };
  }

  function fromRemoteMock(r) {
    return {
      id: r.id,
      title: r.title,
      category: r.category,
      type: r.type,
      p99: r.p99 ?? null,
      scheduledDay: r.scheduled_day ?? null,
      week: r.week ?? null,
      slot: r.slot ?? null,
      isScheduled: Boolean(r.is_scheduled),
      attempted: Boolean(r.attempted),
      date: r.exam_date || '',
      physics: r.physics ?? null,
      chemistry: r.chemistry ?? null,
      maths: r.maths ?? null,
      total: r.total ?? null,
      negative: r.negative ?? null,
      notes: r.notes || '',
      tagNote: r.tag_note || '',
      details: sanitizeDetails(r.details),
      createdAt: r.created_at || new Date().toISOString(),
      updatedAt: r.updated_at || new Date().toISOString(),
    };
  }

  function toRemotePyqProgress(syncId, p) {
    const status = VALID_PYQ_STATUSES.has(p.status) ? p.status : 'todo';
    const rawOpt = p.selectedOption;
    const selectedOption =
      rawOpt === null || rawOpt === undefined || String(rawOpt).trim() === ''
        ? null
        : String(rawOpt).trim().slice(0, 128);
    return {
      sync_id: syncId,
      question_id: String(p.id || p.questionId).trim().slice(0, 64),
      status,
      selected_option: selectedOption,
      answer_revealed: Boolean(p.answerRevealed),
      notes: typeof p.notes === 'string' ? p.notes.slice(0, 2000) : '',
      updated_at: p.updatedAt || new Date().toISOString(),
    };
  }

  function fromRemotePyqProgress(r) {
    const rawOpt = r.selected_option;
    return {
      id: String(r.question_id),
      status: VALID_PYQ_STATUSES.has(r.status) ? r.status : 'todo',
      selectedOption:
        rawOpt === null || rawOpt === undefined || String(rawOpt).trim() === ''
          ? null
          : String(rawOpt),
      answerRevealed: Boolean(r.answer_revealed),
      notes: typeof r.notes === 'string' ? r.notes : '',
      updatedAt: r.updated_at || new Date().toISOString(),
    };
  }

  function hasPyqContent(p) {
    if (!p) return false;
    return (
      (p.status && p.status !== 'todo')
      || (p.selectedOption !== null && p.selectedOption !== undefined && String(p.selectedOption).trim() !== '')
      || Boolean(p.answerRevealed)
      || (typeof p.notes === 'string' && p.notes.length > 0)
    );
  }

  function extractLocalPyqMap(input) {
    const map = {};
    if (!input) return map;
    if (Array.isArray(input)) {
      for (const p of input) {
        if (p && (p.id || p.questionId)) {
          const id = String(p.id || p.questionId).trim();
          map[id] = { ...p, id };
        }
      }
      return map;
    }
    if (typeof input === 'object') {
      for (const [key, p] of Object.entries(input)) {
        if (p && typeof p === 'object') {
          const id = String(p.id || p.questionId || key).trim();
          if (id) map[id] = { ...p, id };
        }
      }
    }
    return map;
  }

  async function fetchAllPyqProgress(syncCode) {
    const all = [];
    for (let page = 0; page < PYQ_MAX_PAGES; page++) {
      const offset = page * PYQ_PAGE_SIZE;
      let chunk;
      try {
        chunk = await rest(
          'GET',
          `/planner_pyq_progress?select=*&order=question_id.asc&limit=${PYQ_PAGE_SIZE}&offset=${offset}`,
          syncCode,
        );
      } catch (err) {
        if (isMissingPyqTableError(err)) {
          warnMissingPyqTable();
          return null;
        }
        throw err;
      }
      if (!Array.isArray(chunk) || chunk.length === 0) break;
      all.push(...chunk);
      if (chunk.length < PYQ_PAGE_SIZE) break;
    }
    return all;
  }

  function ts(iso) {
    const n = Date.parse(iso || '');
    return Number.isFinite(n) ? n : 0;
  }

  async function pushSettings(syncCode, settings) {
    if (!isValidCode(syncCode)) return;
    const syncId = await hashCode(syncCode);
    await rest('POST', '/planner_settings?on_conflict=sync_id', syncCode, toRemoteSettings(syncId, settings), 'resolution=merge-duplicates,return=minimal');
  }

  async function pushDay(syncCode, dayObj) {
    if (!isValidCode(syncCode)) return;
    const syncId = await hashCode(syncCode);
    await rest('POST', '/planner_days?on_conflict=sync_id,day', syncCode, toRemoteDay(syncId, dayObj), 'resolution=merge-duplicates,return=minimal');
  }

  async function pushMock(syncCode, mockObj) {
    if (!isValidCode(syncCode)) return;
    const syncId = await hashCode(syncCode);
    await rest('POST', '/planner_mocks?on_conflict=sync_id,id', syncCode, toRemoteMock(syncId, mockObj), 'resolution=merge-duplicates,return=minimal');
  }

  async function deleteRemoteMock(syncCode, id) {
    if (!isValidCode(syncCode)) return;
    await rest('DELETE', `/planner_mocks?id=eq.${encodeURIComponent(id)}`, syncCode);
  }

  async function pushPyqProgressRows(syncCode, remoteRows, extraOpts = null) {
    if (!isValidCode(syncCode) || !Array.isArray(remoteRows) || remoteRows.length === 0) return 0;
    let pushed = 0;
    for (let i = 0; i < remoteRows.length; i += PYQ_BATCH_SIZE) {
      const chunk = remoteRows.slice(i, i + PYQ_BATCH_SIZE);
      try {
        await rest(
          'POST',
          '/planner_pyq_progress?on_conflict=sync_id,question_id',
          syncCode,
          chunk,
          'resolution=merge-duplicates,return=minimal',
          extraOpts,
        );
      } catch (err) {
        if (isMissingPyqTableError(err)) {
          warnMissingPyqTable();
          return pushed;
        }
        throw err;
      }
      pushed += chunk.length;
    }
    return pushed;
  }

  async function pushPyqProgressBatch(syncCode, records) {
    if (!isValidCode(syncCode)) return { pushed: 0 };
    const list = Object.values(extractLocalPyqMap(records));
    if (list.length === 0) return { pushed: 0 };
    const syncId = await hashCode(syncCode);
    const rows = list.map((p) => toRemotePyqProgress(syncId, p));
    const pushed = await pushPyqProgressRows(syncCode, rows);
    return { pushed };
  }

  async function flushPyqProgress(extraOpts = null) {
    if (pyqFlushTimer) {
      clearTimeout(pyqFlushTimer);
      pyqFlushTimer = null;
    }
    const waiters = pyqFlushWaiters;
    pyqFlushWaiters = [];

    if (pendingPyqQueue.size === 0) {
      for (const w of waiters) w.resolve({ pushed: 0 });
      return { pushed: 0 };
    }

    // Group queued updates by syncCode so switching codes never leaks rows across codes
    const byCode = new Map();
    const entries = Array.from(pendingPyqQueue.entries());
    pendingPyqQueue.clear();
    for (const [, item] of entries) {
      if (!isValidCode(item.syncCode)) continue;
      if (!byCode.has(item.syncCode)) byCode.set(item.syncCode, []);
      byCode.get(item.syncCode).push(item.record);
    }

    try {
      let totalPushed = 0;
      for (const [code, records] of byCode.entries()) {
        const syncId = await hashCode(code);
        const rows = records.map((p) => toRemotePyqProgress(syncId, p));
        // keepalive only safe for small payloads (~<= 60KB)
        const opts = extraOpts && extraOpts.keepalive && JSON.stringify(rows).length > 50000
          ? null
          : extraOpts;
        totalPushed += await pushPyqProgressRows(code, rows, opts);
      }
      const res = { pushed: totalPushed };
      for (const w of waiters) w.resolve(res);
      return res;
    } catch (err) {
      for (const w of waiters) w.reject(err);
      throw err;
    }
  }

  function pushPyqProgress(syncCode, record) {
    if (!isValidCode(syncCode) || !record || (!record.id && !record.questionId)) {
      return Promise.resolve({ pushed: 0 });
    }
    const cleanCode = String(syncCode).trim();
    const id = String(record.id || record.questionId).trim();
    pendingPyqQueue.set(id, { syncCode: cleanCode, record: { ...record, id } });

    return new Promise((resolve, reject) => {
      pyqFlushWaiters.push({ resolve, reject });
      if (pendingPyqQueue.size >= PYQ_BATCH_SIZE) {
        flushPyqProgress().catch(() => {});
        return;
      }
      if (pyqFlushTimer) clearTimeout(pyqFlushTimer);
      pyqFlushTimer = setTimeout(() => {
        pyqFlushTimer = null;
        flushPyqProgress().catch(() => {});
      }, PYQ_DEBOUNCE_MS);
    });
  }

  function scheduleSync(fn, delayMs = PYQ_DEBOUNCE_MS) {
    if (scheduledSyncTimer) clearTimeout(scheduledSyncTimer);
    scheduledSyncTimer = setTimeout(() => {
      scheduledSyncTimer = null;
      if (typeof fn === 'function') fn();
    }, delayMs);
    return () => {
      if (scheduledSyncTimer) {
        clearTimeout(scheduledSyncTimer);
        scheduledSyncTimer = null;
      }
    };
  }

  function clearPendingPyqForCode(syncCode) {
    const cleanCode = String(syncCode || '').trim();
    for (const [id, item] of pendingPyqQueue.entries()) {
      if (item.syncCode === cleanCode) pendingPyqQueue.delete(id);
    }
    if (pendingPyqQueue.size === 0 && pyqFlushTimer) {
      clearTimeout(pyqFlushTimer);
      pyqFlushTimer = null;
      const waiters = pyqFlushWaiters;
      pyqFlushWaiters = [];
      for (const w of waiters) w.resolve({ pushed: 0 });
    }
  }

  if (typeof global.addEventListener === 'function') {
    global.addEventListener('pagehide', () => {
      if (pendingPyqQueue.size > 0 && navigator.onLine !== false) {
        flushPyqProgress({ keepalive: true }).catch(() => {});
      }
    });
  }
  if (typeof global.document !== 'undefined' && typeof global.document.addEventListener === 'function') {
    global.document.addEventListener('visibilitychange', () => {
      if (global.document.visibilityState === 'hidden' && pendingPyqQueue.size > 0 && navigator.onLine !== false) {
        flushPyqProgress({ keepalive: true }).catch(() => {});
      }
    });
  }

  async function clearAllRemote(syncCode) {
    if (!isValidCode(syncCode)) return;
    clearPendingPyqForCode(syncCode);
    await Promise.all([
      rest('DELETE', '/planner_days?day=gte.1', syncCode),
      rest('DELETE', '/planner_mocks?id=neq.__none__', syncCode),
      rest('DELETE', '/planner_settings?theme=in.(light,dark)', syncCode),
      rest('DELETE', '/planner_pyq_progress?question_id=neq.__none__', syncCode).catch((err) => {
        if (!isMissingPyqTableError(err)) throw err;
        warnMissingPyqTable();
      }),
    ]);
  }

  /* Two-way timestamp merge (newer updatedAt wins per record).
     Backwards-compatible with both:
       syncAll(code, settings, days, mocks, mode, localPyqProgress)
       syncAll(code, settings, days, mocks, localPyqProgress, mode) */
  async function syncAll(syncCode, localSettings, localDaysMap, localMocks, modeOrPyq = 'merge', maybePyqOrMode = undefined) {
    if (!isValidCode(syncCode)) throw new Error('Sync code must be at least 8 characters');
    const cleanCode = String(syncCode).trim();
    const syncId = await hashCode(cleanCode);

    let mode = 'merge';
    let localPyqMap = null;
    if (typeof modeOrPyq === 'string') {
      mode = modeOrPyq;
      if (maybePyqOrMode && typeof maybePyqOrMode === 'object') {
        localPyqMap = extractLocalPyqMap(maybePyqOrMode);
      }
    } else if (modeOrPyq && typeof modeOrPyq === 'object') {
      localPyqMap = extractLocalPyqMap(modeOrPyq);
      if (typeof maybePyqOrMode === 'string') mode = maybePyqOrMode;
    }

    // Cancel superseded queued writes for this code since syncAll merges latest local state
    if (localPyqMap !== null) clearPendingPyqForCode(cleanCode);

    const [rSettingsArr, rDays, rMocks, rPyqRows] = await Promise.all([
      rest('GET', '/planner_settings?select=*', cleanCode),
      rest('GET', '/planner_days?select=*', cleanCode),
      rest('GET', '/planner_mocks?select=*', cleanCode),
      fetchAllPyqProgress(cleanCode),
    ]);

    const rSettings = rSettingsArr && rSettingsArr[0] ? rSettingsArr[0] : null;
    const rDayMap = {};
    for (const r of rDays || []) rDayMap[Number(r.day)] = fromRemoteDay(r);
    const rMockMap = {};
    for (const r of rMocks || []) rMockMap[r.id] = fromRemoteMock(r);
    const pyqTableMissing = rPyqRows === null;
    const rPyqMap = {};
    for (const r of rPyqRows || []) {
      const rec = fromRemotePyqProgress(r);
      rPyqMap[rec.id] = rec;
    }

    // 1. Settings
    let mergedSettings = { ...localSettings, syncCode: cleanCode };
    let pushSet = false;
    if (rSettings && (mode === 'pull' || ts(rSettings.updated_at) > ts(localSettings.updatedAt))) {
      mergedSettings = fromRemoteSettings(rSettings, cleanCode, localSettings.lastBackupAt);
    } else if (!rSettings || ts(localSettings.updatedAt) > ts(rSettings.updated_at)) {
      pushSet = true;
    }

    // 2. Days (1..21)
    const mergedDays = [];
    const daysToPush = [];
    for (let d = 1; d <= 21; d++) {
      const ld = localDaysMap[d];
      const rd = rDayMap[d];
      if (rd && (mode === 'pull' || !ld || ts(rd.updatedAt) > ts(ld.updatedAt))) {
        mergedDays.push(rd);
      } else if (ld) {
        mergedDays.push(ld);
        // Only push days that actually have content or newer timestamp than remote
        const hasData = (ld.physics && (ld.physics.done > 0 || ld.physics.checked))
          || (ld.chemistry && (ld.chemistry.done > 0 || ld.chemistry.checked))
          || (ld.maths && (ld.maths.done > 0 || ld.maths.checked))
          || (ld.extras && ld.extras.length > 0)
          || (ld.note && ld.note.length > 0);
        if ((rd && ts(ld.updatedAt) > ts(rd.updatedAt)) || (!rd && hasData)) {
          daysToPush.push(toRemoteDay(syncId, ld));
        }
      }
    }

    // 3. Mocks
    const lMockMap = {};
    for (const m of localMocks || []) lMockMap[m.id] = m;
    const allMockIds = new Set([...Object.keys(lMockMap), ...Object.keys(rMockMap)]);
    const mergedMocks = [];
    const mocksToPush = [];
    for (const id of allMockIds) {
      const lm = lMockMap[id];
      const rm = rMockMap[id];
      if (rm && (!lm || mode === 'pull' || ts(rm.updatedAt) > ts(lm.updatedAt))) {
        mergedMocks.push(rm);
      } else if (lm) {
        mergedMocks.push(lm);
        if (!rm || ts(lm.updatedAt) > ts(rm.updatedAt)) {
          mocksToPush.push(toRemoteMock(syncId, lm));
        }
      }
    }

    // 4. PYQ Progress (last-write-wins, chunked 200 rows/upsert)
    const lPyqMap = localPyqMap || {};
    const allPyqIds = new Set([...Object.keys(lPyqMap), ...Object.keys(rPyqMap)]);
    const mergedPyqProgress = [];
    const pyqToPush = [];
    for (const id of allPyqIds) {
      const lp = lPyqMap[id];
      const rp = rPyqMap[id];
      if (rp && (!lp || mode === 'pull' || ts(rp.updatedAt) > ts(lp.updatedAt))) {
        mergedPyqProgress.push(rp);
      } else if (lp) {
        mergedPyqProgress.push(lp);
        if ((rp && ts(lp.updatedAt) > ts(rp.updatedAt)) || (!rp && hasPyqContent(lp))) {
          pyqToPush.push(toRemotePyqProgress(syncId, lp));
        }
      }
    }

    // Push updates in batches
    const ops = [];
    if (pushSet) ops.push(rest('POST', '/planner_settings?on_conflict=sync_id', cleanCode, toRemoteSettings(syncId, mergedSettings), 'resolution=merge-duplicates,return=minimal'));
    if (daysToPush.length > 0) ops.push(rest('POST', '/planner_days?on_conflict=sync_id,day', cleanCode, daysToPush, 'resolution=merge-duplicates,return=minimal'));
    if (mocksToPush.length > 0) ops.push(rest('POST', '/planner_mocks?on_conflict=sync_id,id', cleanCode, mocksToPush, 'resolution=merge-duplicates,return=minimal'));
    const actualPyqPush = !pyqTableMissing && pyqToPush.length > 0;
    let pyqPushedCount = 0;
    if (actualPyqPush) {
      ops.push(pushPyqProgressRows(cleanCode, pyqToPush).then((n) => { pyqPushedCount = n; }));
    }
    if (ops.length > 0) await Promise.all(ops);

    return {
      settings: mergedSettings,
      days: mergedDays,
      mocks: mergedMocks,
      pyqProgress: mergedPyqProgress,
      pyqTableMissing,
      pushedCount: (pushSet ? 1 : 0) + daysToPush.length + mocksToPush.length + pyqPushedCount,
      pulledRemote: Boolean(rSettings) || (rDays && rDays.length > 0) || (rMocks && rMocks.length > 0) || (!pyqTableMissing && rPyqRows.length > 0),
    };
  }

  global.CloudSync = {
    SUPABASE_URL,
    PYQ_BATCH_SIZE,
    isValidCode,
    generateSyncCode,
    normalizeUsername,
    deriveAccountSyncCode,
    checkAccountExists,
    pushSettings,
    pushDay,
    pushMock,
    deleteRemoteMock,
    pushPyqProgress,
    pushPyqProgressBatch,
    flushPyqProgress,
    scheduleSync,
    clearAllRemote,
    syncAll,
  };
})(window);
