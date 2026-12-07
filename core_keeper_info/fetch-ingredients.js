// fetch-ingredients.js
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const API_URL = 'https://core-keeper.fandom.com/api.php';
const PUBLIC_DIR = path.join(__dirname, 'public');
const IMG_DIR = path.join(PUBLIC_DIR, 'images');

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

// 從總覽頁提取所有連結標題（先排除明顯的裝備、礦物與系統頁面）
async function getAllLinksFromHub(hubTitle) {
  const res = await client.get('', {
    params: {
      action: 'query',
      titles: hubTitle,
      prop: 'links',
      plnamespace: 0,
      pllimit: 500,
      format: 'json'
    }
  });

  const pages = res.data?.query?.pages;
  if (!pages) return [];
  const page = Object.values(pages)[0];

  // 黑名單關鍵字：過濾掉釣竿、魚餌、礦石、錠、箱子與系統頁
  const excludeRegex = /(Rod|Bait|Ore|Bar|Chest|Scrap|Key|Ring|Necklace|Helm|Armor|Pants|Sword|Bow|Staff|Pickaxe|Shovel|Hoe|Watering Can|Merchant|Biome|Skill|Fishing|Gardening|Cooking|Food)$/i;

  return (page?.links || [])
    .map(l => l.title)
    .filter(title => !excludeRegex.test(title));
}

// 解析食材的屬性、Buff 與圖片（嚴格驗證是否為可烹飪食材）
function parseIngredientWikitext(wikitext, title, category) {
  if (!wikitext) return null;

  // 1. 檢查頁面底部的 Wiki 分類標籤，避免抓到裝備或礦物
  if (category === 'Fish') {
    const isFishCategory = /\[\[Category:Fish(?:\||\]\])/i.test(wikitext);
    const hasWaterOrCatchField = /\|\s*(?:water|biome|catch|fish)\s*=/i.test(wikitext);
    // 若既不在 Category:Fish，也沒有水域/釣魚欄位，直接排除
    if (!isFishCategory && !hasWaterOrCatchField) {
      return null;
    }
  }

  // 2. 抓取第一個資料模板區塊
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
          .replace(/<br\s*\/?>/gi, ', ')
          .trim();
      }
    }
    return null;
  };

  // 3. 嚴格檢查：無論是農作物或魚類，都必須有「飽食度(food)」或「回復生命(health)」欄位，才算可烹飪食材！
  const foodVal = getField(['food', 'hunger']);
  const healVal = getField(['health', 'health restored', 'healing']);
  const buffVal = getField(['buff', 'buffs', 'effect', 'effects', 'cooking effect']);
  const biomeVal = getField(['biome', 'location', 'water']);

  if (!foodVal && !healVal) {
    return null; // 礦物、釣竿、寶箱沒有 food/health 欄位，會在這裡被 100% 擋掉
  }

  let imageFile = getField(['image', 'icon', 'sprite', 'img']);
  if (imageFile) {
    imageFile = imageFile.replace(/^(?:File|Image):/i, '').trim();
  } else {
    const fileTagMatch = wikitext.match(/\[\[(?:File|Image):([^|\]]+\.(?:png|gif|jpg|jpeg))/i);
    imageFile = fileTagMatch ? fileTagMatch[1].trim() : `${title}.png`;
  }

  const rawBuffs = buffVal
    ? buffVal.split(/,|\/|\*/).map(b => b.trim()).filter(b => b && b !== '-' && b.toLowerCase() !== 'none')
    : [];

  return {
    imageFile,
    food: parseInt(foodVal, 10) || 10,
    healing: healVal || '+0 health',
    buffs: rawBuffs,
    biome: biomeVal || (category === 'Fish' ? '各生態域水域' : '耕種 / 採集'),
    rarity: getField(['rarity']) || 'Common'
  };
}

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
      if (!fs.existsSync(filePath)) {
        const imgRes = await axios.get(imgUrl, { responseType: 'stream' });
        await new Promise((resolve, reject) => {
          imgRes.data.pipe(fs.createWriteStream(filePath))
            .on('finish', resolve)
            .on('error', reject);
        });
      }
      return `./images/${saveAsName}`;
    } catch (err) {
      // 嘗試下一個候選檔名
    }
  }
  return '';
}

async function fetchCategoryFromHub(hubTitle, categoryLabel) {
  console.log(`正在從 "${hubTitle}" 提取純淨的 ${categoryLabel} 食材...`);
  const titles = await getAllLinksFromHub(hubTitle);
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
      const parsed = parseIngredientWikitext(wikitext, page.title, categoryLabel);
      if (!parsed) continue;

      const safeName = page.title.replace(/[^a-zA-Z0-9]/g, '_') + '.png';
      const localImagePath = await downloadWikiImage(parsed.imageFile, page.title, safeName);

      items.push({
        id: page.pageid,
        name: page.title,
        category: categoryLabel,
        food: parsed.food,
        healing: parsed.healing,
        buffs: parsed.buffs,
        biome: parsed.biome,
        rarity: parsed.rarity,
        image: localImagePath
      });
      process.stdout.write('.');
    }
  }
  console.log(`\n  -> 成功取得 ${items.length} 筆純淨 ${categoryLabel}`);
  return items;
}

async function main() {
  const crops = await fetchCategoryFromHub('Crops', 'Crops');
  const fish = await fetchCategoryFromHub('Fish', 'Fish');

  const combined = [...crops, ...fish];
  const uniqueIngredients = Array.from(new Map(combined.map(item => [item.id, item])).values());

  fs.writeFileSync(
    path.join(PUBLIC_DIR, 'ingredients.json'),
    JSON.stringify(uniqueIngredients, null, 2),
    'utf-8'
  );
  console.log(`\n完成！共儲存 ${uniqueIngredients.length} 筆純淨食材至 public/ingredients.json。`);
}

main().catch(err => {
  console.error('執行發生錯誤:', err.message);
});