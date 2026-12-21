// flex-timetable Vercel backend: student-upload auto-verification review.
// Hadia 2026-12-21: this runs on the WEBSITE backend (Vercel), not Muse.
//
// Flow: upload Worker queues file in R2 pending/, then calls this function
// (webhook, and a 15-min Worker schedule sweep for retries). This function
// is the review brain: it fetches the paper from public R2, reads the
// printed course code/title, exam, session/year from the paper itself
// (student-entered info is NOT trusted; paper wins), duplicate-checks the
// SHA-256 against the library, CamScan-converts images to PDF, and returns
// a verdict. The Worker applies the verdict to R2 (publish to verified/ +
// additions.json, or leave pending with review.json) because R2 write
// credentials live only in the Worker's binding.
//
// Auth: caller must send x-process-secret; only its SHA-256 hash is in this
// public code. The secret itself is a Cloudflare Worker secret.
const crypto = require('crypto');

const R2_PUBLIC = 'https://pub-feda8534439a4a1e9223de33e1825cde.r2.dev';
const SECRET_SHA256 = 'cbfd4271a6dcd68058fe820ae5d4e81d241b7225df794b4a8566877dc4ddf84e';
const MAX_FILE_BYTES = 25 * 1024 * 1024;

function normExam(v) {
  const t = String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (['final', 'finals', 'finalterm', 'finalexam'].includes(t)) return 'Final';
  if (['mid1', 'midterm1', 'sessional1', 'sessionali', 'midi'].includes(t)) return 'Mid 1';
  if (['mid2', 'midterm2', 'sessional2', 'sessionalii', 'midii'].includes(t)) return 'Mid 2';
  if (t.startsWith('quiz')) return 'Quiz';
  return t ? 'Other' : '';
}
function normSession(v) {
  const t = String(v || '').trim().toLowerCase();
  if (t.startsWith('fall') || t.startsWith('autumn')) return 'Fall';
  if (t.startsWith('spring')) return 'Spring';
  if (t.startsWith('summer')) return 'Summer';
  return '';
}
const normTitle = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const lowWords = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);

async function fetchJson(key, fallback) {
  try {
    const r = await fetch(`${R2_PUBLIC}/${key}?t=${Date.now()}`);
    if (!r.ok) return fallback;
    return await r.json();
  } catch { return fallback; }
}

// ---------- header parsing (paper wins) ----------
function parseHeader(text, courses) {
  const head = String(text || '').slice(0, 4000);
  const upper = head.toUpperCase();
  const out = { codesFound: [] };
  for (const m of upper.matchAll(/\b([A-Z]{2,3})[-\s]?(\d{3,4})\b/g)) {
    const code = m[1] + m[2];
    if (!out.codesFound.includes(code)) out.codesFound.push(code);
  }
  const known = out.codesFound.filter(c => c in courses);
  if (known.length) out.courseCode = known[0];
  const nhead = normTitle(head);
  let best = null;
  for (const [code, title] of Object.entries(courses)) {
    const nt = normTitle(title);
    if (nt.length >= 10 && nhead.includes(nt) &&
        (!best || nt.length > normTitle(courses[best]).length)) best = code;
  }
  if (best) out.titleCourseCode = best;
  else {
    // fuzzy title match for OCR noise: >=70% of title words present
    const headWords = new Set(lowWords(head));
    let bestScore = 0;
    for (const [code, title] of Object.entries(courses)) {
      const words = lowWords(title).filter(w => w.length > 3);
      if (words.length < 3) continue;
      const hit = words.filter(w => headWords.has(w)).length;
      const score = hit / words.length;
      if (score >= 0.7 && score > bestScore) { bestScore = score; best = code; }
    }
    if (best) out.titleCourseCode = best;
  }
  const low = head.toLowerCase();
  if (/sessional[ ._-]?(ii|2)\b|mid[ ._-]?term[ ._-]?(ii|2)\b|mid[ ._-]?2\b|second sessional/.test(low)) out.examType = 'Mid 2';
  else if (/sessional[ ._-]?(i|1)\b|mid[ ._-]?term[ ._-]?(i|1)\b|mid[ ._-]?1\b|first sessional/.test(low)) out.examType = 'Mid 1';
  else if (/final[ ._-]?(term|exam|examination)?\b/.test(low)) out.examType = 'Final';
  else if (/\bquiz\b/.test(low)) out.examType = 'Quiz';
  let m = low.match(/\b(fall|spring|summer|autumn)[-\s,]*(20\d{2})\b/);
  if (m) { out.session = normSession(m[1]); out.year = parseInt(m[2], 10); }
  else {
    m = low.match(/\b(20\d{2})[-\s,]*(fall|spring|summer|autumn)\b/);
    if (m) { out.year = parseInt(m[1], 10); out.session = normSession(m[2]); }
  }
  out.hasSolution = /\b(solution|answer key|marking scheme)\b/.test(low);
  return out;
}

