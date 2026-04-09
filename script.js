/* ═══════════════════════════════════════════════════════════════
   QuizPDF — script.js
   Vanilla JS · pdf.js (CDN) · localStorage
═══════════════════════════════════════════════════════════════ */

'use strict';

// ── pdf.js worker ─────────────────────────────────────────────
pdfjsLib.GlobalWorkerOptions.workerSrc =
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

// ── State ─────────────────────────────────────────────────────
let questions    = [];   // [{ question, options:[], correct:0 }]
let quizIndex    = 0;
let selected     = null; // index of chosen option
let answers      = [];   // array of chosen indices per question
let answered     = false;

const LS_KEY = 'quizpdf_questions';

// ── DOM refs ──────────────────────────────────────────────────
const uploadZone    = document.getElementById('upload-zone');
const pdfInput      = document.getElementById('pdf-input');
const progressText  = document.getElementById('progress-text');
const storedSession = document.getElementById('stored-session');
const storedCount   = document.getElementById('stored-count');
const errorBanner   = document.getElementById('error-banner');
const errorMsg      = document.getElementById('error-msg');

// ── Screen routing ────────────────────────────────────────────
function goTo(screenId) {
  document.querySelectorAll('.screen').forEach(s => {
    s.classList.remove('active');
  });
  const target = document.getElementById('screen-' + screenId);
  if (target) target.classList.add('active');
  window.scrollTo(0, 0);
}

// ── Error helpers ──────────────────────────────────────────────
function showError(msg) {
  errorMsg.textContent = msg;
  errorBanner.classList.remove('hidden');
}
function hideError() {
  errorBanner.classList.add('hidden');
}

// ═══════════════════════════════════════════════════════════════
// 1. PDF UPLOAD
// ═══════════════════════════════════════════════════════════════

uploadZone.addEventListener('dragover', e => {
  e.preventDefault();
  uploadZone.classList.add('dragover');
});
uploadZone.addEventListener('dragleave', () => uploadZone.classList.remove('dragover'));
uploadZone.addEventListener('drop', e => {
  e.preventDefault();
  uploadZone.classList.remove('dragover');
  const file = e.dataTransfer.files[0];
  if (file && file.type === 'application/pdf') handleFile(file);
  else showError('Please drop a valid PDF file.');
});

pdfInput.addEventListener('change', () => {
  if (pdfInput.files[0]) handleFile(pdfInput.files[0]);
});

async function handleFile(file) {
  hideError();
  setLoading(true, 'Reading PDF…');

  try {
    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;

    let fullText = '';
    const totalPages = pdf.numPages;

    for (let p = 1; p <= totalPages; p++) {
      setLoading(true, `Extracting page ${p} of ${totalPages}…`);
      const page = await pdf.getPage(p);
      const content = await page.getTextContent();

      // Group text items by approximate Y position (same line)
      const lineMap = {};
      content.items.forEach(item => {
        const y = Math.round(item.transform[5]);
        if (!lineMap[y]) lineMap[y] = [];
        lineMap[y].push(item.str);
      });

      // Sort lines top-to-bottom (descending Y in PDF coords)
      const sortedYs = Object.keys(lineMap).map(Number).sort((a, b) => b - a);
      const pageText = sortedYs.map(y => lineMap[y].join(' ')).join('\n');
      fullText += pageText + '\n\n';
    }

    setLoading(true, 'Detecting MCQs…');
    const extracted = extractMCQs(fullText);

    if (extracted.length === 0) {
      setLoading(false);
      showError('No MCQs detected. Make sure questions are numbered and options follow A) B) C) D) format.');
      return;
    }

    questions = extracted;
    saveToStorage();
    renderPreview();
    setLoading(false);
    goTo('preview');

  } catch (err) {
    setLoading(false);
    showError('Failed to read PDF: ' + (err.message || 'Unknown error'));
    console.error(err);
  }
}

function setLoading(on, text = '') {
  if (on) {
    uploadZone.classList.add('loading');
    progressText.textContent = text;
  } else {
    uploadZone.classList.remove('loading');
    pdfInput.value = '';
  }
}

// ═══════════════════════════════════════════════════════════════
// 2. MCQ EXTRACTION
// ═══════════════════════════════════════════════════════════════

