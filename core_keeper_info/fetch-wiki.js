// fetch-wiki.js
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const API_URL = 'https://core-keeper.fandom.com/api.php';
const IMG_DIR = path.join(__dirname, 'public', 'images');

if (!fs.existsSync(IMG_DIR)) {
  fs.mkdirSync(IMG_DIR, { recursive: true });
}

const client = axios.create({
  baseURL: API_URL,
  timeout: 15000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) CoreKeeperEncyclopedia/1.0'
  }
});

// 1. 透過 embeddedin 直接找出所有套用特定模板的條目（最精準，零雜訊）
async function getPagesUsingTemplate(templateNames, limit = 100) {
  const titleSet = new Set();

  for (const tpl of templateNames) {
    const res = await client.get('', {
      params: {
        action: 'query',
        list: 'embeddedin',
        eititle: `Template:${tpl}`,
        einamespace: 0, // 只抓一般條目
        eilimit: limit,
        format: 'json'
      }
    });

    const list = res.data?.query?.embeddedin || [];
    list.forEach(item => titleSet.add(item.title));
  }

  return Array.from(titleSet);
}

// 2. 備援：若部分分類共用 Template:Item，從總覽頁取得「非導覽列」連結（不截斷前 120 筆）
async function getAllLinksFromHub(hubTitle) {
  const res = await client.get('', {
    params: {
      action: 'query',
      titles: hubTitle,
      prop: 'links',
      plnamespace: 0,
      pllimit: 500, // 一次抓滿最多 500 個連結，避免被導覽列佔滿
      format: 'json'
    }
  });

  const pages = res.data?.query?.pages;
  if (!pages) return [];
  const page = Object.values(pages)[0];
  return (page?.links || []).map(l => l.title);
}

// 解析任意資料模板（支援 {{Infobox ...}}、{{Weapon ...}}、{{Boss ...}}、{{Item ...}} 等）
function parseWikitext(wikitext, title) {
  if (!wikitext) return null;

  // 抓取第一個包含參數 (| key = value) 的主要模板區塊
  const templateMatch = wikitext.match(/\{\{[^{}|]+\n(?:\s*\|[\s\S]*?)\n\}\}/);
  if (!templateMatch) return null;

  const tplText = templateMatch[0];

  const getField = (keys) => {
    for (const key of keys) {
      const regex = new RegExp(`\\|\\s*${key}\\s*=\\s*([^\\n|\\}]+)`, 'i');
      const match = tplText.match(regex);
      if (match && match[1].trim()) {
        return match[1]
          .replace(/\[\[(?:[^|\]]*\|)?([^\]]+)\]\]/g, '$1')
          .replace(/\{\{[^}]+\}\}/g, '')
          .replace(/'''?/g, '')
          .replace(/<br\s*\/?>/gi, ' / ')
          .trim();
      }
    }
    return null;
  };

  // 取得圖片檔名
  let imageFile = getField(['image', 'icon', 'sprite', 'img']);
  if (imageFile) {
    imageFile = imageFile.replace(/^(?:File|Image):/i, '').trim();
  } else {
    const fileTagMatch = wikitext.match(/\[\[(?:File|Image):([^|\]]+\.(?:png|gif|jpg|jpeg))/i);
    imageFile = fileTagMatch ? fileTagMatch[1].trim() : `${title}.png`;
  }

  // 解析詳細數值欄位
  const stats = {};
  const potentialFields = [
    { label: '稀有度 (Rarity)', keys: ['rarity'] },
    { label: '類型 (Type)', keys: ['type', 'subtype', 'class', 'category'] },
    { label: '傷害 (Damage)', keys: ['damage', 'melee damage', 'range damage', 'magic damage'] },
    { label: '攻速 (Attack Speed)', keys: ['speed', 'attack speed', 'attacks per second'] },
    { label: '耐久度 (Durability)', keys: ['durability'] },
    { label: '生命值 (Health)', keys: ['health', 'hp'] },
    { label: '出沒生態域 (Biome)', keys: ['biome', 'location', 'spawn'] },
    { label: '飽食度 (Food)', keys: ['food', 'hunger'] },
    { label: '生命回復 (Health Restore)', keys: ['health restored', 'healing'] },
    { label: '生長時間 (Grow Time)', keys: ['grow time', 'growth'] },
    { label: '出售價格 (Sell Value)', keys: ['sell', 'value', 'price'] }
  ];

  for (const field of potentialFields) {
    const val = getField(field.keys);
    if (val && val !== '-' && val.toLowerCase() !== 'n/a') {
      stats[field.label] = val;
    }
  }

  // 萃取第一段純文字說明
  const cleanText = wikitext
    .replace(/\{\{[\s\S]*?\}\}/g, '')
    .replace(/\[\[(?:File|Image):[^\]]+\]\]/gi, '')
    .replace(/\[\[(?:[^|\]]*\|)?([^\]]+)\]\]/g, '$1')
    .replace(/'''?/g, '')
    .replace(/==+[^=]+==+/g, '')
    .split('\n')
    .map(line => line.trim())
    .find(line => line.length > 15 && !line.startsWith('|') && !line.startsWith('!'));

  return {
    imageFile,
    description: cleanText || '暫無詳細文字說明。',
    stats
  };
}

