/**
 * Phonics V2 Core Engine
 * Handcrafted for Performance and Elegance
 */

const state = {
  currentCategory: null,
  currentPattern: null,
  currentRuleId: null,
  patterns: [],
  words: [],
  allWords: [],
  wordLimit: 15,
  currentWordIndex: 0,
  theme: localStorage.getItem('theme') || 'light',
  dataLoaded: false
};

const dom = {
  main: document.getElementById('main'),
  app: document.getElementById('app')
};

// --- Initializers ---
async function init() {
  initTheme();
  initRouter();

  // 不阻塞首屏：路由先渲染，數據後臺加載
  loadPhonicsData().then((ok) => {
    state.dataLoaded = ok;
    // 數據加載完成後刷新當前頁面（Home 統計 & Learn 列表）
    handleRoute();
  });
}

function initTheme() {
  document.documentElement.setAttribute('data-theme', state.theme);
}

function toggleTheme() {
  state.theme = state.theme === 'light' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', state.theme);
  localStorage.setItem('theme', state.theme);
}

// --- Router ---
function initRouter() {
  window.addEventListener('hashchange', handleRoute);
  handleRoute();
}

function handleRoute() {
  const hash = window.location.hash || '#/';
  const path = hash.split('/')[1] || 'home';

  // Update Nav Links
  document.querySelectorAll('.nav-link').forEach(link => {
    link.classList.toggle('active', link.getAttribute('href') === hash);
  });

  // Content Switching with simple fade effect
  dom.main.style.opacity = 0;
  setTimeout(() => {
    switch (path) {
      case 'home': renderHome(); break;
      case 'learn': renderLearn(); break;
      default: renderHome();
    }
    dom.main.style.opacity = 1;
  }, 150);
}

// --- Renderers ---

function renderHome() {
  const stats = state.dataLoaded ? `${getCategories().length} 個分類` : '加載中...';

  dom.main.innerHTML = `
        <section class="hero">
            <div class="container">
                <h1>自然拼讀，從零開始</h1>
                <p>系統學習 100+ 發音規則，掌握「見詞能讀、聽音能寫」的核心能力。適合英語初學者和教學工作者。</p>
                <div style="display: flex; gap: 1rem; justify-content: center; flex-wrap: wrap;">
                    <a href="#/learn" class="btn btn-primary">開始學習</a>
                    <a href="https://github.com/cocojojo5213/phonics-app" target="_blank" class="btn" style="border: 1px solid var(--border-soft)">GitHub</a>
                </div>
                
                <div class="category-grid" style="margin-top: 5rem; text-align: left;">
                    <div class="card">
                        <h3 style="margin-bottom: 0.5rem;">科學分類</h3>
                        <p style="font-size: 0.9rem; color: var(--text-muted)">16 大發音分類，從字母到音節，循序漸進。</p>
                    </div>
                    <div class="card">
                        <h3 style="margin-bottom: 0.5rem;">拼讀分解</h3>
                        <p style="font-size: 0.9rem; color: var(--text-muted)">每個單詞標註音素拆解，彩色高亮核心發音。</p>
                    </div>
                    <div class="card">
                        <h3 style="margin-bottom: 0.5rem;">真人發音</h3>
                        <p style="font-size: 0.9rem; color: var(--text-muted)">高質量語音合成，支持單詞和例句朗讀。</p>
                    </div>
                </div>
            </div>
        </section>
    `;
}

async function renderLearn() {
  if (!state.dataLoaded) {
    dom.main.innerHTML = `<div class="container" style="padding-top: 100px; text-align: center;">
            <p>正在加載數據...</p>
        </div>`;
    return;
  }

  dom.main.innerHTML = `
        <div class="container" style="padding-top: 40px;">
            <div style="margin-bottom: 3rem;">
                <h2 style="font-size: 2rem; margin-bottom: 0.5rem;">學習路徑</h2>
                <p style="color: var(--text-muted)">選擇一個發音分類，開始您的階梯式練習。</p>
            </div>
            
            <div class="category-grid" id="category-list">
                <!-- Loaded by JS -->
            </div>
            
            <div id="pattern-section" style="margin-top: 2rem; display:none;">
                <div id="pattern-list" class="pattern-box"></div>
                <div id="practice-container"></div>
            </div>
        </div>
    `;

  loadCategories();
}

function loadCategories() {
  const categories = getCategories();
  const container = document.getElementById('category-list');
  if (!container) return;

  container.innerHTML = categories.map(cat => `
        <div class="card" onclick="selectCategory('${escapeHtml(cat.id)}')">
            <h3 style="margin-bottom: 0.4rem;">${cat.name}</h3>
            <p style="font-size: 0.85rem; color: var(--text-muted)">${cat.desc}</p>
        </div>
    `).join('');
}