// ---------- text extraction ----------
async function extractText(buf, ext) {
  if (ext === 'pdf') {
    try {
      const { extractText: unpdfExtract, getDocumentProxy } = await import('unpdf');
      const pdf = await getDocumentProxy(new Uint8Array(buf));
      const { text } = await unpdfExtract(pdf, { mergePages: false });
      const joined = (Array.isArray(text) ? text.slice(0, 2) : [text]).join('\n');
      if (joined.replace(/\s/g, '').length >= 120) return { text: joined, method: 'pdf-text' };
      return { text: joined, method: 'pdf-text-short' }; // scanned PDF: no OCR renderer here
    } catch (e) { return { text: '', method: 'pdf-failed', error: String(e && e.message || e) }; }
  }
  if (['jpg', 'jpeg', 'png', 'webp'].includes(ext)) {
    const sharp = require('sharp');
    const { createWorker } = require('tesseract.js');
    const worker = await createWorker('eng', 1, { cachePath: '/tmp' });
    try {
      // OCR at two scales; OCR noise varies, merged text parses better
      const texts = [];
      for (const w of [2000, 1200]) {
        const img = await sharp(buf).rotate().resize({ width: w }).jpeg({ quality: 90 }).toBuffer();
        const { data } = await worker.recognize(img);
        if (data.text) texts.push(data.text);
      }
      return { text: texts.join('\n'), method: 'ocr-image' };
    } finally { await worker.terminate().catch(() => {}); }
  }
  if (ext === 'docx') {
    try {
      const JSZip = require('jszip');
      const zip = await JSZip.loadAsync(buf);
      const xml = await zip.file('word/document.xml').async('string');
      return { text: xml.replace(/<[^>]+>/g, ' '), method: 'docx-xml' };
    } catch { return { text: '', method: 'docx-failed' }; }
  }
  return { text: '', method: 'unsupported-' + ext };
}

