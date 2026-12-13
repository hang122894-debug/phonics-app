/**
 * 音頻加載器
 * 
 * 支持兩種模式：
 * 1. Bundle 模式：從打包的 JSON 文件加載（優先）
 * 2. 直接模式：從單獨的 MP3 文件加載（回退）
 * 
 * 特性：
 * - 按需加載 bundle
 * - 自動緩存已加載的 bundle
 * - 支持預加載
 * - 平滑降級到瀏覽器 TTS
 */

const AudioLoader = (function () {
    // 緩存已加載的 bundle
    const bundleCache = new Map();

    // 當前正在加載的 bundle（避免重複請求）
    const loadingBundles = new Map();

    // 當前正在播放的音頻（單一共享實例，確保 iOS / 手機瀏覽器在非同步載入後仍可播放）
    let sharedAudio = null;
    let audioUnlocked = false;
    const blobUrlCache = new Map();
    const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

    // 正在播放的請求ID（用於防止重複播放）
    let currentPlayId = 0;

    // 正在加載的音頻（用於顯示加載狀態）
    const loadingAudios = new Set();

    // 配置
    const config = {
        bundlesPath: 'bundles',
        audioPath: 'audio',
        useBundles: false, // 默認關閉：僅在檢測到 bundles 可用時開啓
        preloadEnabled: true,
        bundleIndex: null
    };

    function getSharedAudio() {
        if (!sharedAudio) {
            sharedAudio = new Audio();
            sharedAudio.setAttribute('playsinline', '');
        }
        return sharedAudio;
    }

    /**
     * 必須在使用者點擊事件的同步堆疊內呼叫，以解鎖 iOS Safari / 手機瀏覽器音頻播放權限
     */
    function unlockAudioSync() {
        try {
            if ('audioSession' in navigator && navigator.audioSession) {
                navigator.audioSession.type = 'playback';
            }
        } catch (e) {}

        if (audioUnlocked) return;
        audioUnlocked = true;

        try {
            const audio = getSharedAudio();
            audio.src = SILENT_WAV;
            const p = audio.play();
            if (p && typeof p.then === 'function') {
                p.then(() => {
                    if (audio.src === SILENT_WAV) {
                        audio.pause();
                        audio.currentTime = 0;
                    }
                }).catch(() => {
                    audioUnlocked = false;
                });
            }
        } catch (e) {
            audioUnlocked = false;
        }
    }

    function dataUriToBlobUrl(dataUri) {
        if (!dataUri || !dataUri.startsWith('data:')) return dataUri;
        if (blobUrlCache.has(dataUri)) return blobUrlCache.get(dataUri);

        try {
            const commaIdx = dataUri.indexOf(',');
            if (commaIdx === -1) return dataUri;
            const meta = dataUri.slice(5, commaIdx);
            const base64 = dataUri.slice(commaIdx + 1);
            let mime = meta.split(';')[0] || 'audio/mpeg';
            if (mime === 'audio/mp3') mime = 'audio/mpeg';

            const binary = atob(base64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) {
                bytes[i] = binary.charCodeAt(i);
            }
            const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
            blobUrlCache.set(dataUri, blobUrl);
            return blobUrl;
        } catch (e) {
            return dataUri;
        }
    }

    /**
     * 停止當前正在播放的音頻
     */
    function stopCurrent() {
        if (sharedAudio) {
            sharedAudio.pause();
            try {
                sharedAudio.currentTime = 0;
            } catch (e) {}
        }
        // 同時取消瀏覽器 TTS
        if ('speechSynthesis' in window) {
            speechSynthesis.cancel();
        }
    }

    /**
     * 顯示加載狀態
     */
    function showLoadingState(elementSelector) {
        const element = document.querySelector(elementSelector);
        if (element) {
            element.classList.add('audio-loading');
        }
    }

    /**
     * 隱藏加載狀態
     */
    function hideLoadingState(elementSelector) {
        const element = document.querySelector(elementSelector);
        if (element) {
            element.classList.remove('audio-loading');
        }
    }

    /**
     * bundles 檢測（懶加載 + 只檢測一次）
     *
     * 目標：
     * - 沒有 bundles 時不產生 /bundles/... 404 噪音
     * - 有 bundles 時才啓用 bundle 加速
     */
    let bundlesAvailabilityPromise = null;

    async function checkBundlesAvailable() {
        try {
            const res = await fetch(`${config.bundlesPath}/index.json`, { cache: 'force-cache' });
            if (!res.ok) {
                config.useBundles = false;
                config.bundleIndex = null;
                return false;
            }

            const index = await res.json();
            config.bundleIndex = index;

            // 只有當 index 裏確實聲明瞭 bundles 時纔開啓
            config.useBundles = !!index && typeof index === 'object' && Object.keys(index).length > 0;
            return config.useBundles;
        } catch (e) {
            config.useBundles = false;
            config.bundleIndex = null;
            return false;
        }
    }

    async function ensureBundlesChecked() {
        if (!bundlesAvailabilityPromise) {
            bundlesAvailabilityPromise = checkBundlesAvailable();
        }
        return bundlesAvailabilityPromise;
    }

    const V2_TO_BUNDLE_CATEGORIES = {
        '01_alphabet_consonants': ['letters'],
        '02_vowels_short': ['short_vowels', 'letters'],
        '03_consonant_digraphs': ['consonant_blends'],
        '04_consonant_blends': ['consonant_blends'],
        '06_vce_magic_e': ['long_vowels'],
        '07_vowel_teams_long': ['long_vowels'],
        '08_r_controlled': ['r_controlled'],
        '09_vowel_teams_other': ['other_vowels']
    };

    function entryHasPattern(entry, fileName, pattern) {
        if (entry === true) return true;
        if (Array.isArray(entry)) return entry.includes(fileName) || entry.includes(pattern);
        if (entry && typeof entry === 'object') return !!entry[fileName] || !!entry[pattern];
        return false;
    }

    const SOFT_CG_Y_PATTERN_ALIASES = {
        'c': { category: 'letters', pattern: 's' },
        'g': { category: 'letters', pattern: 'j' },
        'y|/i:/': { category: 'long_vowels', pattern: 'ee' },
        'y|/iː/': { category: 'long_vowels', pattern: 'ee' },
        'y|/aɪ/': { category: 'long_vowels', pattern: 'i-e' },
        'y|/ɪ/': { category: 'letters', pattern: 'i' }
    };

    function resolvePatternTarget(category, pattern, pronunciation) {
        if (category === '10_soft_cg_y') {
            const pLower = (pattern || '').toLowerCase();
            const ipa = (pronunciation || '').trim();
            const alias = SOFT_CG_Y_PATTERN_ALIASES[`${pLower}|${ipa}`] || SOFT_CG_Y_PATTERN_ALIASES[pLower];
            if (alias) return alias;
        }
        return { category, pattern };
    }

    function resolveBundleCategory(category, pattern) {
        const index = config.bundleIndex;
        if (!index || typeof index !== 'object') return null;

        const fileName = pattern.replace('_', '-');
        const candidates = [];

        if (category && index[category]) candidates.push(category);
        const mapped = V2_TO_BUNDLE_CATEGORIES[category];
        if (mapped) {
            for (const c of mapped) {
                if (!candidates.includes(c)) candidates.push(c);
            }
        }

        for (const c of candidates) {
            if (entryHasPattern(index[c], fileName, pattern)) {
                return c;
            }
        }
        return null;
    }

    function isBundleAvailable(category, pattern) {
        return !!resolveBundleCategory(category, pattern);
    }


    /**
     * 加載指定 pattern 的 bundle
     */
    async function loadBundle(category, pattern) {
        const resolvedCategory = resolveBundleCategory(category, pattern) || category;
        const key = `${resolvedCategory}/${pattern}`;

        // 已緩存
        if (bundleCache.has(key)) {
            return bundleCache.get(key);
        }

        // 正在加載
        if (loadingBundles.has(key)) {
            return loadingBundles.get(key);
        }

        // 開始加載
        const loadPromise = (async () => {
            try {
                // pattern 中的 _ 在文件名中是 -（如 a_e -> a-e.json）
                const fileName = pattern.replace('_', '-');
                const url = `${config.bundlesPath}/${resolvedCategory}/${fileName}.json`;

                const res = await fetch(url);
                if (!res.ok) {
                    throw new Error(`Bundle not found: ${url}`);
                }

                const bundle = await res.json();
                bundleCache.set(key, bundle);
                // console.log(`📦 Bundle 已加載: ${key}`);
                return bundle;
            } catch (e) {
                console.warn(`Bundle 加載失敗: ${key}`, e);
                return null;
            } finally {
                loadingBundles.delete(key);
            }
        })();

        loadingBundles.set(key, loadPromise);
        return loadPromise;
    }

    /**
     * 從 bundle 中獲取音頻並播放
     */
    function playFromBundle(bundle, audioKey) {
        if (!bundle || !bundle.audios || !bundle.audios[audioKey]) {
            return false;
        }

        try {
            stopCurrent();

            const audio = getSharedAudio();
            audio.onended = null;
            audio.onerror = null;
            audio.src = dataUriToBlobUrl(bundle.audios[audioKey]);

            const playPromise = audio.play();
            if (playPromise && typeof playPromise.catch === 'function') {
                playPromise.catch(e => console.warn('播放失敗:', e));
            }
            return true;
        } catch (e) {
            console.warn('創建音頻失敗:', e);
            return false;
        }
    }

    /**
     * 直接從文件播放（回退模式）
     */
    function playFromFile(audioPath, fallbackText) {
        return new Promise((resolve) => {
            stopCurrent();

            const audio = getSharedAudio();
            const finish = (ok) => {
                audio.onended = null;
                audio.onerror = null;
                resolve(ok);
            };

            audio.onended = () => finish(true);
            audio.onerror = () => {
                if (fallbackText) {
                    speakWithBrowser(fallbackText);
                }
                finish(false);
            };
            audio.src = audioPath;

            const playPromise = audio.play();
            if (playPromise && typeof playPromise.catch === 'function') {
                playPromise.catch(() => {
                    if (fallbackText) {
                        speakWithBrowser(fallbackText);
                    }
                    finish(false);
                });
            }
        });
    }

    /**
     * 瀏覽器 TTS 回退
     */
    function speakWithBrowser(text) {
        if (!text || !('speechSynthesis' in window)) return;
        try {
            speechSynthesis.cancel();

            const utterance = new SpeechSynthesisUtterance(String(text));
            utterance.lang = 'en-US';
            utterance.rate = 0.85;

            const voices = speechSynthesis.getVoices();
            const englishVoice = voices.find(v => v.lang.startsWith('en') && v.name.includes('Female'))
                || voices.find(v => v.lang.startsWith('en'));
            if (englishVoice) {
                utterance.voice = englishVoice;
            }

            speechSynthesis.speak(utterance);
            if (speechSynthesis.paused) {
                speechSynthesis.resume();
            }
        } catch (e) {
            console.warn('TTS 朗讀失敗:', e);
        }
    }

    /**
     * 統一後備播放：已啟用 bundles 時直接用瀏覽器朗讀（避免無謂 404 與 iOS 手勢過期），否則嘗試 audio/ 目錄
     */
    async function fallbackAudioOrTTS(audioPath, fallbackText) {
        if (config.useBundles) {
            if (fallbackText) {
                speakWithBrowser(fallbackText);
            }
            return false;
        }
        return playFromFile(audioPath, fallbackText);
    }

    /**
     * 播放 pattern 發音
     */
    async function playPattern(category, pattern, pronunciation) {
        unlockAudioSync();
        // 嘗試 bundle 模式（僅當 index 聲明可用時才加載，避免 404）
        await ensureBundlesChecked();
        const target = resolvePatternTarget(category, pattern, pronunciation);
        if (config.useBundles && target.category && target.pattern && isBundleAvailable(target.category, target.pattern)) {
            const bundle = await loadBundle(target.category, target.pattern);
            if (bundle && playFromBundle(bundle, '_pattern')) {
                return;
            }
        }

        // 回退：直接從專門存寫真人錄音的文件夾加載，或直接使用瀏覽器 TTS
        const fileName = pattern.replace('_', '-');
        await fallbackAudioOrTTS(
            `${config.audioPath}/patterns/${fileName}.mp3`,
            pattern
        );
    }

    /**
     * 播放規則講解
     */
    async function playRule(category, pattern) {
        unlockAudioSync();
        // 嘗試 bundle 模式（僅當 index 聲明可用時才加載，避免 404）
        await ensureBundlesChecked();
        if (config.useBundles && category && pattern && isBundleAvailable(category, pattern)) {
            const bundle = await loadBundle(category, pattern);
            if (bundle && playFromBundle(bundle, '_rule')) {
                return;
            }
        }

        const fileName = pattern.replace('_', '-');
        await fallbackAudioOrTTS(`${config.audioPath}/rules/${fileName}_rule.mp3`, pattern);
    }

    /**
     * 播放學習技巧
     */
    async function playTip(category, pattern) {
        unlockAudioSync();
        // 嘗試 bundle 模式（僅當 index 聲明可用時才加載，避免 404）
        await ensureBundlesChecked();
        if (config.useBundles && category && pattern && isBundleAvailable(category, pattern)) {
            const bundle = await loadBundle(category, pattern);
            if (bundle && playFromBundle(bundle, '_tip')) {
                return;
            }
        }

        const fileName = pattern.replace('_', '-');
        await fallbackAudioOrTTS(`${config.audioPath}/rules/${fileName}_tip.mp3`, pattern);
    }

    /**
     * 播放單詞發音
     */
    async function playWord(category, pattern, word) {
        unlockAudioSync();
        const wordLower = word.toLowerCase();

        // 嘗試 bundle 模式（僅當 index 聲明可用時才加載，避免 404）
        await ensureBundlesChecked();
        if (config.useBundles && category && pattern && isBundleAvailable(category, pattern)) {
            const bundle = await loadBundle(category, pattern);
            if (bundle && playFromBundle(bundle, wordLower)) {
                return;
            }
        }

        await fallbackAudioOrTTS(
            `${config.audioPath}/${wordLower}.mp3`,
            word
        );
    }

    function normalizeSentence(text) {
        return text.trim().replace(/\s+/g, ' ');
    }

    async function getSentenceHash(text) {
        if (!text) {
            return null;
        }

        const normalized = normalizeSentence(text);
        if (!('crypto' in window) || !window.crypto.subtle) {
            return null;
        }

        const data = new TextEncoder().encode(normalized);
        const hashBuffer = await window.crypto.subtle.digest('SHA-1', data);
        return Array.from(new Uint8Array(hashBuffer))
            .map(byte => byte.toString(16).padStart(2, '0'))
            .join('');
    }

    /**
     * 播放例句
     */
    async function playSentence(category, pattern, word, sentenceText) {
        unlockAudioSync();
        const wordLower = (word || '').toLowerCase();
        const sentenceHash = sentenceText ? await getSentenceHash(sentenceText) : null;

        // 嘗試 bundle 模式（僅當 index 聲明可用時才加載，避免 404）
        await ensureBundlesChecked();
        if (config.useBundles && category && pattern && isBundleAvailable(category, pattern)) {
            const bundle = await loadBundle(category, pattern);
            if (bundle && sentenceHash && playFromBundle(bundle, sentenceHash)) {
                return;
            }
            if (bundle && wordLower && playFromBundle(bundle, `${wordLower}_sentence`)) {
                return;
            }
        }

        if (config.useBundles) {
            if (sentenceText || word) {
                speakWithBrowser(sentenceText || word);
            }
            return;
        }

        // 回退：從音頻目錄加載
        if (sentenceHash) {
            const played = await playFromFile(`${config.audioPath}/sentences/${sentenceHash}.mp3`);
            if (played) {
                return;
            }
        }

        if (wordLower) {
            const played = await playFromFile(`${config.audioPath}/sentences/${wordLower}.mp3`);
            if (!played && sentenceText) {
                speakWithBrowser(sentenceText);
            }
        } else if (sentenceText) {
            speakWithBrowser(sentenceText);
        }
    }


    /**
     * 播放拼讀音頻 (r-ai-n -> "r...ai...n...rain")
     */
    async function playSpelling(category, pattern, word) {
        unlockAudioSync();
        const wordLower = (word || '').toLowerCase();

        // 嘗試 bundle 模式（僅當 index 聲明可用時才加載，避免 404）
        await ensureBundlesChecked();
        if (config.useBundles && category && pattern && isBundleAvailable(category, pattern)) {
            const bundle = await loadBundle(category, pattern);
            if (bundle && playFromBundle(bundle, `${wordLower}_spelling`)) {
                return;
            }
        }

        await fallbackAudioOrTTS(
            `${config.audioPath}/spelling/${wordLower}.mp3`,
            word
        );
    }

    /**
     * 預加載 bundle（用於提前加載即將使用的內容）
     */
    function preloadBundle(category, pattern) {
        if (!config.preloadEnabled) return;

        // 預加載不觸發 bundles 檢測，避免無意義網絡請求
        if (!bundlesAvailabilityPromise) return;

        if (config.useBundles && category && pattern && isBundleAvailable(category, pattern)) {
            loadBundle(category, pattern);
        }
    }

    /**
     * 獲取緩存統計
     */
    function getCacheStats() {
        let totalSize = 0;
        bundleCache.forEach((bundle) => {
            totalSize += JSON.stringify(bundle).length;
        });

        return {
            bundleCount: bundleCache.size,
            totalSizeKB: Math.round(totalSize / 1024)
        };
    }

    /**
     * 清空緩存
     */
    function clearCache() {
        bundleCache.clear();
        console.log('Bundle 緩存已清空');
    }

    // 初始化：檢查 bundles（只做一次，結果寫入 config）
    ensureBundlesChecked();

    // 預加載語音列表
    // 初始化時預先加載語音列表並檢查 bundles
    ensureBundlesChecked();
    if ('speechSynthesis' in window) {
        speechSynthesis.getVoices();
        speechSynthesis.onvoiceschanged = () => speechSynthesis.getVoices();
    }

    // 導出 API
    return {
        playPattern,
        playRule,
        playTip,
        playWord,
        playSentence,
        playSpelling,
        preloadBundle,
        loadBundle,
        getCacheStats,
        clearCache,
        speakWithBrowser,
        stopCurrent,
        config
    };
})();

// 兼容全局訪問
window.AudioLoader = AudioLoader;