function selectCategory(catId) {
  state.currentCategory = catId;
  const patternSection = document.getElementById('pattern-section');
  patternSection.style.display = 'block';

  // Smooth scroll to patterns
  patternSection.scrollIntoView({ behavior: 'smooth', block: 'start' });

  const patterns = getPatternsByCategory(catId);
  const container = document.getElementById('pattern-list');

  if (patterns.length === 0) {
    container.style.display = 'none';
    document.getElementById('practice-container').innerHTML = `
            <div style="text-align: center; padding: 4rem; color: var(--text-muted);">
                該分類暫時沒有數據，請選擇其他分類練習。
            </div>
        `;
    return;
  }

  container.style.display = 'flex';
  container.innerHTML = patterns.map(p => {
    // 判斷是否是概念類規則（中文長文本 pattern）
    const isConceptChip = p.pattern.length > 4 || /[\u4e00-\u9fa5]/.test(p.pattern);
    return `
        <button class="pattern-chip ${isConceptChip ? 'concept-chip' : ''}" 
                data-rule-id="${escapeHtml(p.id)}"
                onclick="selectPattern('${escapeHtml(p.pattern)}', '${escapeHtml(p.id)}')">
            <span class="p-text">${p.pattern}</span>
            <span class="p-ipa">${p.pronunciation}</span>
        </button>
    `;
  }).join('');

  selectPattern(patterns[0].pattern, patterns[0].id);
}

function selectPattern(pattern, ruleId) {
  state.currentPattern = pattern;
  const pInfo = getPatternInfo(state.currentCategory, pattern, ruleId);
  state.currentRuleId = pInfo ? pInfo.id : (ruleId || null);

  document.querySelectorAll('#pattern-list .pattern-chip').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-rule-id') === state.currentRuleId);
  });

  state.allWords = (pInfo && pInfo.words) ? pInfo.words : [];
  state.currentWordIndex = 0;

  if (AudioLoader && typeof AudioLoader.preloadBundle === 'function') {
    AudioLoader.preloadBundle(state.currentCategory, pattern, pInfo ? pInfo.pronunciation : '');
  }

  renderPracticeAction(pInfo);
}

function nextWord() {
  if (state.currentWordIndex < state.allWords.length - 1) {
    state.currentWordIndex++;
    renderPracticeAction();
  }
}

function prevWord() {
  if (state.currentWordIndex > 0) {
    state.currentWordIndex--;
    renderPracticeAction();
  }
}

function renderPracticeAction(data) {
  const container = document.getElementById('practice-container');
  const pInfo = data || getPatternInfo(state.currentCategory, state.currentPattern, state.currentRuleId);
  if (!pInfo) return;

  const isConceptPattern = pInfo.pattern.length > 4 || /[\u4e00-\u9fa5]/.test(pInfo.pattern);


  const word = state.allWords[state.currentWordIndex];
  if (!word) {
    container.innerHTML = `<div class="card" style="margin-top:2rem">請選擇一個有效的發音模式</div>`;
    return;
  }

  container.innerHTML = `
        <div class="practice-stage">
            <!-- Header Info (Clickable for Real Human Voice) -->
             <div class="practice-header" onclick="app.playPattern()">
                 <div class="practice-pattern ${isConceptPattern ? 'is-concept' : ''}">${pInfo.pattern}</div>
                 <div class="practice-ipa">${pInfo.pronunciation}</div>
                 ${pInfo.pattern.toLowerCase() === 'qu' ? '<div class="practice-note">(Q 幾乎總是與 U 一起出現)</div>' : ''}
             </div>

            <!-- Flashcard Frame -->
            <div class="flashcard-wrapper">
                <button class="nav-btn prev" onclick="prevWord()" ${state.currentWordIndex === 0 ? 'disabled' : ''}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M15 18l-6-6 6-6"/></svg>
                </button>

                <div class="card flashcard active" id="current-flashcard" onclick="app.playWord('${escapeHtml(word.word)}')">
                     <div class="word-main">${formatWord(word.word, pInfo.pattern)}</div>
                    
                    ${word.breakdown ? `
                        <div class="breakdown-display">
                            ${formatBreakdown(word.breakdown, word.highlight, pInfo.pattern, word.tokenFlags)}
                        </div>
                    ` : ''}
                    
                    ${formatSyllables(word.syllables, word.word)}
                    
                     <div class="word-meaning">${word.meaning || ''}</div>
                    
                    ${word.sentence ? `
                        <div class="sentence-box" onclick="app.playSentence(event, '${escapeHtml(word.word)}', '${escapeHtml(word.sentence)}')">
                            <div class="sentence-en">${word.sentence}</div>
                            <div class="sentence-cn">${word.sentence_cn || ''}</div>
                            <div class="play-tag">🔊 點擊閱讀例句</div>
                        </div>
                    ` : ''}
                </div>

                <button class="nav-btn next" onclick="nextWord()" ${state.currentWordIndex === state.allWords.length - 1 ? 'disabled' : ''}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 18l6-6-6-6"/></svg>
                </button>
            </div>

            <div class="practice-actions" aria-label="練習操作">
                <button class="btn nav-action" onclick="prevWord()" ${state.currentWordIndex === 0 ? 'disabled' : ''}>上一詞</button>
                <button class="btn btn-primary nav-action" onclick="app.playWord('${escapeHtml(word.word)}')">播放單詞</button>
                ${word.sentence ? `<button class="btn nav-action" onclick="app.playSentence(event, '${escapeHtml(word.word)}', '${escapeHtml(word.sentence)}')">播放例句</button>` : ''}
                <button class="btn nav-action" onclick="nextWord()" ${state.currentWordIndex === state.allWords.length - 1 ? 'disabled' : ''}>下一詞</button>
            </div>

            <div class="practice-progress">
                ${state.currentWordIndex + 1} / ${state.allWords.length}
            </div>
            <div class="mobile-hint">
                左右滑動切換單詞
            </div>
        </div>
    `;

  initTouchEvents();
}