// ---------- CamScan-style image -> PDF ----------
// Paper bounding-box crop (bright, non-warm mask like camscan.py), then
// white-balance/contrast enhance, full A4 page PDF. No perspective warp in
// JS; bbox crop + enhance is the serverless equivalent.
async function imageToPdf(buf) {
  const sharp = require('sharp');
  const { PDFDocument } = require('pdf-lib');
  const rotated = await sharp(buf).rotate().toBuffer();
  const meta = await sharp(rotated).metadata();
  // small copy for mask analysis
  const SW = 400;
  const small = await sharp(rotated).resize({ width: SW }).raw().toBuffer({ resolveWithObject: true });
  const { data, info } = small;
  const ch = info.channels;
  let minX = info.width, maxX = -1, minY = info.height, maxY = -1;
  // row/col paper-pixel counts; paper = bright and not warm-brown
  const colCount = new Array(info.width).fill(0);
  const rowCount = new Array(info.height).fill(0);
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const i = (y * info.width + x) * ch;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const v = Math.max(r, g, b), s = v - Math.min(r, g, b);
      const warm = (r - b) > 25;
      const paper = ((v > 150 && s < 45 && !warm) || (v > 215 && s < 70 && !warm) ||
                     (v > 140 && s < 90 && b >= r - 15));
      if (paper) { colCount[x]++; rowCount[y]++; }
    }
  }
  const colThresh = info.height * 0.25, rowThresh = info.width * 0.25;
  for (let x = 0; x < info.width; x++) if (colCount[x] > colThresh) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); }
  for (let y = 0; y < info.height; y++) if (rowCount[y] > rowThresh) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  let crop = null;
  if (maxX > minX && maxY > minY) {
    const sx = meta.width / info.width, sy = meta.height / info.height;
    const pad = 0.01;
    const left = Math.max(0, Math.floor((minX / info.width - pad) * meta.width));
    const top = Math.max(0, Math.floor((minY / info.height - pad) * meta.height));
    const width = Math.min(meta.width - left, Math.ceil(((maxX - minX) / info.width + 2 * pad) * meta.width));
    const height = Math.min(meta.height - top, Math.ceil(((maxY - minY) / info.height + 2 * pad) * meta.height));
    // only crop if it actually removes a border but keeps most of the frame
    if (width > meta.width * 0.4 && height > meta.height * 0.4 &&
        (width < meta.width * 0.99 || height < meta.height * 0.99)) {
      crop = { left, top, width, height };
    }
  }
  let pipe = sharp(rotated);
  if (crop) pipe = pipe.extract(crop);
  const jpg = await pipe.resize({ width: 1700, withoutEnlargement: true })
    .normalize().sharpen().jpeg({ quality: 84 }).toBuffer();
  const pdf = await PDFDocument.create();
  const embedded = await pdf.embedJpg(jpg);
  const page = pdf.addPage([595.28, 841.89]); // A4
  const scale = Math.min(page.getWidth() / embedded.width, page.getHeight() / embedded.height);
  const w = embedded.width * scale, h = embedded.height * scale;
  page.drawImage(embedded, { x: (page.getWidth() - w) / 2, y: (page.getHeight() - h) / 2, width: w, height: h });
  const bytes = await pdf.save();
  return { pdf: Buffer.from(bytes), cropMethod: crop ? 'bbox-crop' : 'full-frame' };
}

