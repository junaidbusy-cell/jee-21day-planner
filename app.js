/* JEE 21-Day Planner — Main UI Controller (with 1,220 Selected PYQs, 9 Mocks & Supabase Sync) */
(function () {
  const SUBJECTS = [
    { key: 'physics', label: 'Physics UPO', short: 'P', cls: 'phy', subLabel: 'Competishun Unique PYQs' },
    { key: 'chemistry', label: 'Chemistry UPO', short: 'C', cls: 'chem', subLabel: 'Competishun Unique PYQs' },
    { key: 'maths', label: 'Maths UPO', short: 'M', cls: 'math', subLabel: 'Competishun Unique PYQs' },
  ];

  const PYQ_SUBJECTS = [
    { key: 'Physics', label: 'Physics', cls: 'phy' },
    { key: 'Chemistry', label: 'Chemistry', cls: 'chem' },
    { key: 'Mathematics', label: 'Maths', cls: 'math' },
  ];

  const PYQ_SUBJECT_MAP = Object.fromEntries(PYQ_SUBJECTS.map((s) => [s.key, s]));

  const VISUAL_TAG_RE = /\*?\[\s*(?:Diagram|Structure|Graph|Figure|Image|Chart|Circuit|Scheme|Reaction|Plot|Table)[^\]]*?see\s+PDF\s+p\.\s*\d+[^\]]*\]\*?/gi;
  const VISUAL_ONLY_LINE_RE = /^\s*\*?\[\s*(?:Diagram|Structure|Graph|Figure|Image|Chart|Circuit|Scheme|Reaction|Plot|Table)[^\]]*?see\s+PDF\s+p\.\s*\d+[^\]]*\]\*?\s*$/i;

  const state = {
    settings: null,
    days: {},
    mocks: [],
    selectedDay: 1,
    activeTab: 'plan',
    mockFilter: 'all',
    engine: 'IndexedDB',
    cloudStatus: 'local', // local | syncing | synced | offline | error
    lastSyncedAt: null,
    deferredInstall: null,

    // PYQs state
    pyqLoaded: false,
    pyqLoading: false,
    pyqError: null,
    pyqData: null,
    pyqQuestions: [],
    pyqById: {},
    pyqByDaySubj: {}, // `${day}|${subject}` -> sorted question[]
    pyqProgress: {}, // id -> { id, status, selectedOption, answerRevealed, notes, updatedAt }
    pyqMode: 'day', // 'day' | 'review'
    pyqSubject: 'Physics', // 'Physics' | 'Chemistry' | 'Mathematics' | 'all' (in review mode)
    pyqFilter: 'all', // 'all' | 'todo' | 'review' | 'done'
    pyqCurrentId: null,
    pyqRenderPendingMath: false,

    // Lightbox zoom
    lightboxZoom: 1,
  };

  let noteTimer = null;
  let pyqNumTimer = null;
  let pyqNumPending = null; // { id, value }
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeRelativeUrl(url) {
    const clean = String(url || '').trim().replace(/^\.\//, '');
    if (!clean || /^([a-z]+:|\/\/)/i.test(clean) || clean.includes('..')) return '';
    return `./${clean}`;
  }

  function parseLocalDate(isoDate) {
    const [y, m, d] = (isoDate || '2026-12-28').split('-').map(Number);
    return new Date(y, (m || 1) - 1, d || 1);
  }

  function formatISODate(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function dateForDay(dayNum) {
    const base = parseLocalDate(state.settings.startDate);
    base.setDate(base.getDate() + (dayNum - 1));
    return base;
  }

  function formatDisplayDate(date, withYear = true) {
    return date.toLocaleDateString('en-IN', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      ...(withYear ? { year: 'numeric' } : {}),
    });
  }

  function formatShortDate(date) {
    return date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  }

  function getTodayDayNum() {
    const today = new Date();
    const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const start = parseLocalDate(state.settings.startDate);
    const diff = Math.floor((todayMidnight - start) / 86400000) + 1;
    return Math.min(21, Math.max(1, diff));
  }

  function dailyTotalTarget() {
    const t = state.settings.targets;
    return t.physics + t.chemistry + t.maths;
  }

  function isAttempted(mock) {
    if (!mock) return false;
    if (mock.isScheduled) return Boolean(mock.attempted);
    return mock.total !== null && mock.total !== undefined;
  }

  function getMockForDay(dayNum) {
    return state.mocks.find((m) => m.isScheduled && Number(m.scheduledDay) === Number(dayNum)) || null;
  }

  function diffClass(category) {
    const c = (category || '').toLowerCase();
    if (c.includes('easy')) return 'easy';
    if (c.includes('hard')) return 'hard';
    if (c.includes('critical')) return 'critical';
    return 'moderate';
  }

  function dayStats(dayObj) {
    const t = state.settings.targets;
    let doneQ = 0;
    let checkedCount = 0;
    for (const s of SUBJECTS) {
      const target = t[s.key];
      const item = dayObj[s.key] || { done: 0, checked: false };
      const capped = Math.min(target, Math.max(0, Number(item.done) || 0));
      doneQ += capped;
      if (item.checked || capped >= target) checkedCount++;
    }
    const totalQ = dailyTotalTarget();
    const pct = totalQ > 0 ? Math.round((doneQ / totalQ) * 100) : 0;
    return { doneQ, totalQ, pct, checkedCount, complete: checkedCount === 3 };
  }

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  function setSaving(isSaving) {
    if (isSaving) {
      updateBadge('saving', 'Saving');
      return;
    }
    refreshCloudBadge();
  }

  function updateBadge(cls, text) {
    const badge = $('saveBadge');
    badge.classList.remove('saving', 'offline', 'synced');
    if (cls) badge.classList.add(cls);
    $('saveBadgeText').textContent = text;
  }

  function refreshCloudBadge() {
    if (!state.settings || !CloudSync.isValidCode(state.settings.syncCode)) {
      updateBadge('', 'Local');
      return;
    }
    if (state.cloudStatus === 'syncing') updateBadge('saving', 'Syncing');
    else if (state.cloudStatus === 'synced') updateBadge('synced', 'Synced');
    else if (state.cloudStatus === 'offline' || state.cloudStatus === 'error') updateBadge('offline', 'Offline');
    else updateBadge('', 'Cloud');
  }

  function applyTheme(theme) {
    const isDark = theme === 'dark';
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
    $('metaThemeColor').setAttribute('content', isDark ? '#131c2e' : '#f6f7f9');
    $('themeIcon').innerHTML = isDark
      ? '<circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line>'
      : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>';
  }

  /* ---------- CLOUD SYNC ---------- */
  async function runCloudSync(mode = 'merge', silent = false) {
    const code = state.settings && state.settings.syncCode;
    if (!CloudSync.isValidCode(code)) {
      state.cloudStatus = 'local';
      refreshCloudBadge();
      return null;
    }
    if (!navigator.onLine) {
      state.cloudStatus = 'offline';
      refreshCloudBadge();
      if (!silent) showToast('Offline — saved locally, will sync later');
      return null;
    }
    state.cloudStatus = 'syncing';
    refreshCloudBadge();
    try {
      flushPendingPyqNum();
      const result = await CloudSync.syncAll(
        code,
        state.settings,
        state.days,
        state.mocks,
        mode,
        state.pyqProgress
      );
      state.settings = await PlannerDB.saveSettings({ ...result.settings, preserveUpdatedAt: true });
      for (const d of result.days) {
        state.days[d.day] = await PlannerDB.saveDay(d, true);
      }
      for (const m of result.mocks) {
        await PlannerDB.saveMock(m, true);
      }
      state.mocks = await PlannerDB.getAllMocks();
      if (Array.isArray(result.pyqProgress) && result.pyqProgress.length > 0) {
        await PlannerDB.bulkSavePyqProgress(result.pyqProgress, true);
        state.pyqProgress = await PlannerDB.getAllPyqProgress();
      }
      state.cloudStatus = 'synced';
      state.lastSyncedAt = new Date().toISOString();
      refreshCloudBadge();
      applyTheme(state.settings.theme);
      if (state.activeTab === 'plan') renderPlan();
      if (state.activeTab === 'pyqs') renderPyqs();
      if (state.activeTab === 'mocks') renderMocks();
      if (state.activeTab === 'stats') renderStats();
      if (state.activeTab === 'data') renderDataTab();
      return result;
    } catch (err) {
      state.cloudStatus = 'error';
      refreshCloudBadge();
      if (!silent) showToast('Sync failed — saved locally');
      return null;
    }
  }

  function bgPush(fn) {
    const code = state.settings && state.settings.syncCode;
    if (!CloudSync.isValidCode(code)) return;
    if (!navigator.onLine) {
      state.cloudStatus = 'offline';
      refreshCloudBadge();
      return;
    }
    state.cloudStatus = 'syncing';
    refreshCloudBadge();
    fn(code)
      .then(() => {
        state.cloudStatus = 'synced';
        state.lastSyncedAt = new Date().toISOString();
        refreshCloudBadge();
        if (state.activeTab === 'data') renderCloudStatusText();
      })
      .catch(() => {
        state.cloudStatus = 'error';
        refreshCloudBadge();
        if (state.activeTab === 'data') renderCloudStatusText();
      });
  }

  async function persistDay(dayObj) {
    setSaving(true);
    try {
      state.days[dayObj.day] = await PlannerDB.saveDay(dayObj);
    } finally {
      setTimeout(() => setSaving(false), 100);
    }
    const saved = state.days[dayObj.day];
    bgPush((code) => CloudSync.pushDay(code, saved));
  }

  /* ---------- PYQ DATA & PROGRESS HELPERS ---------- */
  function getPyqProg(id) {
    const rec = state.pyqProgress[id];
    return {
      id,
      status: rec && rec.status ? rec.status : 'todo',
      selectedOption: rec && rec.selectedOption !== undefined && rec.selectedOption !== '' ? rec.selectedOption : null,
      answerRevealed: Boolean(rec && rec.answerRevealed),
      notes: rec && typeof rec.notes === 'string' ? rec.notes : '',
      updatedAt: rec && rec.updatedAt ? rec.updatedAt : null,
    };
  }

  function computePyqGlobalStats() {
    const total = state.pyqQuestions.length || (state.pyqData && state.pyqData.total) || 1220;
    let done = 0;
    let review = 0;
    const bySubj = {
      Physics: { done: 0, review: 0, total: 405 },
      Chemistry: { done: 0, review: 0, total: 430 },
      Mathematics: { done: 0, review: 0, total: 385 },
    };

    if (state.pyqLoaded) {
      bySubj.Physics.total = 0;
      bySubj.Chemistry.total = 0;
      bySubj.Mathematics.total = 0;
      for (const q of state.pyqQuestions) {
        if (bySubj[q.subject]) bySubj[q.subject].total++;
        const st = getPyqProg(q.id).status;
        if (st === 'done') {
          done++;
          if (bySubj[q.subject]) bySubj[q.subject].done++;
        } else if (st === 'review') {
          review++;
          if (bySubj[q.subject]) bySubj[q.subject].review++;
        }
      }
    } else {
      for (const rec of Object.values(state.pyqProgress)) {
        if (!rec) continue;
        if (rec.status === 'done') done++;
        else if (rec.status === 'review') review++;
        const pfx = String(rec.id || '').slice(0, 3);
        const sKey = pfx === 'phy' ? 'Physics' : pfx === 'che' ? 'Chemistry' : pfx === 'mat' ? 'Mathematics' : null;
        if (sKey) {
          if (rec.status === 'done') bySubj[sKey].done++;
          else if (rec.status === 'review') bySubj[sKey].review++;
        }
      }
    }
    return { total, done, review, bySubj };
  }

  function getDaySubjList(day, subject) {
    return state.pyqByDaySubj[`${day}|${subject}`] || [];
  }

  function getDaySubjCounts(day, subject) {
    const list = getDaySubjList(day, subject);
    let done = 0;
    let review = 0;
    let todo = 0;
    for (const q of list) {
      const st = getPyqProg(q.id).status;
      if (st === 'done') done++;
      else if (st === 'review') review++;
      else todo++;
    }
    return { total: list.length, done, review, todo };
  }

  function getGlobalReviewList(subjectFilter = 'all') {
    const out = [];
    for (const q of state.pyqQuestions) {
      if (getPyqProg(q.id).status !== 'review') continue;
      if (subjectFilter !== 'all' && q.subject !== subjectFilter) continue;
      out.push(q);
    }
    const subjRank = { Physics: 0, Chemistry: 1, Mathematics: 2 };
    out.sort((a, b) => (a.day - b.day) || (subjRank[a.subject] - subjRank[b.subject]) || ((a.order || 0) - (b.order || 0)));
    return out;
  }

  async function savePyqState(qId, patch, quiet = false) {
    const cur = getPyqProg(qId);
    const next = {
      ...cur,
      ...patch,
      id: qId,
      updatedAt: new Date().toISOString(),
    };
    if (next.selectedOption === '' || next.selectedOption === undefined) {
      next.selectedOption = null;
    }
    state.pyqProgress[qId] = next;

    if (!quiet) setSaving(true);
    try {
      const saved = await PlannerDB.savePyqProgress(next);
      state.pyqProgress[qId] = saved;
      const code = state.settings && state.settings.syncCode;
      if (CloudSync.isValidCode(code)) {
        CloudSync.pushPyqProgress(code, saved).catch(() => {});
      }
    } finally {
      if (!quiet) setTimeout(() => setSaving(false), 80);
    }
  }

  function flushPendingPyqNum() {
    if (pyqNumTimer) {
      clearTimeout(pyqNumTimer);
      pyqNumTimer = null;
    }
    if (pyqNumPending) {
      const { id, value } = pyqNumPending;
      pyqNumPending = null;
      const clean = value.trim();
      savePyqState(id, { selectedOption: clean === '' ? null : clean }, true);
    }
  }

  async function loadQuestions() {
    if (state.pyqLoaded || state.pyqLoading) return;
    state.pyqLoading = true;
    state.pyqError = null;
    try {
      const resp = await fetch('./data/questions.json');
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      if (!json || !Array.isArray(json.questions)) throw new Error('Invalid questions.json');

      state.pyqData = json;
      state.pyqQuestions = json.questions;
      state.pyqById = {};
      state.pyqByDaySubj = {};

      for (const q of json.questions) {
        state.pyqById[q.id] = q;
        const k = `${q.day}|${q.subject}`;
        if (!state.pyqByDaySubj[k]) state.pyqByDaySubj[k] = [];
        state.pyqByDaySubj[k].push(q);
      }
      for (const arr of Object.values(state.pyqByDaySubj)) {
        arr.sort((a, b) => (a.order || 0) - (b.order || 0) || (a.qNum || 0) - (b.qNum || 0));
      }

      state.pyqLoaded = true;
      state.pyqError = null;
    } catch (err) {
      state.pyqError = err && err.message ? err.message : 'Failed to load questions';
    } finally {
      state.pyqLoading = false;
      renderTodayPyqCard();
      if (state.activeTab === 'pyqs') renderPyqs();
      if (state.activeTab === 'stats') renderStats();
      if (state.activeTab === 'data') renderDataTab();
    }
  }

  /* ---------- XSS-SAFE MARKDOWN + LATEX RENDERER ---------- */
  function extractMathAndEscapedDollars(text, tokPrefix) {
    const mathTokens = [];
    const dollarToken = `${tokPrefix}_USD_`;
    let out = '';
    let i = 0;
    const len = text.length;

    while (i < len) {
      const ch = text[i];
      // Escaped literal dollar \$
      if (ch === '\\' && text[i + 1] === '$') {
        out += dollarToken;
        i += 2;
        continue;
      }
      // Display math $$...$$
      if (ch === '$' && text[i + 1] === '$') {
        let end = i + 2;
        let found = -1;
        while (end < len - 1) {
          if (text[end] === '\\') {
            end += 2;
            continue;
          }
          if (text[end] === '$' && text[end + 1] === '$') {
            found = end;
            break;
          }
          end++;
        }
        if (found !== -1) {
          const raw = text.slice(i, found + 2);
          const idx = mathTokens.length;
          mathTokens.push(raw);
          out += `${tokPrefix}_M${idx}_END`;
          i = found + 2;
          continue;
        }
      }
      // Inline math $...$
      if (ch === '$') {
        let end = i + 1;
        let found = -1;
        while (end < len) {
          if (text[end] === '\\') {
            end += 2;
            continue;
          }
          if (text[end] === '$') {
            found = end;
            break;
          }
          if (text[end] === '\n' && text[end + 1] === '\n') break;
          end++;
        }
        if (found !== -1 && found > i + 1) {
          const raw = text.slice(i, found + 1);
          const idx = mathTokens.length;
          mathTokens.push(raw);
          out += `${tokPrefix}_M${idx}_END`;
          i = found + 1;
          continue;
        }
      }
      out += ch;
      i++;
    }
    return { text: out, mathTokens, dollarToken };
  }

  function renderInlineMarkdown(escapedLine, tokPrefix, codeTokens) {
    let s = escapedLine;
    // Inline code `...` (extracted after escaping so HTML stays safe)
    s = s.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code>${code}</code>`);
      return `${tokPrefix}_C${idx}_END`;
    });
    // Bold **...**
    s = s.replace(/\*\*([^\n*](?:[\s\S]*?[^\n*])?)\*\*/g, '<strong>$1</strong>');
    // Italic *...* (tightly bounded, avoids breaking math multiplication like 2 * 3)
    s = s.replace(/(^|[^*\w])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?=[^*\w]|$)/g, '$1<em>$2</em>');
    // Numerical blank ________
    s = s.replace(/_{4,}/g, '<span class="q-blank" aria-label="blank"></span>');
    return s;
  }

  function splitTableRow(row) {
    let s = row.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map((c) => c.trim());
  }

  function isTableSeparator(line) {
    const trimmed = line.trim();
    if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
    const cells = splitTableRow(trimmed);
    return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
  }

  function normalizeMathExpr(rawMath) {
    // Fix OCR-emitted `\frac{a}\sqrt{b}` missing braces around denominator
    return rawMath.replace(
      /\\frac\{([^{}]+)\}\s*\\sqrt(\[[^\]]+\])?\{([^{}]+)\}/g,
      (_, num, root, den) => `\\frac{${num}}{\\sqrt${root || ''}{${den}}}`
    );
  }

  function restoreTokens(html, tokPrefix, mathTokens, codeTokens, dollarToken) {
    let out = html;
    if (codeTokens.length > 0) {
      const cRe = new RegExp(`${tokPrefix}_C(\\d+)_END`, 'g');
      out = out.replace(cRe, (_, i) => codeTokens[Number(i)] || '');
    }
    if (mathTokens.length > 0) {
      const mRe = new RegExp(`${tokPrefix}_M(\\d+)_END`, 'g');
      out = out.replace(mRe, (_, i) => escapeHtml(normalizeMathExpr(mathTokens[Number(i)] || '')));
    }
    if (out.includes(dollarToken)) {
      out = out.split(dollarToken).join('<span class="q-usd">$</span>');
    }
    return out;
  }

  function renderRichHtml(rawText, hasMedia = false, isOption = false) {
    if (!rawText) return '';
    let src = String(rawText).replace(/\r\n/g, '\n');

    // Clean visual placeholder tags cleanly
    const figureTokenRe = VISUAL_TAG_RE;
    let hadVisualTag = false;
    if (hasMedia) {
      const lines = src.split('\n');
      const filtered = [];
      for (const line of lines) {
        if (VISUAL_ONLY_LINE_RE.test(line)) {
          hadVisualTag = true;
          continue;
        }
        const cleaned = line.replace(figureTokenRe, () => {
          hadVisualTag = true;
          return '';
        });
        filtered.push(cleaned.replace(/\s{2,}/g, ' ').trimEnd());
      }
      src = filtered.join('\n').replace(/\n{3,}/g, '\n\n').trim();
      if (!src && isOption && hadVisualTag) {
        return '<span class="q-figure-ref">See figure above</span>';
      }
    } else {
      src = src.replace(figureTokenRe, (m) => {
        const pg = m.match(/p\.\s*(\d+)/i);
        return pg ? `[[FIG_REF:${pg[1]}]]` : '[[FIG_REF:]]';
      });
    }

    // Build collision-free token prefix
    let tokPrefix = 'KQXMATH';
    while (src.includes(tokPrefix)) tokPrefix += 'X';

    // Mask LaTeX BEFORE HTML escaping & Markdown parsing so `_`, `*`, `|`, `<`, `>` stay pure
    const { text: masked, mathTokens, dollarToken } = extractMathAndEscapedDollars(src, tokPrefix);
    const codeTokens = [];

    // Escape raw HTML first (XSS-safe!)
    const escaped = escapeHtml(masked);

    // Block-level parse: tables + paragraphs
    const lines = escaped.split('\n');
    const blocks = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === '') {
        i++;
        continue;
      }

      // Markdown table detection
      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        const headers = splitTableRow(line);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
          bodyRows.push(splitTableRow(lines[i]));
          i++;
        }
        const thead = headers
          .map((h) => `<th>${renderInlineMarkdown(h, tokPrefix, codeTokens)}</th>`)
          .join('');
        const tbody = bodyRows
          .map((r) => {
            const cells = headers
              .map((_, idx) => `<td>${renderInlineMarkdown(r[idx] ?? '', tokPrefix, codeTokens)}</td>`)
              .join('');
            return `<tr>${cells}</tr>`;
          })
          .join('');
        blocks.push(`<div class="q-table-wrap"><table class="q-table"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`);
        continue;
      }

      // Collect paragraph lines until blank line or next table
      const pLines = [];
      while (
        i < lines.length &&
        lines[i].trim() !== '' &&
        !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        pLines.push(renderInlineMarkdown(lines[i], tokPrefix, codeTokens));
        i++;
      }
      const pHtml = pLines.join('<br />');
      blocks.push(isOption ? pHtml : `<p>${pHtml}</p>`);
    }

    let html = blocks.join(isOption ? '<br />' : '');
    // Pretty figure reference chips when image is absent
    html = html.replace(/\[\[FIG_REF:(\d*)\]\]/g, (_, pg) =>
      pg ? `<span class="q-figure-ref">Diagram (PDF p.${escapeHtml(pg)})</span>` : '<span class="q-figure-ref">See diagram</span>'
    );

    return restoreTokens(html, tokPrefix, mathTokens, codeTokens, dollarToken);
  }

  function renderMathInEl(el) {
    if (!el) return;
    if (typeof window.renderMathInElement === 'function') {
      try {
        window.renderMathInElement(el, {
          delimiters: [
            { left: '$$', right: '$$', display: true },
            { left: '$', right: '$', display: false },
          ],
          throwOnError: false,
          trust: false,
          strict: 'ignore',
        });
        state.pyqRenderPendingMath = false;
      } catch (_) {
        // leave escaped text intact
      }
    } else {
      state.pyqRenderPendingMath = true;
    }
  }

  function numericMatches(userVal, ansVal) {
    const uStr = String(userVal ?? '').trim();
    const aStr = String(ansVal ?? '').trim();
    if (!uStr || !aStr) return false;
    if (uStr.toLowerCase() === aStr.toLowerCase()) return true;
    const uNum = Number(uStr);
    const aNum = Number(aStr);
    if (Number.isFinite(uNum) && Number.isFinite(aNum)) {
      return Math.abs(uNum - aNum) <= 0.005;
    }
    return false;
  }

  /* ---------- RENDER: PLANNER (TODAY) TAB ---------- */
  function renderHeader() {
    $('headerSubtitle').textContent = `Competishun UPO • ${dailyTotalTarget()} Qs/day • 9 Mocks`;
  }

  function renderWeekAndStrip() {
    const activeWeek = Math.ceil(state.selectedDay / 7);
    document.querySelectorAll('.week-tab').forEach((btn) => {
      const isAct = Number(btn.dataset.week) === activeWeek;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
    });

    const startDay = (activeWeek - 1) * 7 + 1;
    const strip = $('dayStrip');
    const html = [];
    for (let d = startDay; d <= startDay + 6; d++) {
      const obj = state.days[d];
      const st = dayStats(obj);
      const dt = dateForDay(d);
      const weekday = dt.toLocaleDateString('en-IN', { weekday: 'short' }).slice(0, 3);
      const pDone = obj.physics.checked || obj.physics.done >= state.settings.targets.physics;
      const cDone = obj.chemistry.checked || obj.chemistry.done >= state.settings.targets.chemistry;
      const mDone = obj.maths.checked || obj.maths.done >= state.settings.targets.maths;
      const hasMock = Boolean(getMockForDay(d));
      html.push(`
        <button class="day-chip ${d === state.selectedDay ? 'active' : ''} ${st.complete ? 'is-complete' : ''}" data-day="${d}" type="button">
          <span class="chip-lbl">${escapeHtml(weekday)}</span>
          <span class="chip-num">D${d}</span>
          <span class="chip-dots" aria-hidden="true">
            <i class="chip-dot ${pDone ? 'done-p' : ''}"></i>
            <i class="chip-dot ${cDone ? 'done-c' : ''}"></i>
            <i class="chip-dot ${mDone ? 'done-m' : ''}"></i>
            ${hasMock ? '<i class="chip-dot mock-dot" title="Mock day"></i>' : ''}
          </span>
        </button>
      `);
    }
    strip.innerHTML = html.join('');
    strip.querySelectorAll('.day-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        flushPendingNote();
        flushPendingPyqNum();
        state.selectedDay = Number(btn.dataset.day);
        renderPlan();
      });
    });
  }

  function renderDayCard() {
    const d = state.selectedDay;
    const week = Math.ceil(d / 7);
    const obj = state.days[d];
    const st = dayStats(obj);

    $('dayKicker').textContent = `Week ${week} • Day ${d} of 21`;
    $('dayDateHeading').textContent = formatDisplayDate(dateForDay(d));

    const circ = 119.38;
    $('dayRingFg').style.strokeDashoffset = String(circ * (1 - st.checkedCount / 3));
    $('dayRingText').textContent = `${st.checkedCount}/3`;

    $('dayTotalFill').style.width = `${st.pct}%`;
    $('dayTotalCount').textContent = `${st.doneQ} / ${st.totalQ} UPO questions`;
    $('dayTotalPct').textContent = `${st.pct}%`;

    $('prevDayBtn').disabled = d <= 1;
    $('nextDayBtn').disabled = d >= 21;
  }

  function renderDayMockBanner() {
    const slot = $('dayMockBanner');
    const mock = getMockForDay(state.selectedDay);
    if (!mock) {
      slot.innerHTML = '';
      return;
    }
    const done = isAttempted(mock);
    const dCls = diffClass(mock.category);
    const delta = done && mock.p99 ? mock.total - mock.p99 : null;
    slot.innerHTML = `
      <article class="mock-banner ${done ? 'done' : ''}">
        <div class="mock-banner-info">
          <div class="mock-banner-kicker">
            <span class="diff-badge ${dCls}">${escapeHtml(mock.category)}</span>
            <span class="p99-chip">99%ile: ${mock.p99}</span>
            ${done ? `<span class="p99-delta ${delta >= 0 ? 'above' : 'below'}">${delta >= 0 ? `+${delta} above` : `${delta} vs`} 99%ile</span>` : ''}
          </div>
          <h3 class="mock-banner-title">Mock Today: ${escapeHtml(mock.title)}</h3>
          <p class="mock-banner-sub">${done ? `Scored ${mock.total}/300 (P:${mock.physics} C:${mock.chemistry} M:${mock.maths})` : escapeHtml(mock.tagNote || '3 hr full shift PYQ mock')}</p>
        </div>
        <button type="button" class="btn ${done ? 'btn-secondary' : 'btn-primary'}" id="bannerMockBtn">${done ? 'Edit' : 'Log Score'}</button>
      </article>
    `;
    $('bannerMockBtn').addEventListener('click', () => openMockModal(mock));
  }

  function renderTodayPyqCard() {
    const totalEl = $('todayPyqTotal');
    const grid = $('todayPyqGrid');
    if (!totalEl || !grid) return;

    if (!state.pyqLoaded) {
      totalEl.textContent = state.pyqError ? 'Tap to retry' : 'Loading…';
      grid.innerHTML = PYQ_SUBJECTS.map((s) => `
        <button class="pyq-launch-btn ${s.cls}" data-launch-subj="${s.key}" type="button">
          <span class="pyq-launch-subj">${s.label}</span>
          <span class="pyq-launch-count">— / —</span>
          <span class="pyq-mini-bar"><i style="width:0%"></i></span>
        </button>
      `).join('');
      grid.querySelectorAll('.pyq-launch-btn').forEach((btn) => {
        btn.addEventListener('click', () => openPyqsForSubject(btn.dataset.launchSubj));
      });
      return;
    }

    const d = state.selectedDay;
    let dayDone = 0;
    let dayTotal = 0;

    grid.innerHTML = PYQ_SUBJECTS.map((s) => {
      const c = getDaySubjCounts(d, s.key);
      dayDone += c.done;
      dayTotal += c.total;
      const pct = c.total > 0 ? Math.round((c.done / c.total) * 100) : 0;
      const doneAll = c.total > 0 && c.done >= c.total;
      return `
        <button class="pyq-launch-btn ${s.cls} ${doneAll ? 'done-all' : ''}" data-launch-subj="${s.key}" type="button" aria-label="Open Day ${d} ${s.label} PYQs">
          ${c.review > 0 ? `<span class="pyq-launch-review" title="${c.review} marked for review">${c.review}</span>` : ''}
          <span class="pyq-launch-subj">${s.label}</span>
          <span class="pyq-launch-count">${c.done} / ${c.total}</span>
          <span class="pyq-mini-bar"><i style="width:${pct}%"></i></span>
        </button>
      `;
    }).join('');

    totalEl.textContent = `Day ${d} • ${dayDone}/${dayTotal} done`;

    grid.querySelectorAll('.pyq-launch-btn').forEach((btn) => {
      btn.addEventListener('click', () => openPyqsForSubject(btn.dataset.launchSubj));
    });
  }

  function openPyqsForSubject(subjectKey) {
    state.pyqMode = 'day';
    state.pyqSubject = subjectKey;
    state.pyqFilter = 'all';
    const list = getDaySubjList(state.selectedDay, subjectKey);
    const firstUndone = list.find((q) => getPyqProg(q.id).status !== 'done');
    state.pyqCurrentId = firstUndone ? firstUndone.id : (list[0] ? list[0].id : null);
    switchTab('pyqs');
  }

  function renderSubjects() {
    const obj = state.days[state.selectedDay];
    const stack = $('subjectStack');
    stack.innerHTML = SUBJECTS.map((s) => {
      const target = state.settings.targets[s.key];
      const rec = obj[s.key] || { done: 0, checked: false };
      const done = Math.min(target, Math.max(0, Number(rec.done) || 0));
      const completed = Boolean(rec.checked) || done >= target;
      const pct = target > 0 ? Math.round((done / target) * 100) : 0;
      const remaining = Math.max(0, target - done);
      return `
        <article class="subject-card ${s.cls} ${completed ? 'completed' : ''}" data-subject="${s.key}">
          <div class="subject-head" data-action="toggle">
            <button class="check-box" type="button" aria-label="Mark ${s.label} complete" aria-pressed="${completed}">
              ${completed ? '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>' : ''}
            </button>
            <div class="subject-meta">
              <div class="subject-title-row">
                <h3 class="subject-name">${s.label}</h3>
                <span class="subject-count">${done} / ${target}</span>
              </div>
              <p class="subject-sub">${completed ? 'Target complete! ✓' : `${remaining} left • ${s.subLabel}`}</p>
            </div>
          </div>
          <div class="subject-bar bar-track">
            <div class="bar-fill" style="width:${pct}%"></div>
          </div>
          <div class="stepper-row">
            <button class="step-btn" type="button" data-delta="-10">−10</button>
            <button class="step-btn" type="button" data-delta="-1">−1</button>
            <button class="step-btn" type="button" data-delta="10">+10</button>
            <button class="step-btn" type="button" data-delta="20">+20</button>
            <button class="step-btn step-done" type="button" data-action="done-btn">${completed ? 'Undo' : 'Done'}</button>
          </div>
        </article>
      `;
    }).join('');

    stack.querySelectorAll('.subject-card').forEach((card) => {
      const key = card.dataset.subject;
      const toggleComplete = async () => {
        const dayObj = state.days[state.selectedDay];
        const target = state.settings.targets[key];
        const currentlyDone = dayObj[key].checked || dayObj[key].done >= target;
        dayObj[key] = currentlyDone
          ? { done: 0, checked: false }
          : { done: target, checked: true };
        renderPlan();
        await persistDay(dayObj);
        showToast(currentlyDone ? `${key[0].toUpperCase() + key.slice(1)} unchecked` : `${key[0].toUpperCase() + key.slice(1)} done ✓`);
      };

      card.querySelector('[data-action="toggle"]').addEventListener('click', toggleComplete);
      card.querySelector('[data-action="done-btn"]').addEventListener('click', toggleComplete);
      card.querySelectorAll('[data-delta]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const delta = Number(btn.dataset.delta);
          const dayObj = state.days[state.selectedDay];
          const target = state.settings.targets[key];
          const next = Math.min(target, Math.max(0, (Number(dayObj[key].done) || 0) + delta));
          dayObj[key] = { done: next, checked: next >= target };
          renderPlan();
          await persistDay(dayObj);
        });
      });
    });
  }

  function renderExtrasAndNotes() {
    const obj = state.days[state.selectedDay];
    const extras = obj.extras || [];
    $('extrasCount').textContent = `${extras.filter((e) => e.done).length}/${extras.length}`;
    const list = $('extrasList');
    if (extras.length === 0) {
      list.innerHTML = '';
    } else {
      list.innerHTML = extras.map((e) => `
        <li class="extra-item ${e.done ? 'done' : ''}" data-id="${escapeHtml(e.id)}">
          <button class="extra-check" type="button" aria-label="Toggle task">${e.done ? '✓' : ''}</button>
          <span class="extra-text">${escapeHtml(e.text)}</span>
          <button class="extra-del" type="button" aria-label="Delete task">✕</button>
        </li>
      `).join('');

      list.querySelectorAll('.extra-item').forEach((li) => {
        const id = li.dataset.id;
        li.querySelector('.extra-check').addEventListener('click', async () => {
          const target = obj.extras.find((x) => x.id === id);
          if (target) target.done = !target.done;
          renderExtrasAndNotes();
          await persistDay(obj);
        });
        li.querySelector('.extra-del').addEventListener('click', async () => {
          obj.extras = obj.extras.filter((x) => x.id !== id);
          renderExtrasAndNotes();
          await persistDay(obj);
        });
      });
    }

    const noteEl = $('dayNoteInput');
    if (document.activeElement !== noteEl) {
      noteEl.value = obj.note || '';
    }
  }

  function renderPlan() {
    renderHeader();
    renderWeekAndStrip();
    renderDayCard();
    renderDayMockBanner();
    renderTodayPyqCard();
    renderSubjects();
    renderExtrasAndNotes();
  }

  function flushPendingNote() {
    if (noteTimer) {
      clearTimeout(noteTimer);
      noteTimer = null;
      const obj = state.days[state.selectedDay];
      if (obj) {
        obj.note = $('dayNoteInput').value;
        persistDay(obj);
      }
    }
  }

  /* ---------- RENDER: PYQs TAB ---------- */
  function getActivePyqList() {
    if (!state.pyqLoaded) return [];
    if (state.pyqMode === 'review') {
      return getGlobalReviewList(state.pyqSubject);
    }
    const base = getDaySubjList(state.selectedDay, state.pyqSubject);
    if (state.pyqFilter === 'all') return base;
    if (state.pyqFilter === 'done') return base.filter((q) => getPyqProg(q.id).status === 'done');
    if (state.pyqFilter === 'review') return base.filter((q) => getPyqProg(q.id).status === 'review');
    // todo (includes skipped/unmarked)
    return base.filter((q) => {
      const st = getPyqProg(q.id).status;
      return st !== 'done' && st !== 'review';
    });
  }

  function populatePyqDayDropdown() {
    const sel = $('pyqDaySelect');
    if (!sel) return;
    const opts = [];
    for (let d = 1; d <= 21; d++) {
      const dt = formatShortDate(dateForDay(d));
      let extra = '';
      if (state.pyqLoaded) {
        const dc = state.pyqData && state.pyqData.dayCounts && state.pyqData.dayCounts[String(d)];
        const dayTotal = dc ? dc.total : (
          getDaySubjList(d, 'Physics').length +
          getDaySubjList(d, 'Chemistry').length +
          getDaySubjList(d, 'Mathematics').length
        );
        extra = ` • ${dayTotal} Qs`;
      }
      opts.push(`<option value="${d}"${d === state.selectedDay ? ' selected' : ''}>Day ${d} — ${escapeHtml(dt)}${escapeHtml(extra)}</option>`);
    }
    sel.innerHTML = opts.join('');
    $('pyqPrevDayBtn').disabled = state.selectedDay <= 1;
    $('pyqNextDayBtn').disabled = state.selectedDay >= 21;
  }

  function renderPyqActionBar(list, currentIdx, currentQ) {
    const bar = $('pyqActionBar');
    if (!bar) return;
    const showBar = state.activeTab === 'pyqs';
    bar.hidden = !showBar;
    document.body.classList.toggle('pyq-tab-active', showBar);
    if (!showBar) return;

    const prevBtn = $('pyqActPrev');
    const doneBtn = $('pyqActDone');
    const revBtn = $('pyqActReview');
    const nextBtn = $('pyqActNext');

    if (!currentQ || list.length === 0) {
      prevBtn.disabled = true;
      doneBtn.disabled = true;
      revBtn.disabled = true;
      nextBtn.disabled = true;
      doneBtn.classList.remove('active');
      revBtn.classList.remove('active');
      return;
    }

    const prog = getPyqProg(currentQ.id);
    prevBtn.disabled = currentIdx <= 0;
    nextBtn.disabled = currentIdx >= list.length - 1;
    doneBtn.disabled = false;
    revBtn.disabled = false;
    doneBtn.classList.toggle('active', prog.status === 'done');
    doneBtn.textContent = prog.status === 'done' ? '✓ Done' : 'Done';
    revBtn.classList.toggle('active', prog.status === 'review');
    revBtn.textContent = prog.status === 'review' ? '⚑ Saved' : '⚑ Review';
  }

  function renderPyqs(scrollBehavior = 'auto') {
    const stats = computePyqGlobalStats();

    // Update mode toggle & day bar visibility
    const isReviewMode = state.pyqMode === 'review';
    $('pyqDayBar').hidden = isReviewMode;
    $('pyqModeDayBtn').classList.toggle('active', !isReviewMode);
    $('pyqModeDayBtn').setAttribute('aria-selected', String(!isReviewMode));
    $('pyqModeReviewBtn').classList.toggle('active', isReviewMode);
    $('pyqModeReviewBtn').setAttribute('aria-selected', String(isReviewMode));

    const revBadge = $('pyqGlobalReviewCount');
    revBadge.textContent = String(stats.review);
    revBadge.hidden = stats.review === 0;

    populatePyqDayDropdown();

    // Handle loading / error states cleanly
    if (!state.pyqLoaded) {
      $('pyqSubjGrid').innerHTML = '';
      $('pyqFilterRow').innerHTML = '';
      $('pyqNumberStrip').innerHTML = '';
      $('pyqCompleteBanner').innerHTML = '';
      if (state.pyqError) {
        $('pyqCardSlot').innerHTML = `
          <article class="card pyq-empty-card">
            <h3>Couldn't load PYQs</h3>
            <p>${escapeHtml(state.pyqError)}. Check connection if this is your first offline load.</p>
            <button type="button" class="btn btn-primary" id="pyqRetryBtn">Retry Loading</button>
          </article>
        `;
        $('pyqRetryBtn').addEventListener('click', () => {
          state.pyqError = null;
          loadQuestions();
        });
      } else {
        $('pyqCardSlot').innerHTML = `
          <article class="card pyq-empty-card">
            <h3>Loading Selected PYQs…</h3>
            <p>Preparing 1,220 curated questions across 21 days.</p>
          </article>
        `;
        loadQuestions();
      }
      renderPyqActionBar([], -1, null);
      return;
    }

    // Ensure valid subject in day view
    if (!isReviewMode && state.pyqSubject === 'all') {
      state.pyqSubject = 'Physics';
    }

    // Render 3 Subject buttons
    const subjGrid = $('pyqSubjGrid');
    subjGrid.innerHTML = PYQ_SUBJECTS.map((s) => {
      const isAct = state.pyqSubject === s.key;
      if (isReviewMode) {
        const revCount = stats.bySubj[s.key].review;
        const pct = stats.review > 0 ? Math.round((revCount / stats.review) * 100) : 0;
        return `
          <button type="button" class="pyq-subj-btn ${s.cls} ${isAct ? 'active' : ''}" data-subj="${s.key}">
            <div class="pyq-subj-top">
              <span class="pyq-subj-name">${s.label}</span>
              ${revCount > 0 ? `<span class="pyq-subj-rev">${revCount}</span>` : ''}
            </div>
            <span class="pyq-subj-stat">${revCount} review</span>
            <span class="pyq-mini-bar"><i style="width:${pct}%"></i></span>
          </button>
        `;
      }
      const c = getDaySubjCounts(state.selectedDay, s.key);
      const pct = c.total > 0 ? Math.round((c.done / c.total) * 100) : 0;
      return `
        <button type="button" class="pyq-subj-btn ${s.cls} ${isAct ? 'active' : ''}" data-subj="${s.key}">
          <div class="pyq-subj-top">
            <span class="pyq-subj-name">${s.label}</span>
            ${c.review > 0 ? `<span class="pyq-subj-rev" title="${c.review} review">${c.review}</span>` : ''}
          </div>
          <span class="pyq-subj-stat">${c.done}/${c.total} done</span>
          <span class="pyq-mini-bar"><i style="width:${pct}%"></i></span>
        </button>
      `;
    }).join('');

    subjGrid.querySelectorAll('.pyq-subj-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        flushPendingPyqNum();
        const chosen = btn.dataset.subj;
        if (isReviewMode && state.pyqSubject === chosen) {
          state.pyqSubject = 'all';
        } else {
          state.pyqSubject = chosen;
        }
        state.pyqCurrentId = null;
        renderPyqs('auto');
      });
    });

    // Render Filter pills
    const filterRow = $('pyqFilterRow');
    if (isReviewMode) {
      const allActive = state.pyqSubject === 'all';
      filterRow.innerHTML = `
        <button type="button" class="pyq-filter-pill review-pill ${allActive ? 'active' : ''}" data-rev-all="1">
          All Subjects <span class="cnt">${stats.review}</span>
        </button>
        <span class="muted-small" style="padding-left:4px;line-height:1.25">D1–21 • Tap subject above to filter</span>
      `;
      filterRow.querySelector('[data-rev-all="1"]').addEventListener('click', () => {
        flushPendingPyqNum();
        state.pyqSubject = 'all';
        state.pyqCurrentId = null;
        renderPyqs('auto');
      });
    } else {
      const c = getDaySubjCounts(state.selectedDay, state.pyqSubject);
      const pills = [
        { key: 'all', label: 'All', cnt: c.total, cls: '' },
        { key: 'todo', label: 'Todo', cnt: c.todo, cls: '' },
        { key: 'review', label: 'Review', cnt: c.review, cls: 'review-pill' },
        { key: 'done', label: 'Done', cnt: c.done, cls: 'done-pill' },
      ];
      filterRow.innerHTML = pills.map((p) => `
        <button type="button" class="pyq-filter-pill ${p.cls} ${state.pyqFilter === p.key ? 'active' : ''}" data-filter="${p.key}">
          ${p.label} <span class="cnt">${p.cnt}</span>
        </button>
      `).join('');
      filterRow.querySelectorAll('.pyq-filter-pill').forEach((btn) => {
        btn.addEventListener('click', () => {
          flushPendingPyqNum();
          state.pyqFilter = btn.dataset.filter;
          state.pyqCurrentId = null;
          renderPyqs('auto');
        });
      });
    }

    // Determine visible question list & current question
    const list = getActivePyqList();
    let currentIdx = list.findIndex((q) => q.id === state.pyqCurrentId);
    if (currentIdx === -1) {
      currentIdx = 0;
      state.pyqCurrentId = list[0] ? list[0].id : null;
    }
    const currentQ = list[currentIdx] || null;

    // Render completion banner (Day View only, when all questions for day+subject are done)
    const bannerSlot = $('pyqCompleteBanner');
    if (!isReviewMode) {
      const c = getDaySubjCounts(state.selectedDay, state.pyqSubject);
      if (c.total > 0 && c.done >= c.total) {
        let nextLabel = 'Today\'s Checklist →';
        let onNext = () => switchTab('plan');
        if (state.pyqSubject === 'Physics') {
          nextLabel = 'Next: Chemistry →';
          onNext = () => openPyqsForSubject('Chemistry');
        } else if (state.pyqSubject === 'Chemistry') {
          nextLabel = 'Next: Maths →';
          onNext = () => openPyqsForSubject('Mathematics');
        } else if (getMockForDay(state.selectedDay)) {
          nextLabel = 'Go to Mocks →';
          onNext = () => switchTab('mocks');
        }
        const sLabel = PYQ_SUBJECT_MAP[state.pyqSubject].label;
        bannerSlot.innerHTML = `
          <div class="pyq-complete-banner">
            <div>
              <h4>Day ${state.selectedDay} ${escapeHtml(sLabel)} Complete!</h4>
              <p>All ${c.total} selected PYQs finished.</p>
            </div>
            <button type="button" class="btn btn-primary" id="pyqNextSubjBtn">${escapeHtml(nextLabel)}</button>
          </div>
        `;
        $('pyqNextSubjBtn').addEventListener('click', onNext);
      } else {
        bannerSlot.innerHTML = '';
      }
    } else {
      bannerSlot.innerHTML = '';
    }

    // Render scrollable Q-number pill strip
    const strip = $('pyqNumberStrip');
    if (list.length === 0) {
      strip.innerHTML = '';
    } else {
      strip.innerHTML = list.map((q, idx) => {
        const prog = getPyqProg(q.id);
        const stCls = prog.status === 'done' ? 'status-done' : prog.status === 'review' ? 'status-review' : '';
        const attemptCls = prog.selectedOption !== null ? 'has-attempt' : '';
        const curCls = idx === currentIdx ? 'current' : '';
        const lbl = isReviewMode ? `D${q.day}` : String(q.order || (idx + 1));
        return `<button type="button" class="q-pill ${stCls} ${attemptCls} ${curCls}" data-qid="${escapeHtml(q.id)}" title="${escapeHtml(q.chapter)}">${escapeHtml(lbl)}</button>`;
      }).join('');

      strip.querySelectorAll('.q-pill').forEach((btn) => {
        btn.addEventListener('click', () => {
          flushPendingPyqNum();
          state.pyqCurrentId = btn.dataset.qid;
          renderPyqs('smooth');
        });
      });

      const activePill = strip.querySelector('.q-pill.current');
      if (activePill && typeof activePill.scrollIntoView === 'function') {
        activePill.scrollIntoView({ behavior: scrollBehavior, inline: 'center', block: 'nearest' });
      }
    }

    // Render single focused question card (or crisp empty state)
    const slot = $('pyqCardSlot');
    if (!currentQ) {
      if (isReviewMode) {
        slot.innerHTML = `
          <article class="card pyq-empty-card">
            <h3>Review Queue is Clear!</h3>
            <p>${state.pyqSubject === 'all'
              ? 'No questions are marked for review across all 21 days.'
              : `No ${escapeHtml(PYQ_SUBJECT_MAP[state.pyqSubject].label)} questions marked for review.`}</p>
            <button type="button" class="btn btn-primary" id="pyqBackToDayBtn">${state.pyqSubject === 'all' ? 'Back to Day View' : 'Show All Subjects'}</button>
          </article>
        `;
        $('pyqBackToDayBtn').addEventListener('click', () => {
          if (state.pyqSubject === 'all') state.pyqMode = 'day';
          else state.pyqSubject = 'all';
          state.pyqCurrentId = null;
          renderPyqs('auto');
        });
      } else {
        slot.innerHTML = `
          <article class="card pyq-empty-card">
            <h3>Nothing in "${escapeHtml(state.pyqFilter)}"</h3>
            <p>Switch back to All questions for Day ${state.selectedDay} ${escapeHtml(PYQ_SUBJECT_MAP[state.pyqSubject].label)}.</p>
            <button type="button" class="btn btn-primary" id="pyqResetFilterBtn">Show All</button>
          </article>
        `;
        $('pyqResetFilterBtn').addEventListener('click', () => {
          state.pyqFilter = 'all';
          state.pyqCurrentId = null;
          renderPyqs('auto');
        });
      }
      renderPyqActionBar(list, -1, null);
      return;
    }

    const prog = getPyqProg(currentQ.id);
    const subjInfo = PYQ_SUBJECT_MAP[currentQ.subject] || PYQ_SUBJECTS[0];
    const mediaPaths = Array.isArray(currentQ.media)
      ? currentQ.media.map(sanitizeRelativeUrl).filter(Boolean)
      : [];
    const hasMedia = mediaPaths.length > 0;
    const isMcq = currentQ.type === 'mcq';
    const isBonus = String(currentQ.answer || '').trim().toUpperCase() === 'BONUS';
    const revealed = Boolean(prog.answerRevealed);

    const statusChip = prog.status === 'done'
      ? '<span class="q-status-chip done">✓ Done</span>'
      : prog.status === 'review'
      ? '<span class="q-status-chip review">⚑ Review</span>'
      : '';

    const mediaHtml = hasMedia ? `
      <div class="q-media-list">
        ${mediaPaths.map((src, i) => `
          <button type="button" class="q-media-card" data-zoom-src="${escapeHtml(src)}" data-zoom-title="${escapeHtml(`${currentQ.chapter} — Q${currentQ.order || currentIdx + 1}`)}" aria-label="Zoom diagram ${i + 1}">
            <img src="${escapeHtml(src)}" alt="Question diagram ${i + 1} for ${escapeHtml(currentQ.chapter)}" loading="lazy" decoding="async" />
            <span class="q-media-zoom-hint">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>
              Tap to zoom
            </span>
          </button>
        `).join('')}
      </div>
    ` : '';

    let interactiveHtml = '';
    if (isMcq) {
      const opts = Array.isArray(currentQ.options) ? currentQ.options : [];
      const correctAns = String(currentQ.answer || '').trim();
      const userOpt = prog.selectedOption !== null ? String(prog.selectedOption) : null;
      interactiveHtml = `
        <div class="options-list" role="radiogroup" aria-label="Answer options">
          ${[0, 1, 2, 3].map((idx) => {
            const optNum = String(idx + 1);
            const rawOpt = opts[idx] !== undefined ? opts[idx] : '';
            const isSelected = userOpt === optNum;
            const isCorrect = revealed && !isBonus && correctAns === optNum;
            const isWrong = revealed && !isBonus && isSelected && correctAns !== optNum;
            let cls = '';
            let tag = '';
            if (isCorrect) {
              cls = 'is-correct';
              tag = '<span class="option-tag">✓ Correct</span>';
            } else if (isWrong) {
              cls = 'is-wrong';
              tag = '<span class="option-tag">Your choice</span>';
            } else if (isSelected) {
              cls = 'selected';
            }
            const optHtml = rawOpt.trim()
              ? renderRichHtml(rawOpt, hasMedia, true)
              : `<span class="muted-small">Option (${optNum})</span>`;
            return `
              <button type="button" class="option-card ${cls}" data-opt="${optNum}" role="radio" aria-checked="${isSelected}">
                <span class="option-key">${optNum}</span>
                <span class="option-body">${optHtml}</span>
                ${tag}
              </button>
            `;
          }).join('')}
        </div>
      `;
    } else {
      const val = prog.selectedOption !== null ? String(prog.selectedOption) : '';
      let compareHtml = '';
      if (revealed && val.trim() !== '') {
        const matched = isBonus || numericMatches(val, currentQ.answer);
        compareHtml = matched
          ? `<div class="numerical-compare match">✓ ${isBonus ? 'Bonus question — full marks!' : 'Your answer matches the key!'}</div>`
          : `<div class="numerical-compare miss">Your attempt: ${escapeHtml(val)} • Key: ${escapeHtml(currentQ.answerDisplay || currentQ.answer)}</div>`;
      }
      interactiveHtml = `
        <div class="numerical-wrap">
          <label class="numerical-label" for="pyqNumInput">Numerical Answer (saved automatically)</label>
          <div class="numerical-row">
            <input type="text" inputmode="decimal" autocomplete="off" id="pyqNumInput" class="text-input numerical-input" placeholder="Enter value (e.g., 45 or -2.5)" value="${escapeHtml(val)}" />
            <button type="button" class="btn btn-secondary" id="pyqNumClearBtn" style="min-height:42px;padding:0 12px" ${val ? '' : 'hidden'}>Clear</button>
          </div>
          ${compareHtml}
        </div>
      `;
    }

    const answerBoxHtml = revealed ? `
      <div class="answer-box ${isBonus ? 'bonus' : ''}">
        <div>
          <div class="answer-box-label">Official Answer Key</div>
          <div class="muted-small">${isBonus ? 'Awarded bonus marks' : isMcq ? 'Correct option' : 'Numerical value'}</div>
        </div>
        <div class="answer-box-value">${escapeHtml(currentQ.answerDisplay || currentQ.answer || '—')}</div>
      </div>
    ` : '';

    const showSubtopic = currentQ.subtopic && currentQ.subtopic.trim() && currentQ.subtopic.trim().toLowerCase() !== String(currentQ.chapter || '').trim().toLowerCase();

    slot.innerHTML = `
      <article class="q-card" data-qid="${escapeHtml(currentQ.id)}">
        <div class="q-header-row">
          <div class="q-pos-group">
            <span class="q-pos-label">Q ${currentIdx + 1} / ${list.length}</span>
            ${isReviewMode ? `<span class="q-day-chip">Day ${currentQ.day} • ${escapeHtml(subjInfo.label)}</span>` : ''}
          </div>
          ${statusChip}
        </div>
        <div class="q-meta-row">
          <span class="q-chapter-badge ${subjInfo.cls}">${escapeHtml(currentQ.chapter)}</span>
          ${showSubtopic ? `<span class="q-subtopic-chip">${escapeHtml(currentQ.subtopic)}</span>` : ''}
          <span class="q-type-tag">${isMcq ? 'MCQ' : 'Numerical'}</span>
        </div>
        <div class="q-stem" id="pyqStemEl">${renderRichHtml(currentQ.stem, hasMedia, false)}</div>
        ${mediaHtml}
        ${interactiveHtml}
        <div class="answer-section">
          <button type="button" class="answer-toggle-btn ${revealed ? 'revealed' : ''}" id="pyqAnswerToggleBtn" aria-expanded="${revealed}">
            ${revealed ? 'Hide Answer' : 'Show Answer'}
          </button>
          ${answerBoxHtml}
        </div>
      </article>
    `;

    // Render KaTeX safely on stem & options
    renderMathInEl($('pyqStemEl'));
    slot.querySelectorAll('.option-body').forEach(renderMathInEl);

    // Handle broken image cleanly without crashing card
    slot.querySelectorAll('.q-media-card img').forEach((img) => {
      img.addEventListener('error', () => {
        const card = img.closest('.q-media-card');
        if (card) {
          card.innerHTML = `<span class="q-media-error">Diagram unavailable offline yet (PDF p.${escapeHtml(currentQ.pdfPage || '')})</span>`;
          card.style.cursor = 'default';
          card.dataset.zoomSrc = '';
        }
      });
    });

    // Zoom modal trigger
    slot.querySelectorAll('.q-media-card').forEach((card) => {
      card.addEventListener('click', () => {
        const src = card.dataset.zoomSrc;
        if (!src) return;
        openLightbox(src, card.dataset.zoomTitle || 'Diagram');
      });
    });

    // MCQ selection
    slot.querySelectorAll('.option-card').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const chosen = btn.dataset.opt;
        const cur = getPyqProg(currentQ.id);
        const nextOpt = (!cur.answerRevealed && cur.selectedOption === chosen) ? null : chosen;
        await savePyqState(currentQ.id, { selectedOption: nextOpt });
        renderPyqs('auto');
      });
    });

    // Numerical input
    const numInput = $('pyqNumInput');
    if (numInput) {
      const clearBtn = $('pyqNumClearBtn');
      numInput.addEventListener('input', () => {
        const v = numInput.value;
        if (clearBtn) clearBtn.hidden = !v.trim();
        pyqNumPending = { id: currentQ.id, value: v };
        clearTimeout(pyqNumTimer);
        pyqNumTimer = setTimeout(() => {
          pyqNumTimer = null;
          if (pyqNumPending) {
            const { id, value } = pyqNumPending;
            pyqNumPending = null;
            savePyqState(id, { selectedOption: value.trim() === '' ? null : value.trim() }, true);
          }
        }, 400);
      });
      numInput.addEventListener('blur', () => {
        flushPendingPyqNum();
        if (getPyqProg(currentQ.id).answerRevealed) {
          renderPyqs('auto');
        }
      });
      if (clearBtn) {
        clearBtn.addEventListener('click', async () => {
          pyqNumPending = null;
          clearTimeout(pyqNumTimer);
          await savePyqState(currentQ.id, { selectedOption: null });
          renderPyqs('auto');
        });
      }
    }

    // Answer reveal toggle
    $('pyqAnswerToggleBtn').addEventListener('click', async () => {
      flushPendingPyqNum();
      const next = !getPyqProg(currentQ.id).answerRevealed;
      await savePyqState(currentQ.id, { answerRevealed: next });
      renderPyqs('auto');
    });

    renderPyqActionBar(list, currentIdx, currentQ);
  }

  /* ---------- LIGHTBOX ---------- */
  function applyLightboxZoom() {
    const img = $('lightboxImg');
    const resetBtn = $('lightboxZoomReset');
    const pct = Math.round(state.lightboxZoom * 100);
    img.style.width = `${pct}%`;
    img.style.maxWidth = state.lightboxZoom > 1 ? 'none' : '100%';
    resetBtn.textContent = `${state.lightboxZoom === 1 ? '1' : state.lightboxZoom.toFixed(1).replace(/\.0$/, '')}×`;
  }

  function openLightbox(src, title) {
    state.lightboxZoom = 1;
    $('lightboxTitle').textContent = title || 'Diagram';
    $('lightboxImg').src = src;
    applyLightboxZoom();
    $('imgLightbox').hidden = false;
    $('lightboxStage').scrollTo({ top: 0, left: 0 });
  }

  function closeLightbox() {
    $('imgLightbox').hidden = true;
    $('lightboxImg').src = '';
    state.lightboxZoom = 1;
  }

  /* ---------- RENDER: MOCKS TAB ---------- */
  function renderMockChart(attempted) {
    const wrap = $('mockChartWrap');
    const hint = $('chartHint');
    if (attempted.length === 0) {
      hint.textContent = '0 / 9 scheduled done';
      wrap.innerHTML = '<div class="chart-empty">Tap <strong>Log Score</strong> on any scheduled mock below to plot your score vs. its 99%ile cutoff!</div>';
      return;
    }
    const ordered = [...attempted].sort((a, b) => {
      if (a.isScheduled && b.isScheduled) return (a.scheduledDay || 0) - (b.scheduledDay || 0);
      return (a.date || '').localeCompare(b.date || '');
    });
    hint.textContent = 'Solid: Score • Hollow: 99%ile';

    const W = 340;
    const H = 170;
    const padL = 32;
    const padR = 16;
    const padT = 18;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxY = 300;
    const minY = Math.min(0, ...ordered.map((m) => Number(m.total) || 0));

    const xOf = (i) => (ordered.length === 1 ? padL + plotW / 2 : padL + (i / (ordered.length - 1)) * plotW);
    const yOf = (v) => padT + plotH - ((v - minY) / (maxY - minY || 1)) * plotH;

    const guides = [0, 100, 200, 300].filter((g) => g >= minY).map((g) => {
      const y = yOf(g);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border)" stroke-dasharray="3 3" />
              <text x="${padL - 5}" y="${y + 4}" text-anchor="end" font-size="10" fill="var(--muted)">${g}</text>`;
    }).join('');

    const p99Pts = ordered
      .map((m, i) => (m.p99 ? `${xOf(i).toFixed(1)},${yOf(Number(m.p99)).toFixed(1)}` : null))
      .filter(Boolean);
    const p99Dots = ordered.map((m, i) => {
      if (!m.p99) return '';
      return `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(Number(m.p99)).toFixed(1)}" r="3.5" fill="var(--surface)" stroke="var(--muted)" stroke-width="1.8" />`;
    }).join('');

    const pts = ordered.map((m, i) => `${xOf(i).toFixed(1)},${yOf(Number(m.total) || 0).toFixed(1)}`).join(' ');
    const dots = ordered.map((m, i) => {
      const cx = xOf(i);
      const cy = yOf(Number(m.total) || 0);
      const lbl = m.isScheduled ? `M${(m.week - 1) * 3 + m.slot}` : `#${i + 1}`;
      return `<circle cx="${cx}" cy="${cy}" r="4.5" fill="var(--accent)" stroke="var(--surface)" stroke-width="2" />
              <text x="${cx}" y="${Math.max(11, cy - 9)}" text-anchor="middle" font-size="10" font-weight="700" fill="var(--text)">${m.total}</text>
              <text x="${cx}" y="${H - 7}" text-anchor="middle" font-size="9" fill="var(--muted)">${lbl}</text>`;
    }).join('');

    wrap.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" width="100%" style="max-height:190px;display:block" role="img" aria-label="Mock score vs 99 percentile chart">
        ${guides}
        ${p99Pts.length > 1 ? `<polyline fill="none" stroke="var(--muted)" stroke-width="1.5" stroke-dasharray="4 3" points="${p99Pts.join(' ')}" />` : ''}
        ${p99Dots}
        ${ordered.length > 1 ? `<polyline fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${pts}" />` : ''}
        ${dots}
      </svg>
    `;
  }

  function renderMockCard(m) {
    const done = isAttempted(m);
    const dCls = diffClass(m.category);
    const schedDate = m.isScheduled ? formatShortDate(dateForDay(m.scheduledDay)) : '';
    const dateTxt = done && m.date ? formatShortDate(parseLocalDate(m.date)) : schedDate;
    const delta = done && m.p99 ? m.total - m.p99 : null;
    const mockNo = m.isScheduled ? `W${m.week} • M${(m.week - 1) * 3 + m.slot} (Day ${m.scheduledDay})` : (m.type || 'Extra Mock');

    return `
      <article class="mock-card ${done ? 'attempted' : 'pending'}" data-id="${escapeHtml(m.id)}">
        <div class="mock-badges-row">
          <span class="diff-badge ${dCls}">${escapeHtml(m.category || 'Moderate')}</span>
          ${m.p99 ? `<span class="p99-chip">99%ile: ${m.p99}</span>` : ''}
          ${done && delta !== null ? `<span class="p99-delta ${delta >= 0 ? 'above' : 'below'}">${delta >= 0 ? `+${delta} above 99%ile ✓` : `${delta} vs 99%ile`}</span>` : ''}
        </div>
        <div class="mock-card-top">
          <div>
            <h3 class="mock-title">${escapeHtml(m.title)}</h3>
            <div class="mock-meta">${escapeHtml(mockNo)}${dateTxt ? ` • ${escapeHtml(dateTxt)}` : ''}</div>
          </div>
          ${done
            ? `<div class="mock-score-badge">${m.total}<small> /300</small></div>`
            : `<span class="mock-pending-badge">Pending</span>`}
        </div>
        ${done ? `
          <div class="mock-pcm-row">
            <span class="pcm-pill p">P: ${m.physics}</span>
            <span class="pcm-pill c">C: ${m.chemistry}</span>
            <span class="pcm-pill m">M: ${m.maths}</span>
            ${m.negative !== '' && m.negative !== null && m.negative !== undefined ? `<span class="pcm-pill neg">Wrong: ${m.negative}</span>` : ''}
          </div>
        ` : (m.tagNote ? `<p class="mock-notes">${escapeHtml(m.tagNote)}</p>` : '')}
        ${done && m.notes ? `<p class="mock-notes">${escapeHtml(m.notes)}</p>` : ''}
        <div class="mock-actions">
          <button type="button" class="btn ${done ? 'btn-secondary' : 'btn-primary'}" data-action="edit">${done ? 'Edit Score' : 'Log Score'}</button>
          ${done
            ? `<button type="button" class="btn btn-danger-outline" data-action="delete">${m.isScheduled ? 'Clear Score' : 'Delete'}</button>`
            : (!m.isScheduled ? `<button type="button" class="btn btn-danger-outline" data-action="delete">Delete</button>` : '')}
        </div>
      </article>
    `;
  }

  function renderMocks() {
    const scheduled = state.mocks.filter((m) => m.isScheduled);
    const attempted = state.mocks.filter(isAttempted);
    const schedDone = scheduled.filter(isAttempted).length;

    $('mockCount').textContent = `${schedDone}/${scheduled.length}`;
    if (attempted.length === 0) {
      $('mockBest').textContent = '—';
      $('mockAvg').textContent = '—';
      $('mockLatest').textContent = '—';
    } else {
      const totals = attempted.map((m) => Number(m.total) || 0);
      const latestSorted = [...attempted].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      $('mockBest').textContent = String(Math.max(...totals));
      $('mockAvg').textContent = String(Math.round(totals.reduce((a, b) => a + b, 0) / totals.length));
      $('mockLatest').textContent = String(latestSorted[0].total);
    }

    document.querySelectorAll('#mockFilterRow .filter-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.filter === state.mockFilter);
    });

    renderMockChart(attempted);

    const filter = state.mockFilter;
    const filtered = filter === 'all' ? state.mocks : state.mocks.filter((m) => m.category === filter);
    const list = $('mockList');

    if (filter === 'all') {
      const parts = [];
      for (const w of [1, 2, 3]) {
        const wMocks = filtered.filter((m) => m.isScheduled && m.week === w);
        if (wMocks.length > 0) {
          parts.push(`<div class="mock-week-header">Week ${w} • 3 Mocks</div>`);
          parts.push(wMocks.map(renderMockCard).join(''));
        }
      }
      const extras = filtered.filter((m) => !m.isScheduled);
      if (extras.length > 0) {
        parts.push('<div class="mock-week-header">Extra Mocks</div>');
        parts.push(extras.map(renderMockCard).join(''));
      }
      list.innerHTML = parts.join('');
    } else {
      list.innerHTML = filtered.length > 0
        ? filtered.map(renderMockCard).join('')
        : '<div class="chart-empty">No mocks in this filter.</div>';
    }

    list.querySelectorAll('.mock-card').forEach((card) => {
      const id = card.dataset.id;
      const m = state.mocks.find((x) => x.id === id);
      if (!m) return;
      card.querySelector('[data-action="edit"]').addEventListener('click', () => openMockModal(m));
      const delBtn = card.querySelector('[data-action="delete"]');
      if (delBtn) {
        delBtn.addEventListener('click', async () => {
          const msg = m.isScheduled ? 'Clear saved score for this scheduled mock?' : 'Delete this mock test entry?';
          if (!confirm(msg)) return;
          setSaving(true);
          await PlannerDB.clearMockAttempt(id);
          state.mocks = await PlannerDB.getAllMocks();
          if (m.isScheduled) {
            const resetRec = state.mocks.find((x) => x.id === id);
            if (resetRec) bgPush((code) => CloudSync.pushMock(code, resetRec));
          } else {
            bgPush((code) => CloudSync.deleteRemoteMock(code, id));
          }
          setSaving(false);
          renderMocks();
          renderDayMockBanner();
          showToast(m.isScheduled ? 'Score cleared' : 'Mock deleted');
        });
      }
    });
  }

  function openMockModal(mockObj = null) {
    const isEditExisting = Boolean(mockObj);
    const done = isAttempted(mockObj);
    $('mockModalTitle').textContent = isEditExisting
      ? (done ? 'Edit Mock Score' : 'Log Scheduled Mock')
      : 'Add Extra Mock';
    $('mockEditId').value = mockObj ? mockObj.id : '';
    $('mockTitle').value = mockObj ? mockObj.title : '';
    $('mockCategory').value = mockObj ? (mockObj.category || 'Moderate') : 'Moderate';
    $('mockP99').value = mockObj && mockObj.p99 ? mockObj.p99 : '';
    $('mockType').value = mockObj ? (mockObj.type || 'PYQ Paper') : 'PYQ Paper';

    const defaultDate = mockObj && mockObj.isScheduled
      ? formatISODate(dateForDay(mockObj.scheduledDay))
      : formatISODate(new Date());
    $('mockDate').value = mockObj && mockObj.date ? mockObj.date : defaultDate;

    $('mockPhysics').value = done ? mockObj.physics : '';
    $('mockChemistry').value = done ? mockObj.chemistry : '';
    $('mockMaths').value = done ? mockObj.maths : '';
    $('mockNegative').value = done && mockObj.negative !== null && mockObj.negative !== undefined ? mockObj.negative : '';
    $('mockNotes').value = done ? (mockObj.notes || '') : '';
    updateMockTotalPreview();
    $('mockModal').hidden = false;
  }

  function closeMockModal() {
    $('mockModal').hidden = true;
  }

  function updateMockTotalPreview() {
    const p = Number($('mockPhysics').value) || 0;
    const c = Number($('mockChemistry').value) || 0;
    const m = Number($('mockMaths').value) || 0;
    const p99 = Number($('mockP99').value) || 0;
    const total = p + c + m;
    $('mockTotalPreview').textContent = p99 > 0 ? `${total} / 300 (99%ile: ${p99})` : `${total} / 300`;
  }

  /* ---------- RENDER: PLAN / STATS TAB ---------- */
  function renderStats() {
    $('statsRangeLabel').textContent = `${formatShortDate(dateForDay(1))} → ${formatShortDate(dateForDay(21))}`;

    const t = state.settings.targets;
    const grandTarget = dailyTotalTarget() * 21;
    let grandDone = 0;
    let daysComplete = 0;
    const subjTotals = { physics: 0, chemistry: 0, maths: 0 };

    for (let d = 1; d <= 21; d++) {
      const obj = state.days[d];
      const st = dayStats(obj);
      if (st.complete) daysComplete++;
      for (const s of SUBJECTS) {
        subjTotals[s.key] += Math.min(t[s.key], Math.max(0, Number(obj[s.key].done) || 0));
      }
      grandDone += st.doneQ;
    }

    const todayNum = getTodayDayNum();
    let streak = 0;
    for (let d = todayNum; d >= 1; d--) {
      if (dayStats(state.days[d]).complete) streak++;
      else if (d === todayNum) continue;
      else break;
    }

    const scheduledDone = state.mocks.filter((m) => m.isScheduled && isAttempted(m)).length;
    const above99 = state.mocks.filter((m) => isAttempted(m) && m.p99 && m.total >= m.p99).length;
    const pyqStats = computePyqGlobalStats();
    const pyqPct = pyqStats.total > 0 ? Math.round((pyqStats.done / pyqStats.total) * 100) : 0;

    const pct = grandTarget > 0 ? Math.round((grandDone / grandTarget) * 100) : 0;
    const circ = 314.16;
    $('overallRingFg').style.strokeDashoffset = String(circ * (1 - pct / 100));
    $('overallPct').textContent = `${pct}%`;
    $('overallQs').textContent = `${grandDone.toLocaleString()} / ${grandTarget.toLocaleString()}`;
    $('overallPyqs').textContent = `${pyqStats.done.toLocaleString()} / ${pyqStats.total.toLocaleString()}`;
    $('overallPyqReview').textContent = String(pyqStats.review);
    $('overallDays').textContent = `${daysComplete} / 21`;
    $('overallStreak').textContent = `${streak} day${streak === 1 ? '' : 's'}`;
    $('overallMocks').textContent = `${scheduledDone} / 9${above99 ? ` (${above99} ≥99%)` : ''}`;

    $('statsPyqDoneCount').textContent = `${pyqStats.done.toLocaleString()} / ${pyqStats.total.toLocaleString()}`;
    $('statsPyqRevCount').textContent = String(pyqStats.review);
    $('statsPyqPct').textContent = `${pyqPct}%`;

    $('pyqSubjectStatsList').innerHTML = PYQ_SUBJECTS.map((s) => {
      const info = pyqStats.bySubj[s.key];
      const sp = info.total > 0 ? Math.round((info.done / info.total) * 100) : 0;
      const colorVar = s.cls === 'phy' ? 'var(--phy)' : s.cls === 'chem' ? 'var(--chem)' : 'var(--math)';
      return `
        <div class="stat-bar-row">
          <div class="top">
            <span>${s.label}${info.review > 0 ? ` • ${info.review} review` : ''}</span>
            <span>${info.done} / ${info.total} (${sp}%)</span>
          </div>
          <div class="bar-track">
            <div class="bar-fill" style="width:${sp}%;background:${colorVar}"></div>
          </div>
        </div>
      `;
    }).join('');

    $('subjectStatsList').innerHTML = SUBJECTS.map((s) => {
      const sTarget = t[s.key] * 21;
      const sDone = subjTotals[s.key];
      const sp = sTarget > 0 ? Math.round((sDone / sTarget) * 100) : 0;
      const colorVar = s.cls === 'phy' ? 'var(--phy)' : s.cls === 'chem' ? 'var(--chem)' : 'var(--math)';
      return `
        <div class="stat-bar-row">
          <div class="top">
            <span>${s.label}</span>
            <span>${sDone.toLocaleString()} / ${sTarget.toLocaleString()} (${sp}%)</span>
          </div>
          <div class="bar-track">
            <div class="bar-fill" style="width:${sp}%;background:${colorVar}"></div>
          </div>
        </div>
      `;
    }).join('');

    $('weekStatsList').innerHTML = [1, 2, 3].map((w) => {
      const start = (w - 1) * 7 + 1;
      let wDone = 0;
      const wTarget = dailyTotalTarget() * 7;
      for (let d = start; d <= start + 6; d++) wDone += dayStats(state.days[d]).doneQ;
      const wp = wTarget > 0 ? Math.round((wDone / wTarget) * 100) : 0;
      const wMocksDone = state.mocks.filter((m) => m.isScheduled && m.week === w && isAttempted(m)).length;
      return `
        <div class="stat-bar-row">
          <div class="top">
            <span>Week ${w} (D${start}–D${start + 6}) • Mocks ${wMocksDone}/3</span>
            <span>${wDone.toLocaleString()} / ${wTarget.toLocaleString()} (${wp}%)</span>
          </div>
          <div class="bar-track">
            <div class="bar-fill" style="width:${wp}%;background:var(--accent)"></div>
          </div>
        </div>
      `;
    }).join('');

    const heat = $('heatmapGrid');
    heat.innerHTML = Array.from({ length: 21 }, (_, idx) => {
      const d = idx + 1;
      const p = dayStats(state.days[d]).pct;
      const cls = p === 0 ? 's0' : p < 50 ? 's1' : p < 100 ? 's2' : 's3';
      return `<button class="heat-cell ${cls}" type="button" data-day="${d}" title="Day ${d}: ${p}%">${d}</button>`;
    }).join('');
    heat.querySelectorAll('.heat-cell').forEach((cell) => {
      cell.addEventListener('click', () => {
        state.selectedDay = Number(cell.dataset.day);
        switchTab('plan');
      });
    });
  }

  /* ---------- RENDER: DATA TAB ---------- */
  function renderCloudStatusText() {
    const code = state.settings && state.settings.syncCode;
    const connected = CloudSync.isValidCode(code);
    const statusMap = {
      local: 'Not connected',
      syncing: 'Syncing…',
      synced: 'Connected & Synced ✓',
      offline: 'Offline (will auto-sync)',
      error: 'Sync paused (retrying later)',
    };
    $('cloudStatusLabel').textContent = connected ? (statusMap[state.cloudStatus] || 'Connected') : 'Not connected';
    $('cloudLastSyncLabel').textContent = state.lastSyncedAt
      ? new Date(state.lastSyncedAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
      : 'Never';
    $('syncConnectedActions').hidden = !connected;
    $('connectSyncBtn').textContent = connected ? 'Sync Now' : 'Connect & Sync Now';
  }

  async function renderDataTab() {
    if (document.activeElement !== $('syncCodeInput')) {
      $('syncCodeInput').value = state.settings.syncCode || '';
    }
    renderCloudStatusText();
    $('startDateInput').value = state.settings.startDate;
    $('targetPhysics').value = state.settings.targets.physics;
    $('targetChemistry').value = state.settings.targets.chemistry;
    $('targetMaths').value = state.settings.targets.maths;
    $('storageEngine').textContent = state.engine;

    const pyqStats = computePyqGlobalStats();
    $('dataPyqsDone').textContent = `${pyqStats.done.toLocaleString()} / ${pyqStats.total.toLocaleString()}`;
    $('dataPyqsReview').textContent = String(pyqStats.review);

    const persisted = await PlannerDB.checkPersistStatus();
    $('storagePersist').textContent =
      persisted === true ? 'Locked (Persistent ✓)' : persisted === false ? 'Standard (Tap below)' : 'Browser Managed';
    $('requestPersistBtn').hidden = persisted === true;

    $('lastBackupLabel').textContent = state.settings.lastBackupAt
      ? new Date(state.settings.lastBackupAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
      : 'Never';
  }

  /* ---------- NAVIGATION ---------- */
  function switchTab(tabName) {
    flushPendingNote();
    flushPendingPyqNum();
    state.activeTab = tabName;
    document.querySelectorAll('.tab-panel').forEach((el) => {
      el.classList.toggle('active', el.id === `tab-${tabName}`);
    });
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      const isAct = btn.dataset.tab === tabName;
      btn.classList.toggle('active', isAct);
      if (isAct) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    const isPyq = tabName === 'pyqs';
    document.body.classList.toggle('pyq-tab-active', isPyq);
    $('pyqActionBar').hidden = !isPyq;

    if (tabName === 'plan') renderPlan();
    if (tabName === 'pyqs') renderPyqs('auto');
    if (tabName === 'mocks') renderMocks();
    if (tabName === 'stats') renderStats();
    if (tabName === 'data') renderDataTab();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  /* ---------- PYQ ACTION HELPERS (Buttons + Keyboard) ---------- */
  function pyqNavigate(delta) {
    const list = getActivePyqList();
    if (list.length === 0) return;
    flushPendingPyqNum();
    const idx = list.findIndex((q) => q.id === state.pyqCurrentId);
    const nextIdx = Math.max(0, Math.min(list.length - 1, (idx === -1 ? 0 : idx) + delta));
    if (nextIdx === idx) return;
    state.pyqCurrentId = list[nextIdx].id;
    renderPyqs('smooth');
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  async function pyqToggleStatus(targetStatus) {
    const list = getActivePyqList();
    const idx = list.findIndex((q) => q.id === state.pyqCurrentId);
    const q = list[idx];
    if (!q) return;
    flushPendingPyqNum();
    const cur = getPyqProg(q.id);
    const nextStatus = cur.status === targetStatus ? 'todo' : targetStatus;

    // Pre-pick next visible neighbor if filtering removes current item
    const willLeaveList =
      (state.pyqMode === 'review' && nextStatus !== 'review') ||
      (state.pyqMode === 'day' && state.pyqFilter !== 'all' && nextStatus !== state.pyqFilter);
    const fallbackNext = list[idx + 1] || list[idx - 1] || null;

    await savePyqState(q.id, { status: nextStatus });
    if (willLeaveList) {
      state.pyqCurrentId = fallbackNext ? fallbackNext.id : null;
    }
    renderPyqs('auto');
    renderTodayPyqCard();

    if (nextStatus === 'done') showToast('Marked Done ✓');
    else if (nextStatus === 'review') showToast('Marked for Review ⚑');
    else showToast('Moved back to Todo');
  }

  /* ---------- EVENTS ---------- */
  function bindEvents() {
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    document.querySelectorAll('.week-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        flushPendingNote();
        flushPendingPyqNum();
        const w = Number(btn.dataset.week);
        state.selectedDay = (w - 1) * 7 + 1;
        renderPlan();
      });
    });

    document.querySelectorAll('#mockFilterRow .filter-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.mockFilter = btn.dataset.filter;
        renderMocks();
      });
    });

    $('jumpTodayBtn').addEventListener('click', () => {
      flushPendingNote();
      flushPendingPyqNum();
      state.selectedDay = getTodayDayNum();
      renderPlan();
      showToast(`Jumped to Day ${state.selectedDay}`);
    });

    $('prevDayBtn').addEventListener('click', () => {
      if (state.selectedDay > 1) {
        flushPendingNote();
        flushPendingPyqNum();
        state.selectedDay--;
        renderPlan();
      }
    });

    $('nextDayBtn').addEventListener('click', () => {
      if (state.selectedDay < 21) {
        flushPendingNote();
        flushPendingPyqNum();
        state.selectedDay++;
        renderPlan();
      }
    });

    // PYQs tab controls
    $('pyqPrevDayBtn').addEventListener('click', () => {
      if (state.selectedDay > 1) {
        flushPendingPyqNum();
        state.selectedDay--;
        state.pyqCurrentId = null;
        renderPyqs('auto');
      }
    });
    $('pyqNextDayBtn').addEventListener('click', () => {
      if (state.selectedDay < 21) {
        flushPendingPyqNum();
        state.selectedDay++;
        state.pyqCurrentId = null;
        renderPyqs('auto');
      }
    });
    $('pyqDaySelect').addEventListener('change', (e) => {
      flushPendingPyqNum();
      state.selectedDay = Math.min(21, Math.max(1, Number(e.target.value) || 1));
      state.pyqCurrentId = null;
      renderPyqs('auto');
    });
    $('pyqModeDayBtn').addEventListener('click', () => {
      if (state.pyqMode === 'day') return;
      flushPendingPyqNum();
      state.pyqMode = 'day';
      if (state.pyqSubject === 'all') state.pyqSubject = 'Physics';
      state.pyqCurrentId = null;
      renderPyqs('auto');
    });
    $('pyqModeReviewBtn').addEventListener('click', () => {
      if (state.pyqMode === 'review') return;
      flushPendingPyqNum();
      state.pyqMode = 'review';
      state.pyqSubject = 'all';
      state.pyqCurrentId = null;
      renderPyqs('auto');
    });

    // Sticky PYQ Action Bar
    $('pyqActPrev').addEventListener('click', () => pyqNavigate(-1));
    $('pyqActNext').addEventListener('click', () => pyqNavigate(1));
    $('pyqActDone').addEventListener('click', () => pyqToggleStatus('done'));
    $('pyqActReview').addEventListener('click', () => pyqToggleStatus('review'));

    // Plan/Stats shortcut to global review queue
    $('statsOpenReviewBtn').addEventListener('click', () => {
      state.pyqMode = 'review';
      state.pyqSubject = 'all';
      state.pyqCurrentId = null;
      switchTab('pyqs');
    });

    // Lightbox controls
    $('lightboxClose').addEventListener('click', closeLightbox);
    $('lightboxStage').addEventListener('click', (e) => {
      if (e.target === $('lightboxStage')) closeLightbox();
    });
    $('lightboxZoomIn').addEventListener('click', () => {
      state.lightboxZoom = Math.min(3, Math.round((state.lightboxZoom + 0.5) * 10) / 10);
      applyLightboxZoom();
    });
    $('lightboxZoomOut').addEventListener('click', () => {
      state.lightboxZoom = Math.max(1, Math.round((state.lightboxZoom - 0.5) * 10) / 10);
      applyLightboxZoom();
    });
    $('lightboxZoomReset').addEventListener('click', () => {
      state.lightboxZoom = 1;
      applyLightboxZoom();
    });

    // Keyboard shortcuts (desktop convenience; ignores inputs)
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!$('imgLightbox').hidden) {
          closeLightbox();
          return;
        }
        if (!$('mockModal').hidden) {
          closeMockModal();
          return;
        }
      }
      if (state.activeTab !== 'pyqs') return;
      if (!$('imgLightbox').hidden || !$('mockModal').hidden) return;
      const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        pyqNavigate(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        pyqNavigate(1);
      } else if (e.key === 'd' || e.key === 'D') {
        pyqToggleStatus('done');
      } else if (e.key === 'r' || e.key === 'R') {
        pyqToggleStatus('review');
      } else if (e.key === 'a' || e.key === 'A') {
        const btn = $('pyqAnswerToggleBtn');
        if (btn) btn.click();
      }
    });

    $('addExtraForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = $('extraInput');
      const text = input.value.trim();
      if (!text) return;
      const obj = state.days[state.selectedDay];
      obj.extras.push({ id: `ex_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, text, done: false });
      input.value = '';
      renderExtrasAndNotes();
      await persistDay(obj);
    });

    $('dayNoteInput').addEventListener('input', () => {
      setSaving(true);
      clearTimeout(noteTimer);
      const dayNum = state.selectedDay;
      noteTimer = setTimeout(() => {
        noteTimer = null;
        state.days[dayNum].note = $('dayNoteInput').value;
        persistDay(state.days[dayNum]);
      }, 350);
    });
    $('dayNoteInput').addEventListener('blur', flushPendingNote);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushPendingNote();
        flushPendingPyqNum();
      }
    });
    window.addEventListener('pagehide', () => {
      flushPendingNote();
      flushPendingPyqNum();
    });

    // Theme toggle
    $('themeToggle').addEventListener('click', async () => {
      state.settings.theme = state.settings.theme === 'dark' ? 'light' : 'dark';
      applyTheme(state.settings.theme);
      state.settings = await PlannerDB.saveSettings(state.settings);
      bgPush((code) => CloudSync.pushSettings(code, state.settings));
    });

    // Mock Modal
    $('openMockModalBtn').addEventListener('click', () => openMockModal(null));
    $('closeMockModalBtn').addEventListener('click', closeMockModal);
    $('cancelMockBtn').addEventListener('click', closeMockModal);
    $('mockModal').addEventListener('click', (e) => {
      if (e.target === $('mockModal')) closeMockModal();
    });
    ['mockPhysics', 'mockChemistry', 'mockMaths', 'mockP99'].forEach((id) => {
      $(id).addEventListener('input', updateMockTotalPreview);
    });

    $('mockForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const editId = $('mockEditId').value;
      const existing = editId ? state.mocks.find((m) => m.id === editId) : null;
      const physics = parseInt($('mockPhysics').value, 10) || 0;
      const chemistry = parseInt($('mockChemistry').value, 10) || 0;
      const maths = parseInt($('mockMaths').value, 10) || 0;
      const negRaw = $('mockNegative').value.trim();
      const p99Raw = $('mockP99').value.trim();
      const mockObj = {
        ...(existing || {}),
        id: editId || `mock_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        title: $('mockTitle').value.trim() || 'Mock Test',
        category: $('mockCategory').value,
        p99: p99Raw === '' ? null : parseInt(p99Raw, 10),
        type: $('mockType').value,
        date: $('mockDate').value,
        physics,
        chemistry,
        maths,
        total: physics + chemistry + maths,
        attempted: true,
        negative: negRaw === '' ? null : parseInt(negRaw, 10),
        notes: $('mockNotes').value.trim(),
        createdAt: existing ? existing.createdAt : new Date().toISOString(),
      };
      setSaving(true);
      const savedMock = await PlannerDB.saveMock(mockObj);
      state.mocks = await PlannerDB.getAllMocks();
      setSaving(false);
      bgPush((code) => CloudSync.pushMock(code, savedMock));
      closeMockModal();
      if (state.activeTab === 'mocks') renderMocks();
      else renderPlan();
      showToast(existing && isAttempted(existing) ? 'Mock updated ✓' : 'Mock score saved ✓');
    });

    // Settings Form
    $('settingsForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      state.settings = await PlannerDB.saveSettings({
        ...state.settings,
        startDate: $('startDateInput').value || state.settings.startDate,
        targets: {
          physics: parseInt($('targetPhysics').value, 10) || 73,
          chemistry: parseInt($('targetChemistry').value, 10) || 60,
          maths: parseInt($('targetMaths').value, 10) || 76,
        },
      });
      bgPush((code) => CloudSync.pushSettings(code, state.settings));
      renderHeader();
      showToast('Settings saved ✓');
    });

    // Cloud Sync controls
    $('genSyncCodeBtn').addEventListener('click', () => {
      $('syncCodeInput').value = CloudSync.generateSyncCode();
      showToast('Generated new code — tap Connect');
    });

    $('connectSyncBtn').addEventListener('click', async () => {
      const code = $('syncCodeInput').value.trim();
      if (!CloudSync.isValidCode(code)) {
        showToast('Enter at least 8 characters');
        $('syncCodeInput').focus();
        return;
      }
      state.settings = await PlannerDB.saveSettings({ ...state.settings, syncCode: code });
      renderCloudStatusText();
      const res = await runCloudSync('merge', false);
      if (res) {
        showToast(res.pulledRemote ? 'Synced with Supabase ✓' : 'Cloud backup initialized ✓');
      }
    });

    $('copySyncCodeBtn').addEventListener('click', async () => {
      const code = state.settings.syncCode;
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        showToast('Sync code copied ✓');
      } catch (_) {
        $('syncCodeInput').select();
        showToast('Long-press code to copy');
      }
    });

    $('disconnectSyncBtn').addEventListener('click', async () => {
      if (!confirm('Disconnect cloud sync on this device? Your local progress stays safe, and cloud data stays in Supabase.')) return;
      state.settings = await PlannerDB.saveSettings({ ...state.settings, syncCode: '' });
      state.cloudStatus = 'local';
      state.lastSyncedAt = null;
      $('syncCodeInput').value = '';
      refreshCloudBadge();
      renderCloudStatusText();
      showToast('Disconnected (local only)');
    });

    window.addEventListener('online', () => {
      if (CloudSync.isValidCode(state.settings && state.settings.syncCode)) {
        runCloudSync('merge', true);
      }
    });
    window.addEventListener('offline', () => {
      if (CloudSync.isValidCode(state.settings && state.settings.syncCode)) {
        state.cloudStatus = 'offline';
        refreshCloudBadge();
        if (state.activeTab === 'data') renderCloudStatusText();
      }
    });

    $('requestPersistBtn').addEventListener('click', async () => {
      const ok = await PlannerDB.requestPersist();
      await renderDataTab();
      showToast(ok ? 'Persistent storage locked ✓' : 'Managed automatically by Chrome');
    });

    $('exportBtn').addEventListener('click', async () => {
      flushPendingPyqNum();
      const data = await PlannerDB.exportAll();
      state.settings.lastBackupAt = data.exportedAt;
      await PlannerDB.saveSettings(state.settings);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `jee-21day-backup-${formatISODate(new Date())}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      renderDataTab();
      showToast('Backup exported ✓');
    });

    $('importInput').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!confirm('Restore backup? Current on-device progress will be replaced.')) {
          e.target.value = '';
          return;
        }
        await PlannerDB.importAll(parsed);
        state.settings = await PlannerDB.getSettings();
        state.days = await PlannerDB.getAllDays();
        state.mocks = await PlannerDB.getAllMocks();
        state.pyqProgress = await PlannerDB.getAllPyqProgress();
        applyTheme(state.settings.theme);
        if (state.activeTab === 'pyqs') renderPyqs('auto');
        else renderPlan();
        renderDataTab();
        showToast('Backup restored ✓');
      } catch (err) {
        alert('Could not import backup: ' + err.message);
      } finally {
        e.target.value = '';
      }
    });

    $('resetBtn').addEventListener('click', async () => {
      const code = state.settings && state.settings.syncCode;
      if (!confirm('Reset ALL 21-day checklist progress, PYQ progress, and mock scores? The 9 scheduled mocks will stay ready as Pending.')) return;
      const wipeCloud = CloudSync.isValidCode(code) && confirm('Also wipe your synced cloud data in Supabase?');
      if (wipeCloud) {
        try {
          await CloudSync.clearAllRemote(code);
        } catch (_) {
          // ignore if offline
        }
      }
      await PlannerDB.resetAll();
      state.settings = await PlannerDB.getSettings();
      if (CloudSync.isValidCode(code) && !wipeCloud) {
        state.settings = await PlannerDB.saveSettings({ ...state.settings, syncCode: '' });
        state.cloudStatus = 'local';
      } else if (wipeCloud) {
        state.settings = await PlannerDB.saveSettings({ ...state.settings, syncCode: code });
      }
      state.days = await PlannerDB.getAllDays();
      state.mocks = await PlannerDB.getAllMocks();
      state.pyqProgress = await PlannerDB.getAllPyqProgress();
      state.pyqCurrentId = null;
      state.selectedDay = getTodayDayNum();
      applyTheme(state.settings.theme);
      refreshCloudBadge();
      if (state.activeTab === 'pyqs') renderPyqs('auto');
      else renderPlan();
      renderDataTab();
      showToast('All progress reset');
    });

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstall = e;
      $('installCard').hidden = false;
    });
    $('installAppBtn').addEventListener('click', async () => {
      if (!state.deferredInstall) return;
      state.deferredInstall.prompt();
      await state.deferredInstall.userChoice;
      state.deferredInstall = null;
      $('installCard').hidden = true;
    });
  }

  function registerSW() {
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  async function boot() {
    const info = await PlannerDB.init();
    state.engine = info.engine;
    state.settings = await PlannerDB.getSettings();
    state.days = await PlannerDB.getAllDays();
    state.mocks = await PlannerDB.getAllMocks();
    state.pyqProgress = await PlannerDB.getAllPyqProgress();
    state.selectedDay = getTodayDayNum();

    applyTheme(state.settings.theme);
    bindEvents();
    refreshCloudBadge();
    renderPlan();
    registerSW();
    // Kick off non-blocking PYQ load immediately so Today card & PYQs tab populate smoothly
    loadQuestions();
    if (CloudSync.isValidCode(state.settings.syncCode)) {
      runCloudSync('merge', true);
    }
  }

  boot();
})();
