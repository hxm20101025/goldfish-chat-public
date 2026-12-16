'use strict';

/**
 * 人物档案「小事」× 艾宾浩斯遗忘曲线 的双向同步。
 *
 * 以前档案里的 notes 只是一组静态字符串：不会衰减、不会复习、
 * 也看不出「还记不记得」。这个模块把每一条小事都登记进遗忘曲线
 * （kind='note'、scope='person'），于是：
 *
 *   · 档案页能按曲线显示每条小事的保留率 / 状态 / 下次复习时间；
 *   · 到点会被复习拉高强度，跌破遗忘线会真的「想不起来」——
 *     曲线归档时档案里同步删掉（嘴上忘了、小本本也不留）；
 *   · 从遗忘区「捡回来」时，档案里也跟着恢复。
 *
 * 档案 notes 仍然是「显示顺序」的唯一事实来源（最多 12 条）；
 * 曲线负责的是「记多牢」。两边用文本相似度对齐（sameMemory）。
 */
const { sameMemory, clarityLabel } = require('./ebbinghaus');
const { noteLimitOf } = require('./profiles');

const NOTE_KIND = 'note';

/**
 * 小事的类别标记 → 遗忘曲线权重：
 *   【大事】3（刻骨铭心，留最久）／【玩笑】1（别放心上，很快淡忘）／没标 2（普通小事）。
 * 模型归纳时会给每条小事标类别（src/profiler.js tagNote），手写的没标按小事算。
 */
function noteImportance(text) {
  const s = String(text || '');
  if (s.startsWith('【大事】')) return 3;
  if (s.startsWith('【玩笑】')) return 1;
  return 2;
}

/** 这个人在曲线里的定位 uid：有真实 uid 用 uid，手动档（没 uid）用档案 id */
function uidKeyOf(person) {
  if (!person) return '';
  return String(person.uid || person.id || '').slice(0, 120);
}

/**
 * 把档案里的每一条小事同步进遗忘曲线。
 *
 *   · notes 里有的 → curve.remember（已存在算一次自然复习）；
 *   · 曲线里有、notes 里没有的（被手动删了）→ 归档（reason='note-sync'）；
 *   · 名字变了顺手把曲线里的旧名字改过来。
 * @returns {{added:number, reviewed:number, archived:number}}
 */
function syncNotesToCurve({ profileBook, curve, person, logger = null } = {}) {
  if (!curve || !person) return { added: 0, reviewed: 0, archived: 0 };
  const uidKey = uidKeyOf(person);
  if (!uidKey) return { added: 0, reviewed: 0, archived: 0 };
  const notes = Array.isArray(person.notes) ? person.notes : [];
  let added = 0;
  let reviewed = 0;

  for (const text of notes) {
    const clean = String(text || '').trim();
    if (!clean) continue;
    const existed = curve.items.some((it) => it.kind === NOTE_KIND && it.uid === uidKey && sameMemory(it.text, clean));
    const out = curve.remember({
      text: clean,
      kind: NOTE_KIND,
      importance: noteImportance(clean),
      uid: uidKey,
      name: person.name || '',
      key: person.id || '',
      source: 'profile',
      scope: 'person',
      via: '人物档案',
      // 【2026-11-22 用户问「为什么会自动复习」/「保存也算」】
      // 以前这里没传 natural，于是每次保存档案都等于把全部小事重新「说了一遍」，
      // 而小事的复习间隔算出来只有 0.45~0.68 分钟（被 clamp 到 5 分钟下限），
      // 「到复习点」永远成立 → 点一次保存 = 上百条小事集体复习一遍、强度整体拉高。
      // 实测：一次保存让 177 条小事涨了复习次数（最大强度 ×2.92）。
      // 档案同步只是「把已有的东西再写一遍」，不该当成她真的又想起来了，
      // 所以标 natural=false：只对齐字段，不动记忆强度和复习时间。
      // 真正的「到点复习」只留给聊天里又提起这件事（remember 默认 natural=true）。
      natural: false,
    });
    if (!out) continue;
    if (out.duplicate) reviewed += 1;
    else if (!existed) added += 1;
  }

  // 曲线里的孤儿（档案里已经没有这条了）→ 归档，别让删除过的还在脑子里
  let archived = 0;
  for (const it of curve.items.slice()) {
    if (it.kind !== NOTE_KIND) continue;
    const owner = it.uid === uidKey ? uidKey : (person.id && it.uid === person.id ? person.id : '');
    if (!owner) continue;
    if (!notes.some((n) => sameMemory(String(n || ''), it.text))) {
      curve.forget(it, 'note-sync');
      archived += 1;
    }
  }
  // 手动档后来对上真实 uid：用档案 id 存的旧小事条目作废，避免同一条显示两份
  if (person.uid && person.id && String(person.uid) !== String(person.id)) {
    for (const it of curve.items.slice()) {
      if (it.kind !== NOTE_KIND || it.uid !== person.id) continue;
      curve.forget(it, 'note-sync');
      archived += 1;
    }
  }
  if ((added || archived) && logger) {
    logger.info(`[小事] ${person.name || uidKey}：${added} 条进曲线、${archived} 条归档`);
  }
  return { added, reviewed, archived };
}

