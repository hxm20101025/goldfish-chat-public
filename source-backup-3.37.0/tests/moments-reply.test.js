const test = require('node:test');
const assert = require('node:assert/strict');
const moments = require('../src/moments');

const MY_MOMENT = {
  tid: '15057631729822798568',
  username: 'wxid_me',
  nickname: '鲸鲸',
  text: '这周被问得最多的一句话是处不处。',
  isMine: true,
  comments: [
    { id: 1, username: 'wxid_urjt5ujvfczd22', nickname: 'L.', text: '那我呢', isMine: false },
    { id: 2, username: 'wxid_me', nickname: '鲸鲸', text: '这个我也想看', isMine: true },
  ],
};

const cfgOn = { enabled: true, replyChance: 1, replyMaxPerDay: 5 };

test('回复概率：默认 0.6，配置可改，超出范围夹回来', () => {
  const base = moments.normalizeMoments({});
  assert.equal(base.replyChance, 0.6, '默认六成概率回');
  assert.equal(base.replyMaxPerDay, 5, '默认一天最多回五条');
  assert.equal(moments.normalizeMoments({ moments: { replyChance: 0.2 } }).replyChance, 0.2);
  assert.equal(moments.normalizeMoments({ moments: { replyChance: 9 } }).replyChance, 1, '超过 1 夹到 1');
  assert.equal(moments.normalizeMoments({ moments: { replyChance: -3 } }).replyChance, 0, '负数夹到 0');
});

test('不是她自己发的朋友圈，一律不回', () => {
  const other = { ...MY_MOMENT, isMine: false };
  const r = moments.pickCommentsToReply(cfgOn, other);
  assert.equal(r.reply, false);
  assert.equal(r.reason, 'not_my_moment');
});

test('朋友圈功能关着就不回', () => {
  const r = moments.pickCommentsToReply({ ...cfgOn, enabled: false }, MY_MOMENT);
  assert.equal(r.reply, false);
  assert.equal(r.reason, 'disabled');
});

test('概率设成 0 就完全不回', () => {
  const r = moments.pickCommentsToReply({ ...cfgOn, replyChance: 0 }, MY_MOMENT);
  assert.equal(r.reply, false);
  assert.equal(r.reason, 'reply_off');
});

test('今天回够了就不再回', () => {
  const r = moments.pickCommentsToReply(cfgOn, MY_MOMENT, { repliedToday: 5 });
  assert.equal(r.reply, false);
  assert.equal(r.reason, 'daily_cap');
});

test('别人没评论就没什么可回的', () => {
  const lonely = { ...MY_MOMENT, comments: [{ id: 2, nickname: '鲸鲸', text: '自己的补充', isMine: true }] };
  const r = moments.pickCommentsToReply(cfgOn, lonely);
  assert.equal(r.reply, false);
  assert.equal(r.reason, 'nothing_to_reply');
});

test('自己发的不算候选，只回别人的', () => {
  const r = moments.pickCommentsToReply(cfgOn, MY_MOMENT);
  assert.equal(r.reply, true);
  assert.equal(r.targets.length, 1);
  assert.equal(r.targets[0].nickname, 'L.');
  assert.equal(r.targets[0].text, '那我呢');
});

test('已经回过的评论不再回', () => {
  const r = moments.pickCommentsToReply(cfgOn, MY_MOMENT, {
    repliedIds: new Set(['15057631729822798568:1']),
  });
  assert.equal(r.reply, false);
  assert.equal(r.reason, 'nothing_to_reply');
});

test('概率掷骰：全都没中就是不回', () => {
  // rng 恒返回 0.99，概率 0.6 时永远不中
  const r = moments.pickCommentsToReply({ ...cfgOn, replyChance: 0.6 }, MY_MOMENT, { rng: () => 0.99 });
  assert.equal(r.reply, false);
  assert.equal(r.reason, 'rolled_out');
  assert.ok(r.chance > 0 && r.chance <= 1);
});

test('概率掷骰：中了就回', () => {
  const r = moments.pickCommentsToReply({ ...cfgOn, replyChance: 0.6 }, MY_MOMENT, { rng: () => 0.1 });
  assert.equal(r.reply, true);
  assert.equal(r.targets.length, 1);
});

test('最多一次回两条，评论再多也不刷屏', () => {
  const many = {
    ...MY_MOMENT,
    comments: [
      { id: 1, nickname: 'A', text: '一', isMine: false },
      { id: 2, nickname: 'B', text: '二', isMine: false },
      { id: 3, nickname: 'C', text: '三', isMine: false },
    ],
  };
  const r = moments.pickCommentsToReply(cfgOn, many);
  assert.equal(r.reply, true);
  assert.equal(r.targets.length, 2, '最多两条');
});

