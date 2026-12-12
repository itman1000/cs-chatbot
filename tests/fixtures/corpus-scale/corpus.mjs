// Build the bilingual Orimado Archive corpus using only Node's standard library.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const primary = 'GW-214';
const companions = ['GW-173', 'GW-328', 'GW-249', 'GW-406'];
export const scenarios = {
  N05: { count: 5, position: 3 },
  N20: { count: 20, position: 10 },
  N50: { count: 50, position: 25 },
  N100: { count: 100, position: 50 },
  L100: { count: 100, position: 50, similar: true },
  F100: { count: 100, position: 1, similar: true },
  E100: { count: 100, position: 100, similar: true },
  M100: { count: 100, position: 50, similar: true, missing: true },
};

const halls = [
  ['葦東', 'East Reed'], ['葦西', 'West Reed'], ['葦南', 'South Reed'], ['葦北', 'North Reed'],
  ['藺', 'Rush'], ['菅', 'Sedge'], ['榛', 'Hazel'], ['樫', 'Oak'], ['楡', 'Elm'],
  ['栃', 'Buckeye'], ['椋', 'Muku'], ['桐', 'Paulownia'], ['柊', 'Holly'], ['杉', 'Cedar'],
  ['檜', 'Cypress'], ['桂', 'Katsura'], ['楓', 'Maple'], ['柳', 'Willow'], ['栂', 'Hemlock'],
];
const contracts = [
  ['現行契約の個人標準', 'current Personal Standard'], ['現行契約のチーム標準', 'current Team Standard'],
  ['現行契約の個人プラス', 'current Personal Plus'], ['継続旧契約の個人標準', 'grandfathered Personal Standard'],
  ['現行契約のチームプラス', 'current Team Plus'],
];
const routes = [['環', 'Loop'], ['枝', 'Branch'], ['羽', 'Wing']];
const colours = [['黄', 'yellow'], ['緑', 'green'], ['青', 'blue']];

function branchGuide(index, lang, similar, extraRows) {
  const en = lang === 'en';
  const col = en ? 1 : 0;
  const hall = halls[Math.floor(index / contracts.length)][col] + (en ? ' Hall' : '館');
  const contract = contracts[index % contracts.length][col];
  const seq = String(index + 1).padStart(3, '0');
  const code = 'KJ-' + seq;
  const days = 4 + index % 15;
  const fee = 30 * (1 + index % 11);
  const route = routes[index % routes.length][col];
  const colour = colours[index % colours.length][col];
  let text;
  if (similar) {
    text = en
      ? `# ${hall} guide · ${contract} contract

## Export slips
For ${contract} contracts at ${hall} in Orimado Archive, export slips are kept for ${days} days from issue. Enter desk code ${code} on the retrieval form.

## Retrieving a copy
The fee for retrieving a copy of an export slip is ${fee} yen per slip. Use the registration number for verification.

## Bundle transfers
Use the ${route} route for a bundle transfer.`
      : `# ${hall}の利用案内　${contract}

## 書き出し控え
織窓アーカイブの${hall}で、${contract}を使う場合、書き出し控えの保存期間は発行から${days}日間です。取り出し票には窓口コード ${code} を記入します。

## 再取得
書き出し控えの再取得手数料は1件${fee}円です。照合には登録番号を使います。

## 束の移管
束の移管には「${route}」の経路を使います。`;
  } else {
    text = en
      ? `# ${hall} reading room · shelf ${seq}

## Display schedule
At ${hall} in Orimado Archive, reading shelf ${seq} displays a new set of colour samples every ${days} days. The shelf marker for this display is ${code}.

## Sample cards
The reading table holds ${fee} sample cards for the display. Staff record the colour and shelf number when they replenish the tray.

## Room guide
Follow the ${colour} line on the reading room floor to reach this shelf.`
      : `# ${hall}の閲覧室案内　見本棚${seq}

## 展示予定
織窓アーカイブの${hall}では、閲覧室の見本棚${seq}の色見本を${days}日ごとに入れ替えます。この棚の目印は ${code} です。

## 見本札
閲覧台には展示用の見本札を${fee}枚置きます。担当者は見本札を補充するときに色と棚番号を記録します。

## 館内の案内
見本棚までは閲覧室の床にある${colour}色の線に沿って進みます。`;
  }
  if (extraRows) {
    const lines = [en ? '## Shelf inventory' : '## 棚卸し記録'];
    for (let row = 1; row <= extraRows; row++) {
      const batch = seq + '-' + String(row).padStart(5, '0');
      const copies = 2 + (index + row) % 17;
      lines.push(en ? `Batch ${batch} at ${hall} contains ${copies} colour samples.`
        : `${hall}の棚卸し番号 ${batch} の色見本は${copies}枚です。`);
    }
    text += '\n\n' + lines.join('\n');
  }
  return { key: 'GW-' + (600 + index), text: text + '\n' };
}

export async function makeCorpus(lang, name, extraRows = 0) {
  const spec = Object.hasOwn(scenarios, name) && scenarios[name];
  if (!['ja', 'en'].includes(lang) || !spec || !Number.isSafeInteger(extraRows) || extraRows < 0 ||
      extraRows > 2000 || (extraRows && name !== 'L100')) throw Error('Invalid language, scenario or inventory size');
  async function core(key) {
    return { key, text: await readFile(new URL(lang + '/' + key + '.md', import.meta.url), 'utf8') };
  }
  const fixed = await Promise.all(companions.map(core));
  const others = Array.from({ length: spec.count - 5 }, (_, i) => branchGuide(i, lang, spec.similar, extraRows));
  // Keep companion documents distributed across the corpus, also at 5 documents.
  const ordered = [];
  for (let i = 0; i < fixed.length; i++) {
    ordered.push(fixed[i], ...others.slice(Math.floor(i * others.length / 4), Math.floor((i + 1) * others.length / 4)));
  }
  // Moving the target must preserve every other document's relative order.
  ordered.splice(spec.position - 1, 0, spec.missing
    ? { ...branchGuide(0, lang, false, 0), key: 'GW-890' } : await core(primary));
  return ordered.map(({ key, text }, index) => {
    const bytes = Buffer.byteLength(text);
    if (bytes > 256 * 1024) throw Error('Markdown file exceeds 256 KiB: ' + key);
    return { rank: index + 1, key, title: text.split('\n')[0].slice(2), filename: key + '.md', bytes,
      sha256: createHash('sha256').update(text).digest('hex'), text };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [lang, name, directory, rows = '0'] = process.argv.slice(2);
  if (!directory) throw Error('Usage: node corpus.mjs ja|en SCENARIO NEW_DIRECTORY [inventoryRows]');
  const docs = await makeCorpus(lang, name, Number(rows));
  await mkdir(directory); // Refuse to mix files from different conditions.
  await mkdir(join(directory, 'upload'));
  for (const doc of docs) await writeFile(join(directory, 'upload', doc.filename), doc.text);
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({
    lang, name, extraRows: Number(rows), documents: docs.map(({ text, ...entry }) => entry),
  }, null, 2) + '\n');
  console.log(name, lang, docs.length, 'documents;', docs.reduce((sum, doc) => sum + doc.bytes, 0), 'bytes');
}