/**
 * 档案页要的「小事 × 曲线」明细：每条小事带保留率、状态、下次复习。
 * 只挑这个人名下 kind=note 的活跃条目；文本跟档案 notes 对齐不上也照列
 * （说明这条是曲线侧产生的，比如自动归纳后档案被手动清空）。
 */
function noteCurveDetails(curve, person, { at } = {}) {
  if (!curve || !person) return [];
  const uidKey = uidKeyOf(person);
  if (!uidKey) return [];
  const now = Number(at) || Date.now();
  const rows = curve.items
    .filter((it) => it.kind === NOTE_KIND && (it.uid === uidKey || (person.id && it.uid === person.id)))
    .map((it) => {
      const retention = curve.retentionOf(it, now);
      return {
        id: it.id,
        text: it.text,
        retention: Math.round(retention * 1000) / 1000,
        clarity: clarityLabel(retention),
        stability: Math.round(it.stability * 100) / 100,
        importance: it.importance,
        reps: it.reps,
        hits: it.hits,
        nextReviewInMs: Math.max(0, Number(it.nextReviewAt) - now),
        updatedAt: it.updatedAt,
      };
    })
    .sort((a, b) => b.retention - a.retention);
  return rows;
}

/** 这个人在遗忘曲线里的整体情况（档案页的「记忆概况」用） */
function personMemoryStats(curve, person, { at } = {}) {
  if (!curve || !person) return null;
  const uidKey = uidKeyOf(person);
  if (!uidKey) return null;
  const now = Number(at) || Date.now();
  const mine = curve.items.filter((it) => it.uid === uidKey || (person.id && it.uid === person.id));
  if (!mine.length) return { items: 0, notes: 0, avgRetention: 0, due: 0 };
  let sum = 0;
  let due = 0;
  for (const it of mine) {
    sum += curve.retentionOf(it, now);
    if (Number(it.nextReviewAt) <= now) due += 1;
  }
  return {
    items: mine.length,
    notes: mine.filter((it) => it.kind === NOTE_KIND).length,
    avgRetention: Math.round((sum / mine.length) * 100) / 100,
    due,
  };
}

/**
 * 曲线归档一条「小事」时 → 档案里同步删掉（onForget 钩子会调这里）。
 * 找不到对应的人就安静跳过（手动档还没对上号之类）。
 */
function onCurveForgetNote(profileBook, item) {
  if (!profileBook || !item || item.kind !== NOTE_KIND || !item.uid) return false;
  const person = profileBook.findForCurveUid
    ? profileBook.findForCurveUid(item.uid)
    : profileBook.find({ uid: item.uid });
  if (!person) return false;
  const before = (person.notes || []).length;
  person.notes = (person.notes || []).filter((n) => !sameMemory(String(n || ''), item.text));
  if (person.notes.length === before) return false;
  person.updatedAt = Date.now();
  profileBook.markDirty();
  return true;
}

/** 曲线恢复一条「小事」时 → 档案里也找回这一条（界面上「捡回来」） */
function onCurveRestoreNote(profileBook, item) {
  if (!profileBook || !item || item.kind !== NOTE_KIND || !item.uid) return false;
  const person = profileBook.findForCurveUid
    ? profileBook.findForCurveUid(item.uid)
    : profileBook.find({ uid: item.uid });
  if (!person) return false;
  const notes = person.notes || [];
  const text = String(item.text || '').trim();
  if (!text || notes.some((n) => sameMemory(String(n || ''), text))) return false;
  notes.push(text);
  person.notes = notes.slice(0, noteLimitOf(person.relation));
  person.updatedAt = Date.now();
  profileBook.markDirty();
  return true;
}

module.exports = {
  NOTE_KIND,
  noteImportance,
  uidKeyOf,
  syncNotesToCurve,
  noteCurveDetails,
  personMemoryStats,
  onCurveForgetNote,
  onCurveRestoreNote,
};
