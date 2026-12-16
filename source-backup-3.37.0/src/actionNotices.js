'use strict';

/**
 * 动作失败返还（2026-12-07 t5 P0 假返还修复）。
 *
 * 事故：拍一拍 / 发朋友圈 / 加好友失败时，服务端只写一行 logger.info，
 * 主人手机上**一个字都收不到** —— 网页点了「拍一拍<示例用户名>」，桥接报
 * 「打不开会话「<示例用户名>」」，用户等一晚上也没人告诉他。这就是「假返还」。
 *
 * 这里只做纯逻辑（文案 + 防刷屏判定），不碰 IO：
 *   - noticeTextFor(item)  —— 把 {kind,payload,note,status} 变成一句中文
 *   - NoticeDeduper        —— 同 kind + 同原因 5 分钟内只发一次
 *
 * 实际投递由 server.js 存进 data/action-notices.json，
 * 桥接每次 /api/act/take 时顺手领走并用现有 send_text 发给主人。
 */

/** 动作 → 中文动词（和 actions.KIND_LABEL 保持一致的口语版） */
const KIND_VERB = {
  poke: '拍拍',
  moments: '发朋友圈',
  friend: '加好友',
  accept: '同意好友申请',
  comment: '回朋友圈评论',
  'read-moments': '读朋友圈',
};

/** 默认防刷屏窗口：5 分钟 */
const DEFAULT_WINDOW_MS = 5 * 60 * 1000;

/** 动作对象（拍谁 / 加谁 / 发什么） */
function targetOf(item) {
  const p = (item && item.payload) || {};
  const raw = p.who || p.account || p.name || p.text || '';
  return String(raw).replace(/\s+/g, ' ').trim().slice(0, 30);
}

/** 失败原因（去掉桥接爱带的英文尾巴，只留中文可读部分） */
function reasonOf(item) {
  const note = String((item && item.note) || '').replace(/\s+/g, ' ').trim();
  if (!note) return '不知道哪儿卡住了';
  return note.slice(0, 80);
}

/**
 * 生成一句给主人看的中文失败通知。
 * @param {object} item 动作队列条目
 * @returns {string} 空串表示这条不该通知（不是失败 / 已经跳过）
 */
function noticeTextFor(item) {
  if (!item || item.status !== 'failed') return '';
  const verb = KIND_VERB[item.kind] || '这个动作';
  const who = targetOf(item);
  const target = who ? `「${who}」` : '';
  const why = reasonOf(item);
  return `${verb}${target}没成：${why}`;
}

/** 防刷屏：同 kind + 同原因在一个窗口内只放行一次 */
class NoticeDeduper {
  constructor({ windowMs = DEFAULT_WINDOW_MS, now = () => Date.now() } = {}) {
    this.windowMs = Math.max(0, Number(windowMs) || 0);
    this.now = now;
    this.last = new Map();   // key -> ts
  }

  /** 归一化原因：数字 / 随机 id 不算「不同原因」（否则每次都能刷屏） */
  static normalize(reason) {
    return String(reason || '')
      .replace(/[0-9a-fA-F]{8,}/g, '#')
      .replace(/\d+/g, '#')
      .slice(0, 60);
  }

  /** @returns {boolean} true = 可以发 */
  should(kind, reason, at) {
    const key = `${kind || ''}|${NoticeDeduper.normalize(reason)}`;
    const t = Number.isFinite(at) ? at : this.now();
    const prev = this.last.get(key);
    if (prev !== undefined && this.windowMs > 0 && t - prev < this.windowMs) return false;
    this.last.set(key, t);
    // 顺手清掉过期的，避免长跑进程里 Map 无限涨
    if (this.last.size > 200) {
      for (const [k, ts] of this.last) {
        if (this.windowMs > 0 && t - ts >= this.windowMs) this.last.delete(k);
      }
    }
    return true;
  }
}

module.exports = {
  KIND_VERB,
  DEFAULT_WINDOW_MS,
  targetOf,
  reasonOf,
  noticeTextFor,
  NoticeDeduper,
};
