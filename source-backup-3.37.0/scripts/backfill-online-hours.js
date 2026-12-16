#!/usr/bin/env node
/**
 * 一次性回填「经常在线时段」（hourStats）。
 *
 * 为什么要它：`bumpHour()` 只在实时的「对她说的话」上累加，样本要攒到
 * MIN_ONLINE_SAMPLES = 8 条才会让 onlineHoursText() / isOnlineNow() 生效。
 * 结果是：明明已经聊了几百句，档案里的 hourStats 还是个位数，
 * 主动搭话挑时间这项功能一直空转。
 *
 * 做法：扫 data/store.json 里所有历史消息，按「谁说的 + 落在几点」重新统计，
 * 比档案里现有的数多就覆盖（旧的实时计数是这次统计的子集，不会丢信息）。
 *
 * 用法：
 *   node scripts/backfill-online-hours.js          # 只看，不写
 *   node scripts/backfill-online-hours.js --write  # 真写（先自动备份）
 */

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const storeFile = path.join(root, 'data', 'store.json');
const profileFile = path.join(root, 'data', 'profiles.json');
const write = process.argv.includes('--write');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function emptyHours() {
  return new Array(24).fill(0);
}

/** 把 store 里每个 (平台:uid) 的发言时段统计出来，顺带记住最后一个名字 */
function hoursFromStore(store) {
  const out = new Map();
  const names = new Map();
  const sessions = (store && store.sessions) || {};
  for (const [key, sess] of Object.entries(sessions)) {
    const platform = String(key).split(':')[0] || 'web';
    for (const m of (sess && sess.messages) || []) {
      if (!m || m.role !== 'user') continue;
      const uid = m.uid ? String(m.uid) : '';
      if (!uid) continue;
      const ts = Number(m.ts);
      if (!ts) continue;
      const id = `${platform}:${uid}`;
      let hs = out.get(id);
      if (!hs) {
        hs = emptyHours();
        out.set(id, hs);
      }
      const h = new Date(ts).getHours();
      hs[h] += 1;
      if (m.name) names.set(id, String(m.name).trim());
    }
  }
  return { hours: out, names };
}

function sum(arr) {
  return (arr || []).reduce((a, b) => a + (Number(b) || 0), 0);
}

function main() {
  if (!fs.existsSync(storeFile)) {
    console.error('找不到 data/store.json，先让鲸鲸跑一会儿再来');
    process.exit(1);
  }
  if (!fs.existsSync(profileFile)) {
    console.error('找不到 data/profiles.json');
    process.exit(1);
  }
  const store = readJson(storeFile);
  const book = readJson(profileFile);
  const people = (book && book.people) || {};
  const fromStore = hoursFromStore(store);
  const names = fromStore.names;

  const plan = [];
  for (const [id, hs] of fromStore.hours) {
    const total = sum(hs);
    if (!total) continue;
    const person = people[id];
    if (!person) {
      // 档案里还没这个人：只补名字，不新建（建档交给线上 observe()）
      plan.push({ id, name: names.get(id) || '', action: 'skip-no-profile', total, before: 0 });
      continue;
    }
    const before = sum(person.hourStats);
    if (total <= before) {
      plan.push({ id, name: person.name, action: 'keep', total, before });
      continue;
    }
    plan.push({ id, name: person.name, action: 'fill', total, before, hours: hs });
  }

  for (const row of plan.sort((a, b) => b.total - a.total)) {
    const tag = row.action === 'fill' ? '回填' : row.action === 'keep' ? '保留' : '跳过';
    console.log(`${tag}\t${String(row.before).padStart(4)} → ${String(row.total).padStart(4)}\t${row.id}\t${row.name || ''}`);
  }

  const fills = plan.filter((r) => r.action === 'fill');
  if (!fills.length) {
    console.log('\n没有需要回填的人。');
    return;
  }
  console.log(`\n需要回填 ${fills.length} 人。`);
  if (!write) {
    console.log('（只是预览，加 --write 才会写盘）');
    return;
  }

  const backup = profileFile + '.bak-' + Date.now();
  fs.copyFileSync(profileFile, backup);
  console.log('已备份：' + backup);

  for (const row of fills) {
    const person = people[row.id];
    person.hourStats = row.hours;
    person.updatedAt = Date.now();
  }
  book.savedAt = new Date().toISOString();
  const tmp = profileFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(book), 'utf8');
  fs.renameSync(tmp, profileFile);
  console.log('已写入 ' + profileFile);

  // 回填后按线上同一套规则预演一遍，确认「经常在线」这句真的能出文案了
  const P = require(path.join(root, 'src', 'profiles.js'));
  const { ProfileBook } = P;
  const tmpBook = new ProfileBook({ file: '', logger: null, config: (book.config || {}) });
  tmpBook.people = new Map(Object.entries(people).map(([id, p]) => [id, tmpBook.normalize(id, p)]));
  for (const row of fills) {
    const p = tmpBook.people.get(row.id);
    const text = P.onlineHoursText(p);
    console.log(`  ${row.id}\t${p.name}\t${text ? text : '（样本仍不够）'}\t现在在线=${P.isOnlineNow(p)}`);
  }
}

main();
