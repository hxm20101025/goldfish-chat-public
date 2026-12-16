'use strict';

/**
 * 手动动作队列（actions）：网页上点一下，桥接端去微信里真的做。
 *
 * 为什么要有这一层：网页（server.js）和微信（examples/wechatauto_bridge.py）
 * 是两个进程，网页没法直接点微信的界面。所以网页只负责「排一个任务」，
 * 桥接端定时来取、做完回报。这样：
 *
 *   - 网页点完立刻有回执（queued），不用等十几秒的 UIA 操作；
 *   - 桥接不在线时任务不会丢，回来了接着做；
 *   - 同一种动作不会重复排队（去重靠 dedupeKey）。
 *
 * 任务形状：
 *   { id, kind, payload, status, note, createdAt, startedAt, finishedAt }
 *   kind: poke | moments | friend | accept
 *   status: pending | running | done | failed | skipped
 */

const fs = require('node:fs');
const path = require('node:path');
// 2026-12-07 P0：原子写（断电后 data/actions.json 被清零的事故）
const safeFile = require('./safeFile');

/** 手动能触发的动作 */
const ACTION_KINDS = ['poke', 'moments', 'friend', 'accept', 'comment', 'read-moments'];

/** 动作 → 中文名（控制台展示用） */
const KIND_LABEL = {
  poke: '拍一拍',
  moments: '发朋友圈',
  friend: '加好友',
  accept: '同意好友申请',
  comment: '回朋友圈评论',
  'read-moments': '读朋友圈',
};

/** 超过这么久还挂在 running 的任务视为掉线遗留，可以重排 */
const STALE_RUNNING_MS = 5 * 60 * 1000;
/** 队列里最多留这么多条历史（老的自动丢） */
const MAX_ITEMS = 120;

function nowId() {
  return `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 动作队列。文件不存在就是空队列。
 */
class ActionQueue {
  constructor({ file = '', logger = null, maxItems = MAX_ITEMS } = {}) {
    this.file = String(file || '');
    this.logger = logger;
    this.maxItems = maxItems;
    this.items = [];
    this.load();
  }

  load() {
    if (!this.file) return;
    const res = safeFile.readJsonStrict(this.file);
    if (!res.error && res.value) {
      const raw = res.value;
      const list = Array.isArray(raw) ? raw : Array.isArray(raw && raw.items) ? raw.items : [];
      this.items = list.filter((x) => x && ACTION_KINDS.includes(x.kind));
      return;
    }
    this.items = [];
    if (!res.exists) return;
    // 2026-12-07 P0：损坏不再静默吞掉（以前 catch → items=[]，队列悄悄清空）
    const bak = safeFile.readJsonStrict(this.file + '.bak');
    if (bak.exists && !bak.error && bak.value) {
      const raw = bak.value;
      const list = Array.isArray(raw) ? raw : Array.isArray(raw && raw.items) ? raw.items : [];
      this.items = list.filter((x) => x && ACTION_KINDS.includes(x.kind));
      this.logger && this.logger.warn('动作队列文件损坏，已从 actions.json.bak 恢复 ' + this.items.length + ' 条：' + this.file);
      try { this.save(); } catch { /* ignore */ }
      return;
    }
    this.logger && this.logger.warn('动作队列文件损坏且无备份，队列已清空（待办动作会丢失）：' + this.file + ' / ' + (res.error && res.error.message));
  }

  save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // 原子写：tmp + fsync + rename（以前原地覆盖，断电后文件会变成「长度不变、内容全 0」）
      safeFile.writeJsonAtomic(this.file, { items: this.items }, { backup: true });
    } catch (err) {
      this.logger && this.logger.warn('保存动作队列失败：' + (err && err.message));
    }
  }

  /** 排一条任务；同样的 dedupeKey 还有在跑的就直接复用 */
  push(kind, payload = {}) {
    if (!ACTION_KINDS.includes(kind)) throw new Error(`不认识的动作用：${kind}`);
    const dedupe = String(payload.dedupeKey || '');
    if (dedupe) {
      const live = this.items.find(
        (x) => x.kind === kind && x.dedupeKey === dedupe && (x.status === 'pending' || x.status === 'running'),
      );
      if (live) return { item: live, deduped: true };
    }
    const item = {
      id: nowId(),
      kind,
      payload,
      dedupeKey: dedupe,
      status: 'pending',
      note: '',
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
    };
    this.items.push(item);
    this.trim();
    this.save();
    return { item, deduped: false };
  }

  trim() {
    if (this.items.length <= this.maxItems) return;
    // 只丢已经结束的老任务，pending / running 一律留着
    const done = this.items.filter((x) => x.status !== 'pending' && x.status !== 'running');
    const keep = this.items.filter((x) => x.status === 'pending' || x.status === 'running');
    const room = Math.max(0, this.maxItems - keep.length);
    const keptDone = done.slice(Math.max(0, done.length - room));
    this.items = this.items.filter((x) => keep.includes(x) || keptDone.includes(x));
  }

  /** 桥接来取任务：把最老的 pending 标成 running 给它；顺带回收僵死的 running */
  take() {
    const now = Date.now();
    for (const x of this.items) {
      if (x.status === 'running' && now - Number(x.startedAt || 0) > STALE_RUNNING_MS) {
        x.status = 'pending';
        x.startedAt = 0;
        x.note = '上次执行超时，重排';
      }
    }
    const next = this.items.find((x) => x.status === 'pending');
    if (!next) {
      this.save();
      return null;
    }
    next.status = 'running';
    next.startedAt = now;
    this.save();
    return { id: next.id, kind: next.kind, payload: next.payload };
  }

  /** 桥接回报结果（2026-11-25 审计修复：只认 running→结束 的真实流转，防伪造回执刷计数） */
  finish(id, { ok = false, skipped = false, note = '' } = {}) {
    const item = this.items.find((x) => x.id === String(id));
    if (!item) return null;
    // 已结束的任务再回报一次：直接忽略（返回任务但不再改状态/计数），
    // 桥接重试或恶意重复 POST 都不会把「今天加了几个」刷上去
    if (item.status !== 'pending' && item.status !== 'running') return item;
    item.status = skipped ? 'skipped' : ok ? 'done' : 'failed';
    item.note = String(note || '').slice(0, 300);
    item.finishedAt = Date.now();
    this.save();
    return item;
  }

  /** 列出来（新的在前），可按状态过滤 */
  list({ status = '', limit = 30 } = {}) {
    let out = this.items.slice();
    if (status) {
      const want = String(status).split(',').map((s) => s.trim()).filter(Boolean);
      out = out.filter((x) => want.includes(x.status));
    }
    out.sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
    return out.slice(0, Math.max(1, limit));
  }

  counts() {
    const c = { pending: 0, running: 0, done: 0, failed: 0, skipped: 0 };
    for (const x of this.items) if (c[x.status] !== undefined) c[x.status] += 1;
    return c;
  }
}

module.exports = { ActionQueue, ACTION_KINDS, KIND_LABEL, STALE_RUNNING_MS };
