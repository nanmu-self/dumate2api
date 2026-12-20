// test/verify-workbuddy-no-candidate-error.js - 「选不到候选账号」的归因（2026-12-20 修）
//
// 事故现场（2026-12-20，国际版单号）：上游回 429 + code 14017「试用未激活」，
// 唯一账号被判 10 分钟软冷却；随后三条 chatlab 请求都在 1ms 内失败并报
// **「WorkBuddy 没有可用的国际账号（该 API Key 或区域视图限定：国际）」**，
// 而同一时刻 status() 报 accounts=1 / intlAccounts=1。照这句话去加账号只会白忙。
//
// 根因：循环里 `pickCandidate` 返回 null 就 break，`lastErr` 仍是 null，
// 末尾 `lastErr || noRegionAccountError(opts.region)` 把「全部在冷却」说成了「没有账号」。
//
// 本脚本锁三条判据：
//   1. 有候选、但全是**上游限流软冷却** → 429 + retryAfterMs，文案讲清「冷却不是缺账号」
//   2. 有候选、但禁用/熔断/在途满 → 503，文案指向池状态（不再说「没有账号」）
//   3. **真的一个账号都没有** → 仍是原来的 noRegionAccountError 文案（不能被改掉）
//
// 用法：node test/verify-workbuddy-no-candidate-error.js
const assert = require('assert');
const os = require('os');
const path = require('path');

// 池状态与数据目录必须隔离（本文件走 channelPool，不能污染运行中的网关）
process.env.DUMATE_POOL_STATE = path.join(os.tmpdir(), `dumate-wb-nocand-${process.pid}.json`);
process.env.DUMATE_ADMIN_DATA = path.join(os.tmpdir(), `dumate-wb-nocand-data-${process.pid}`);

const authStore = require('../src/workbuddy/auth');
const channelPool = require('../src/channel-pool');
const wb = require('../src/workbuddy');

const INTL_ACCOUNT = { id: 9911, uid: 'uid-wb-intl', nickname: '国际号', accessToken: 'at', refreshToken: 'rt', region: 'global' };

let pass = 0; let fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ok  ' + name); } else { fail++; console.log('  FAIL ' + name); }
}
function section(t) { console.log('\n' + t); }

const REAL = {
  findUsable: authStore.findUsable,
  pickCandidate: channelPool.pickCandidate,
  availability: channelPool.availability,
};
function restore() {
  authStore.findUsable = REAL.findUsable;
  channelPool.pickCandidate = REAL.pickCandidate;
  channelPool.availability = REAL.availability;
}

/** 打桩：候选里有谁 + 池选不中 + availability 怎么说 */
function stubPool({ usable, availability }) {
  authStore.findUsable = () => usable;
  channelPool.pickCandidate = () => null;
  channelPool.availability = () => availability;
}

const PAYLOAD = { model: 'workbuddy/auto', messages: [{ role: 'user', content: 'hi' }], stream: false, max_tokens: 64 };

(async () => {
  section('1) 全部候选处于上游限流软冷却 → 429 + retryAfterMs，文案不说「没有账号」');
  restore();
  stubPool({
    usable: [INTL_ACCOUNT],
    availability: { usable: false, softOnly: true, busy: false, nextInMs: 234000, details: [{ id: 9911, reason: 'cooling' }] },
  });
  {
    let err = null;
    try { await wb.send(PAYLOAD, undefined, { region: 'intl' }); } catch (e) { err = e; }
    ok(!!err, '确实抛错');
    ok(err && err.statusCode === 429, 'statusCode=429（客户端会退避重试，而不是当通道坏了）');
    ok(err && err.retryAfterMs === 234000, 'retryAfterMs 透出真实剩余时间');
    const msg = (err && err.message) || '';
    ok(/冷却/.test(msg), '文案讲清是冷却');
    ok(!/没有可用的国际账号/.test(msg), '不再误报「没有可用的国际账号」');
    ok(/234s/.test(msg) || /约 234s/.test(msg), '文案带「约 234s」的可行动时间');
  }

  section('2) 有候选、但禁用/熔断/在途满 → 503，指向池状态');
  restore();
  stubPool({
    usable: [INTL_ACCOUNT],
    availability: { usable: false, softOnly: false, busy: true, nextInMs: 0, details: [{ id: 9911, reason: 'inflight' }] },
  });
  {
    let err = null;
    try { await wb.send(PAYLOAD, undefined, { region: 'intl' }); } catch (e) { err = e; }
    ok(!!err, '确实抛错');
    ok(err && err.statusCode === 503, 'statusCode=503（要人介入，别让客户端无意义重试）');
    const msg = (err && err.message) || '';
    ok(/没有可调度的账号/.test(msg), '文案是「没有可调度的账号」');
    ok(/1 个候选/.test(msg), '如实报候选数量');
    ok(/池状态/.test(msg), '给出可行动方向：看池状态');
    ok(!/没有可用的国际账号/.test(msg), '不再误报「没有可用的国际账号」');
  }

  section('3) 真的没有账号 → 保持原 noRegionAccountError 文案（不能被上面两条吞掉）');
  restore();
  stubPool({
    usable: [],
    availability: { usable: false, softOnly: false, busy: false, nextInMs: 0, details: [] },
  });
  {
    let err = null;
    try { await wb.send(PAYLOAD, undefined, { region: 'intl' }); } catch (e) { err = e; }
    ok(!!err, '确实抛错');
    ok(err && err.statusCode === 503, 'statusCode=503');
    const msg = (err && err.message) || '';
    ok(/WorkBuddy 没有可用的国际账号/.test(msg), '文案仍是「没有可用的国际账号」');
    ok(/区域视图限定/.test(msg), '保留「该 API Key 或区域视图限定」提示');
  }

  restore();
  console.log(`\n${fail === 0 ? '✓' : '✗'} ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  restore();
  console.error('脚本异常：', e && e.stack || e);
  process.exit(1);
});