function extractMCQs(rawText) {
  // Normalize
  const text = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n');

  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

  // Patterns
  const OPTION_RE    = /^[\(\[]?([A-Da-d])[\)\].\-:]\s+(.+)/;
  const QUESTION_RE  = /^(?:Q(?:uestion)?\.?\s*)?\d+[.):\s]\s*\S/i;
  const NOISE_RE     = /^(?:page\s*\d+|\d+\s*$|www\.|https?:|©|all rights reserved|total\s+marks)/i;

  function classify(line) {
    if (NOISE_RE.test(line) || line.length < 3) return { type: 'skip' };
    const m = line.match(OPTION_RE);
    if (m) return { type: 'option', letter: m[1].toUpperCase(), text: m[2].trim() };
    if (QUESTION_RE.test(line)) return { type: 'question', text: line };
    return { type: 'continuation', text: line };
  }

  const results = [];
  let current = null;

  function flush() {
    if (!current) return;
    const opts = ['A','B','C','D'].map(l => current.options.get(l)).filter(Boolean);
    if (current.question && opts.length >= 2) {
      // Strip leading numbering from question text
      const qText = current.question.replace(/^(?:Q(?:uestion)?\.?\s*)?\d+[.):\s]\s*/i, '').trim();
      results.push({
        question: qText,
        options:  opts,
        correct:  0,   // default: first option is correct (user can edit)
      });
    }
    current = null;
  }

  for (const line of lines) {
    const cl = classify(line);
    switch (cl.type) {
      case 'question':
        flush();
        current = { question: cl.text, options: new Map() };
        break;
      case 'option':
        if (!current) break;
        // If A appears again after we have all 4, it's a new question block
        if (cl.letter === 'A' && current.options.size >= 4) {
          flush();
          // Edge case: carry nothing forward, let next question line handle it
          break;
        }
        current.options.set(cl.letter, cl.text);
        break;
      case 'continuation':
        if (current && current.options.size === 0) {
          current.question += ' ' + cl.text;
        }
        break;
      case 'skip':
      default:
        break;
    }
  }
  flush();
  return results;
}

// ═══════════════════════════════════════════════════════════════
// 3. PREVIEW SCREEN
// ═══════════════════════════════════════════════════════════════

function renderPreview() {
  const list = document.getElementById('questions-list');
  const countEl = document.getElementById('preview-count');
  countEl.textContent = questions.length + ' question' + (questions.length !== 1 ? 's' : '');

  list.innerHTML = '';

  questions.forEach((q, qi) => {
    const card = document.createElement('div');
    card.className = 'question-card';
    card.innerHTML = `
      <p class="qcard-num">Question ${qi + 1}</p>
      <textarea class="qcard-question" rows="2" 
        oninput="updateQuestion(${qi}, 'question', this.value)">${esc(q.question)}</textarea>
      <div class="qcard-options" id="opts-${qi}"></div>
    `;
    list.appendChild(card);
    renderOptionRows(qi);
  });
}

function renderOptionRows(qi) {
  const q = questions[qi];
  const container = document.getElementById('opts-' + qi);
  container.innerHTML = '';
  const letters = ['A','B','C','D'];

  q.options.forEach((opt, oi) => {
    const row = document.createElement('div');
    row.className = 'option-row';

    const toggleClass = oi === q.correct ? 'option-correct-toggle correct' : 'option-correct-toggle';

    row.innerHTML = `
      <span class="option-letter">${letters[oi] || oi}</span>
      <input class="option-text" type="text" value="${esc(opt)}"
        oninput="updateQuestion(${qi}, 'option', this.value, ${oi})">
      <button class="${toggleClass}" title="Mark as correct answer"
        onclick="setCorrect(${qi}, ${oi})"></button>
    `;
    container.appendChild(row);
  });
}

function updateQuestion(qi, field, value, oi) {
  if (field === 'question') {
    questions[qi].question = value;
  } else if (field === 'option') {
    questions[qi].options[oi] = value;
  }
  saveToStorage();
}

function setCorrect(qi, oi) {
  questions[qi].correct = oi;
  saveToStorage();
  renderOptionRows(qi);
}

function esc(str) {
  return String(str || '')
    .replace(/&/g,'&amp;')
    .replace(/</g,'&lt;')
    .replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;');
}

// ═══════════════════════════════════════════════════════════════
// 4. QUIZ MODE
// ═══════════════════════════════════════════════════════════════

function startQuiz() {
  if (!questions.length) return;
  quizIndex = 0;
  answers   = [];
  selected  = null;
  answered  = false;
  goTo('quiz');
  renderQuestion();
}

function renderQuestion() {
  const q   = questions[quizIndex];
  const pct = ((quizIndex) / questions.length) * 100;

  document.getElementById('quiz-progress-fill').style.width = pct + '%';
  document.getElementById('quiz-counter').textContent = (quizIndex + 1) + '/' + questions.length;
  document.getElementById('quiz-q-number').textContent = 'Question ' + (quizIndex + 1);
  document.getElementById('quiz-q-text').textContent = q.question;

  const grid = document.getElementById('options-grid');
  grid.innerHTML = '';
  const letters = ['A','B','C','D'];

  q.options.forEach((opt, oi) => {
    const btn = document.createElement('button');
    btn.className = 'option-btn';
    btn.innerHTML = `<span class="opt-key">${letters[oi]}</span><span>${esc(opt)}</span>`;
    btn.addEventListener('click', () => selectOption(oi));
    grid.appendChild(btn);
  });

  const nextBtn = document.getElementById('next-btn');
  nextBtn.disabled = true;
  nextBtn.textContent = quizIndex === questions.length - 1 ? 'See Results' : 'Next Question';

  selected  = null;
  answered  = false;
}

