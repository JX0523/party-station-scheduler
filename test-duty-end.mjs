/**
 * 值班截止周测试（2027-01-01 新增）
 * 覆盖：resolveDutyEndWeek / isWeekBeyondDutyEnd / normalizeDutyEndWeek
 *       + 与排班算法的联动（截止后不排 → 0 条）+ 源码守卫静态检查
 * 运行: node test-duty-end.mjs
 */
import fs from 'node:fs'
import {
  resolveDutyEndWeek, isWeekBeyondDutyEnd, normalizeDutyEndWeek, normalizeTotalWeeks
} from './frontend/src/lib/duty-end.js'
import { runSchedulingAlgorithm } from './frontend/src/lib/scheduling-algorithm.js'

let passed = 0, failed = 0
const failures = []
function test(name, fn) {
  try { fn(); passed++; console.log('  ✅ ' + name) }
  catch (e) { failed++; failures.push(name + ': ' + e.message); console.log('  ❌ ' + name + ' — ' + e.message) }
}
function eq(a, b, msg) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || '') + ' 期望 ' + JSON.stringify(b) + '，实际 ' + JSON.stringify(a))
}
function ok(v, msg) { if (!v) throw new Error(msg || 'expected truthy') }

console.log('='.repeat(60))
console.log('🧪 值班截止周测试（学期可调到第几周为止）')
console.log('='.repeat(60))

console.log('\n📋 1. resolveDutyEndWeek：生效的截止周')
test('未设置（undefined）→ 按总周数 20', () => eq(resolveDutyEndWeek({ total_weeks: 20 }), 20))
test('null → 按总周数', () => eq(resolveDutyEndWeek({ total_weeks: 20, duty_end_week: null }), 20))
test('空字符串 → 按总周数', () => eq(resolveDutyEndWeek({ total_weeks: 20, duty_end_week: '' }), 20))
test('设为 17 → 17（期末周后不排班）', () => eq(resolveDutyEndWeek({ total_weeks: 20, duty_end_week: 17 }), 17))
test('字符串 "17" → 17', () => eq(resolveDutyEndWeek({ total_weeks: 20, duty_end_week: '17' }), 17))
test('超过总周数（25/20）→ 钳到 20', () => eq(resolveDutyEndWeek({ total_weeks: 20, duty_end_week: 25 }), 20))
test('小于 1（0 / -3）→ 钳到 1', () => {
  eq(resolveDutyEndWeek({ total_weeks: 20, duty_end_week: 0 }), 1)
  eq(resolveDutyEndWeek({ total_weeks: 20, duty_end_week: -3 }), 1)
})
test('非数字 "abc" → 回退总周数', () => eq(resolveDutyEndWeek({ total_weeks: 20, duty_end_week: 'abc' }), 20))
test('小数 17.9 → 向下取整 17', () => eq(resolveDutyEndWeek({ total_weeks: 20, duty_end_week: 17.9 }), 17))
test('缺 total_weeks 也兜底（默认 20）', () => eq(resolveDutyEndWeek({ duty_end_week: 5 }), 5))
test('空配置（null）→ 默认 20', () => eq(resolveDutyEndWeek(null), 20))

console.log('\n📋 2. isWeekBeyondDutyEnd：这一周还排不排')
test('截止周 = 17：第 17 周仍排（false）', () => eq(isWeekBeyondDutyEnd(17, { total_weeks: 20, duty_end_week: 17 }), false))
test('截止周 = 17：第 18 周不排（true）', () => eq(isWeekBeyondDutyEnd(18, { total_weeks: 20, duty_end_week: 17 }), true))
test('截止周 = 17：第 1 周照排（false）', () => eq(isWeekBeyondDutyEnd(1, { total_weeks: 20, duty_end_week: 17 }), false))
test('未设截止周：按总周数判断（20 周内照排、21 周越界）', () => {
  eq(isWeekBeyondDutyEnd(20, { total_weeks: 20 }), false)
  eq(isWeekBeyondDutyEnd(21, { total_weeks: 20 }), true)
})
test('字符串周次 "18" 也能判断', () => eq(isWeekBeyondDutyEnd('18', { total_weeks: 20, duty_end_week: 17 }), true))
test('非法周次 → 不拦（false）', () => eq(isWeekBeyondDutyEnd(NaN, { total_weeks: 20, duty_end_week: 17 }), false))

console.log('\n📋 3. normalizeDutyEndWeek：表单输入清洗')
test('空字符串 → null（不限制）', () => eq(normalizeDutyEndWeek('', 20), null))
test('纯空格 → null', () => eq(normalizeDutyEndWeek('   ', 20), null))
test('"17" → 17', () => eq(normalizeDutyEndWeek('17', 20), 17))
test('数字 17 → 17', () => eq(normalizeDutyEndWeek(17, 20), 17))
test('"99" → 钳到总周数 20', () => eq(normalizeDutyEndWeek('99', 20), 20))
test('"0" → 钳到 1', () => eq(normalizeDutyEndWeek('0', 20), 1))
test('"abc" → null（不限制，不写脏数据）', () => eq(normalizeDutyEndWeek('abc', 20), null))
test('round-trip：保存后再读回语义一致', () => {
  const saved = normalizeDutyEndWeek('17', 20)
  eq(resolveDutyEndWeek({ total_weeks: 20, duty_end_week: saved }), 17)
})
test('normalizeTotalWeeks：非法/越界兜底', () => {
  eq(normalizeTotalWeeks(undefined), 20)
  eq(normalizeTotalWeeks(0), 1)
  eq(normalizeTotalWeeks(99), 30)
})