test('状态文件跨天只清计数，回过哪些评论要留着', () => {
  const yesterday = moments.normalizeState({ day: '2000-01-01', count: 3, replyCount: 2, repliedIds: ['t:1'] });
  assert.equal(yesterday.count, 0, '今天还没发');
  assert.equal(yesterday.replyCount, 0, '今天还没回');
  assert.deepEqual(yesterday.repliedIds, ['t:1'], '回过谁不能忘，不然过零点又回一遍');
});

test('回复提示词：带上朋友圈正文和评论人，只说这一句', () => {
  const p = moments.buildReplyPrompt({
    persona: { name: '鲸鲸' },
    moment: MY_MOMENT,
    comment: { nickname: 'L.', text: '那我呢' },
  });
  assert.ok(p.system.includes('鲸鲸'), '要有名字');
  assert.ok(p.user.includes('这周被问得最多的一句话是处不处'), '要有朋友圈正文');
  assert.ok(p.user.includes('L.'), '要有评论人');
  assert.ok(p.user.includes('那我呢'), '要有评论内容');
  assert.ok(/一句话|5~30|只输出/.test(p.system), '要限定只回一句');
});

test('回复提示词：明确点出这次只回某一个人，不是回所有人', () => {
  const p = moments.buildReplyPrompt({
    persona: { name: '鲸鲸' },
    moment: MY_MOMENT,
    comment: { nickname: 'L.', text: '那我呢' },
  });
  // 朋友圈评论区不显示回复对象，只能靠文字上写清楚
  assert.ok(p.system.includes('「L.」'), '要点名是谁发的');
  assert.ok(/专门回 L\. 一个人|不是回所有人/.test(p.system), '要强调只回这一个人');
  assert.ok(/叫一下对方|让人一眼看出/.test(p.system), '要求里要带上称呼');
  assert.ok(p.user.includes('回 L. 一句'), '最后一句要指名道姓');
});

test('回复提示词：接在别人后面的评论，要点出对方在回谁', () => {
  const p = moments.buildReplyPrompt({
    persona: { name: '鲸鲸' },
    moment: MY_MOMENT,
    comment: { nickname: 'L.', text: '不是那你问我吗？', refNickname: '鲸鲸' },
  });
  assert.ok(p.user.includes('L. 是在回「鲸鲸」刚才那句'), '要说清对话关系');
  assert.ok(p.user.includes('不是那你问我吗？'), '要带原话');
});

test('回复提示词：带上这阵子的经历，别答得干巴巴', () => {
  const p = moments.buildReplyPrompt({
    persona: { name: '鲸鲸' },
    moment: MY_MOMENT,
    comment: { nickname: 'L.', text: '那我呢' },
    memory: '<已脱敏-姓名>：今天好累\n鲸鲸：那你早点睡',
  });
  assert.ok(p.user.includes('你这阵子经历的事'), '要有记忆段');
  assert.ok(p.user.includes('今天好累'), '记忆内容要进去');
});

test('回复提示词：知道这个人是谁，称呼和语气才准', () => {
  const p = moments.buildReplyPrompt({
    persona: { name: '鲸鲸' },
    moment: MY_MOMENT,
    comment: { nickname: 'L.', text: '那我呢' },
    about: {
      relation: '朋友',
      tagline: '话不多但总能接住梗的人',
      nicknames: ['小 L'],
      recents: 'TA：在吗 / 你：在呢',
    },
  });
  assert.ok(p.user.includes('关于这个人'), '要有这个人的一段');
  assert.ok(p.user.includes('小 L'), '要有平时的称呼');
  assert.ok(p.user.includes('话不多但总能接住梗'), '要有印象');
  assert.ok(p.user.includes('TA：在吗'), '要有最近聊到的');
});

test('选评论：ref_comment_id 能还原出「这条是在回谁」', () => {
  const mine = {
    tid: 't9',
    isMine: true,
    text: '今天好热',
    comments: [
      { id: '1', nickname: '小明', text: '确实', isMine: false, refCommentId: '0' },
      { id: '2', nickname: '小红', text: '你那边多少度', isMine: false, refCommentId: '1' },
    ],
  };
  const r = moments.pickCommentsToReply({ enabled: true, replyChance: 1 }, mine);
  assert.equal(r.reply, true);
  assert.equal(r.targets.length, 2, '两条都掷中了');
  const hong = r.targets.find((x) => x.nickname === '小红');
  assert.equal(hong.refNickname, '小明', '小红这条是在回小明，要认出来');
  assert.equal(hong.refText, '确实', '连被回的那句也要带上');
  const ming = r.targets.find((x) => x.nickname === '小明');
  assert.equal(ming.refNickname, undefined, '自己发的新评论没有回复对象');
});
