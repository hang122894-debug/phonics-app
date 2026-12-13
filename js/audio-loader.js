/**
 * 音頻加載器
 *
 * 優先順序：
 * 1. Bundle 模式：優先從 bundles/ 讀取真人語音 JSON（支援分類對應、IPA 同音素對應、單詞跨分組檢索）
 * 2. Web Speech API 後備：bundles/ 未收錄時自動降級至 speechSynthesis（組合音改讀代表單詞或近似拼讀音，絕不逐字母直讀 P-H）
 */

const AudioLoader = (function () {
    // 緩存已加載的 bundle JSON
    const bundleCache = new Map();
    const loadingBundles = new Map();

    // Web Audio API 與 HTMLAudioElement 雙引擎緩存
    let audioCtx = null;
    let currentSourceNode = null;
    let sharedAudio = null;
    const audioBufferCache = new Map();
    const blobUrlCache = new Map();

    const config = {
        bundlesPath: './bundles',
        audioPath: './audio',
        useBundles: false,
        preloadEnabled: true,
        bundleIndex: null
    };

    function getAudioContext() {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        if (!audioCtx) {
            try {
                audioCtx = new Ctx();
            } catch (e) {
                return null;
            }
        }
        return audioCtx;
    }

    function getSharedAudio() {
        if (!sharedAudio) {
            sharedAudio = new Audio();
            sharedAudio.setAttribute('playsinline', '');
        }
        return sharedAudio;
    }

    /**
     * 在使用者點擊事件同步堆疊內解鎖 Web Audio（不會與後續播放產生競態衝突）
     */
    function unlockAudioSync() {
        try {
            if ('audioSession' in navigator && navigator.audioSession) {
                navigator.audioSession.type = 'playback';
            }
        } catch (e) {}

        const ctx = getAudioContext();
        if (ctx && ctx.state === 'suspended') {
            ctx.resume().catch(() => {});
        }
    }

    function stopCurrent() {
        if (currentSourceNode) {
            try {
                currentSourceNode.onended = null;
                currentSourceNode.stop(0);
                currentSourceNode.disconnect();
            } catch (e) {}
            currentSourceNode = null;
        }
        if (sharedAudio) {
            sharedAudio.pause();
            try {
                sharedAudio.currentTime = 0;
            } catch (e) {}
        }
        if ('speechSynthesis' in window) {
            try {
                speechSynthesis.cancel();
            } catch (e) {}
        }
    }

    /**
     * 將 data URI 解碼為二進位陣列並自動偵測真實音頻格式（修正部分 bundle 標記 audio/mp3 但實際為 RIFF WAV 的問題）
     */
    function decodeDataUriBytes(dataUri) {
        if (!dataUri || !dataUri.startsWith('data:')) return null;
        const commaIdx = dataUri.indexOf(',');
        if (commaIdx === -1) return null;

        const meta = dataUri.slice(5, commaIdx);
        const base64 = dataUri.slice(commaIdx + 1);
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }

        let mime = meta.split(';')[0] || 'audio/mpeg';
        if (bytes.length >= 4) {
            // 'RIFF' -> WAV
            if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
                mime = 'audio/wav';
            } else if (bytes[0] === 0x4F && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
                // 'OggS' -> OGG
                mime = 'audio/ogg';
            } else if (mime === 'audio/mp3') {
                mime = 'audio/mpeg';
            }
        } else if (mime === 'audio/mp3') {
            mime = 'audio/mpeg';
        }

        return { bytes, mime };
    }

    function dataUriToBlobUrl(dataUri) {
        if (!dataUri || !dataUri.startsWith('data:')) return dataUri;
        if (blobUrlCache.has(dataUri)) return blobUrlCache.get(dataUri);

        try {
            const decoded = decodeDataUriBytes(dataUri);
            if (!decoded) return dataUri;
            const blobUrl = URL.createObjectURL(new Blob([decoded.bytes], { type: decoded.mime }));
            blobUrlCache.set(dataUri, blobUrl);
            return blobUrl;
        } catch (e) {
            return dataUri;
        }
    }

    /**
     * 檢查 bundles/index.json（不使用 force-cache，避免讀到舊快取導致誤判無 bundles）
     */
    let bundlesAvailabilityPromise = null;

    async function checkBundlesAvailable() {
        try {
            const res = await fetch(`${config.bundlesPath}/index.json`, { cache: 'no-cache' });
            if (!res.ok) {
                config.useBundles = false;
                config.bundleIndex = null;
                return false;
            }

            const index = await res.json();
            config.bundleIndex = index;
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

    // V2 分類 ID -> bundles/ 資料夾對應表
    const V2_TO_BUNDLE_CATEGORIES = {
        '01_alphabet_consonants': ['letters'],
        '02_vowels_short': ['letters', 'short_vowels'],
        '03_consonant_digraphs': ['consonant_blends'],
        '04_consonant_blends': ['consonant_blends'],
        '06_vce_magic_e': ['long_vowels'],
        '07_vowel_teams_long': ['long_vowels'],
        '08_r_controlled': ['r_controlled'],
        '09_vowel_teams_other': ['other_vowels']
    };

    // 軟音 C/G 與 Y 的音素對應表
    const SOFT_CG_Y_PATTERN_ALIASES = {
        'c': { category: 'letters', pattern: 's' },
        'g': { category: 'letters', pattern: 'j' },
        'y|/i:/': { category: 'long_vowels', pattern: 'ee' },
        'y|/iː/': { category: 'long_vowels', pattern: 'ee' },
        'y|/aɪ/': { category: 'long_vowels', pattern: 'i-e' },
        'y|/ɪ/': { category: 'letters', pattern: 'i' }
    };

    // 當個別組合音（如 ph、ie、ck、kn、wr、tch、dge、e_e 等）在 bundles/ 沒有獨立檔案時，按單一 IPA 音素對應至同音真人語音包
    const IPA_TO_BUNDLE = {
        '/f/': { category: 'letters', pattern: 'f' },
        '/v/': { category: 'letters', pattern: 'v' },
        '/k/': { category: 'letters', pattern: 'k' },
        '/g/': { category: 'letters', pattern: 'g' },
        '/n/': { category: 'letters', pattern: 'n' },
        '/m/': { category: 'letters', pattern: 'm' },
        '/r/': { category: 'letters', pattern: 'r' },
        '/w/': { category: 'letters', pattern: 'w' },
        '/l/': { category: 'letters', pattern: 'l' },
        '/s/': { category: 'letters', pattern: 's' },
        '/z/': { category: 'letters', pattern: 'z' },
        '/dʒ/': { category: 'letters', pattern: 'j' },
        '/tʃ/': { category: 'consonant_blends', pattern: 'ch' },
        '/ʃ/': { category: 'consonant_blends', pattern: 'sh' },
        '/θ/': { category: 'consonant_blends', pattern: 'th' },
        '/ŋ/': { category: 'consonant_blends', pattern: 'ng' },
        '/ŋk/': { category: 'consonant_blends', pattern: 'nk' },
        '/kw/': { category: 'letters', pattern: 'q' },
        '/ks/': { category: 'letters', pattern: 'x' },
        '/æ/': { category: 'letters', pattern: 'a' },
        '/ɛ/': { category: 'letters', pattern: 'e' },
        '/e/': { category: 'letters', pattern: 'e' },
        '/ɪ/': { category: 'letters', pattern: 'i' },
        '/ɑ/': { category: 'letters', pattern: 'o' },
        '/ɑː/': { category: 'letters', pattern: 'o' },
        '/ɒ/': { category: 'letters', pattern: 'o' },
        '/ʌ/': { category: 'letters', pattern: 'u' },
        '/eɪ/': { category: 'long_vowels', pattern: 'ai' },
        '/iː/': { category: 'long_vowels', pattern: 'ee' },
        '/aɪ/': { category: 'long_vowels', pattern: 'i-e' },
        '/oʊ/': { category: 'long_vowels', pattern: 'oa' },
        '/uː/': { category: 'long_vowels', pattern: 'oo' },
        '/juː/': { category: 'long_vowels', pattern: 'u-e' },
        '/ɔː/': { category: 'other_vowels', pattern: 'au' },
        '/ɔɪ/': { category: 'other_vowels', pattern: 'oi' },
        '/aʊ/': { category: 'other_vowels', pattern: 'ou' },
        '/ɑɹ/': { category: 'r_controlled', pattern: 'ar' },
        '/ɑːr/': { category: 'r_controlled', pattern: 'ar' },
        '/ɝ/': { category: 'r_controlled', pattern: 'er' },
        '/ɜːr/': { category: 'r_controlled', pattern: 'er' },
        '/ɔɹ/': { category: 'r_controlled', pattern: 'or' },
        '/ɔːr/': { category: 'r_controlled', pattern: 'or' }
    };

    // 當連同音素真人包都沒有時（例如雙輔音連讀 bl、br、st、詞尾 tion、le 等），自然拼讀近似音對照（若無代表單詞時使用）
    const PHONICS_APPROX_TTS = {
        'ph': 'fuh',
        'ie': 'eye',
        'ck': 'kuh',
        'kn': 'nuh',
        'wr': 'ruh',
        'mb': 'muh',
        'wh': 'wuh',
        'gh': 'fuh',
        'tch': 'chuh',
        'dge': 'juh',
        'qu': 'kwuh',
        'bl': 'bluh',
        'br': 'bruh',
        'cl': 'cluh',
        'cr': 'cruh',
        'dr': 'druh',
        'fl': 'fluh',
        'fr': 'fruh',
        'gl': 'gluh',
        'gr': 'gruh',
        'pl': 'pluh',
        'pr': 'pruh',
        'sc': 'skuh',
        'sk': 'skuh',
        'sl': 'sluh',
        'sm': 'smuh',
        'sn': 'snuh',
        'sp': 'spuh',
        'st': 'stuh',
        'sw': 'swuh',
        'tr': 'truh',
        'tw': 'twuh',
        'scr': 'skruh',
        'shr': 'shruh',
        'spl': 'spluh',
        'spr': 'spruh',
        'str': 'struh',
        'thr': 'thruh',
        'le': 'ull',
        'tion': 'shun',
        'sion': 'zhun',
        'ture': 'cher',
        'wor': 'wer'
    };

    function normalizeIpa(ipa) {
        if (!ipa) return '';
        const trimmed = String(ipa).trim();
        if (!trimmed.startsWith('/')) return '';
        return trimmed.replace(/:/g, 'ː');
    }

    function entryHasPattern(entry, fileName, pattern) {
        if (entry === true) return true;
        if (Array.isArray(entry)) return entry.includes(fileName) || entry.includes(pattern);
        if (entry && typeof entry === 'object') return !!entry[fileName] || !!entry[pattern];
        return false;
    }

    function resolveDirectBundleCategory(category, pattern) {
        const index = config.bundleIndex;
        if (!index || typeof index !== 'object' || !pattern) return null;

        const fileName = String(pattern).replace(/_/g, '-');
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

    /**
     * 解析 pattern 對應的真人語音 bundle：
     * 1. 軟音 C/G 與 Y 專用對應
     * 2. 直接存在於對應分類的 bundle（例如 oi -> other_vowels/oi.json）
     * 3. 按 IPA 音素對應同音真人語音包（例如 ph /f/ -> letters/f.json、ie /aɪ/ -> long_vowels/i-e.json）
     */
    function resolvePatternTarget(category, pattern, pronunciation) {
        const pStr = String(pattern || '');
        const pLower = pStr.toLowerCase();
        const normIpa = normalizeIpa(pronunciation);

        if (category === '10_soft_cg_y') {
            const alias = SOFT_CG_Y_PATTERN_ALIASES[`${pLower}|${normIpa}`]
                || SOFT_CG_Y_PATTERN_ALIASES[`${pLower}|${(pronunciation || '').trim()}`]
                || SOFT_CG_Y_PATTERN_ALIASES[pLower];
            if (alias && resolveDirectBundleCategory(alias.category, alias.pattern)) {
                return alias;
            }
        }

        const directCat = resolveDirectBundleCategory(category, pStr);
        if (directCat) {
            return { category: directCat, pattern: pStr };
        }

        if (normIpa && IPA_TO_BUNDLE[normIpa]) {
            const ipaTarget = IPA_TO_BUNDLE[normIpa];
            if (resolveDirectBundleCategory(ipaTarget.category, ipaTarget.pattern)) {
                return ipaTarget;
            }
        }

        return { category, pattern: pStr };
    }

    function isBundleAvailable(category, pattern) {
        return !!resolveDirectBundleCategory(category, pattern);
    }

    /**
     * 為單詞與例句尋找所有可能收錄該單詞真人錄音的 bundle 候選清單
     * （解決 v2 短元音 a/e/i/o/u 的單詞實際存放在 bundles/short_vowels/at.json、ed.json 等詞族包的問題）
     */
    function getWordBundleCandidates(category, pattern, wordLower) {
        const results = [];
        const seen = new Set();
        const index = config.bundleIndex;
        if (!index || typeof index !== 'object') return results;

        const addCandidate = (cat, pat) => {
            if (!cat || !pat) return;
            const fileName = String(pat).replace(/_/g, '-');
            if (!entryHasPattern(index[cat], fileName, pat)) return;
            const key = `${cat}/${fileName}`;
            if (!seen.has(key)) {
                seen.add(key);
                results.push({ category: cat, pattern: fileName });
            }
        };

        // 1. 當前規則直接對應的 bundle
        const directCat = resolveDirectBundleCategory(category, pattern);
        if (directCat) {
            addCandidate(directCat, pattern);
        }

        if (!wordLower) return results;

        // 2. 短元音詞族（例如 cat -> at, bed -> ed, pig -> ig, dog -> og, bug -> ug）
        if (wordLower.length >= 2 && Array.isArray(index.short_vowels)) {
            const rime2 = wordLower.slice(-2);
            if (index.short_vowels.includes(rime2)) {
                addCandidate('short_vowels', rime2);
            }
        }

        // 3. VCe 魔法 E（例如 cake -> a-e, bike -> i-e, home -> o-e, cute -> u-e）
        if (wordLower.length >= 3 && wordLower.endsWith('e')) {
            const v = wordLower[wordLower.length - 3];
            const c = wordLower[wordLower.length - 2];
            if ('aiou'.includes(v) && !'aeiou'.includes(c)) {
                addCandidate('long_vowels', `${v}-e`);
            }
        }

        // 4. 包含常見母音組 / R 控制 / 輔音組合（由長至短匹配）
        const groupOrder = ['other_vowels', 'long_vowels', 'r_controlled', 'consonant_blends'];
        const subMatches = [];
        for (const grp of groupOrder) {
            const list = index[grp];
            if (!Array.isArray(list)) continue;
            for (const pat of list) {
                if (!pat.includes('-') && wordLower.includes(pat)) {
                    subMatches.push({ grp, pat });
                }
            }
        }
        subMatches.sort((a, b) => b.pat.length - a.pat.length);
        for (const m of subMatches) {
            addCandidate(m.grp, m.pat);
        }

        // 5. 首字母包（例如 bat -> letters/b.json, apple -> letters/a.json）
        const firstChar = wordLower[0];
        if (firstChar >= 'a' && firstChar <= 'z') {
            addCandidate('letters', firstChar);
        }

        return results;
    }

    /**
     * 加載指定 bundle JSON
     */
    async function loadBundle(category, pattern) {
        const resolvedCategory = resolveDirectBundleCategory(category, pattern) || category;
        const fileName = String(pattern).replace(/_/g, '-');
        const key = `${resolvedCategory}/${fileName}`;

        if (bundleCache.has(key)) {
            return bundleCache.get(key);
        }
        if (loadingBundles.has(key)) {
            return loadingBundles.get(key);
        }

        const loadPromise = (async () => {
            try {
                const url = `${config.bundlesPath}/${resolvedCategory}/${fileName}.json`;
                const res = await fetch(url);
                if (!res.ok) {
                    throw new Error(`Bundle not found: ${url}`);
                }
                const bundle = await res.json();
                bundleCache.set(key, bundle);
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
     * 從 bundle 中解碼並播放音頻（優先使用 Web Audio API，失敗時自動回退至 HTMLAudioElement，確保真正播放成功才返回 true）
     */
    async function playFromBundle(bundle, audioKey) {
        if (!bundle || !bundle.audios || !bundle.audios[audioKey]) {
            return false;
        }

        const dataUri = bundle.audios[audioKey];
        stopCurrent();

        // 1. 優先使用已解鎖的 Web Audio API（不受非同步 fetch 後的 iOS 手勢超時限制）
        const ctx = getAudioContext();
        if (ctx) {
            try {
                if (ctx.state === 'suspended') {
                    await ctx.resume();
                }
                let audioBuffer = audioBufferCache.get(dataUri);
                if (!audioBuffer) {
                    const decoded = decodeDataUriBytes(dataUri);
                    if (decoded) {
                        const arrayBuf = decoded.bytes.buffer.slice(
                            decoded.bytes.byteOffset,
                            decoded.bytes.byteOffset + decoded.bytes.byteLength
                        );
                        audioBuffer = await ctx.decodeAudioData(arrayBuf);
                        audioBufferCache.set(dataUri, audioBuffer);
                    }
                }
                if (audioBuffer) {
                    const source = ctx.createBufferSource();
                    source.buffer = audioBuffer;
                    source.connect(ctx.destination);
                    currentSourceNode = source;
                    source.onended = () => {
                        if (currentSourceNode === source) {
                            currentSourceNode = null;
                        }
                    };
                    source.start(0);
                    return true;
                }
            } catch (e) {
                console.warn('Web Audio 解碼/播放回退至 HTMLAudio:', e);
            }
        }

        // 2. 後備：HTMLAudioElement + 正確 MIME Blob URL
        try {
            const audio = getSharedAudio();
            audio.onended = null;
            audio.onerror = null;
            audio.src = dataUriToBlobUrl(dataUri);
            await audio.play();
            return true;
        } catch (e) {
            console.warn('HTMLAudio 播放失敗:', e);
            return false;
        }
    }

    /**
     * 直接從獨立 MP3 文件播放（僅在未啟用 bundles 時使用）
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
                if (fallbackText) speakWithBrowser(fallbackText);
                finish(false);
            };
            audio.src = audioPath;

            const playPromise = audio.play();
            if (playPromise && typeof playPromise.catch === 'function') {
                playPromise.catch(() => {
                    if (fallbackText) speakWithBrowser(fallbackText);
                    finish(false);
                });
            }
        });
    }

    /**
     * 瀏覽器 Web Speech API 朗讀後備
     */
    function speakWithBrowser(text) {
        if (!text || !('speechSynthesis' in window)) return;
        try {
            stopCurrent();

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
     * 為缺失語音包的組合音決定 TTS 朗讀內容：
     * 絕不直接把雙字母/多字母組合（如 ph、ie、bl）丟給 TTS 讀成字母名（P-H），
     * 優先朗讀該規則的第一個代表單詞（如 phone、pie、black），或使用自然拼讀近似音。
     */
    function getPatternFallbackSpeech(pattern, pronunciation, representativeWord) {
        const pLower = String(pattern || '').trim().toLowerCase();
        if (representativeWord && String(representativeWord).trim()) {
            return String(representativeWord).trim();
        }
        if (PHONICS_APPROX_TTS[pLower]) {
            return PHONICS_APPROX_TTS[pLower];
        }
        // 單一英文字母仍可朗讀；若是多字母組合或概念名稱則避免逐字母拼讀
        if (/^[a-z]$/.test(pLower)) {
            return pLower;
        }
        return representativeWord || PHONICS_APPROX_TTS[pLower] || pLower;
    }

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
     * 播放規則/組合音發音
     */
    async function playPattern(category, pattern, pronunciation, representativeWord) {
        unlockAudioSync();
        await ensureBundlesChecked();

        const target = resolvePatternTarget(category, pattern, pronunciation);
        if (config.useBundles && target.category && target.pattern && isBundleAvailable(target.category, target.pattern)) {
            const bundle = await loadBundle(target.category, target.pattern);
            if (bundle && await playFromBundle(bundle, '_pattern')) {
                return;
            }
        }

        const fallbackSpeech = getPatternFallbackSpeech(pattern, pronunciation, representativeWord);
        const fileName = String(pattern || '').replace(/_/g, '-');
        await fallbackAudioOrTTS(`${config.audioPath}/patterns/${fileName}.mp3`, fallbackSpeech);
    }

    /**
     * 播放規則講解
     */
    async function playRule(category, pattern) {
        unlockAudioSync();
        await ensureBundlesChecked();

        if (config.useBundles && category && pattern && isBundleAvailable(category, pattern)) {
            const bundle = await loadBundle(category, pattern);
            if (bundle && await playFromBundle(bundle, '_rule')) {
                return;
            }
        }

        const fileName = String(pattern || '').replace(/_/g, '-');
        await fallbackAudioOrTTS(`${config.audioPath}/rules/${fileName}_rule.mp3`, getPatternFallbackSpeech(pattern));
    }

    /**
     * 播放學習技巧
     */
    async function playTip(category, pattern) {
        unlockAudioSync();
        await ensureBundlesChecked();

        if (config.useBundles && category && pattern && isBundleAvailable(category, pattern)) {
            const bundle = await loadBundle(category, pattern);
            if (bundle && await playFromBundle(bundle, '_tip')) {
                return;
            }
        }

        const fileName = String(pattern || '').replace(/_/g, '-');
        await fallbackAudioOrTTS(`${config.audioPath}/rules/${fileName}_tip.mp3`, getPatternFallbackSpeech(pattern));
    }

    /**
     * 播放單詞發音（自動跨相關 bundle 檢索真人錄音，找到即播，找不到才降級 TTS）
     */
    async function playWord(category, pattern, word) {
        unlockAudioSync();
        const wordLower = String(word || '').trim().toLowerCase();
        await ensureBundlesChecked();

        if (config.useBundles && wordLower) {
            const candidates = getWordBundleCandidates(category, pattern, wordLower);
            for (const cand of candidates) {
                const bundle = await loadBundle(cand.category, cand.pattern);
                if (bundle && bundle.audios && bundle.audios[wordLower]) {
                    if (await playFromBundle(bundle, wordLower)) {
                        return;
                    }
                }
            }
        }

        await fallbackAudioOrTTS(`${config.audioPath}/${wordLower}.mp3`, word);
    }

    function normalizeSentence(text) {
        return text.trim().replace(/\s+/g, ' ');
    }

    async function getSentenceHash(text) {
        if (!text) return null;
        const normalized = normalizeSentence(text);
        if (!('crypto' in window) || !window.crypto.subtle) return null;

        const data = new TextEncoder().encode(normalized);
        const hashBuffer = await window.crypto.subtle.digest('SHA-1', data);
        return Array.from(new Uint8Array(hashBuffer))
            .map(byte => byte.toString(16).padStart(2, '0'))
            .join('');
    }

    /**
     * 播放例句（自動跨相關 bundle 檢索真人例句錄音，找不到才降級 TTS）
     */
    async function playSentence(category, pattern, word, sentenceText) {
        unlockAudioSync();
        const wordLower = String(word || '').trim().toLowerCase();
        const sentenceHash = sentenceText ? await getSentenceHash(sentenceText) : null;

        await ensureBundlesChecked();
        if (config.useBundles) {
            const candidates = getWordBundleCandidates(category, pattern, wordLower);
            for (const cand of candidates) {
                const bundle = await loadBundle(cand.category, cand.pattern);
                if (!bundle || !bundle.audios) continue;
                if (sentenceHash && bundle.audios[sentenceHash]) {
                    if (await playFromBundle(bundle, sentenceHash)) return;
                }
                if (wordLower && bundle.audios[`${wordLower}_sentence`]) {
                    if (await playFromBundle(bundle, `${wordLower}_sentence`)) return;
                }
            }

            if (sentenceText || word) {
                speakWithBrowser(sentenceText || word);
            }
            return;
        }

        if (sentenceHash) {
            const played = await playFromFile(`${config.audioPath}/sentences/${sentenceHash}.mp3`);
            if (played) return;
        }
        if (wordLower) {
            const played = await playFromFile(`${config.audioPath}/sentences/${wordLower}.mp3`);
            if (!played && sentenceText) speakWithBrowser(sentenceText);
        } else if (sentenceText) {
            speakWithBrowser(sentenceText);
        }
    }

    /**
     * 播放拼讀音頻
     */
    async function playSpelling(category, pattern, word) {
        unlockAudioSync();
        const wordLower = String(word || '').trim().toLowerCase();
        await ensureBundlesChecked();

        if (config.useBundles && wordLower) {
            const candidates = getWordBundleCandidates(category, pattern, wordLower);
            for (const cand of candidates) {
                const bundle = await loadBundle(cand.category, cand.pattern);
                if (bundle && bundle.audios && bundle.audios[`${wordLower}_spelling`]) {
                    if (await playFromBundle(bundle, `${wordLower}_spelling`)) return;
                }
            }
        }

        await fallbackAudioOrTTS(`${config.audioPath}/spelling/${wordLower}.mp3`, word);
    }

    /**
     * 預加載當前規則對應的真人語音 bundle
     */
    async function preloadBundle(category, pattern, pronunciation) {
        if (!config.preloadEnabled) return;
        const ok = await ensureBundlesChecked();
        if (!ok || !config.useBundles) return;

        const target = resolvePatternTarget(category, pattern, pronunciation);
        if (target.category && target.pattern && isBundleAvailable(target.category, target.pattern)) {
            loadBundle(target.category, target.pattern);
        }
    }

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

    function clearCache() {
        bundleCache.clear();
        audioBufferCache.clear();
    }

    // 初始化時預先檢查 bundles 並載入瀏覽器語音清單
    ensureBundlesChecked();
    if ('speechSynthesis' in window) {
        speechSynthesis.getVoices();
        speechSynthesis.onvoiceschanged = () => speechSynthesis.getVoices();
    }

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

window.AudioLoader = AudioLoader;