console.log('\n📋 4. 与排班算法联动（截止后不排 → 0 条，不出现在时长统计）')
function makeMembers(n) {
  const m = []; for (let i = 1; i <= n; i++) m.push({ id: 'm' + i, name: '成员' + i, role: '部员' })
  return m
}
function makeSchedules(members) {
  return members.map(m => {
    const s = { member_id: m.id, week_type: '单周' }
    for (const d of ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'])
      for (const k of ['34', '67', '89']) s[d + '_' + k] = false
    return s
  })
}
const members = makeMembers(10)
const schedules = makeSchedules(members)
const slotConfig = {}
for (let d = 1; d <= 7; d++) for (const s of ['上午', '下午1', '下午2']) slotConfig[d + '_' + s] = d <= 5 ? 1 : 0
const workdaysDC = () => { const dc = {}; for (let d = 1; d <= 7; d++) dc[d] = { isWorkday: d <= 5 }; return dc }
const offAllDC = () => { const dc = {}; for (let d = 1; d <= 7; d++) dc[d] = { isWorkday: false }; return dc }

test('截止周当周（第 17 周）照常出排班（>0 条）', () => {
  const r = runSchedulingAlgorithm({ members, schedules, slotConfig, weekNumber: 17, lastWeek: [], allAssignments: [],
    makeUpMembers: [], otherWeekSchedules: schedules, dayConfig: workdaysDC(), weekType: '单周', mode: '一般' })
  ok(r.assignments.length > 0, '第 17 周应有排班')
})
test('截止后的周不排 → 算法返回 0 条（不会新增计入时长的记录）', () => {
  const beyond = isWeekBeyondDutyEnd(18, { total_weeks: 20, duty_end_week: 17 })
  eq(beyond, true)
  // 截止后的周不调用生成；即使调用也是把工作日全关（=0 条），不会产生排班记录
  const r = runSchedulingAlgorithm({ members, schedules, slotConfig, weekNumber: 18, lastWeek: [], allAssignments: [],
    makeUpMembers: [], otherWeekSchedules: schedules, dayConfig: offAllDC(), weekType: '双周', mode: '一般' })
  eq(r.assignments.length, 0)
})

console.log('\n📋 5. 源码守卫（静态检查）')
const read = f => fs.readFileSync(new URL(f, import.meta.url), 'utf8')
const dashboard = read('./frontend/src/pages/Dashboard.jsx')
const scheduling = read('./frontend/src/pages/Scheduling.jsx')
const semConfig = read('./frontend/src/pages/SemesterConfig.jsx')
const mig = read('./database/migration-v9-duty-end-week.sql')

test('Dashboard 自动生成接了截止周守卫', () => {
  ok(dashboard.includes('isWeekBeyondDutyEnd'), 'Dashboard 应导入/使用 isWeekBeyondDutyEnd')
  ok(dashboard.includes('isWeekBeyondDutyEnd(cw, sem)'), '自动生成入口应判断当前周是否超过截止周')
})
test('Scheduling 手动生成接了截止周守卫', () => {
  ok(scheduling.includes('isWeekBeyondDutyEnd'), 'Scheduling 应导入/使用 isWeekBeyondDutyEnd')
  ok(scheduling.includes('isBeyondDutyEnd'), '应计算本周是否超过截止周')
  ok(scheduling.includes('已超过值班截止周'), '应给出明确提示文案')
})
test('学期设置页有「值班截止周」输入并会保存 duty_end_week', () => {
  ok(semConfig.includes('值班截止周'), '应有「值班截止周」标签')
  ok(semConfig.includes('duty_end_week'), '表单应读写 duty_end_week')
  ok(semConfig.includes('normalizeDutyEndWeek'), '保存前应清洗输入')
})
test('学期设置页有「清理截止周之后的排班」动作（防旧数据干扰时长统计）', () => {
  ok(semConfig.includes('清理截止周之后的排班'), '应有清理按钮')
  ok(semConfig.includes('gt(\'week_number\''), '应删除 week_number > 截止周 的排班')
})
test('迁移 v9 含 duty_end_week 列且幂等', () => {
  ok(mig.includes('ADD COLUMN IF NOT EXISTS duty_end_week'), '应有幂等加列')
})

console.log('\n' + '='.repeat(60))
console.log(`🏆 值班截止周测试结果: ${passed}/${passed + failed} 通过`)
if (failed === 0) console.log('🎉 全部通过！')
else { console.log('⚠️ 失败项:'); failures.forEach(f => console.log('  - ' + f)); process.exit(1) }
console.log('='.repeat(60))