let touchStartX = 0;
let touchStartY = 0;
let isScrolling = null; // null: unknown, true: vertical scroll, false: horizontal swipe

function initTouchEvents() {
  const card = document.getElementById('current-flashcard');
  if (!card) return;

  // Use passive: false to allow e.preventDefault()
  card.addEventListener('touchstart', (e) => {
    touchStartX = e.touches[0].clientX;
    touchStartY = e.touches[0].clientY;
    isScrolling = null; // Reset state
  }, { passive: false });

  card.addEventListener('touchmove', (e) => {
    if (!touchStartX || !touchStartY) return;

    const touchCurrentX = e.touches[0].clientX;
    const touchCurrentY = e.touches[0].clientY;

    const diffX = touchStartX - touchCurrentX;
    const diffY = touchStartY - touchCurrentY;

    // Determine intent on first significant move
    if (isScrolling === null) {
      if (Math.abs(diffX) > Math.abs(diffY)) {
        isScrolling = false; // Intention is horizontal swipe
      } else {
        isScrolling = true; // Intention is vertical scroll
      }
    }

    // If decided it's a horizontal swipe, block vertical scroll
    if (isScrolling === false) {
      if (e.cancelable) {
        e.preventDefault();
      }
    }
  }, { passive: false });

  card.addEventListener('touchend', (e) => {
    if (isScrolling === false) {
      // Logic for horizontal swipe completion
      const touchEndX = e.changedTouches[0].clientX;
      handleSwipe(touchStartX, touchEndX);
    }

    // Reset
    touchStartX = 0;
    touchStartY = 0;
    isScrolling = null;
  }, { passive: false });
}

function handleSwipe(start, end) {
  const threshold = 50;
  if (start - end > threshold) {
    nextWord(); // Swipe Left (Next)
  } else if (end - start > threshold) {
    prevWord(); // Swipe Right (Prev)
  }
}

// 音素顏色配置 - 按類型固定顏色
const PHONEME_COLORS = {
  consonant: 'var(--phoneme-1)',  // 藍色 - 輔音
  vowel: 'var(--phoneme-2)',      // 綠色 - 元音
  digraph: 'var(--phoneme-4)',    // 紫色 - 字母組合
  focus: 'var(--phoneme-5)',      // 紅色 - 高亮
  silent: 'var(--slate-400)',     // 灰色 - 靜音
};

// 元音和 digraph 的識別
const VOWELS = ['a', 'e', 'i', 'o', 'u', 'y'];
const VOWEL_TEAMS = [
  'ai', 'ay', 'ee', 'ea', 'oa', 'ow', 'oi', 'oy', 'ou', 'au', 'aw', 'oo',
  'ie', 'ei', 'ue', 'ew', 'ey', 'ui', 'igh', 'eigh'
];
const CONSONANT_DIGRAPHS = [
  'sh', 'ch', 'th', 'wh', 'ph', 'ck', 'ng', 'nk', 'qu', 'wr', 'kn', 'mb', 'gn',
  'tch', 'dge', 'gh'
];
const R_CONTROLLED = ['ar', 'er', 'ir', 'or', 'ur'];
const DOUBLE_CONSONANTS = ['ll', 'ss', 'ff', 'zz', 'dd', 'tt', 'pp', 'nn', 'mm', 'bb', 'gg', 'cc', 'rr'];
const COMMON_ENDINGS = ['le', 'al', 'el', 'il', 'ol', 'ul', 'ing', 'ang', 'ong', 'ung', 'ink', 'ank', 'onk', 'unk', 'ed', 'es', 'tion', 'sion', 'ture'];

