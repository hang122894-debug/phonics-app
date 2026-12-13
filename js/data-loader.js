/**
 * Phonics Data Loader
 * 將 rules-master.json 轉換爲前端渲染所需的扁平化格式
 */

let phonicsData = {};
let phonicsCategories = [];

async function loadPhonicsData() {
    try {
        const response = await fetch('./data/rules-master.json', { cache: 'force-cache' });
        const rulesData = await response.json();

        // 提取分類信息
        phonicsCategories = rulesData.categories.map(cat => ({
            id: cat.id,
            name: cat.name_cn,
            desc: cat.name_en,
            order: cat.order
        }));

        // 按分類組織規則
        rulesData.rules.forEach(rule => {
            const catId = rule.category;
            if (!phonicsData[catId]) {
                phonicsData[catId] = [];
            }

            // 轉換爲前端期望的格式
            const patternData = {
                id: rule.id,
                // 對於有 graphemes 的規則使用第一個 grapheme，否則使用 sound.name_cn
                pattern: rule.graphemes && rule.graphemes.length > 0 
                    ? rule.graphemes[0] 
                    : (rule.sound?.name_cn || rule.id),
                // 對於沒有 IPA 的規則（如拼寫變化、音節類型），使用 name_en 作爲說明
                pronunciation: rule.sound?.ipa || rule.sound?.name_en || '',
                rule: rule.tts?.zh || '',
                ruleEn: rule.tts?.en || '',
                // 轉換 examples 爲 words 格式
                words: (rule.examples || []).map(ex => ({
                    word: ex.word,
                    breakdown: ex.breakdown,
                    highlight: ex.highlight,
                    tokenFlags: ex.tokenFlags || [],
                    syllables: ex.syllables || null,
                    meaning: ex.meaning || '',
                    sentence: ex.sentence || '',
                    sentence_cn: ex.sentence_cn || ''
                }))
            };

            phonicsData[catId].push(patternData);
        });

        console.log(`✅ Phonics 數據加載完成：${rulesData.rules.length} 條規則，${phonicsCategories.length} 個分類`);
        return true;
    } catch (error) {
        console.error('❌ 加載 Phonics 數據失敗:', error);
        return false;
    }
}

// 獲取分類列表
function getCategories() {
    return phonicsCategories.sort((a, b) => a.order - b.order);
}

// 獲取某分類下的所有規則
function getPatternsByCategory(categoryId) {
    return phonicsData[categoryId] || [];
}

// 獲取某規則的詳細信息（優先按 ruleId 精確匹配，解決同分類同字母多音規則如 y / th / oo 衝突）
function getPatternInfo(categoryId, pattern, ruleId) {
    const patterns = phonicsData[categoryId] || [];
    if (ruleId) {
        const byId = patterns.find(p => p.id === ruleId);
        if (byId) return byId;
    }
    return patterns.find(p => p.pattern === pattern);
}

// 導出到全局
window.loadPhonicsData = loadPhonicsData;
window.getCategories = getCategories;
window.getPatternsByCategory = getPatternsByCategory;
window.getPatternInfo = getPatternInfo;
