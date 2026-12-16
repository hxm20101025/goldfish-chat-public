'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const control = require('../src/control');

test('配置缺省值：没写 control 段也能正常工作', () => {
  const c = control.normalizeControl({});
  assert.equal(c.enabled, true);
  assert.deepEqual(c.blockedPeople, []);
  assert.equal(c.refuseAll, false);
  assert.equal(c.refuseSpeak, false, '默认完全不出声');
  assert.match(c.refuseLine, /想聊天/);
});

test('名单可以写成逗号分隔的字符串', () => {
  const c = control.normalizeControl({ control: { blockedPeople: '眭儒恩，L. 、 <已脱敏-姓名>' } });
  // 注意「L.」归一化后是「L」—— 微信昵称常带句点，去掉才是同一个名字
  assert.deepEqual(c.blockedPeople, ['眭儒恩', 'L', '<已脱敏-姓名>']);
});

test('名单去重、去引号、去空白', () => {
  const c = control.normalizeControl({ control: { blockedPeople: ['「眭儒恩」', '眭儒恩', ' 黄 星 铭 '] } });
  assert.deepEqual(c.blockedPeople, ['眭儒恩', '<已脱敏-姓名>']);
});

test('昵称末尾的句点会被去掉：「L.」和「L」当同一个人', () => {
  const c = control.normalizeControl({ control: { blockedPeople: ['L.'] } });
  assert.deepEqual(c.blockedPeople, ['L']);
  // 拉黑「L.」照样能挡住昵称是「L.」的那个人
  assert.equal(control.gateChat({ control: { blockedPeople: ['L.'] } }, { name: 'L.' }).allow, false);
});

test('主人永远放行 —— 不然他连「可以聊了」都说不出口', () => {
  const cfg = { control: { refuseAll: true, blockedPeople: ['主人'] } };
  const r = control.gateChat(cfg, { name: '主人', isMaster: true });
  assert.equal(r.allow, true);
  assert.equal(r.reason, 'master');
});

test('名单命中就不理他', () => {
  const cfg = { control: { blockedPeople: ['眭儒恩'] } };
  const r = control.gateChat(cfg, { name: '眭儒恩' });
  assert.equal(r.allow, false);
  assert.equal(r.reason, 'blocked');
  assert.equal(r.hit, '眭儒恩');
});

test('按 wxid 拉黑也认（微信里 id 变不了）', () => {
  const cfg = { control: { blockedPeople: ['wxid_wnkpi99whi4h22'] } };
  const r = control.gateChat(cfg, { name: '相坂川', id: 'wxid_wnkpi99whi4h22' });
  assert.equal(r.allow, false);
  assert.equal(r.reason, 'blocked');
});

test('匹配宽松：档案里是备注，主人打的是昵称也能对上', () => {
  const cfg = { control: { blockedPeople: ['<已脱敏-姓名>'] } };
  // 档案名是「Deepseek（备注 <已脱敏-姓名>）」，只要一边包含另一边就算
  assert.equal(control.gateChat(cfg, { name: 'Deepseek（<已脱敏-姓名>）' }).allow, false);
});

test('但两个字以下的不允许「包含」匹配 —— 否则「L」会拉黑一片', () => {
  const cfg = { control: { blockedPeople: ['L'] } };
  assert.equal(control.gateChat(cfg, { name: 'Lily' }).allow, true, '「L」不该命中「Lily」');
  assert.equal(control.gateChat(cfg, { name: 'L' }).allow, false, '完全相等还是要命中');
  assert.equal(control.gateChat(cfg, { name: 'L.' }).allow, false, '去掉标点后相等也算');
});

test('「谁都别聊」挡住所有人，但回复不回声（默认）', () => {
  const cfg = { control: { refuseAll: true } };
  const r = control.gateChat(cfg, { name: '随便谁' });
  assert.equal(r.allow, false);
  assert.equal(r.reason, 'refuse_all');
  assert.equal(r.speak, false);
});

test('打开 refuseSpeak 才会回一句「不太想聊」', () => {
  const cfg = { control: { refuseAll: true, refuseSpeak: true, refuseLine: '晚点再说' } };
  const r = control.gateChat(cfg, { name: '随便谁' });
  assert.equal(r.allow, false);
  assert.equal(r.speak, true);
  assert.equal(r.line, '晚点再说');
});

test('总开关关掉，名单就不生效', () => {
  const cfg = { control: { enabled: false, blockedPeople: ['眭儒恩'], refuseAll: true } };
  assert.equal(control.gateChat(cfg, { name: '眭儒恩' }).allow, true);
  assert.equal(control.gateChat(cfg, { name: '路人' }).allow, true);
});

test('没在名单里的人正常放行', () => {
  const cfg = { control: { blockedPeople: ['眭儒恩'] } };
  const r = control.gateChat(cfg, { name: '鲸鲸' });
  assert.equal(r.allow, true);
  assert.equal(r.reason, 'ok');
});

test('addBlocked 加一个，重复的会说 already', () => {
  const cfg = { control: { blockedPeople: [] } };
  const a = control.addBlocked(cfg, '眭儒恩');
  assert.equal(a.ok, true);
  assert.deepEqual(a.list, ['眭儒恩']);
  const b = control.addBlocked({ control: { blockedPeople: a.list } }, '眭儒恩');
  assert.equal(b.ok, false);
  assert.equal(b.error, 'already');
});

test('addBlocked 空名字直接拒绝', () => {
  assert.equal(control.addBlocked({ control: {} }, '').ok, false);
  assert.equal(control.addBlocked({ control: {} }, '   ').ok, false);
});

test('removeBlocked 用的是宽松匹配：拉黑「小明」后说「理小明吧」能对上', () => {
  const cfg = { control: { blockedPeople: ['眭儒恩', '<已脱敏-姓名>'] } };
  const r = control.removeBlocked(cfg, '眭儒恩');
  assert.equal(r.ok, true);
  assert.deepEqual(r.list, ['<已脱敏-姓名>']);
});

test('removeBlocked 对不在名单里的人返回 not_in_list', () => {
  const r = control.removeBlocked({ control: { blockedPeople: ['眭儒恩'] } }, '路人甲');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'not_in_list');
});

test('名单最多 100 个，不会无限涨', () => {
  const many = Array.from({ length: 150 }, (_, i) => '人' + i);
  assert.equal(control.normalizeControl({ control: { blockedPeople: many } }).blockedPeople.length, 100);
});

test('describe 说的是人话', () => {
  assert.match(control.describe({ control: { blockedPeople: ['眭儒恩'] } }), /不聊：眭儒恩/);
  assert.match(control.describe({ control: { refuseAll: true } }), /谁都不聊/);
  assert.match(control.describe({ control: { enabled: false } }), /关/);
  assert.match(control.describe({ control: {} }), /都正常/);
});