// ---------- main review ----------
async function review(id, fileKey, meta) {
  const [hashesDoc, coursesDoc, summaryDoc, additions] = await Promise.all([
    fetchJson('verified/hashes.json', { hashes: [] }),
    fetchJson('verified/courses.json', { courses: {} }),
    fetchJson('verified/papers-summary.json', { papers: [] }),
    fetchJson('verified/additions.json', []),
  ]);
  const hashes = new Set(hashesDoc.hashes || []);
  const courses = coursesDoc.courses || {};
  const summary = summaryDoc.papers || [];
  const adds = Array.isArray(additions) ? additions : [];
  for (const e of adds) if (e.sha256) hashes.add(e.sha256);

  const fileRes = await fetch(`${R2_PUBLIC}/${fileKey.split('/').map(encodeURIComponent).join('/')}`);
  if (!fileRes.ok) return { status: 'error', error: `cannot fetch pending file (${fileRes.status})` };
  const buf = Buffer.from(await fileRes.arrayBuffer());
  if (buf.length > MAX_FILE_BYTES) return { status: 'doubtful', reason: 'file too large', paper: {}, entered: pickEntered(meta) };
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  if (hashes.has(sha256)) return { status: 'duplicate', sha256 };

  const fname = meta.originalName || fileKey.split('/').pop();
  const ext = (fname.split('.').pop() || '').toLowerCase();
  const { text, method, error: textError } = await extractText(buf, ext);
  const paper = parseHeader(text, courses);

  const enteredCode = String(meta.courseCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const code = paper.courseCode || paper.titleCourseCode || '';
  const codeSource = paper.courseCode ? 'printed-code' : (paper.titleCourseCode ? 'printed-title' : '');
  const exam = paper.examType || normExam(meta.examType);
  const session = paper.session || normSession(meta.session);
  let year = paper.year || (parseInt(meta.year, 10) || null);
  const thisYear = new Date().getUTCFullYear();
  if (year && !(year >= 2000 && year <= thisYear + 1)) year = null;

  const corrections = [];
  if (code && enteredCode && code !== enteredCode) corrections.push(`course ${enteredCode}->${code} (paper wins)`);
  if (paper.examType && !['', paper.examType].includes(normExam(meta.examType))) corrections.push(`exam ${meta.examType}->${paper.examType} (paper wins)`);
  if (paper.session && !['', paper.session].includes(normSession(meta.session))) corrections.push(`session ${meta.session}->${paper.session} (paper wins)`);
  if (paper.year && !['', String(paper.year)].includes(String(meta.year || ''))) corrections.push(`year ${meta.year}->${paper.year} (paper wins)`);

  const reasons = [];
  if (!code) reasons.push('no printed course code/title recognized in paper header');
  if (code && !(code in courses)) reasons.push(`printed code ${code} not in known catalogue`);
  if (['CS2012', 'CL2012'].includes(enteredCode) && code !== enteredCode) reasons.push('entered CS2012/CL2012 but paper does not print that code');
  if (!exam) reasons.push('exam type not found in paper or entry');
  if (!session || !year) reasons.push('session/year not found in paper or entry');
  if (text.replace(/\s/g, '').length < 40) reasons.push(`could not read paper text (${method})`);

  if (code && exam && session && year && !reasons.length) {
    const slot = [...summary, ...adds].filter(e =>
      e.courseCode === code && normExam(e.examType) === exam &&
      normSession(e.session) === session && Number(e.year) === year &&
      Boolean(e.hasSolution) === Boolean(paper.hasSolution));
    for (const e of slot) {
      if (e.size && Math.abs(e.size - buf.length) <= Math.max(2048, 0.05 * e.size)) {
        reasons.push(`near-duplicate: ${code} ${exam} ${session} ${year} already in library with similar size`);
        break;
      }
    }
  }

  if (reasons.length) {
    return { status: 'doubtful', sha256, reason: reasons.join('; '), paper,
             entered: pickEntered(meta), textMethod: method, textError };
  }

  // Clear: prepare publishable file (images -> CamScan PDF)
  let publishName = fname, pdfBase64 = null, cropMethod = '';
  if (['jpg', 'jpeg', 'png', 'webp'].includes(ext)) {
    const out = await imageToPdf(buf);
    cropMethod = out.cropMethod;
    pdfBase64 = out.pdf.toString('base64');
    publishName = fname.replace(/\.[^.]+$/, '.pdf');
  }
  const safe = publishName.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(-100) || 'paper.pdf';
  const titleCourse = courses[code] || meta.courseTitle || code;
  const entry = {
    id: `upload-${id}`, courseCode: code, courseTitle: titleCourse,
    title: `${titleCourse} ${exam} ${session} ${year}`.trim(),
    examType: exam, session, year,
    fileType: safe.split('.').pop().toLowerCase(),
    hostedPath: `papers/verified/${id}/${safe}`,
    resourceType: 'paper', aliases: [titleCourse],
    hasSolution: Boolean(paper.hasSolution),
    sha256, source: 'student-upload',
    verifiedBy: `auto-vercel (${codeSource}, ${method}${cropMethod ? ', camscan:' + cropMethod : ''})`,
    corrections,
    uploadedAt: meta.submittedAt || '',
    publishedAt: new Date().toISOString(),
    size: pdfBase64 ? Buffer.byteLength(pdfBase64, 'base64') : buf.length,
  };
  return { status: 'publish', sha256, entry, safeName: safe, pdfBase64, paper, corrections, textMethod: method, textError };
}

function pickEntered(meta) {
  return { courseCode: meta.courseCode, examType: meta.examType, session: meta.session, year: meta.year };
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST only' });
  const secret = String(req.headers['x-process-secret'] || '');
  const digest = crypto.createHash('sha256').update(secret).digest('hex');
  if (!secret || digest !== SECRET_SHA256) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const { id, fileKey, meta } = req.body || {};
  if (!id || !fileKey || !String(fileKey).startsWith(`pending/${id}/`)) {
    return res.status(400).json({ ok: false, error: 'id/fileKey required' });
  }
  try {
    const verdict = await review(String(id), String(fileKey), meta || {});
    return res.status(200).json({ ok: true, ...verdict });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e && e.message || e) });
  }
};
module.exports.review = review;
module.exports.config = { maxDuration: 60 };