// 合併所有 digraphs
const DIGRAPHS = [...new Set([...VOWEL_TEAMS, ...CONSONANT_DIGRAPHS, ...R_CONTROLLED, ...DOUBLE_CONSONANTS, ...COMMON_ENDINGS])];

function formatWord(word, pattern, highlight) {
  // 簡單高亮模式（向後兼容）
  const regex = new RegExp(`(${escapeRegex(pattern)})`, 'gi');
  return word.replace(regex, `<span class="word-highlight">$1</span>`);
}

function formatBreakdown(breakdown, highlight, pattern, tokenFlags = []) {
  if (!breakdown) return '';

  const tokens = breakdown.split('|');
  const highlightValue = highlight?.value?.toLowerCase() || pattern?.toLowerCase() || '';
  const highlightType = highlight?.type || 'token';
  const highlightIndices = highlight?.indices || [];

  // 創建靜音索引 Set
  const silentIndices = new Set();
  if (tokenFlags && Array.isArray(tokenFlags)) {
    tokenFlags.forEach(flag => {
      if (flag.flag === 'silent') {
        silentIndices.add(flag.index);
      }
    });
  }

  return tokens.map((token, index) => {
    const tokenLower = token.toLowerCase();
    let isHighlight = false;
    let isSilent = silentIndices.has(index);

    // 檢查是否是高亮部分
    if (highlightType === 'split') {
      isHighlight = highlightIndices.includes(index);
    } else {
      isHighlight = highlightValue && tokenLower === highlightValue;
    }

    // 判斷音素類型並分配固定顏色
    let typeClass = 'phoneme-consonant';
    let color = PHONEME_COLORS.consonant;

    if (isSilent) {
      typeClass = 'phoneme-silent';
      color = PHONEME_COLORS.silent;
    } else if (isHighlight) {
      color = PHONEME_COLORS.focus;
    } else if (VOWEL_TEAMS.includes(tokenLower) || R_CONTROLLED.includes(tokenLower)) {
      typeClass = 'phoneme-digraph phoneme-vowel-team';
      color = PHONEME_COLORS.digraph;
    } else if (CONSONANT_DIGRAPHS.includes(tokenLower) || DOUBLE_CONSONANTS.includes(tokenLower)) {
      typeClass = 'phoneme-digraph';
      color = PHONEME_COLORS.digraph;
    } else if (VOWELS.includes(tokenLower)) {
      typeClass = 'phoneme-vowel';
      color = PHONEME_COLORS.vowel;
    } else if (COMMON_ENDINGS.includes(tokenLower)) {
      typeClass = 'phoneme-ending';
      color = PHONEME_COLORS.digraph;
    }

    return `<span class="phoneme ${typeClass} ${isHighlight ? 'phoneme-focus' : ''}" style="--phoneme-color: ${color}">${token}</span>`;
  }).join('<span class="phoneme-sep">·</span>');
}

// 音節顯示格式化
function formatSyllables(syllables, word) {
  // 防禦性檢查：必須是數組且有多個音節才顯示
  if (!syllables || !Array.isArray(syllables) || syllables.length <= 1) {
    return '';
  }

  // 將每個音節的 | 分隔符去掉，得到完整音節文本
  const syllableText = syllables.map(s => s.replace(/\|/g, '')).join(' · ');
  
  // 驗證：拼接後應該等於原單詞（忽略大小寫）
  const joined = syllables.map(s => s.replace(/\|/g, '')).join('');
  if (word && joined.toLowerCase() !== word.toLowerCase()) {
    console.warn(`音節劃分不匹配: ${word} vs ${joined}`);
  }

  return `<div class="syllables-display">音節劃分：${syllableText}</div>`;
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeHtml(str) {
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}


// --- Global App Object ---
window.app = {
  toggleTheme: toggleTheme,
  playPattern: () => {
    const pInfo = getPatternInfo(state.currentCategory, state.currentPattern, state.currentRuleId);
    const firstWord = pInfo && pInfo.words && pInfo.words.length > 0 ? pInfo.words[0].word : '';
    AudioLoader.playPattern(
      state.currentCategory,
      state.currentPattern,
      pInfo ? pInfo.pronunciation : '',
      firstWord
    );
  },
  playWord: (word) => {
    AudioLoader.playWord(state.currentCategory, state.currentPattern, word);
  },
  playSentence: (event, word, sentence) => {
    if (event) event.stopPropagation();
    AudioLoader.playSentence(state.currentCategory, state.currentPattern, word, sentence);
  }
};

// --- Start ---
window.onload = init;