function selectOption(oi) {
  if (answered) return;
  answered = true;
  selected = oi;
  answers[quizIndex] = oi;

  const grid    = document.getElementById('options-grid');
  const buttons = grid.querySelectorAll('.option-btn');
  const correct = questions[quizIndex].correct;

  buttons.forEach((btn, i) => {
    btn.disabled = true;
    if (i === correct) {
      btn.classList.add('correct-ans');
    } else if (i === oi && oi !== correct) {
      btn.classList.add('wrong-ans');
    }
  });

  document.getElementById('next-btn').disabled = false;
}

function nextQuestion() {
  if (!answered) return;
  quizIndex++;
  if (quizIndex >= questions.length) {
    showResults();
    return;
  }
  renderQuestion();
}

// ═══════════════════════════════════════════════════════════════
// 5. RESULTS
// ═══════════════════════════════════════════════════════════════

function showResults() {
  goTo('result');

  const total   = questions.length;
  const correct = answers.filter((a, i) => a === questions[i].correct).length;
  const pct     = Math.round((correct / total) * 100);

  // Ring animation
  const circumference = 2 * Math.PI * 50; // r=50 → ~314
  const offset = circumference - (pct / 100) * circumference;
  const ring = document.getElementById('ring-fill');
  ring.style.strokeDasharray  = circumference;
  ring.style.strokeDashoffset = circumference;
  // Trigger reflow then animate
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      ring.style.strokeDashoffset = offset;
    });
  });

  // Color ring by score
  ring.className = 'ring-fill';
  if (pct >= 70) ring.classList.add('high');
  else if (pct < 40) ring.classList.add('low');

  document.getElementById('result-percent').textContent = pct + '%';
  document.getElementById('result-score').textContent = correct + ' / ' + total;

  let heading = 'Quiz Complete!';
  if (pct === 100)      heading = 'Perfect Score! 🎉';
  else if (pct >= 80)   heading = 'Great Work! 👏';
  else if (pct >= 60)   heading = 'Good Effort!';
  else if (pct >= 40)   heading = 'Keep Practicing!';
  else                  heading = 'Better Luck Next Time!';
  document.getElementById('result-heading').textContent = heading;

  // Breakdown
  const breakdown = document.getElementById('result-breakdown');
  breakdown.innerHTML = '';
  const letters = ['A','B','C','D'];

  questions.forEach((q, i) => {
    const userAns = answers[i];
    const isCorrect = userAns === q.correct;
    const card = document.createElement('div');
    card.className = 'rb-card ' + (isCorrect ? 'rb-correct' : 'rb-wrong');

    const userText    = userAns !== undefined ? q.options[userAns] : 'Not answered';
    const correctText = q.options[q.correct];

    card.innerHTML = `
      <p class="rb-q">${i + 1}. ${esc(q.question)}</p>
      ${isCorrect
        ? `<p class="rb-line rb-correct-line">✓ ${esc(correctText)}</p>`
        : `<p class="rb-line rb-wrong-line">✗ Your answer: ${esc(userText)}</p>
           <p class="rb-line rb-correct-line">✓ Correct: ${esc(correctText)}</p>`
      }
    `;
    breakdown.appendChild(card);
  });
}

function retakeQuiz() {
  startQuiz();
}

// ═══════════════════════════════════════════════════════════════
// 6. STORAGE
// ═══════════════════════════════════════════════════════════════

function saveToStorage() {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(questions));
  } catch (e) {
    console.warn('localStorage unavailable', e);
  }
}

function loadStored() {
  const raw = localStorage.getItem(LS_KEY);
  if (!raw) return;
  try {
    questions = JSON.parse(raw);
    renderPreview();
    goTo('preview');
  } catch (e) {
    clearStored();
  }
}

function clearStored() {
  localStorage.removeItem(LS_KEY);
  storedSession.classList.add('hidden');
  questions = [];
}

function checkStored() {
  const raw = localStorage.getItem(LS_KEY);
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.length > 0) {
      storedCount.textContent = parsed.length;
      storedSession.classList.remove('hidden');
    }
  } catch (e) {
    localStorage.removeItem(LS_KEY);
  }
}

// ═══════════════════════════════════════════════════════════════
// 7. DIALOG
// ═══════════════════════════════════════════════════════════════

function confirmExit() {
  document.getElementById('dialog-overlay').classList.remove('hidden');
}
function closeDialog() {
  document.getElementById('dialog-overlay').classList.add('hidden');
}
function exitQuiz() {
  closeDialog();
  goTo('preview');
}

// ═══════════════════════════════════════════════════════════════
// INIT
// ═══════════════════════════════════════════════════════════════

document.addEventListener('DOMContentLoaded', () => {
  goTo('upload');
  checkStored();

  // On touch devices, simplify the upload label (no drag-and-drop)
  if ('ontouchstart' in window || navigator.maxTouchPoints > 0) {
    const lbl = document.getElementById('upload-label');
    const sub = document.getElementById('upload-sub');
    if (lbl) lbl.textContent = 'Tap to choose a PDF';
    if (sub) sub.textContent = 'Opens your file picker';
  }
});
