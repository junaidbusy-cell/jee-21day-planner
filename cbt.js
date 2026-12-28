/* NTA JEE Main CBT Mock Exam Engine — window.CbtEngine
 * Zero dependencies. Deterministic 75-Q papers from data/questions.json (20 MCQ + 5 Num per subject).
 * Supports live CBT mode, OMR / external shift sheet mode, 5-state NTA palette, auto-save/resume,
 * exact +4 / -1 / 0 / BONUS / DROP grading via window.JeeGrading, result report, and review mode.
 */
(function (global) {
  'use strict';

  const SESSION_LS_KEY = 'jee_cbt_session_v1';
  const DURATION_SEC = 3 * 60 * 60; // 180:00
  const DURATION_MS = DURATION_SEC * 1000;
  const QUESTIONS_URL = './data/questions.json';

  const SUBJECTS = [
    { key: 'physics', name: 'Physics', shortName: 'Physics', short: 'P', cls: 'phy', offset: 0 },
    { key: 'chemistry', name: 'Chemistry', shortName: 'Chemistry', short: 'C', cls: 'chem', offset: 25 },
    { key: 'maths', name: 'Mathematics', shortName: 'Maths', short: 'M', cls: 'math', offset: 50 },
  ];
  const SUBJECT_BY_KEY = Object.fromEntries(SUBJECTS.map((s) => [s.key, s]));
  const SUBJ_KEY_BY_NAME = {
    Physics: 'physics',
    Chemistry: 'chemistry',
    Mathematics: 'maths',
    Maths: 'maths',
  };

  const VISUAL_TAG_RE = /\*?\[\s*(?:Diagram|Structure|Graph|Figure|Image|Chart|Circuit|Scheme|Reaction|Plot|Table)[^\]]*?see\s+PDF\s+p\.\s*\d+[^\]]*\]\*?/gi;
  const VISUAL_ONLY_LINE_RE = /^\s*\*?\[\s*(?:Diagram|Structure|Graph|Figure|Image|Chart|Circuit|Scheme|Reaction|Plot|Table)[^\]]*?see\s+PDF\s+p\.\s*\d+[^\]]*\]\*?\s*$/i;

  const VALID_STATES = new Set(['nv', 'na', 'ans', 'rev', 'ansrev']);

  let cachedQuestions = null;
  let active = null; // live UI controller state inside #cbtOverlay

  /* ---------- PRNG & DETERMINISTIC SHUFFLE ---------- */
  function hashFnv1a(str) {
    const s = String(str ?? '');
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function seededShuffle(list, rng) {
    const arr = list.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  function createRandomSeed(prefix = 'practice') {
    const rand = Math.floor(Math.random() * 1e9).toString(36);
    return `${prefix}_${Date.now().toString(36)}_${rand}`;
  }

  /* ---------- FALLBACK-SAFE JEE GRADING (prefers window.JeeGrading) ---------- */
  function fallbackIsBonus(val) {
    return /^(BONUS|DROP)$/i.test(String(val ?? '').trim());
  }

  function fallbackNormalizeNum(raw) {
    return String(raw ?? '')
      .trim()
      .replace(/\u2212/g, '-')
      .replace(/,/g, '')
      .replace(/\s+/g, '');
  }

  function fallbackParseStrictNum(raw) {
    const s = fallbackNormalizeNum(raw);
    if (!s || !/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  function fallbackNormalizeMcq(raw) {
    const s = String(raw ?? '').trim().toUpperCase();
    if (!s) return '';
    if (fallbackIsBonus(s)) return s;
    const m = s.match(/^\(?([1-4])\)?$/);
    return m ? m[1] : s;
  }

  function getGrading() {
    const g = (typeof window !== 'undefined' && window.JeeGrading) ? window.JeeGrading : null;
    if (g && typeof g.gradeAnswer === 'function' && typeof g.isBonusKey === 'function') {
      return g;
    }
    return {
      isBonusKey: fallbackIsBonus,
      normalizeNumString: fallbackNormalizeNum,
      parseStrictNumber: fallbackParseStrictNum,
      normalizeMcqToken: fallbackNormalizeMcq,
      numericMatches(userVal, ansVal, tol = 1e-3) {
        const u = fallbackNormalizeNum(userVal);
        const a = fallbackNormalizeNum(ansVal);
        if (!u || !a) return false;
        if (fallbackIsBonus(a)) return true;
        if (u.toLowerCase() === a.toLowerCase()) return true;
        const un = fallbackParseStrictNum(u);
        const an = fallbackParseStrictNum(a);
        return un !== null && an !== null && Math.abs(un - an) <= tol;
      },
      gradeAnswer(officialKey, response, type = 'mcq') {
        const rawKey = String(officialKey ?? '').trim();
        const rawResp = String(response ?? '').trim();
        if (fallbackIsBonus(rawKey)) return { status: 'bonus', marks: 4 };
        if (!rawKey) return { status: rawResp ? 'nokey' : 'unattempted', marks: 0 };
        if (!rawResp) return { status: 'unattempted', marks: 0 };
        if (type === 'mcq') {
          return fallbackNormalizeMcq(rawKey) === fallbackNormalizeMcq(rawResp)
            ? { status: 'correct', marks: 4 }
            : { status: 'wrong', marks: -1 };
        }
        return this.numericMatches(rawResp, rawKey, 1e-3)
          ? { status: 'correct', marks: 4 }
          : { status: 'wrong', marks: -1 };
      },
    };
  }

  /* ---------- PAPER GENERATORS ---------- */
  function extractQuestionsArray(raw) {
    if (Array.isArray(raw)) return raw;
    if (raw && Array.isArray(raw.questions)) return raw.questions;
    return [];
  }

  function normalizeQuestionForPaper(q, meta, localIdx) {
    const type = localIdx < 20 ? 'mcq' : 'numerical';
    const idx = meta.offset + localIdx;
    return {
      idx,
      qNum: idx + 1,
      localNum: localIdx + 1,
      subjectKey: meta.key,
      subject: meta.name,
      section: localIdx < 20 ? 'A' : 'B',
      type,
      id: String(q.id),
      chapter: String(q.chapter || ''),
      subtopic: String(q.subtopic || ''),
      stem: String(q.stem || ''),
      options: Array.isArray(q.options) ? q.options.slice(0, 4) : [],
      answer: String(q.answer ?? '').trim(),
      answerDisplay: String(q.answerDisplay ?? q.answer ?? '').trim(),
      media: Array.isArray(q.media) ? q.media.slice() : [],
      pdfPage: q.pdfPage ?? null,
      isOmr: false,
    };
  }

  function groupByChapter(items, rng) {
    const buckets = new Map();
    for (const q of items) {
      const ch = String(q.chapter || q.chapterNum || 'General').trim() || 'General';
      if (!buckets.has(ch)) buckets.set(ch, []);
      buckets.get(ch).push(q);
    }
    const shuffled = new Map();
    for (const [ch, list] of buckets.entries()) {
      shuffled.set(ch, seededShuffle(list, rng));
    }
    return shuffled;
  }

  function pickRoundRobin(buckets, chapterOrder, needed, usedIds, chapterUsage) {
    const picked = [];
    const cursor = new Map();
    for (const ch of chapterOrder) cursor.set(ch, 0);

    let madeProgress = true;
    while (picked.length < needed && madeProgress) {
      madeProgress = false;
      for (const ch of chapterOrder) {
        if (picked.length >= needed) break;
        const list = buckets.get(ch) || [];
        let c = cursor.get(ch) || 0;
        while (c < list.length && usedIds.has(list[c].id)) c++;
        if (c < list.length) {
          const item = list[c];
          cursor.set(ch, c + 1);
          usedIds.add(item.id);
          picked.push(item);
          chapterUsage.set(ch, (chapterUsage.get(ch) || 0) + 1);
          madeProgress = true;
        } else {
          cursor.set(ch, c);
        }
      }
    }
    return picked;
  }

  function buildPaperForMock(mockObj, allQuestions) {
    const obj = typeof mockObj === 'string' ? { id: mockObj, title: mockObj } : (mockObj || {});
    const mockId = String(obj.id || 'custom_mock');
    const seed = String(obj.seed || mockId);
    const pool = extractQuestionsArray(allQuestions);
    const rng = mulberry32(hashFnv1a(`jee-cbt-v1|${seed}`));

    const subjectsOut = { physics: [], chemistry: [], maths: [] };
    const flatQuestions = [];
    const usedIds = new Set();

    for (const meta of SUBJECTS) {
      const subjPool = pool.filter((q) => {
        const sk = SUBJ_KEY_BY_NAME[q.subject] || String(q.subject || '').toLowerCase();
        return sk === meta.key;
      });
      const mcqPool = subjPool.filter(
        (q) => String(q.type || '').toLowerCase() === 'mcq' && Array.isArray(q.options) && q.options.length >= 4
      );
      const numPool = subjPool.filter((q) => String(q.type || '').toLowerCase() === 'numerical');

      const mcqBuckets = groupByChapter(mcqPool, rng);
      const numBuckets = groupByChapter(numPool, rng);
      const chapterUsage = new Map();

      // Section A: 20 MCQs spread evenly across shuffled chapters
      const mcqChapterOrder = seededShuffle(Array.from(mcqBuckets.keys()), rng);
      const pickedMcq = pickRoundRobin(mcqBuckets, mcqChapterOrder, 20, usedIds, chapterUsage);

      // Section B: 5 Numericals prioritizing least-used chapters first for balanced coverage
      const numChaptersShuffled = seededShuffle(Array.from(numBuckets.keys()), rng);
      numChaptersShuffled.sort((a, b) => (chapterUsage.get(a) || 0) - (chapterUsage.get(b) || 0));
      const pickedNum = pickRoundRobin(numBuckets, numChaptersShuffled, 5, usedIds, chapterUsage);

      if (pickedMcq.length < 20 || pickedNum.length < 5) {
        throw new Error(`Insufficient questions in bank for ${meta.name} (MCQ ${pickedMcq.length}/20, Num ${pickedNum.length}/5).`);
      }

      const combined = pickedMcq.concat(pickedNum);
      const normalized = combined.map((q, localIdx) => normalizeQuestionForPaper(q, meta, localIdx));
      subjectsOut[meta.key] = normalized;
      for (const item of normalized) flatQuestions.push(item);
    }

    return {
      mode: 'cbt',
      mockId,
      title: String(obj.title || 'Practice CBT Mock'),
      category: String(obj.category || ''),
      p99: Number.isFinite(Number(obj.p99)) ? Number(obj.p99) : null,
      seed,
      label: 'Practice CBT Paper (75 real PYQs from the 1,220 bank)',
      isPracticePaper: true,
      totalQuestions: flatQuestions.length,
      durationSec: DURATION_SEC,
      subjects: subjectsOut,
      questions: flatQuestions,
      paperIds: flatQuestions.map((q) => q.id),
      key: flatQuestions.map((q) => q.answer),
      marksPerQ: 4,
      negPerQ: -1,
    };
  }

  function buildPaperFromIds(mockObj, paperIds, allQuestions, fallbackSeed) {
    const pool = extractQuestionsArray(allQuestions);
    const byId = new Map();
    for (const q of pool) byId.set(String(q.id), q);

    if (!Array.isArray(paperIds) || paperIds.length !== 75 || paperIds.some((id) => !byId.has(String(id)))) {
      return buildPaperForMock({ ...(mockObj || {}), seed: fallbackSeed || (mockObj && mockObj.id) }, pool);
    }

    const obj = typeof mockObj === 'string' ? { id: mockObj, title: mockObj } : (mockObj || {});
    const subjectsOut = { physics: [], chemistry: [], maths: [] };
    const flatQuestions = [];
    for (const meta of SUBJECTS) {
      for (let local = 0; local < 25; local++) {
        const idx = meta.offset + local;
        const q = byId.get(String(paperIds[idx]));
        const norm = normalizeQuestionForPaper(q, meta, local);
        subjectsOut[meta.key].push(norm);
        flatQuestions.push(norm);
      }
    }
    return {
      mode: 'cbt',
      mockId: String(obj.id || 'custom_mock'),
      title: String(obj.title || 'Practice CBT Mock'),
      category: String(obj.category || ''),
      p99: Number.isFinite(Number(obj.p99)) ? Number(obj.p99) : null,
      seed: String(fallbackSeed || obj.seed || obj.id || ''),
      label: 'Practice CBT Paper (75 real PYQs from the 1,220 bank)',
      isPracticePaper: true,
      totalQuestions: 75,
      durationSec: DURATION_SEC,
      subjects: subjectsOut,
      questions: flatQuestions,
      paperIds: flatQuestions.map((q) => q.id),
      key: flatQuestions.map((q) => q.answer),
      marksPerQ: 4,
      negPerQ: -1,
    };
  }

  function buildOmrPaper(mockObj, existingKey) {
    const obj = typeof mockObj === 'string' ? { id: mockObj, title: mockObj } : (mockObj || {});
    const mockId = String(obj.id || 'omr_mock');
    const savedKey = Array.isArray(existingKey) && existingKey.length === 75
      ? existingKey.map((v) => String(v ?? '').trim())
      : (obj.details && Array.isArray(obj.details.key) && obj.details.key.length === 75
          ? obj.details.key.map((v) => String(v ?? '').trim())
          : Array(75).fill(''));

    const subjectsOut = { physics: [], chemistry: [], maths: [] };
    const flatQuestions = [];
    for (const meta of SUBJECTS) {
      for (let local = 0; local < 25; local++) {
        const idx = meta.offset + local;
        const item = {
          idx,
          qNum: idx + 1,
          localNum: local + 1,
          subjectKey: meta.key,
          subject: meta.name,
          section: local < 20 ? 'A' : 'B',
          type: local < 20 ? 'mcq' : 'numerical',
          id: `omr-${meta.short.toLowerCase()}-${local + 1}`,
          chapter: '',
          subtopic: '',
          stem: '',
          options: [],
          answer: savedKey[idx] || '',
          answerDisplay: savedKey[idx] || '',
          media: [],
          pdfPage: null,
          isOmr: true,
        };
        subjectsOut[meta.key].push(item);
        flatQuestions.push(item);
      }
    }

    return {
      mode: 'omr',
      mockId,
      title: String(obj.title || 'OMR Sheet Mock'),
      category: String(obj.category || ''),
      p99: Number.isFinite(Number(obj.p99)) ? Number(obj.p99) : null,
      seed: `omr:${mockId}`,
      label: 'OMR / External Shift Sheet (75 slots)',
      isPracticePaper: false,
      totalQuestions: 75,
      durationSec: DURATION_SEC,
      subjects: subjectsOut,
      questions: flatQuestions,
      paperIds: [],
      key: savedKey,
      marksPerQ: 4,
      negPerQ: -1,
    };
  }

  /* ---------- GRADING (EXACT NTA +4 / -1 / 0 / BONUS / DROP / ANSREV) ---------- */
  function gradeSession(paper, responses, statuses, keyOverride) {
    const grading = getGrading();
    const keys = Array.isArray(keyOverride) && keyOverride.length === 75
      ? keyOverride
      : (paper && Array.isArray(paper.key) ? paper.key : Array(75).fill(''));
    const resps = Array.isArray(responses) ? responses : Array(75).fill('');
    const stats = Array.isArray(statuses) ? statuses : Array(75).fill('nv');

    let hasOfficialKey = false;
    for (let i = 0; i < 75; i++) {
      if (String(keys[i] ?? '').trim() !== '') {
        hasOfficialKey = true;
        break;
      }
    }

    const summary = {
      physics: { c: 0, w: 0, u: 0, bonus: 0, nokey: 0, neg: 0, score: 0, acc: null },
      chemistry: { c: 0, w: 0, u: 0, bonus: 0, nokey: 0, neg: 0, score: 0, acc: null },
      maths: { c: 0, w: 0, u: 0, bonus: 0, nokey: 0, neg: 0, score: 0, acc: null },
      total: 0,
      c: 0,
      w: 0,
      u: 0,
      bonus: 0,
      nokey: 0,
      neg: 0,
      acc: null,
    };
    const rows = [];

    for (const meta of SUBJECTS) {
      const s = summary[meta.key];
      for (let local = 0; local < 25; local++) {
        const idx = meta.offset + local;
        const type = local < 20 ? 'mcq' : 'numerical';
        const k = String(keys[idx] ?? '').trim();
        const st = VALID_STATES.has(stats[idx]) ? stats[idx] : (String(resps[idx] ?? '').trim() ? 'ans' : 'nv');
        const rawResp = String(resps[idx] ?? '').trim();
        // NTA rule: 'ans' and 'ansrev' are counted as answered; 'nv'/'na'/'rev' are not evaluated
        const countedAsAnswered = (st === 'ans' || st === 'ansrev') && rawResp !== '';
        const evalResp = countedAsAnswered ? rawResp : '';
        const g = grading.gradeAnswer(k, evalResp, type);
        rows.push({
          idx,
          qNum: idx + 1,
          localNum: local + 1,
          subject: meta.key,
          type,
          key: k,
          resp: evalResp,
          rawState: st,
          countedAsAnswered,
          status: g.status,
          marks: g.marks,
        });
        if (g.status === 'correct') s.c++;
        else if (g.status === 'wrong') s.w++;
        else if (g.status === 'bonus') s.bonus++;
        else if (g.status === 'nokey') { s.nokey++; s.u++; }
        else s.u++;
      }
      s.neg = s.w;
      s.score = (s.c + s.bonus) * 4 - s.w;
      const att = s.c + s.w;
      s.acc = att > 0 ? Math.round((s.c / att) * 1000) / 10 : null;
      summary.total += s.score;
      summary.c += s.c;
      summary.w += s.w;
      summary.u += s.u;
      summary.bonus += s.bonus;
      summary.nokey += s.nokey;
      summary.neg += s.neg;
    }

    const totAtt = summary.c + summary.w;
    summary.acc = totAtt > 0 ? Math.round((summary.c / totAtt) * 1000) / 10 : null;
    return { rows, summary, hasOfficialKey };
  }

  /* ---------- SESSION STORAGE (localStorage: jee_cbt_session_v1) ---------- */
  function readStorage(key) {
    try {
      if (typeof localStorage === 'undefined') return null;
      return localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function writeStorage(key, val) {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(key, val);
    } catch (_) {
      // ignore quota errors
    }
  }

  function removeStorage(key) {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.removeItem(key);
    } catch (_) {
      // ignore errors
    }
  }

  function sanitizeArray75(arr, fallback) {
    const out = Array(75).fill(fallback);
    if (Array.isArray(arr)) {
      for (let i = 0; i < 75; i++) {
        if (arr[i] !== undefined && arr[i] !== null) out[i] = arr[i];
      }
    }
    return out;
  }

  function getActiveSession() {
    const raw = readStorage(SESSION_LS_KEY);
    if (!raw) return null;
    try {
      const s = JSON.parse(raw);
      if (!s || typeof s !== 'object' || !s.mockId) return null;
      const now = Date.now();
      const rem = s.paused
        ? Math.max(0, Number(s.remainingMs) || 0)
        : (Number.isFinite(s.endAtMs) ? Math.max(0, s.endAtMs - now) : Math.max(0, Number(s.remainingMs) || DURATION_MS));
      const answeredCount = Array.isArray(s.statuses)
        ? s.statuses.filter((st) => st === 'ans' || st === 'ansrev').length
        : 0;
      return {
        ...s,
        mode: s.mode === 'omr' ? 'omr' : 'cbt',
        responses: sanitizeArray75(s.responses, '').map((v) => String(v ?? '')),
        statuses: sanitizeArray75(s.statuses, 'nv').map((v) => (VALID_STATES.has(v) ? v : 'nv')),
        visited: sanitizeArray75(s.visited, false).map(Boolean),
        paperIds: Array.isArray(s.paperIds) ? s.paperIds.slice(0, 75) : [],
        remainingMs: rem,
        expired: !s.paused && rem === 0,
        answeredCount,
        curSubj: SUBJECT_BY_KEY[s.curSubj] ? s.curSubj : 'physics',
        curIdx: Math.min(24, Math.max(0, Math.trunc(Number(s.curIdx) || 0))),
      };
    } catch (_) {
      return null;
    }
  }

  function hasActiveSession(mockId) {
    const s = getActiveSession();
    if (!s) return false;
    if (mockId === undefined || mockId === null) return true;
    return String(s.mockId) === String(mockId);
  }

  function clearActiveSession(mockId) {
    if (mockId !== undefined && mockId !== null) {
      const s = getActiveSession();
      if (s && String(s.mockId) !== String(mockId)) return;
    }
    removeStorage(SESSION_LS_KEY);
  }

  function persistActiveState() {
    if (!active || active.view !== 'live') return;
    const now = Date.now();
    const remainingMs = active.paused
      ? Math.max(0, active.remainingMs)
      : Math.max(0, active.endAtMs - now);
    active.remainingMs = remainingMs;
    const payload = {
      mockId: active.mockObj.id,
      title: active.paper.title,
      category: active.paper.category || '',
      p99: active.paper.p99 ?? null,
      mode: active.mode,
      seed: active.paper.seed,
      paperIds: active.paper.paperIds || [],
      startedAt: active.startedAt,
      endAtMs: active.paused ? null : active.endAtMs,
      remainingMs,
      paused: Boolean(active.paused),
      responses: active.responses,
      statuses: active.statuses,
      visited: active.visited,
      curSubj: active.curSubj,
      curIdx: active.curIdx,
      updatedAt: new Date(now).toISOString(),
    };
    writeStorage(SESSION_LS_KEY, JSON.stringify(payload));
  }

  /* ---------- HTML / MARKDOWN / MATH FALLBACK HELPERS ---------- */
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

  function formatTimerMs(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function formatDurationShort(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
    if (m > 0) return `${m}m ${String(r).padStart(2, '0')}s`;
    return `${r}s`;
  }

  function formatIsoLocalDate(dateObj) {
    const d = dateObj || new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function extractMathTokens(src, prefix) {
    const mathTokens = [];
    const dollarToken = `${prefix}_USD_END`;
    let out = '';
    let i = 0;
    const len = src.length;
    while (i < len) {
      if (src[i] === '\\' && src[i + 1] === '$') {
        out += dollarToken;
        i += 2;
        continue;
      }
      if (src[i] === '$' && src[i + 1] === '$') {
        const end = src.indexOf('$$', i + 2);
        if (end !== -1) {
          const idx = mathTokens.length;
          mathTokens.push(src.slice(i, end + 2));
          out += `${prefix}_M${idx}_END`;
          i = end + 2;
          continue;
        }
      }
      if (src[i] === '$') {
        let j = i + 1;
        while (j < len) {
          if (src[j] === '\\' && j + 1 < len) { j += 2; continue; }
          if (src[j] === '$') break;
          j++;
        }
        if (j < len && j > i + 1 && src.slice(i + 1, j).trim() !== '') {
          const idx = mathTokens.length;
          mathTokens.push(src.slice(i, j + 1));
          out += `${prefix}_M${idx}_END`;
          i = j + 1;
          continue;
        }
      }
      out += src[i++];
    }
    return { text: out, mathTokens, dollarToken };
  }

  function splitTableRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map((c) => c.trim());
  }

  function isTableSep(line) {
    const t = line.trim();
    if (!t.includes('|') || !t.includes('-')) return false;
    const cells = splitTableRow(t);
    return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
  }

  function renderInlineMd(s, prefix, codeTokens) {
    let out = s.replace(/`([^`]+)`/g, (_, code) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code>${code}</code>`);
      return `${prefix}_C${idx}_END`;
    });
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    return out;
  }

  function fallbackRenderRichHtml(rawText, hasMedia, isOption) {
    if (!rawText) return '';
    let src = String(rawText).replace(/\r\n/g, '\n');
    let hadVisual = false;
    if (hasMedia) {
      src = src
        .split('\n')
        .filter((line) => {
          if (VISUAL_ONLY_LINE_RE.test(line)) { hadVisual = true; return false; }
          return true;
        })
        .map((line) => line.replace(VISUAL_TAG_RE, () => { hadVisual = true; return ''; }).replace(/\s{2,}/g, ' ').trimEnd())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      if (!src && isOption && hadVisual) return '<span class="q-figure-ref">See figure above</span>';
    } else {
      src = src.replace(VISUAL_TAG_RE, (m) => {
        const pg = m.match(/p\.\s*(\d+)/i);
        return pg ? `[[FIG_REF:${pg[1]}]]` : '[[FIG_REF:]]';
      });
    }

    let prefix = 'KCBTMATH';
    while (src.includes(prefix)) prefix += 'X';
    const { text: masked, mathTokens, dollarToken } = extractMathTokens(src, prefix);
    const codeTokens = [];
    const escaped = escapeHtml(masked);
    const lines = escaped.split('\n');
    const blocks = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }
      if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const headers = splitTableRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        const th = headers.map((h) => `<th>${renderInlineMd(h, prefix, codeTokens)}</th>`).join('');
        const tb = rows.map((r) => `<tr>${headers.map((_, c) => `<td>${renderInlineMd(r[c] ?? '', prefix, codeTokens)}</td>`).join('')}</tr>`).join('');
        blocks.push(`<div class="q-table-wrap"><table class="q-table"><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`);
        continue;
      }
      const pLines = [];
      while (i < lines.length && lines[i].trim() && !(lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]))) {
        pLines.push(renderInlineMd(lines[i], prefix, codeTokens));
        i++;
      }
      const pHtml = pLines.join('<br />');
      blocks.push(isOption ? pHtml : `<p>${pHtml}</p>`);
    }

    let html = blocks.join(isOption ? '<br />' : '');
    html = html.replace(/\[\[FIG_REF:(\d*)\]\]/g, (_, pg) =>
      pg ? `<span class="q-figure-ref">Diagram (PDF p.${escapeHtml(pg)})</span>` : '<span class="q-figure-ref">See diagram</span>'
    );
    if (codeTokens.length) {
      html = html.replace(new RegExp(`${prefix}_C(\\d+)_END`, 'g'), (_, idx) => codeTokens[Number(idx)] || '');
    }
    if (mathTokens.length) {
      html = html.replace(new RegExp(`${prefix}_M(\\d+)_END`, 'g'), (_, idx) => {
        const fixed = (mathTokens[Number(idx)] || '').replace(
          /\\frac\{([^{}]+)\}\s*\\sqrt(\[[^\]]+\])?\{([^{}]+)\}/g,
          (_, num, root, den) => `\\frac{${num}}{\\sqrt${root || ''}{${den}}}`
        );
        return escapeHtml(fixed);
      });
    }
    if (html.includes(dollarToken)) html = html.split(dollarToken).join('<span class="q-usd">$</span>');
    return html;
  }

  function renderRichContent(el, rawText, hasMedia, isOption) {
    if (!el) return;
    const opts = active && active.opts;
    const helpers = typeof window !== 'undefined' && window.PlannerAppHelpers ? window.PlannerAppHelpers : null;
    const richFn = (opts && typeof opts.renderRichHtml === 'function')
      ? opts.renderRichHtml
      : (helpers && typeof helpers.renderRichHtml === 'function' ? helpers.renderRichHtml : null);
    const mathFn = (opts && typeof opts.renderMathInEl === 'function')
      ? opts.renderMathInEl
      : (helpers && typeof helpers.renderMathInEl === 'function' ? helpers.renderMathInEl : renderKatexIn);
    const mdMathFn = (opts && typeof opts.renderMdMath === 'function')
      ? opts.renderMdMath
      : (helpers && typeof helpers.renderMdMath === 'function' ? helpers.renderMdMath : null);

    if (richFn) {
      try {
        const html = richFn(rawText, hasMedia, isOption);
        if (typeof html === 'string') {
          el.innerHTML = html;
          mathFn(el);
          return;
        }
      } catch (_) {
        // fall through
      }
    }

    if (mdMathFn) {
      try {
        el.innerHTML = '';
        const ret = mdMathFn(el, rawText, hasMedia, isOption);
        if (typeof ret === 'string') {
          el.innerHTML = ret;
          mathFn(el);
        }
        if (el.innerHTML || el.textContent) return;
      } catch (_) {
        // fall through to built-in renderer
      }
    }

    el.innerHTML = fallbackRenderRichHtml(rawText, hasMedia, isOption);
    mathFn(el);
  }

  function renderKatexIn(el) {
    if (!el || typeof window === 'undefined' || typeof window.renderMathInElement !== 'function') return;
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
    } catch (_) {
      // leave escaped text intact
    }
  }

  function openZoomLightbox(src, title) {
    const opts = active && active.opts;
    const helpers = typeof window !== 'undefined' && window.PlannerAppHelpers ? window.PlannerAppHelpers : null;
    const fn = (opts && typeof opts.openLightbox === 'function')
      ? opts.openLightbox
      : (helpers && typeof helpers.openLightbox === 'function' ? helpers.openLightbox : null);
    if (fn) {
      fn(src, title);
    }
  }

  async function ensureQuestions(opts) {
    const passed = extractQuestionsArray((opts && (opts.allQuestions || opts.questions)) || null);
    if (passed.length >= 75) {
      cachedQuestions = passed;
      return passed;
    }
    if (Array.isArray(cachedQuestions) && cachedQuestions.length >= 75) {
      return cachedQuestions;
    }
    const res = await fetch(QUESTIONS_URL, { cache: 'default' });
    if (!res.ok) throw new Error(`Failed to load questions (${res.status}).`);
    const data = await res.json();
    cachedQuestions = extractQuestionsArray(data);
    return cachedQuestions;
  }

  /* ---------- STATE HELPERS ---------- */
  function getOverlay() {
    return typeof document !== 'undefined' ? document.getElementById('cbtOverlay') : null;
  }

  function currentGlobalIdx() {
    return SUBJECT_BY_KEY[active.curSubj].offset + active.curIdx;
  }

  function currentQuestion() {
    return active.paper.questions[currentGlobalIdx()];
  }

  function getSubjectCounts(subjKey) {
    const off = SUBJECT_BY_KEY[subjKey].offset;
    const counts = { nv: 0, na: 0, ans: 0, rev: 0, ansrev: 0, answeredTotal: 0 };
    for (let i = 0; i < 25; i++) {
      const st = active.statuses[off + i] || 'nv';
      counts[st] = (counts[st] || 0) + 1;
      if (st === 'ans' || st === 'ansrev') counts.answeredTotal++;
    }
    return counts;
  }

  function getAllCounts() {
    const total = { nv: 0, na: 0, ans: 0, rev: 0, ansrev: 0, answeredTotal: 0 };
    for (const s of SUBJECTS) {
      const c = getSubjectCounts(s.key);
      total.nv += c.nv;
      total.na += c.na;
      total.ans += c.ans;
      total.rev += c.rev;
      total.ansrev += c.ansrev;
      total.answeredTotal += c.answeredTotal;
    }
    return total;
  }

  function markVisited(globalIdx) {
    active.visited[globalIdx] = true;
    if (active.statuses[globalIdx] === 'nv') {
      active.statuses[globalIdx] = 'na';
    }
  }

  function syncStatusForResponse(globalIdx, val) {
    const hasVal = String(val ?? '').trim() !== '';
    const prev = active.statuses[globalIdx];
    active.visited[globalIdx] = true;
    if (hasVal) {
      active.statuses[globalIdx] = (prev === 'rev' || prev === 'ansrev') ? 'ansrev' : 'ans';
    } else {
      active.statuses[globalIdx] = (prev === 'ansrev' || prev === 'rev') ? 'rev' : 'na';
    }
  }

  function setActivePosition(subjKey, localIdx, save = true) {
    active.curSubj = SUBJECT_BY_KEY[subjKey] ? subjKey : 'physics';
    active.curIdx = Math.min(24, Math.max(0, localIdx));
    if (active.view === 'live') {
      markVisited(currentGlobalIdx());
      if (save) persistActiveState();
    }
    renderWorkspace();
  }

  function getFilteredReviewIndices() {
    if (!active || !active.gradeResult) return [];
    const off = SUBJECT_BY_KEY[active.curSubj].offset;
    const f = active.reviewFilter || 'all';
    const out = [];
    for (let local = 0; local < 25; local++) {
      const row = active.gradeResult.rows[off + local];
      if (!row) continue;
      if (f === 'all' || row.status === f || (f === 'unattempted' && row.status === 'nokey')) {
        out.push(local);
      }
    }
    return out;
  }

  /* ---------- TIMER ---------- */
  function stopTimerLoop() {
    if (active && active.timerInterval) {
      clearInterval(active.timerInterval);
      active.timerInterval = null;
    }
  }

  function startTimerLoop() {
    stopTimerLoop();
    if (!active || active.view !== 'live' || active.paused) return;
    tickTimer();
    active.timerInterval = setInterval(tickTimer, 1000);
  }

  function tickTimer() {
    if (!active || active.view !== 'live' || active.paused) return;
    const rem = Math.max(0, active.endAtMs - Date.now());
    active.remainingMs = rem;
    updateTimerDom(rem);
    if (rem <= 0) {
      stopTimerLoop();
      submitExam(true);
    }
  }

  function updateTimerDom(remMs) {
    const overlay = getOverlay();
    if (!overlay) return;
    const box = overlay.querySelector('.cbt-timer');
    const valEl = overlay.querySelector('.cbt-timer-val');
    if (valEl) valEl.textContent = formatTimerMs(remMs);
    if (box) {
      box.classList.toggle('warn-30', remMs > 5 * 60 * 1000 && remMs <= 30 * 60 * 1000);
      box.classList.toggle('warn-5', remMs > 0 && remMs <= 5 * 60 * 1000);
      box.classList.toggle('is-done', remMs <= 0);
      box.classList.toggle('is-paused', Boolean(active && active.paused));
    }
  }

  /* ---------- RENDERING ---------- */
  function renderShell() {
    const overlay = getOverlay();
    if (!overlay || !active) return;

    const isLive = active.view === 'live';
    const isReview = active.view === 'review';
    const isResult = active.view === 'result';
    const isOmr = active.mode === 'omr';

    const chipText = isReview
      ? (isOmr ? 'REVIEW • OMR' : 'REVIEW • 75 PYQs')
      : (isOmr ? 'OMR Sheet' : 'CBT • 75 PYQs');
    const chipCls = isReview ? 'review' : (isOmr ? 'omr' : 'practice');

    const totalScoreText = active.gradeResult && active.gradeResult.hasOfficialKey
      ? `${active.gradeResult.summary.total} / 300`
      : 'No Key';

    overlay.innerHTML = `
      <div class="cbt-shell ${isLive ? 'is-live' : ''} ${isReview ? 'is-review' : ''} ${isResult ? 'is-result' : ''} ${isOmr ? 'is-omr' : ''} ${active.paletteOpen ? 'is-palette-open' : ''}" role="dialog" aria-modal="true" aria-label="${escapeHtml(active.paper.title)}">
        <header class="cbt-header">
          <div class="cbt-header-left">
            <div class="cbt-title-wrap">
              <h2 class="cbt-title">${escapeHtml(active.paper.title)}</h2>
              <span class="cbt-mode-chip ${chipCls}">${chipText}</span>
            </div>
          </div>
          <div class="cbt-header-center">
            ${isLive ? `
              <div class="cbt-timer ${active.paused ? 'is-paused' : ''}" aria-live="off">
                <span class="cbt-timer-lbl">Time Left</span>
                <strong class="cbt-timer-val">${formatTimerMs(active.remainingMs)}</strong>
              </div>
            ` : `
              <span class="cbt-score-pill">${escapeHtml(totalScoreText)}</span>
            `}
          </div>
          <div class="cbt-header-actions">
            ${!isResult ? `<button type="button" class="cbt-btn cbt-btn-palette" data-cbt-act="toggle-palette" aria-expanded="${active.paletteOpen}">Palette</button>` : ''}
            <button type="button" class="cbt-btn cbt-btn-exit" data-cbt-act="exit">${isLive ? '<span class="cbt-lbl-full">Exit &amp; Save</span><span class="cbt-lbl-short">Exit</span>' : '<span class="cbt-lbl-full">Back to Mocks</span><span class="cbt-lbl-short">Back</span>'}</button>
            ${isLive ? `<button type="button" class="cbt-btn cbt-btn-submit" data-cbt-act="ask-submit">Submit</button>` : ''}
          </div>
        </header>

        <nav class="cbt-subj-bar" role="tablist" aria-label="Subjects" ${isResult ? 'hidden' : ''}>
          ${SUBJECTS.map((s) => `
            <button type="button" class="cbt-subj-tab ${s.cls} ${active.curSubj === s.key ? 'active' : ''}" data-cbt-subj="${s.key}" role="tab" aria-selected="${active.curSubj === s.key}">
              <span class="cbt-subj-name">${s.shortName !== s.name ? `<span class="cbt-lbl-full">${s.name}</span><span class="cbt-lbl-short">${s.shortName}</span>` : s.name}</span>
              <span class="cbt-subj-count" data-cbt-subj-cnt="${s.key}">0/25</span>
            </button>
          `).join('')}
        </nav>

        ${!isResult ? `<div class="cbt-practice-strip">${escapeHtml(active.paper.label)}</div>` : ''}

        ${isReview ? `
          <div class="cbt-review-filters" role="tablist" aria-label="Filter review questions">
            <button type="button" class="cbt-filter-pill ${active.reviewFilter === 'all' ? 'active' : ''}" data-cbt-rfilter="all">All (25)</button>
            <button type="button" class="cbt-filter-pill st-correct ${active.reviewFilter === 'correct' ? 'active' : ''}" data-cbt-rfilter="correct">Correct</button>
            <button type="button" class="cbt-filter-pill st-wrong ${active.reviewFilter === 'wrong' ? 'active' : ''}" data-cbt-rfilter="wrong">Wrong</button>
            <button type="button" class="cbt-filter-pill st-unattempted ${active.reviewFilter === 'unattempted' ? 'active' : ''}" data-cbt-rfilter="unattempted">Unattempted</button>
            <button type="button" class="cbt-filter-pill st-bonus ${active.reviewFilter === 'bonus' ? 'active' : ''}" data-cbt-rfilter="bonus" hidden>Bonus</button>
          </div>
        ` : ''}

        <div class="cbt-workspace" ${isResult ? 'hidden' : ''}>
          <main class="cbt-main" id="cbtMainScroll">
            <div class="cbt-split" id="cbtSplit"></div>
          </main>
          <div class="cbt-palette-backdrop" data-cbt-act="close-palette"></div>
          <aside class="cbt-palette" aria-label="Question Palette">
            <div class="cbt-palette-head">
              <strong class="cbt-palette-title">Question Palette</strong>
              <button type="button" class="cbt-palette-close" data-cbt-act="close-palette" aria-label="Close palette">✕</button>
            </div>
            <div class="cbt-legend" id="cbtLegend"></div>
            <div class="cbt-palette-body" id="cbtPaletteBody"></div>
            ${isLive ? `
              <div class="cbt-palette-foot">
                <button type="button" class="cbt-btn cbt-btn-submit cbt-btn-block" data-cbt-act="ask-submit">Submit Test</button>
              </div>
            ` : ''}
          </aside>
        </div>

        <footer class="cbt-footer" ${isResult ? 'hidden' : ''}>
          ${isLive ? `
            <div class="cbt-foot-group left">
              <button type="button" class="cbt-btn cbt-btn-prev" data-cbt-act="prev">Prev</button>
              <button type="button" class="cbt-btn cbt-btn-mark" data-cbt-act="mark-next"><span class="cbt-lbl-full">Mark for Review &amp; Next</span><span class="cbt-lbl-short">Review</span></button>
              <button type="button" class="cbt-btn cbt-btn-clear" data-cbt-act="clear"><span class="cbt-lbl-full">Clear Response</span><span class="cbt-lbl-short">Clear</span></button>
            </div>
            <div class="cbt-foot-group right">
              <button type="button" class="cbt-btn cbt-btn-save" data-cbt-act="save-next">Save &amp; Next</button>
            </div>
          ` : `
            <div class="cbt-foot-group left">
              <button type="button" class="cbt-btn cbt-btn-prev" data-cbt-act="prev">← Prev</button>
              <span class="cbt-foot-pos" id="cbtFootPos">Q1 / 25</span>
            </div>
            <div class="cbt-foot-group right">
              <button type="button" class="cbt-btn cbt-btn-secondary" data-cbt-act="show-result">Result Report</button>
              <button type="button" class="cbt-btn cbt-btn-save" data-cbt-act="next">Next →</button>
            </div>
          `}
        </footer>

        <div class="cbt-dialog-backdrop" id="cbtDialogBackdrop" hidden></div>
      </div>
    `;

    bindShellEvents(overlay);
    if (isResult) {
      renderResultDialog(true);
    } else {
      renderWorkspace();
      if (isLive) updateTimerDom(active.remainingMs);
    }
  }

  function renderSubjectTabs() {
    const overlay = getOverlay();
    if (!overlay || !active) return;
    overlay.querySelectorAll('.cbt-subj-tab').forEach((btn) => {
      const sk = btn.dataset.cbtSubj;
      const isAct = sk === active.curSubj;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', String(isAct));
      const cntEl = btn.querySelector('[data-cbt-subj-cnt]');
      if (!cntEl) return;
      if (active.view === 'live') {
        const c = getSubjectCounts(sk);
        cntEl.textContent = `${c.answeredTotal}/25`;
      } else if (active.gradeResult && active.gradeResult.hasOfficialKey) {
        cntEl.textContent = `${active.gradeResult.summary[sk].score}/100`;
      } else {
        cntEl.textContent = '25 Q';
      }
    });
  }

  function renderReviewFilterCounts() {
    if (active.view !== 'review' || !active.gradeResult) return;
    const overlay = getOverlay();
    if (!overlay) return;
    const off = SUBJECT_BY_KEY[active.curSubj].offset;
    const counts = { all: 25, correct: 0, wrong: 0, unattempted: 0, bonus: 0 };
    for (let i = 0; i < 25; i++) {
      const r = active.gradeResult.rows[off + i];
      if (!r) continue;
      if (r.status === 'correct') counts.correct++;
      else if (r.status === 'wrong') counts.wrong++;
      else if (r.status === 'bonus') counts.bonus++;
      else counts.unattempted++;
    }
    const labels = {
      all: `All (${counts.all})`,
      correct: `Correct (${counts.correct})`,
      wrong: `Wrong (${counts.wrong})`,
      unattempted: `Unattempted (${counts.unattempted})`,
      bonus: `Bonus (${counts.bonus})`,
    };
    overlay.querySelectorAll('.cbt-filter-pill').forEach((btn) => {
      const f = btn.dataset.cbtRfilter;
      btn.textContent = labels[f] || f;
      btn.classList.toggle('active', f === active.reviewFilter);
      if (f === 'bonus') btn.hidden = counts.bonus === 0;
    });
  }

  function renderLegendAndPalette() {
    const overlay = getOverlay();
    if (!overlay || !active) return;
    const legendEl = overlay.querySelector('#cbtLegend');
    const bodyEl = overlay.querySelector('#cbtPaletteBody');
    if (!legendEl || !bodyEl) return;

    const meta = SUBJECT_BY_KEY[active.curSubj];
    const off = meta.offset;

    if (active.view === 'live') {
      const c = getSubjectCounts(active.curSubj);
      legendEl.innerHTML = `
        <div class="cbt-legend-item"><span class="cbt-dot ans">${c.ans}</span><span class="cbt-legend-txt">Answered</span></div>
        <div class="cbt-legend-item"><span class="cbt-dot na">${c.na}</span><span class="cbt-legend-txt">Not Answered</span></div>
        <div class="cbt-legend-item"><span class="cbt-dot nv">${c.nv}</span><span class="cbt-legend-txt">Not Visited</span></div>
        <div class="cbt-legend-item"><span class="cbt-dot rev">${c.rev}</span><span class="cbt-legend-txt">Marked</span></div>
        <div class="cbt-legend-item wide"><span class="cbt-dot ansrev">${c.ansrev}</span><span class="cbt-legend-txt">Ans &amp; Marked (evaluated)</span></div>
      `;
      const buildGrid = (start, end) => {
        const pills = [];
        for (let local = start; local < end; local++) {
          const st = active.statuses[off + local] || 'nv';
          const isCur = local === active.curIdx;
          pills.push(`<button type="button" class="cbt-pill ${st} ${isCur ? 'is-current' : ''}" data-cbt-jump="${local}" aria-label="Question ${local + 1}, ${stateLabel(st)}">${local + 1}</button>`);
        }
        return pills.join('');
      };
      bodyEl.innerHTML = `
        <div class="cbt-palette-sec">
          <div class="cbt-palette-sec-lbl">${meta.name} • Sec A • MCQ (1–20)</div>
          <div class="cbt-palette-grid">${buildGrid(0, 20)}</div>
        </div>
        <div class="cbt-palette-sec">
          <div class="cbt-palette-sec-lbl">${meta.name} • Sec B • Numerical (21–25)</div>
          <div class="cbt-palette-grid">${buildGrid(20, 25)}</div>
        </div>
      `;
    } else if (active.gradeResult) {
      const s = active.gradeResult.summary[active.curSubj];
      const noKeyCnt = s.nokey;
      legendEl.innerHTML = `
        <div class="cbt-legend-item"><span class="cbt-dot rev-correct">${s.c}</span><span class="cbt-legend-txt">Correct</span></div>
        <div class="cbt-legend-item"><span class="cbt-dot rev-wrong">${s.w}</span><span class="cbt-legend-txt">Wrong</span></div>
        <div class="cbt-legend-item"><span class="cbt-dot rev-unattempted">${s.u - noKeyCnt}</span><span class="cbt-legend-txt">Unattempted</span></div>
        ${s.bonus > 0 ? `<div class="cbt-legend-item"><span class="cbt-dot rev-bonus">${s.bonus}</span><span class="cbt-legend-txt">Bonus</span></div>` : ''}
        ${noKeyCnt > 0 ? `<div class="cbt-legend-item"><span class="cbt-dot rev-nokey">${noKeyCnt}</span><span class="cbt-legend-txt">No Key</span></div>` : ''}
      `;
      const buildRevGrid = (start, end) => {
        const pills = [];
        for (let local = start; local < end; local++) {
          const row = active.gradeResult.rows[off + local];
          const cls = `rev-${row ? row.status : 'unattempted'}`;
          const isCur = local === active.curIdx;
          pills.push(`<button type="button" class="cbt-pill ${cls} ${isCur ? 'is-current' : ''}" data-cbt-jump="${local}">${local + 1}</button>`);
        }
        return pills.join('');
      };
      bodyEl.innerHTML = `
        <div class="cbt-palette-sec">
          <div class="cbt-palette-sec-lbl">${meta.name} • Sec A • MCQ (1–20)</div>
          <div class="cbt-palette-grid">${buildRevGrid(0, 20)}</div>
        </div>
        <div class="cbt-palette-sec">
          <div class="cbt-palette-sec-lbl">${meta.name} • Sec B • Numerical (21–25)</div>
          <div class="cbt-palette-grid">${buildRevGrid(20, 25)}</div>
        </div>
      `;
    }

    bodyEl.querySelectorAll('[data-cbt-jump]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const local = Number(btn.dataset.cbtJump);
        if (active.view === 'review') active.reviewFilter = 'all';
        active.paletteOpen = false;
        syncPaletteOpenClass();
        setActivePosition(active.curSubj, local, true);
      });
    });
  }

  function stateLabel(st) {
    if (st === 'ans') return 'Answered';
    if (st === 'na') return 'Not Answered';
    if (st === 'rev') return 'Marked for Review';
    if (st === 'ansrev') return 'Answered and Marked for Review';
    return 'Not Visited';
  }

  function syncPaletteOpenClass() {
    const shell = getOverlay()?.querySelector('.cbt-shell');
    if (shell) shell.classList.toggle('is-palette-open', Boolean(active && active.paletteOpen));
    const btn = getOverlay()?.querySelector('.cbt-btn-palette');
    if (btn) btn.setAttribute('aria-expanded', String(Boolean(active && active.paletteOpen)));
  }

  function renderWorkspace() {
    if (!active || active.view === 'result') return;
    renderSubjectTabs();
    renderReviewFilterCounts();
    renderLegendAndPalette();

    const overlay = getOverlay();
    const splitEl = overlay?.querySelector('#cbtSplit');
    if (!splitEl) return;

    const isReview = active.view === 'review';
    const isOmr = active.mode === 'omr';

    // Handle empty review filter cleanly
    if (isReview) {
      const allowed = getFilteredReviewIndices();
      if (allowed.length === 0) {
        splitEl.innerHTML = `<div class="cbt-empty-state"><h3>No questions match "${escapeHtml(active.reviewFilter)}"</h3><p>Pick another filter or switch subject tabs.</p><button type="button" class="cbt-btn cbt-btn-secondary" data-cbt-act="reset-rfilter">Show All 25</button></div>`;
        splitEl.querySelector('[data-cbt-act="reset-rfilter"]')?.addEventListener('click', () => {
          active.reviewFilter = 'all';
          renderWorkspace();
        });
        const posEl = overlay.querySelector('#cbtFootPos');
        if (posEl) posEl.textContent = '0 / 0';
        return;
      }
      if (!allowed.includes(active.curIdx)) active.curIdx = allowed[0];
    }

    const q = currentQuestion();
    const gIdx = q.idx;
    const isMcq = q.type === 'mcq';
    const userVal = String(active.responses[gIdx] ?? '').trim();
    const hasMedia = Array.isArray(q.media) && q.media.length > 0;
    const revRow = isReview && active.gradeResult ? active.gradeResult.rows[gIdx] : null;
    const grading = getGrading();
    const isBonus = isReview && grading.isBonusKey(q.answer);

    // Marks badge
    let marksBadge = '<span class="cbt-q-marks live">+4 / −1</span>';
    if (isReview && revRow) {
      if (revRow.status === 'correct') marksBadge = '<span class="cbt-q-marks pos">+4</span>';
      else if (revRow.status === 'wrong') marksBadge = '<span class="cbt-q-marks neg">−1</span>';
      else if (revRow.status === 'bonus') marksBadge = '<span class="cbt-q-marks bonus">BONUS +4</span>';
      else if (revRow.status === 'nokey') marksBadge = '<span class="cbt-q-marks nokey">No Key</span>';
      else marksBadge = '<span class="cbt-q-marks zero">0</span>';
    }

    // Chapter badge STRICTLY HIDDEN in live mode, revealed ONLY in review mode
    const chapterHtml = isReview && q.chapter
      ? `<span class="cbt-q-chapter">${escapeHtml(q.chapter)}${q.subtopic && q.subtopic !== q.chapter ? ` • ${escapeHtml(q.subtopic)}` : ''}</span>`
      : '';

    // Media HTML
    const mediaHtml = (!isOmr && hasMedia)
      ? `<div class="cbt-q-media">${q.media.map((rel, mIdx) => {
          const url = sanitizeRelativeUrl(rel);
          if (!url) return '';
          const title = `${q.subject} Q${q.localNum} • Figure ${mIdx + 1}`;
          return `
            <div class="cbt-media-card" data-zoom-src="${escapeHtml(url)}" data-zoom-title="${escapeHtml(title)}" role="button" tabindex="0" aria-label="Zoom diagram ${mIdx + 1}">
              <img src="${escapeHtml(url)}" alt="${escapeHtml(title)}" loading="eager" decoding="async" />
              <span class="cbt-media-cap">Tap diagram to zoom</span>
            </div>
          `;
        }).join('')}</div>`
      : '';

    const qColHtml = isOmr
      ? `
        <section class="cbt-q-col">
          <div class="cbt-q-meta">
            <span class="cbt-q-num">Q${q.localNum} <small>#${q.qNum}</small></span>
            <span class="cbt-q-sec">Sec ${q.section} • ${isMcq ? 'MCQ' : 'Numerical'}</span>
            ${marksBadge}
          </div>
          <div class="cbt-omr-prompt">
            <strong>OMR Sheet — ${escapeHtml(q.subject)} Q${q.localNum} (Paper Q${q.qNum})</strong>
            <p>Solve Q${q.qNum} from your shift paper and record your answer on the right.</p>
          </div>
        </section>
      `
      : `
        <section class="cbt-q-col">
          <div class="cbt-q-meta">
            <span class="cbt-q-num">Q${q.localNum} <small>#${q.qNum}</small></span>
            <span class="cbt-q-sec">Sec ${q.section} • ${isMcq ? 'MCQ' : 'Numerical'}</span>
            ${marksBadge}
            ${chapterHtml}
          </div>
          <div class="cbt-q-stem" id="cbtStemEl"></div>
          ${mediaHtml}
        </section>
      `;

    // Right column: options or numerical input
    let interactiveHtml = '';
    if (isMcq) {
      const normUser = grading.normalizeMcqToken(userVal);
      const normKey = isReview ? grading.normalizeMcqToken(revRow ? revRow.key : q.answer) : '';
      interactiveHtml = `
        <div class="cbt-options" role="radiogroup" aria-label="Options for Q${q.localNum}">
          ${[0, 1, 2, 3].map((i) => {
            const optNum = String(i + 1);
            const isSel = normUser === optNum;
            const cls = [];
            let tag = '';
            if (isReview) {
              if (!isBonus && normKey === optNum) {
                cls.push('is-correct');
                tag = '<span class="cbt-opt-tag">✓ Key</span>';
              }
              if (isSel && !isBonus && normKey && normKey !== optNum) {
                cls.push('is-wrong');
                tag = '<span class="cbt-opt-tag">Your choice</span>';
              } else if (isSel && (!normKey || normKey === optNum)) {
                cls.push('is-selected');
                if (!tag) tag = '<span class="cbt-opt-tag">Your choice</span>';
              }
            } else if (isSel) {
              cls.push('is-selected');
            }
            return `
              <button type="button" class="cbt-opt ${cls.join(' ')}" data-cbt-opt="${optNum}" role="radio" aria-checked="${isSel}" ${isReview ? 'disabled' : ''}>
                <span class="cbt-opt-num">${optNum}</span>
                <span class="cbt-opt-body" data-cbt-opt-idx="${i}">${isOmr ? `Option (${optNum})` : ''}</span>
                ${tag}
              </button>
            `;
          }).join('')}
        </div>
      `;
    } else {
      interactiveHtml = `
        <div class="cbt-num-wrap">
          <label class="cbt-num-label" for="cbtNumInput">${isReview ? 'Your Recorded Numerical Answer' : 'Enter Numerical Answer'}</label>
          <div class="cbt-num-row">
            <input type="text" id="cbtNumInput" class="cbt-num-input" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="e.g., 42 or -2.5" value="${escapeHtml(userVal)}" ${isReview ? 'readonly' : ''} />
            ${!isReview ? `<button type="button" class="cbt-btn cbt-btn-clear cbt-num-clear" data-cbt-act="clear" ${userVal ? '' : 'hidden'}>Clear</button>` : ''}
          </div>
          ${!isReview ? '<p class="cbt-num-hint">Integers or decimals allowed (e.g. <code>2.0</code> matches <code>2</code>, tolerance ±0.001).</p>' : ''}
        </div>
      `;
    }

    let reviewBoxHtml = '';
    if (isReview && revRow) {
      const dispResp = revRow.resp ? revRow.resp : '— (Unattempted)';
      const dispKey = isBonus ? revRow.key.toUpperCase() : (revRow.key || (q.answerDisplay || 'No Key'));
      const marksStr = revRow.status === 'correct'
        ? '+4'
        : revRow.status === 'wrong'
          ? '−1'
          : revRow.status === 'bonus'
            ? '+4 (Bonus)'
            : '0';
      reviewBoxHtml = `
        <div class="cbt-review-box st-${revRow.status}">
          <div class="cbt-review-grid">
            <div class="cbt-review-stat"><span>Your Response</span><strong>${escapeHtml(dispResp)}</strong></div>
            <div class="cbt-review-stat"><span>Official Key</span><strong>${escapeHtml(dispKey)}</strong></div>
            <div class="cbt-review-stat"><span>Marks</span><strong>${escapeHtml(marksStr)}</strong></div>
            <div class="cbt-review-stat"><span>Palette State</span><strong>${escapeHtml(stateLabel(revRow.rawState))}</strong></div>
          </div>
        </div>
      `;
    }

    splitEl.innerHTML = `${qColHtml}<section class="cbt-ans-col">${interactiveHtml}${reviewBoxHtml}</section>`;

    // Populate stem & options with KaTeX + markdown tables
    if (!isOmr) {
      renderRichContent(splitEl.querySelector('#cbtStemEl'), q.stem, hasMedia, false);
      if (isMcq) {
        splitEl.querySelectorAll('[data-cbt-opt-idx]').forEach((bodyEl) => {
          const idx = Number(bodyEl.dataset.cbtOptIdx);
          const rawOpt = q.options[idx] !== undefined ? String(q.options[idx]) : '';
          if (rawOpt.trim()) renderRichContent(bodyEl, rawOpt, hasMedia, true);
          else bodyEl.innerHTML = `<span class="cbt-opt-fallback">Option (${idx + 1})</span>`;
        });
      }
    }

    // Bind media errors & lightbox zoom
    splitEl.querySelectorAll('.cbt-media-card').forEach((card) => {
      const img = card.querySelector('img');
      if (img) {
        img.addEventListener('error', () => {
          card.innerHTML = `<span class="cbt-media-err">Diagram unavailable offline (PDF p.${escapeHtml(q.pdfPage || '')})</span>`;
          card.dataset.zoomSrc = '';
          card.style.cursor = 'default';
        });
      }
      const triggerZoom = () => {
        const src = card.dataset.zoomSrc;
        if (src) openZoomLightbox(src, card.dataset.zoomTitle || 'Diagram');
      };
      card.addEventListener('click', triggerZoom);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          triggerZoom();
        }
      });
    });

    // Live interactive bindings (fast incremental DOM updates — no re-render of KaTeX/images!)
    if (!isReview) {
      if (isMcq) {
        splitEl.querySelectorAll('[data-cbt-opt]').forEach((btn) => {
          btn.addEventListener('click', () => selectMcqOption(btn.dataset.cbtOpt));
        });
      } else {
        const numInput = splitEl.querySelector('#cbtNumInput');
        if (numInput) {
          numInput.addEventListener('input', () => {
            const val = numInput.value;
            active.responses[gIdx] = val;
            syncStatusForResponse(gIdx, val);
            persistActiveState();
            const clearBtn = splitEl.querySelector('.cbt-num-clear');
            if (clearBtn) clearBtn.hidden = val.trim() === '';
            renderSubjectTabs();
            renderLegendAndPalette();
          });
          numInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              saveAndNext();
            } else if (e.key === 'Escape') {
              numInput.blur();
            }
          });
        }
        splitEl.querySelector('.cbt-num-clear')?.addEventListener('click', clearCurrentResponse);
      }
    }

    // Update footer buttons / pos label
    const posEl = overlay.querySelector('#cbtFootPos');
    if (posEl && isReview) {
      const allowed = getFilteredReviewIndices();
      const idxIn = allowed.indexOf(active.curIdx);
      posEl.textContent = `Q${q.localNum} (${idxIn + 1}/${allowed.length})`;
    }

    // Reset question scroll to top cleanly on navigation
    const scrollEl = overlay.querySelector('#cbtMainScroll');
    if (scrollEl) scrollEl.scrollTop = 0;
  }

  /* ---------- FAST LIVE ACTIONS ---------- */
  function selectMcqOption(optNum) {
    if (!active || active.view !== 'live') return;
    const gIdx = currentGlobalIdx();
    const curVal = String(active.responses[gIdx] ?? '').trim();
    const nextVal = curVal === String(optNum) ? '' : String(optNum);
    active.responses[gIdx] = nextVal;
    syncStatusForResponse(gIdx, nextVal);
    persistActiveState();

    // Update only option selection states (zero KaTeX/image flicker!)
    const overlay = getOverlay();
    overlay?.querySelectorAll('[data-cbt-opt]').forEach((btn) => {
      const isSel = nextVal !== '' && btn.dataset.cbtOpt === nextVal;
      btn.classList.toggle('is-selected', isSel);
      btn.setAttribute('aria-checked', String(isSel));
    });
    renderSubjectTabs();
    renderLegendAndPalette();
  }

  function clearCurrentResponse() {
    if (!active || active.view !== 'live') return;
    const gIdx = currentGlobalIdx();
    active.responses[gIdx] = '';
    active.statuses[gIdx] = (active.statuses[gIdx] === 'ansrev' || active.statuses[gIdx] === 'rev') ? 'rev' : 'na';
    persistActiveState();
    renderWorkspace();
  }

  function moveToNextSlot() {
    if (active.curIdx < 24) {
      setActivePosition(active.curSubj, active.curIdx + 1, true);
    } else {
      const sIdx = SUBJECTS.findIndex((s) => s.key === active.curSubj);
      if (sIdx < SUBJECTS.length - 1) {
        setActivePosition(SUBJECTS[sIdx + 1].key, 0, true);
      } else {
        persistActiveState();
        renderSubjectTabs();
        renderLegendAndPalette();
      }
    }
  }

  function saveAndNext() {
    if (!active || active.view !== 'live') return;
    const gIdx = currentGlobalIdx();
    const val = String(active.responses[gIdx] ?? '').trim();
    active.visited[gIdx] = true;
    active.statuses[gIdx] = val ? 'ans' : 'na';
    moveToNextSlot();
  }

  function markForReviewAndNext() {
    if (!active || active.view !== 'live') return;
    const gIdx = currentGlobalIdx();
    const val = String(active.responses[gIdx] ?? '').trim();
    active.visited[gIdx] = true;
    active.statuses[gIdx] = val ? 'ansrev' : 'rev';
    moveToNextSlot();
  }

  function navigatePrev() {
    if (!active) return;
    if (active.view === 'review') {
      const allowed = getFilteredReviewIndices();
      const idx = allowed.indexOf(active.curIdx);
      if (idx > 0) setActivePosition(active.curSubj, allowed[idx - 1], false);
      return;
    }
    if (active.curIdx > 0) {
      setActivePosition(active.curSubj, active.curIdx - 1, true);
    } else {
      const sIdx = SUBJECTS.findIndex((s) => s.key === active.curSubj);
      if (sIdx > 0) setActivePosition(SUBJECTS[sIdx - 1].key, 24, true);
    }
  }

  function navigateNextSimple() {
    if (!active) return;
    if (active.view === 'review') {
      const allowed = getFilteredReviewIndices();
      const idx = allowed.indexOf(active.curIdx);
      if (idx !== -1 && idx < allowed.length - 1) setActivePosition(active.curSubj, allowed[idx + 1], false);
      return;
    }
    moveToNextSlot();
  }

  /* ---------- DIALOGS: SUBMIT, EXIT, RESULT ---------- */
  function closeDialog() {
    const bd = getOverlay()?.querySelector('#cbtDialogBackdrop');
    if (!bd) return;
    bd.hidden = true;
    bd.innerHTML = '';
    if (active) active.dialogOpen = false;
  }

  function openDialog(html, extraClass = '') {
    const bd = getOverlay()?.querySelector('#cbtDialogBackdrop');
    if (!bd) return;
    bd.innerHTML = `<div class="cbt-dialog ${extraClass}" role="dialog" aria-modal="true">${html}</div>`;
    bd.hidden = false;
    if (active) active.dialogOpen = true;
    return bd;
  }

  function openSubmitConfirm() {
    if (!active || active.view !== 'live') return;
    const rowsHtml = SUBJECTS.map((s) => {
      const c = getSubjectCounts(s.key);
      return `<tr><td>${s.name}</td><td>${c.ans + c.ansrev}</td><td>${c.na}</td><td>${c.rev}</td><td>${c.nv}</td></tr>`;
    }).join('');
    const tot = getAllCounts();
    const bd = openDialog(`
      <div class="cbt-dialog-head">
        <h3 class="cbt-dialog-title">Submit Test?</h3>
        <button type="button" class="cbt-dialog-close" data-dlg="close" aria-label="Close">✕</button>
      </div>
      <div class="cbt-dialog-body">
        <p class="cbt-dialog-note">Time remaining: <strong>${formatTimerMs(active.remainingMs)}</strong>. Questions marked <em>Answered &amp; Marked</em> (${tot.ansrev}) are evaluated just like NTA JEE Main.</p>
        <div class="cbt-table-wrap">
          <table class="cbt-summary-table">
            <thead><tr><th>Subject</th><th>Answered*</th><th>Not Ans</th><th>Marked</th><th>Not Visited</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
            <tfoot><tr><td>Total</td><td>${tot.ans + tot.ansrev}</td><td>${tot.na}</td><td>${tot.rev}</td><td>${tot.nv}</td></tr></tfoot>
          </table>
        </div>
      </div>
      <div class="cbt-dialog-actions">
        <button type="button" class="cbt-btn cbt-btn-secondary" data-dlg="close">Keep Solving</button>
        <button type="button" class="cbt-btn cbt-btn-submit" data-dlg="confirm-submit">Submit Final</button>
      </div>
    `);
    bd?.querySelectorAll('[data-dlg="close"]').forEach((b) => b.addEventListener('click', closeDialog));
    bd?.querySelector('[data-dlg="confirm-submit"]')?.addEventListener('click', () => submitExam(false));
  }

  function openExitConfirm() {
    if (!active) return;
    if (active.view !== 'live') {
      close();
      return;
    }
    const tot = getAllCounts();
    const bd = openDialog(`
      <div class="cbt-dialog-head">
        <h3 class="cbt-dialog-title">Exit Exam?</h3>
        <button type="button" class="cbt-dialog-close" data-dlg="close" aria-label="Close">✕</button>
      </div>
      <div class="cbt-dialog-body">
        <p class="cbt-dialog-note">Progress saved automatically (${tot.answeredTotal}/75 answered • ${formatTimerMs(active.remainingMs)} left). Pause to resume anytime from Mocks.</p>
      </div>
      <div class="cbt-dialog-actions">
        <button type="button" class="cbt-btn cbt-btn-danger" data-dlg="discard">Discard</button>
        <button type="button" class="cbt-btn cbt-btn-secondary" data-dlg="close">Stay</button>
        <button type="button" class="cbt-btn cbt-btn-save" data-dlg="pause-exit">Pause &amp; Exit</button>
      </div>
    `);
    bd?.querySelectorAll('[data-dlg="close"]').forEach((b) => b.addEventListener('click', closeDialog));
    bd?.querySelector('[data-dlg="pause-exit"]')?.addEventListener('click', () => {
      active.paused = true;
      active.remainingMs = Math.max(0, active.endAtMs - Date.now());
      active.endAtMs = null;
      persistActiveState();
      close('paused');
    });
    bd?.querySelector('[data-dlg="discard"]')?.addEventListener('click', () => {
      clearActiveSession(active.mockObj.id);
      close('discarded');
    });
  }

  function openReplaceConfirm(existingSession, onProceed) {
    const bd = openDialog(`
      <div class="cbt-dialog-head">
        <h3 class="cbt-dialog-title">Paused Session Found</h3>
        <button type="button" class="cbt-dialog-close" data-dlg="close" aria-label="Close">✕</button>
      </div>
      <div class="cbt-dialog-body">
        <p class="cbt-dialog-note">You have an active session for <strong>${escapeHtml(existingSession.title || existingSession.mockId)}</strong> (${existingSession.answeredCount}/75 answered). Starting a new exam replaces that paused session.</p>
      </div>
      <div class="cbt-dialog-actions">
        <button type="button" class="cbt-btn cbt-btn-secondary" data-dlg="close">Cancel</button>
        <button type="button" class="cbt-btn cbt-btn-danger" data-dlg="replace">Start New</button>
      </div>
    `);
    bd?.querySelectorAll('[data-dlg="close"]').forEach((b) => b.addEventListener('click', () => close('cancelled')));
    bd?.querySelector('[data-dlg="replace"]')?.addEventListener('click', () => {
      closeDialog();
      clearActiveSession();
      onProceed();
    });
  }

  async function submitExam(autoSubmitted = false) {
    if (!active || active.view !== 'live') return;
    stopTimerLoop();
    const nowMs = Date.now();
    const remainingMs = autoSubmitted ? 0 : Math.max(0, (active.endAtMs ?? nowMs) - nowMs);
    const timeUsedSec = Math.max(0, Math.min(DURATION_SEC, Math.round((DURATION_MS - remainingMs) / 1000)));
    const submittedAt = new Date(nowMs).toISOString();

    const gradeRes = gradeSession(active.paper, active.responses, active.statuses, active.paper.key);
    active.gradeResult = gradeRes;
    active.timeUsedSec = timeUsedSec;
    active.autoSubmitted = autoSubmitted;
    active.submittedAt = submittedAt;
    clearActiveSession(active.mockObj.id);

    const existingDetails = (active.mockObj && active.mockObj.details && typeof active.mockObj.details === 'object')
      ? active.mockObj.details
      : {};
    const cbtMeta = {
      mode: active.mode,
      seed: active.paper.seed,
      paperIds: active.paper.paperIds || [],
      key: active.paper.key || Array(75).fill(''),
      responses: active.responses.slice(),
      statuses: active.statuses.slice(),
      summary: gradeRes.hasOfficialKey ? gradeRes.summary : null,
      timeUsedSec,
      autoSubmitted,
      submittedAt,
      needsOfficialKey: active.mode === 'omr' && !gradeRes.hasOfficialKey,
    };

    const hasScore = gradeRes.hasOfficialKey;
    const sum = gradeRes.summary;
    const updatedMockPatch = hasScore
      ? {
          id: active.mockObj.id,
          physics: sum.physics.score,
          chemistry: sum.chemistry.score,
          maths: sum.maths.score,
          total: sum.total,
          negative: sum.neg,
          attempted: true,
          examDate: formatIsoLocalDate(new Date(nowMs)),
          date: formatIsoLocalDate(new Date(nowMs)),
          details: {
            ...existingDetails,
            source: active.mode,
            key: cbtMeta.key,
            responses: cbtMeta.responses,
            cbt: cbtMeta,
          },
        }
      : {
          id: active.mockObj.id,
          physics: null,
          chemistry: null,
          maths: null,
          total: null,
          negative: null,
          attempted: false,
          examDate: formatIsoLocalDate(new Date(nowMs)),
          date: formatIsoLocalDate(new Date(nowMs)),
          details: {
            ...existingDetails,
            source: 'omr',
            key: cbtMeta.key,
            responses: cbtMeta.responses,
            cbt: cbtMeta,
          },
        };

    active.lastMockPatch = updatedMockPatch;
    active.mockObj = { ...active.mockObj, ...updatedMockPatch };

    if (active.opts && typeof active.opts.onSubmit === 'function') {
      try {
        await active.opts.onSubmit(updatedMockPatch);
      } catch (err) {
        console.error('CBT onSubmit error:', err);
      }
    }

    active.view = 'result';
    active.paletteOpen = false;
    active.reviewFilter = 'all';
    renderShell();
  }

  function renderResultDialog(fullScreenMode = false) {
    if (!active || !active.gradeResult) return;
    const g = active.gradeResult;
    const sum = g.summary;
    const p99 = active.paper.p99;
    const delta = (g.hasOfficialKey && p99 !== null && Number.isFinite(p99)) ? sum.total - p99 : null;
    const deltaHtml = delta !== null
      ? `<span class="cbt-result-delta ${delta >= 0 ? 'above' : 'below'}">${delta >= 0 ? `+${delta} above` : `${delta} below`} 99%ile (${p99})</span>`
      : '';

    const timeStr = active.timeUsedSec !== undefined ? formatDurationShort(active.timeUsedSec) : '';
    const autoBadge = active.autoSubmitted ? '<span class="cbt-mode-chip omr">Time Up • Auto-Submitted</span>' : '';

    let bodyHtml = '';
    let actionsHtml = '';

    if (!g.hasOfficialKey && active.mode === 'omr') {
      const filled = active.responses.filter((r) => String(r || '').trim() !== '').length;
      bodyHtml = `
        <div class="cbt-result-hero">
          <div class="cbt-result-score-row">
            <strong class="cbt-result-score">${filled}</strong>
            <span class="cbt-result-denom">/ 75 recorded</span>
          </div>
          ${autoBadge}
          <p class="cbt-result-note">OMR responses saved (${timeStr || 'completed'}). Paste the official shift answer key in the <strong>75-Q Official Key Grader</strong> to calculate exact marks — zero fabricated keys.</p>
        </div>
      `;
      actionsHtml = `
        <button type="button" class="cbt-btn cbt-btn-secondary" data-res="exit">Back to Mocks</button>
        ${active.opts && (typeof active.opts.onOpenGrader === 'function' || typeof active.opts.onExit === 'function') ? '<button type="button" class="cbt-btn cbt-btn-save" data-res="grader">Open 75-Q Key Grader</button>' : ''}
      `;
    } else {
      const accStr = sum.acc !== null ? `${sum.acc}%` : '—';
      bodyHtml = `
        <div class="cbt-result-hero">
          <div class="cbt-result-score-row">
            <strong class="cbt-result-score ${sum.total < 0 ? 'is-neg' : ''}">${sum.total}</strong>
            <span class="cbt-result-denom">/ 300</span>
          </div>
          ${deltaHtml}
          ${autoBadge}
          <p class="cbt-result-note">${escapeHtml(active.paper.label)}${timeStr ? ` • Time used: ${timeStr}` : ''}</p>
        </div>
        <div class="cbt-result-kpis">
          <div class="cbt-kpi ok"><span>Correct</span><strong>${sum.c}</strong></div>
          <div class="cbt-kpi bad"><span>Wrong</span><strong>${sum.w}</strong></div>
          <div class="cbt-kpi"><span>Unattempted</span><strong>${sum.u}</strong></div>
          <div class="cbt-kpi bad"><span>Negative</span><strong>${sum.neg > 0 ? `−${sum.neg}` : '0'}</strong></div>
          <div class="cbt-kpi"><span>Accuracy</span><strong>${accStr}</strong></div>
          ${sum.bonus > 0 ? `<div class="cbt-kpi bonus"><span>Bonus</span><strong>${sum.bonus}</strong></div>` : ''}
        </div>
        <div class="cbt-result-subjects">
          ${SUBJECTS.map((s) => {
            const info = sum[s.key];
            const sAcc = info.acc !== null ? `${info.acc}%` : '—';
            return `
              <div class="cbt-subj-card ${s.cls}">
                <div class="cbt-subj-card-top">
                  <span>${s.name}</span>
                  <strong class="${info.score < 0 ? 'is-neg' : ''}">${info.score} / 100</strong>
                </div>
                <div class="cbt-subj-card-meta">C: ${info.c} • W: ${info.w} • U: ${info.u} • Acc: ${sAcc}</div>
              </div>
            `;
          }).join('')}
        </div>
      `;
      actionsHtml = `
        <button type="button" class="cbt-btn cbt-btn-secondary" data-res="exit">Back to Mocks</button>
        <button type="button" class="cbt-btn cbt-btn-save" data-res="review">Review Solutions &amp; Key</button>
      `;
    }

    const bd = openDialog(`
      <div class="cbt-dialog-head">
        <h3 class="cbt-dialog-title">${escapeHtml(active.paper.title)} — Result</h3>
        ${!fullScreenMode ? '<button type="button" class="cbt-dialog-close" data-res="close-dialog" aria-label="Close">✕</button>' : ''}
      </div>
      <div class="cbt-dialog-body">${bodyHtml}</div>
      <div class="cbt-dialog-actions">${actionsHtml}</div>
    `, 'is-result');

    bd?.querySelector('[data-res="close-dialog"]')?.addEventListener('click', closeDialog);
    bd?.querySelector('[data-res="exit"]')?.addEventListener('click', close);
    bd?.querySelector('[data-res="review"]')?.addEventListener('click', () => {
      active.view = 'review';
      active.reviewFilter = 'all';
      active.curSubj = 'physics';
      active.curIdx = 0;
      renderShell();
    });
    bd?.querySelector('[data-res="grader"]')?.addEventListener('click', () => {
      const patch = active.lastMockPatch || active.mockObj;
      const openGraderFn = active.opts && active.opts.onOpenGrader;
      if (typeof openGraderFn === 'function') {
        close('open-grader');
        openGraderFn(patch);
      } else {
        close('open-grader');
      }
    });
  }

  /* ---------- EVENTS ---------- */
  function bindShellEvents(overlay) {
    overlay.querySelectorAll('[data-cbt-subj]').forEach((btn) => {
      btn.addEventListener('click', () => setActivePosition(btn.dataset.cbtSubj, 0, true));
    });
    overlay.querySelectorAll('[data-cbt-rfilter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        active.reviewFilter = btn.dataset.cbtRfilter;
        const allowed = getFilteredReviewIndices();
        active.curIdx = allowed.length ? allowed[0] : 0;
        renderWorkspace();
      });
    });
    overlay.querySelectorAll('[data-cbt-act="toggle-palette"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        active.paletteOpen = !active.paletteOpen;
        syncPaletteOpenClass();
      });
    });
    overlay.querySelectorAll('[data-cbt-act="close-palette"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        active.paletteOpen = false;
        syncPaletteOpenClass();
      });
    });
    overlay.querySelectorAll('[data-cbt-act="exit"]').forEach((btn) => {
      btn.addEventListener('click', openExitConfirm);
    });
    overlay.querySelectorAll('[data-cbt-act="ask-submit"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        active.paletteOpen = false;
        syncPaletteOpenClass();
        openSubmitConfirm();
      });
    });
    overlay.querySelectorAll('[data-cbt-act="prev"]').forEach((btn) => {
      btn.addEventListener('click', navigatePrev);
    });
    overlay.querySelectorAll('[data-cbt-act="next"]').forEach((btn) => {
      btn.addEventListener('click', navigateNextSimple);
    });
    overlay.querySelectorAll('[data-cbt-act="save-next"]').forEach((btn) => {
      btn.addEventListener('click', saveAndNext);
    });
    overlay.querySelectorAll('[data-cbt-act="mark-next"]').forEach((btn) => {
      btn.addEventListener('click', markForReviewAndNext);
    });
    overlay.querySelectorAll('[data-cbt-act="clear"]').forEach((btn) => {
      btn.addEventListener('click', clearCurrentResponse);
    });
    overlay.querySelectorAll('[data-cbt-act="show-result"]').forEach((btn) => {
      btn.addEventListener('click', () => renderResultDialog(false));
    });
  }

  function onKeyDown(e) {
    if (!active) return;
    const target = e.target;
    const isTyping = target && (
      target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable
    );
    // Keep Escape working when lightbox is open — let lightbox handle it first!
    const lb = document.getElementById('imgLightbox');
    if (lb && !lb.hidden) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      if (isTyping) { target.blur(); return; }
      if (active.dialogOpen && active.view !== 'result') { closeDialog(); return; }
      if (active.paletteOpen) { active.paletteOpen = false; syncPaletteOpenClass(); return; }
      if (active.view === 'live') openExitConfirm();
      else close();
      return;
    }

    if (isTyping || active.dialogOpen || active.view === 'result') return;

    if (e.key === 'ArrowLeft') { e.preventDefault(); navigatePrev(); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); navigateNextSimple(); return; }

    if (active.view === 'live') {
      if (['1', '2', '3', '4'].includes(e.key)) {
        const q = currentQuestion();
        if (q && q.type === 'mcq') {
          e.preventDefault();
          selectMcqOption(e.key);
        }
        return;
      }
      const k = e.key.toLowerCase();
      if (k === 'm') { e.preventDefault(); markForReviewAndNext(); }
      else if (k === 'c') { e.preventDefault(); clearCurrentResponse(); }
    }
  }

  function onVisibilityOrHide() {
    if (!active || active.view !== 'live') return;
    if (document.visibilityState === 'hidden') {
      persistActiveState();
    } else if (!active.paused) {
      tickTimer();
    }
  }

  function attachGlobalListeners() {
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('visibilitychange', onVisibilityOrHide);
    window.addEventListener('pagehide', onVisibilityOrHide);
  }

  function detachGlobalListeners() {
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('visibilitychange', onVisibilityOrHide);
    window.removeEventListener('pagehide', onVisibilityOrHide);
  }

  /* ---------- PUBLIC ENTRY POINTS ---------- */
  async function openLive(mockObj, opts = {}) {
    const overlay = getOverlay();
    if (!overlay) throw new Error('#cbtOverlay missing from DOM.');

    const mode = opts.mode === 'omr' ? 'omr' : 'cbt';
    const obj = typeof mockObj === 'string'
      ? { id: mockObj, title: mockObj }
      : (mockObj || { id: createRandomSeed('practice'), title: 'Practice Random 75-Q CBT' });

    const existing = getActiveSession();
    const isResumingSame = existing && String(existing.mockId) === String(obj.id);
    if (existing && !isResumingSame && !opts.forceReplace) {
      overlay.hidden = false;
      overlay.innerHTML = `<div class="cbt-shell is-live"><div class="cbt-dialog-backdrop" id="cbtDialogBackdrop"></div></div>`;
      active = { mockObj: obj, view: 'live', dialogOpen: true, opts };
      document.body.classList.add('cbt-open');
      openReplaceConfirm(existing, () => openLive(obj, { ...opts, forceReplace: true }));
      return;
    }

    const effMode = isResumingSame ? existing.mode : mode;
    let paper;
    if (effMode === 'omr') {
      paper = buildOmrPaper(obj);
    } else {
      overlay.hidden = false;
      overlay.innerHTML = `<div class="cbt-shell is-live"><div class="cbt-loading">Preparing 75 real PYQs…</div></div>`;
      const allQ = await ensureQuestions(opts);
      paper = (isResumingSame && existing.paperIds.length === 75)
        ? buildPaperFromIds(obj, existing.paperIds, allQ, existing.seed)
        : buildPaperForMock({ ...obj, seed: isResumingSame ? existing.seed : (opts.seed || obj.seed || obj.id) }, allQ);
    }

    const nowMs = Date.now();
    const responses = isResumingSame ? existing.responses : Array(75).fill('');
    const statuses = isResumingSame ? existing.statuses : Array(75).fill('nv');
    const visited = isResumingSame ? existing.visited : Array(75).fill(false);
    const curSubj = isResumingSame ? existing.curSubj : 'physics';
    const curIdx = isResumingSame ? existing.curIdx : 0;
    const remainingMs = isResumingSame ? Math.max(0, existing.remainingMs) : DURATION_MS;
    const endAtMs = nowMs + remainingMs;
    const startedAt = isResumingSame ? (existing.startedAt || new Date(nowMs).toISOString()) : new Date(nowMs).toISOString();

    stopTimerLoop();
    detachGlobalListeners();

    active = {
      mockObj: obj,
      opts,
      mode: effMode,
      view: 'live',
      paper,
      responses,
      statuses,
      visited,
      curSubj,
      curIdx,
      startedAt,
      endAtMs,
      remainingMs,
      paused: false,
      paletteOpen: false,
      dialogOpen: false,
      reviewFilter: 'all',
      gradeResult: null,
      timerInterval: null,
    };

    markVisited(currentGlobalIdx());
    persistActiveState();
    overlay.hidden = false;
    document.body.classList.add('cbt-open');
    attachGlobalListeners();
    renderShell();

    if (remainingMs <= 0) {
      submitExam(true);
    } else {
      startTimerLoop();
    }
  }

  async function openReview(mockObj, opts = {}) {
    const overlay = getOverlay();
    if (!overlay) throw new Error('#cbtOverlay missing from DOM.');

    const obj = mockObj || {};
    const cbtData = opts.cbtData || (obj.details && obj.details.cbt) || null;
    if (!cbtData) {
      throw new Error('No saved CBT attempt found for this mock.');
    }
    const mode = cbtData.mode === 'omr' ? 'omr' : 'cbt';
    let paper;
    if (mode === 'omr') {
      const omrKey = (obj.details && Array.isArray(obj.details.key) && obj.details.key.length === 75)
        ? obj.details.key
        : (Array.isArray(cbtData.key) ? cbtData.key : Array(75).fill(''));
      paper = buildOmrPaper(obj, omrKey);
    } else {
      overlay.hidden = false;
      overlay.innerHTML = `<div class="cbt-shell is-review"><div class="cbt-loading">Loading CBT review…</div></div>`;
      const allQ = await ensureQuestions(opts);
      paper = buildPaperFromIds(obj, cbtData.paperIds, allQ, cbtData.seed || obj.id);
    }

    const responses = sanitizeArray75(cbtData.responses || (obj.details && obj.details.responses), '').map((v) => String(v ?? ''));
    const statuses = sanitizeArray75(cbtData.statuses, 'nv').map((v) => (VALID_STATES.has(v) ? v : 'nv'));
    const gradeRes = gradeSession(paper, responses, statuses, paper.key);

    stopTimerLoop();
    detachGlobalListeners();

    active = {
      mockObj: obj,
      opts,
      mode,
      view: 'review',
      paper,
      responses,
      statuses,
      visited: Array(75).fill(true),
      curSubj: 'physics',
      curIdx: 0,
      startedAt: cbtData.submittedAt || '',
      endAtMs: null,
      remainingMs: 0,
      paused: true,
      paletteOpen: false,
      dialogOpen: false,
      reviewFilter: 'all',
      gradeResult: gradeRes,
      timeUsedSec: cbtData.timeUsedSec,
      autoSubmitted: Boolean(cbtData.autoSubmitted),
      timerInterval: null,
    };

    overlay.hidden = false;
    document.body.classList.add('cbt-open');
    attachGlobalListeners();
    renderShell();
  }

  function close(reason = 'closed') {
    stopTimerLoop();
    detachGlobalListeners();
    const onExitFn = active && active.opts && active.opts.onExit;
    const latestMock = active && (active.lastMockPatch ? active.mockObj : active.mockObj);
    const exitReason = reason === 'open-grader' ? 'open-grader' : (typeof reason === 'string' ? reason : 'closed');
    active = null;
    const overlay = getOverlay();
    if (overlay) {
      overlay.hidden = true;
      overlay.innerHTML = '';
    }
    if (typeof document !== 'undefined') document.body.classList.remove('cbt-open');
    if (typeof onExitFn === 'function') {
      try { onExitFn(exitReason, latestMock || null); } catch (_) { /* ignore */ }
    }
  }

  const CbtEngine = {
    SESSION_LS_KEY,
    DURATION_SEC,
    SUBJECTS,
    createRandomSeed,
    buildPaperForMock,
    buildPaperFromIds,
    buildOmrPaper,
    gradeSession,
    getActiveSession,
    hasActiveSession,
    clearActiveSession,
    openLive,
    openReview,
    close,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = CbtEngine;
  }
  if (global) {
    global.CbtEngine = CbtEngine;
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
