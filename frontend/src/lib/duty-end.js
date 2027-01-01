/**
 * 值班截止周（duty_end_week）—— 学期「最后需要排班的周」
 *
 * 背景（2027-01-01）：期末周大家准备考试，再排班没有意义，新生成的值班表
 * 还会被计入值班时长统计。管理员可在「学期设置」里把值班截止周调到某一周：
 * 截止周当周仍正常排班；之后的周不再自动/手动生成排班，因此不会产生新的
 * 值班记录，也就不会影响值班时长统计。
 *
 * 语义：
 *   - duty_end_week 为空（null/undefined/''）→ 不限制，等价于 total_weeks
 *   - 合法范围：1 ~ total_weeks（越界会被钳制）
 */

const DEFAULT_TOTAL_WEEKS = 20
const MAX_WEEKS = 30

export function normalizeTotalWeeks(total) {
  const n = Number(total)
  if (!Number.isFinite(n)) return DEFAULT_TOTAL_WEEKS
  return Math.min(Math.max(Math.trunc(n), 1), MAX_WEEKS)
}

/** 学期实际生效的值班截止周（1 ~ total_weeks）。 */
export function resolveDutyEndWeek(semester) {
  const total = normalizeTotalWeeks(semester?.total_weeks)
  const raw = semester?.duty_end_week
  if (raw === null || raw === undefined || raw === '') return total
  const n = Number(raw)
  if (!Number.isFinite(n)) return total
  return Math.min(Math.max(Math.trunc(n), 1), total)
}

/** 该周是否已超过值班截止周（true = 不再排班）。 */
export function isWeekBeyondDutyEnd(weekNumber, semester) {
  const w = Number(weekNumber)
  if (!Number.isFinite(w)) return false
  return w > resolveDutyEndWeek(semester)
}

/**
 * 表单输入 → 可保存的 duty_end_week。
 * 留空/非法 → null（不限制）；其余钳制为 1 ~ totalWeeks 的整数。
 */
export function normalizeDutyEndWeek(input, totalWeeks) {
  if (input === null || input === undefined || String(input).trim() === '') return null
  const n = Number(input)
  if (!Number.isFinite(n)) return null
  const total = normalizeTotalWeeks(totalWeeks)
  return Math.min(Math.max(Math.trunc(n), 1), total)
}