// 下載 Wiki 圖片
async function downloadWikiImage(fileName, itemTitle, saveAsName) {
  const candidates = [
    fileName.startsWith('File:') ? fileName : `File:${fileName}`,
    `File:${itemTitle}.png`,
    `File:${itemTitle} icon.png`
  ];

  for (const fileTitle of candidates) {
    try {
      const res = await client.get('', {
        params: {
          action: 'query',
          titles: fileTitle,
          prop: 'imageinfo',
          iiprop: 'url',
          format: 'json'
        }
      });

      const pages = res.data?.query?.pages;
      if (!pages) continue;

      const page = Object.values(pages)[0];
      const imgUrl = page?.imageinfo?.[0]?.url;
      if (!imgUrl) continue;

      const filePath = path.join(IMG_DIR, saveAsName);
      const imgRes = await axios.get(imgUrl, { responseType: 'stream' });
      await new Promise((resolve, reject) => {
        imgRes.data.pipe(fs.createWriteStream(filePath))
          .on('finish', resolve)
          .on('error', reject);
      });

      return `./images/${saveAsName}`;
    } catch (err) {
      // 嘗試下一個候選檔名
    }
  }
  return '';
}

async function fetchItemsByTitles(titles, categoryLabel, requireKeys = []) {
  const items = [];
  const chunkSize = 25;

  for (let i = 0; i < titles.length; i += chunkSize) {
    const chunk = titles.slice(i, i + chunkSize);
    const res = await client.get('', {
      params: {
        action: 'query',
        titles: chunk.join('|'),
        prop: 'revisions',
        rvprop: 'content',
        rvslots: 'main',
        redirects: 1,
        format: 'json'
      }
    });

    const pages = res.data?.query?.pages;
    if (!pages) continue;

    for (const page of Object.values(pages)) {
      if (page.missing !== undefined) continue;

      const wikitext = page.revisions?.[0]?.slots?.main?.['*'] || '';
      const parsed = parseWikitext(wikitext, page.title);
      if (!parsed) continue;

      // 若有指定必要欄位（例如從共用模板篩選農作物時），檢查是否符合
      if (requireKeys.length > 0) {
        const hasRequired = requireKeys.some(k => new RegExp(`\\|\\s*${k}\\s*=`, 'i').test(wikitext));
        if (!hasRequired) continue;
      }

      const safeName = page.title.replace(/[^a-zA-Z0-9]/g, '_') + '.png';
      const localImagePath = await downloadWikiImage(parsed.imageFile, page.title, safeName);

      items.push({
        id: page.pageid,
        name: page.title,
        category: categoryLabel,
        description: parsed.description,
        stats: parsed.stats,
        wikiUrl: `https://core-keeper.fandom.com/wiki/${encodeURIComponent(page.title.replace(/ /g, '_'))}`,
        image: localImagePath
      });
      process.stdout.write('.');
    }
  }
  console.log('');
  return items;
}

async function main() {
  let allData = [];

  // 1. 武器：直接抓取所有引用 Template:Weapon 或 Template:Infobox weapon 的條目
  console.log('正在抓取分類: Weapons...');
  let weaponTitles = await getPagesUsingTemplate(['Weapon', 'Infobox weapon', 'Infobox Weapon'], 150);
  if (weaponTitles.length === 0) {
    weaponTitles = await getAllLinksFromHub('Weapons');
  }
  const weapons = await fetchItemsByTitles(weaponTitles, 'Weapons', ['damage']);
  console.log(`  -> 成功建立 ${weapons.length} 筆武器資料`);
  allData = allData.concat(weapons);

  // 2. 首領：抓取所有引用 Template:Boss 或 Template:Infobox boss 的條目
  console.log('正在抓取分類: Bosses...');
  let bossTitles = await getPagesUsingTemplate(['Boss', 'Infobox boss', 'Infobox Boss'], 50);
  if (bossTitles.length === 0) {
    bossTitles = await getAllLinksFromHub('Bosses');
  }
  const bosses = await fetchItemsByTitles(bossTitles, 'Bosses', ['health', 'hp']);
  console.log(`  -> 成功建立 ${bosses.length} 筆首領資料`);
  allData = allData.concat(bosses);

  // 3. 農作物：從 Crops 總覽頁取得全部連結，並過濾出包含生長時間或食物屬性的條目
  console.log('正在抓取分類: Crops...');
  let cropTitles = await getPagesUsingTemplate(['Crop', 'Infobox crop', 'Plant'], 100);
  if (cropTitles.length === 0) {
    cropTitles = await getAllLinksFromHub('Crops');
  }
  const crops = await fetchItemsByTitles(cropTitles, 'Crops', ['grow', 'food', 'health', 'seed']);
  console.log(`  -> 成功建立 ${crops.length} 筆農作物資料`);
  allData = allData.concat(crops);

  // 依 ID 去重
  const uniqueData = Array.from(new Map(allData.map(item => [item.id, item])).values());

  fs.writeFileSync(
    path.join(__dirname, 'public', 'data.json'),
    JSON.stringify(uniqueData, null, 2),
    'utf-8'
  );
  console.log(`\n全部完成！共寫入 ${uniqueData.length} 筆去重後的精準資料至 public/data.json。`);
}

main().catch(err => {
  console.error('執行發生錯誤:', err.message);
});