import { useState, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabase.js'
import { runSchedulingAlgorithm, resolveScheduleKey } from '../lib/scheduling-algorithm.js'
import { isWeekBeyondDutyEnd } from '../lib/duty-end.js'
import DaySelector from '../components/DaySelector.jsx'
import HolidayPanel from '../components/HolidayPanel.jsx'

const ALL_DAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const ALL_DAYS_SHORT = ['一', '二', '三', '四', '五', '六', '日']
const SLOTS = ['上午', '下午1', '下午2']
const SLOT_KEYS = ['34', '67', '89']

export default function Dashboard() {
  const navigate = useNavigate()
  const [config, setConfig] = useState(null)
  const [slotConfig, setSlotConfig] = useState({})
  const [weekAssignments, setWeekAssignments] = useState([])
  const [pastWeeks, setPastWeeks] = useState([]) // [{weekNumber, assignments}]
  const [stats, setStats] = useState({ members: 0, schedules: 0 })
  const [generating, setGenerating] = useState(false)
  const [toast, setToast] = useState(null)
  const [showAdd, setShowAdd] = useState(null)
  const [candidates, setCandidates] = useState([])
  const [addMode, setAddMode] = useState(null)
  const [dayConfig, setDayConfig] = useState(null)
  const generatingRef = useRef(false)  // 防止并发生成导致重复排班
  const [dayConfigVersion, setDayConfigVersion] = useState(0) // 放假设置变更后强制 DaySelector 重新加载
  const [showFeatureNotice, setShowFeatureNotice] = useState(
    () => localStorage.getItem('dsh_notice_holiday_v1') !== 'hidden'
  )

  // 把 day_config 行构建成算法需要的 rich 格式（与 DaySelector 组件保持一致）
  function buildDayConfigMap(rows) {
    const map = {}
    for (let d = 1; d <= 7; d++) {
      map[d] = { isWorkday: d <= 5, substituteForOdd: null, substituteForEven: null }
    }
    ;(rows || []).forEach(row => {
      map[row.day_of_week] = {
        isWorkday: row.is_workday,
        substituteForOdd: row.substitute_for_odd || row.substitute_for || null,
        substituteForEven: row.substitute_for_even || row.substitute_for || null
      }
    })
    return map
  }

  async function loadAll() {
    const { data: sem } = await supabase.from('semester_config').select('*').limit(1).single()
    setConfig(sem)

    const { data: slots } = await supabase.from('slot_config').select('*')
    const scMap = {}
    if (slots) slots.forEach(s => { scMap[`${s.day_of_week}_${s.slot}`] = s.required_count })
    setSlotConfig(scMap)

    const { count: mc } = await supabase.from('members').select('*', { count: 'exact', head: true }).eq('active', true)
    const { count: sc } = await supabase.from('course_schedules').select('*', { count: 'exact', head: true })
    setStats({ members: mc || 0, schedules: sc || 0 })

    if (sem) {
      const cw = sem.current_week || 1

      // 先加载本周工作日/调休配置，保证首次自动生成不会忽略调休设置
      const { data: dayRows } = await supabase.from('day_config').select('*').eq('week_number', cw)
      const dcMap = buildDayConfigMap(dayRows)
      setDayConfig(dcMap)

      // 加载本周
      const { data: curr } = await supabase.from('assignments')
        .select('*, members(name, role)')
        .eq('week_number', cw).order('day_of_week').order('slot')
      setWeekAssignments(curr || [])

      // 加载所有历史周 (week 1 到 cw-1)
      if (cw > 1) {
        const { data: allPast } = await supabase.from('assignments')
          .select('*, members(name, role)')
          .lt('week_number', cw)
          .order('week_number').order('day_of_week').order('slot')

        // 按周分组
        const grouped = {}
        if (allPast) {
          allPast.forEach(a => {
            if (!grouped[a.week_number]) grouped[a.week_number] = []
            grouped[a.week_number].push(a)
          })
        }
        const pastList = Object.entries(grouped)
          .map(([wn, assigns]) => ({ weekNumber: parseInt(wn), assignments: assigns }))
          .sort((a, b) => b.weekNumber - a.weekNumber) // 最近的在前
        setPastWeeks(pastList)
      }

      // 本周没排班就自动生成（传入刚加载好的调休配置，避免竞态）
      if (!curr || curr.length === 0) {
        await autoGenerate(sem, scMap, dcMap)
      }
    }
  }

  // 首次加载放在函数声明之后（运行时行为不变，仅满足 lint 规则）
  useEffect(() => { loadAll() }, [])

  async function autoGenerate(sem, scMap, dcMap) {
    if (generatingRef.current) return  // 防止并发生成
    generatingRef.current = true
    setGenerating(true)
    try {
      const cw = sem.current_week || 1
      // 已超过值班截止周（如期末周）：不再自动生成，避免无意义的值班记录计入时长统计
      if (isWeekBeyondDutyEnd(cw, sem)) {
        showToast(`第 ${cw} 周已超过值班截止周，不自动生成排班`, 'info')
        return
      }
      const weekType = (sem.first_week_is_odd ? cw % 2 === 1 : cw % 2 === 0) ? '单周' : '双周'
      const otherWeekType = weekType === '单周' ? '双周' : '单周'

      const { data: members } = await supabase.from('members').select('*').eq('active', true)
      const { data: schedules } = await supabase.from('course_schedules').select('*').eq('week_type', weekType)
      const { data: otherWeekSchedules } = await supabase.from('course_schedules').select('*').eq('week_type', otherWeekType)
      // 连续性约束只看「上周正常值班」的人；请假的人上周没实际值班，不构成连续
      const { data: lastWeek } = await supabase.from('assignments')
        .select('member_id').eq('week_number', cw - 1).eq('status', '正常')
      const { data: allAssignments } = await supabase.from('assignments').select('member_id').eq('status', '正常')
      // 只补排「上周」请假的人（leave_next_week 标记只对上周生效，避免跨周误优先）
      const { data: makeUpMembers } = await supabase.from('assignments')
        .select('member_id').eq('leave_next_week', true).eq('week_number', cw - 1)

      const result = runSchedulingAlgorithm({
        members: members || [], schedules: schedules || [],
        slotConfig: scMap, weekNumber: cw,
        lastWeek: lastWeek || [], allAssignments: allAssignments || [],
        makeUpMembers: makeUpMembers || [],
        otherWeekSchedules: otherWeekSchedules || [],
        dayConfig: dcMap || dayConfig, weekType,
        mode: sem.current_mode || '一般'
      })

      if (result.assignments.length > 0) {
        const { error: delErr } = await supabase.from('assignments').delete().eq('week_number', cw)
        if (delErr) {
          showToast('自动生成失败：无法清除该周旧排班（' + delErr.message + '）', 'error')
          return
        }
        const { error: insErr } = await supabase.from('assignments').insert(result.assignments)
        if (insErr) {
          showToast('自动生成失败：写入排班出错（' + insErr.message + '）', 'error')
          return
        }
        // 只清除「上周」的补排标记（本周已补排，不再重复优先）
        if (makeUpMembers && makeUpMembers.length > 0) {
          const { error: clearErr } = await supabase.from('assignments')
            .update({ leave_next_week: false })
            .eq('leave_next_week', true).eq('week_number', cw - 1)
          if (clearErr) console.warn('清除上周补排标记失败（不影响本次排班）:', clearErr.message)
        }
      }

      const { data: curr } = await supabase.from('assignments')
        .select('*, members(name, role)')
        .eq('week_number', cw).order('day_of_week').order('slot')
      setWeekAssignments(curr || [])

      showToast(`本周排班已自动生成：${result.assignments.length} 条（${result.meta.roleLabel}）`, 'success')
    } catch (e) {
      console.error('自动生成排班失败:', e)
      showToast('生成失败，请重试', 'error')
    } finally {
      setGenerating(false)
      generatingRef.current = false
    }
  }

  function getAssignments(list, day, slot) {
    return (list || []).filter(a => a.day_of_week === day && a.slot === slot)
  }

  async function handleLeave(assignment) {
    if (!confirm(`确定将 ${assignment.members?.name} 标记为请假吗？\n\n请假后不计时长，下周补排。`)) return
    await supabase.from('assignments').update({
      status: '请假', leave_next_week: true
    }).eq('id', assignment.id)

    const cw = config?.current_week || 1
    const weekType = ((config?.first_week_is_odd ? cw % 2 === 1 : cw % 2 === 0)) ? '单周' : '双周'
    const { data: schedules } = await supabase.from('course_schedules').select('*').eq('week_type', weekType)
    const { data: members } = await supabase.from('members').select('*').eq('active', true)
    const dKey = resolveScheduleKey(assignment.day_of_week, dayConfig, weekType)
    const sKey = SLOT_KEYS[SLOTS.indexOf(assignment.slot)]
    const colKey = `${dKey}_${sKey}`

    const scheduleMap = {}
    if (schedules) schedules.forEach(s => { scheduleMap[s.member_id] = s })

    const available = (members || []).filter(m => {
      if (m.id === assignment.member_id) return false
      const s = scheduleMap[m.id]
      if (!s) return true
      return !s[colKey]
    })
    const rw = { '部员': 0, '部长': 1, '主席团': 2 }
    available.sort((a, b) => {
      // 完全没课表的同学排最前面
      const aNoSchedule = scheduleMap[a.id] ? 1 : 0
      const bNoSchedule = scheduleMap[b.id] ? 1 : 0
      if (aNoSchedule !== bNoSchedule) return aNoSchedule - bNoSchedule
      // 同组内按角色排
      return (rw[a.role] || 0) - (rw[b.role] || 0)
    })

    // 标记哪些同学完全没课表（优先标记）
    available.forEach(c => { c._noSchedule = !scheduleMap[c.id] })

    setCandidates(available)
    setShowAdd(assignment)
    setAddMode('replace')
    loadCurrentWeek()
    showToast(`${assignment.members?.name} 已请假，请选择替补`, 'info')
  }

  async function handleAddPerson(day, slot) {
    const cw = config?.current_week || 1
    const weekType = ((config?.first_week_is_odd ? cw % 2 === 1 : cw % 2 === 0)) ? '单周' : '双周'
    const { data: schedules } = await supabase.from('course_schedules').select('*').eq('week_type', weekType)
    const { data: members } = await supabase.from('members').select('*').eq('active', true)
    const dKey = resolveScheduleKey(day, dayConfig, weekType)
    const sKey = SLOT_KEYS[SLOTS.indexOf(slot)]
    const colKey = `${dKey}_${sKey}`

    const scheduleMap = {}
    if (schedules) schedules.forEach(s => { scheduleMap[s.member_id] = s })

    const alreadyHere = new Set(
      weekAssignments.filter(a => a.day_of_week === day && a.slot === slot).map(a => a.member_id)
    )
    const available = (members || []).filter(m => {
      if (alreadyHere.has(m.id)) return false
      const s = scheduleMap[m.id]
      if (!s) return true
      return !s[colKey]
    })
    const rw = { '部员': 0, '部长': 1, '主席团': 2 }
    available.sort((a, b) => {
      const aNoSchedule = scheduleMap[a.id] ? 1 : 0
      const bNoSchedule = scheduleMap[b.id] ? 1 : 0
      if (aNoSchedule !== bNoSchedule) return aNoSchedule - bNoSchedule
      return (rw[a.role] || 0) - (rw[b.role] || 0)
    })

    // 标记哪些同学完全没课表（优先标记）
    available.forEach(c => { c._noSchedule = !scheduleMap[c.id] })

    setCandidates(available)
    setShowAdd({ day, slot })
    setAddMode('add')
  }

  async function confirmAddReplace(memberId) {
    if (!showAdd) return
    const cw = config?.current_week || 1

    if (addMode === 'add') {
      const { error } = await supabase.from('assignments').insert({
        week_number: cw, day_of_week: showAdd.day, slot: showAdd.slot,
        member_id: memberId, is_emergency: false,
        status: '正常', leave_next_week: false
      })
      if (error) return showToast('添加失败：' + error.message, 'error')
      showToast('已添加值班人员', 'success')
    } else {
      const { error } = await supabase.from('assignments').insert({
        week_number: showAdd.week_number, day_of_week: showAdd.day_of_week,
        slot: showAdd.slot, member_id: memberId,
        is_emergency: false, status: '正常', leave_next_week: false
      })
      if (error) return showToast('替补安排失败：' + error.message, 'error')
      showToast('替补安排成功', 'success')
    }
    setShowAdd(null)
    setCandidates([])
    setAddMode(null)
    loadCurrentWeek()
    loadPastWeeks()
  }

  // 放假设置变更后：重新加载本周工作日配置，并让 DaySelector 重新挂载显示最新状态
  async function reloadDayConfig() {
    const cw2 = config?.current_week || 1
    const { data: dayRows } = await supabase.from('day_config').select('*').eq('week_number', cw2)
    setDayConfig(buildDayConfigMap(dayRows))
    setDayConfigVersion(v => v + 1)
  }

  async function loadCurrentWeek() {
    const cw = config?.current_week || 1
    const { data: curr } = await supabase.from('assignments')
      .select('*, members(name, role)')
      .eq('week_number', cw).order('day_of_week').order('slot')
    setWeekAssignments(curr || [])
  }

  async function loadPastWeeks() {
    const cw = config?.current_week || 1
    if (cw <= 1) return
    const { data: allPast } = await supabase.from('assignments')
      .select('*, members(name, role)')
      .lt('week_number', cw)
      .order('week_number').order('day_of_week').order('slot')
    const grouped = {}
    if (allPast) {
      allPast.forEach(a => {
        if (!grouped[a.week_number]) grouped[a.week_number] = []
        grouped[a.week_number].push(a)
      })
    }
    const pastList = Object.entries(grouped)
      .map(([wn, assigns]) => ({ weekNumber: parseInt(wn), assignments: assigns }))
      .sort((a, b) => b.weekNumber - a.weekNumber)
    setPastWeeks(pastList)
  }

  function showToast(msg, type) {
    setToast({ msg, type })
    setTimeout(() => setToast(null), 3000)
  }

  // 获取本周工作日列表
  function getWorkdays() {
    if (!dayConfig) return [1, 2, 3, 4, 5]
    return [1, 2, 3, 4, 5, 6, 7].filter(d => {
      const v = dayConfig[d]
      return typeof v === 'object' ? v.isWorkday : v
    })
  }
  const workdayList = getWorkdays()

  const today = new Date().getDay()
  const cw = config?.current_week || 1

  return (
    <div className="page-container">
      {toast && <div className={`toast toast-${toast.type}`}>{toast.msg}</div>}

      <div className="page-header">
        <h2 className="page-title">首页仪表盘</h2>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          {generating && <span style={{ fontSize: 14, color: '#C41E3A' }}>⏳ 自动生成排班中...</span>}
          <button className="btn btn-secondary btn-small" onClick={() => navigate('/semester')}>
            ⚙️ 学期设置
          </button>
        </div>
      </div>

      {/* ===== 新功能提示（可关闭） ===== */}
      {showFeatureNotice && (
        <div style={{
          display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: 16,
          background: 'linear-gradient(90deg,#FFF3E0,#FFEBEE)', border: '1px solid #FFCC80',
          borderRadius: 10, padding: '12px 16px'
        }}>
          <span style={{ fontSize: 22, lineHeight: 1 }}>🎉</span>
          <div style={{ flex: 1, fontSize: 13, color: '#7a4b1a', lineHeight: 1.7 }}>
            <strong style={{ fontSize: 14 }}>新功能上线：放假设置</strong>
            <span className="badge badge-red" style={{ marginLeft: 8, fontSize: 11 }}>NEW</span>
            <div style={{ marginTop: 2 }}>
              现在可以<strong>直接选择日期放假</strong>（支持连续多天，例如连放 13 天）——
              放假当天系统<strong>不再自动排班</strong>。在下方「🎉 放假设置」里选好日期即可，
              已有的排班可在那里一键清理，或到「排班管理」重新生成。
            </div>
          </div>
          <button
            className="btn btn-small btn-secondary"
            onClick={() => { localStorage.setItem('dsh_notice_holiday_v1', 'hidden'); setShowFeatureNotice(false) }}
            title="知道了，不再提示"
          >知道了 ✕</button>
        </div>
      )}

      {/* 信息卡片 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12, marginBottom: 20 }}>
        <div className="card" style={{ textAlign: 'center' }}>
          <div style={{ fontSize: 13, color: '#999' }}>当前学期</div>
          <div style={{ fontSize: 18, fontWeight: 700 }}>{config?.name || '未设置'}</div>
        </div>
        <div className="card" style={{ textAlign: 'center' }}>
          <div style={{ fontSize: 13, color: '#999' }}>当前周</div>
          <div style={{ fontSize: 18, fontWeight: 700 }}>
            第 {cw} 周 / 共 {config?.total_weeks || 20} 周
          </div>
        </div>
        <div className="card" style={{ textAlign: 'center' }}>
          <div style={{ fontSize: 13, color: '#999' }}>成员</div>
          <div style={{ fontSize: 18, fontWeight: 700 }}>{stats.members} 人</div>
        </div>
        <div className="card" style={{ textAlign: 'center' }}>
          <div style={{ fontSize: 13, color: '#999' }}>已录入课表</div>
          <div style={{ fontSize: 18, fontWeight: 700 }}>{stats.schedules} 份</div>
        </div>
        <div className="card" style={{ textAlign: 'center' }}>
          <div style={{ fontSize: 13, color: '#999' }}>已完成周</div>
          <div style={{ fontSize: 18, fontWeight: 700, color: '#2E7D32' }}>{pastWeeks.length} 周</div>
        </div>
      </div>

      {/* 快捷操作 */}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 20 }}>
        <button className="btn btn-primary" onClick={async () => {
          if (config) { setGenerating(true); await autoGenerate(config, slotConfig, dayConfig) }
        }} disabled={generating}>
          🔄 重新生成
        </button>
        <button className="btn btn-secondary" onClick={() => navigate('/schedule')}>📅 录课表</button>
        <button className="btn btn-secondary" onClick={() => navigate('/members')}>👥 成员</button>
        <button className="btn btn-secondary" onClick={() => navigate('/scheduling')}>📋 排班详情</button>
        <button className="btn btn-secondary" onClick={() => navigate('/stats')}>📊 统计导出</button>
      </div>

      {/* ===== 放假设置（新功能） ===== */}
      <HolidayPanel config={config} onChanged={reloadDayConfig} />

      {/* ===== 工作日配置 ===== */}
      <div style={{ marginBottom: 12 }}>
        <DaySelector key={dayConfigVersion} weekNumber={cw} locked={false} onChange={setDayConfig}
          onError={(msg) => showToast(msg, 'error')} />
      </div>

      {/* ===== 本周值班表（大，可操作） ===== */}
      <div className="card" style={{ marginBottom: 24 }}>
        <div className="card-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>
            📋 本周值班表 — 第 {cw} 周
            {generating && <span style={{ fontSize: 13, color: '#C41E3A', marginLeft: 8 }}>生成中...</span>}
          </span>
          <span style={{ fontSize: 12, fontWeight: 400, color: '#999' }}>
            点击「请假」|「+加人」操作
          </span>
        </div>

        {weekAssignments.length === 0 && !generating ? (
          <div className="empty-state">
            <p>本周暂无排班</p>
            <button className="btn btn-primary" style={{ marginTop: 12 }}
              onClick={async () => { if (config) { setGenerating(true); await autoGenerate(config, slotConfig, dayConfig) } }}>
              生成排班
            </button>
          </div>
        ) : (
          <div className="table-wrapper">
            <table>
              <thead>
                <tr>
                  <th style={{ width: 60 }}>时段</th>
                  {workdayList.map(day => {
                    const isToday = day === today
                    return (
                      <th key={day} style={isToday ? { background: '#FFF3E0', borderBottom: '3px solid #E65100' } : {}}>
                        {ALL_DAYS[day - 1]}
                        {isToday && <span style={{ fontSize: 10, color: '#E65100', display: 'block' }}>今天</span>}
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {SLOTS.map(slot => (
                  <tr key={slot}>
                    <td style={{ fontWeight: 600, fontSize: 14 }}>{slot}</td>
                    {workdayList.map(day => {
                      const list = getAssignments(weekAssignments, day, slot)
                      const isToday = day === today
                      return (
                        <td key={day} style={{
                          minWidth: 110, verticalAlign: 'top',
                          background: isToday ? '#FFF8F0' : 'transparent'
                        }}>
                          {list.map(a => (
                            <div key={a.id} style={{
                              padding: '5px 8px', margin: '2px 0', borderRadius: 4,
                              background: a.status === '请假' ? '#fff3e0' : '#e8f5e9',
                              border: `1px solid ${a.status === '请假' ? '#ffcc80' : '#a5d6a7'}`,
                              fontSize: 13, display: 'flex', alignItems: 'center',
                              justifyContent: 'space-between', gap: 4
                            }}>
                              <span>
                                <strong>{a.members?.name}</strong>
                                <span style={{ fontSize: 11, color: '#999', marginLeft: 3 }}>{a.members?.role}</span>
                              </span>
                              {a.status === '正常' ? (
                                <button className="btn btn-small btn-danger"
                                  style={{ padding: '1px 5px', fontSize: 10 }}
                                  onClick={() => handleLeave(a)}>请假</button>
                              ) : (
                                <span style={{ fontSize: 10, color: '#E65100', background: '#fff', padding: '1px 4px', borderRadius: 2 }}>请假</span>
                              )}
                            </div>
                          ))}
                          <button
                            style={{
                              display: 'block', width: '100%', marginTop: 3, padding: '2px 0',
                              fontSize: 11, color: '#C41E3A', background: 'none',
                              border: '1px dashed #ddd', borderRadius: 4, cursor: 'pointer'
                            }}
                            onClick={() => handleAddPerson(day, slot)}
                          >+ 加人</button>
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {weekAssignments.length > 0 && (
          <div style={{ marginTop: 10, display: 'flex', gap: 16, fontSize: 13, color: '#666', flexWrap: 'wrap' }}>
            <span>正常：<strong style={{ color: '#2E7D32' }}>{weekAssignments.filter(a => a.status === '正常').length}</strong> 人次</span>
            <span>请假：<strong style={{ color: '#E65100' }}>{weekAssignments.filter(a => a.status === '请假').length}</strong> 人次</span>
            <span>覆盖：<strong>{workdayList.filter(d => weekAssignments.some(a => a.day_of_week === d && a.status === '正常')).length}/{workdayList.length}</strong> 天</span>
          </div>
        )}
      </div>

      {/* ===== 历史周值班表（小，只读） ===== */}
      {pastWeeks.length > 0 && (
        <div>
          <h3 style={{ fontSize: 16, fontWeight: 600, marginBottom: 12, color: '#666' }}>
            📌 已完成的历史值班表（已锁定）
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(480px, 1fr))', gap: 16 }}>
            {pastWeeks.map(({ weekNumber: wn, assignments: list }) => {
              const hasLeaves = list.some(a => a.status === '请假')
              return (
                <div key={wn} className="card" style={{ padding: '12px 16px' }}>
                  <div style={{
                    fontSize: 14, fontWeight: 600, marginBottom: 8,
                    display: 'flex', justifyContent: 'space-between', alignItems: 'center'
                  }}>
                    <span>第 {wn} 周</span>
                    <span style={{ fontSize: 11, fontWeight: 400, color: '#999' }}>
                      {list.filter(a => a.status === '正常').length}人次
                      {hasLeaves && <span style={{ color: '#E65100', marginLeft: 6 }}>{list.filter(a => a.status === '请假').length}人请假</span>}
                    </span>
                  </div>
                  <div className="table-wrapper">
                    <table style={{ fontSize: 12 }}>
                      <thead>
                        <tr>
                          <th style={{ padding: '3px 6px' }}></th>
                          {ALL_DAYS_SHORT.map(d => <th key={d} style={{ padding: '3px 4px', fontSize: 11 }}>{d}</th>)}
                        </tr>
                      </thead>
                      <tbody>
                        {SLOTS.map(slot => (
                          <tr key={slot}>
                            <td style={{ padding: '2px 6px', fontSize: 11, fontWeight: 600 }}>{slot}</td>
                            {[1, 2, 3, 4, 5, 6, 7].map(day => {
                              const items = getAssignments(list, day, slot)
                              return (
                                <td key={day} style={{ padding: '2px 4px' }}>
                                  {items.length === 0 ? (
                                    <span style={{ color: '#ddd' }}>—</span>
                                  ) : items.map(a => (
                                    <div key={a.id} style={{
                                      padding: '1px 4px', margin: '1px 0', borderRadius: 2,
                                      background: a.status === '请假' ? '#fff3e0' : '#f5f5f5',
                                      fontSize: 11, whiteSpace: 'nowrap'
                                    }}>
                                      {a.members?.name}
                                      {a.status === '请假' && <span style={{ color: '#E65100', fontSize: 10 }}> 假</span>}
                                    </div>
                                  ))}
                                </td>
                              )
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* 加人/替补弹窗 */}
      {showAdd && (
        <div className="modal-overlay" onClick={() => { setShowAdd(null); setCandidates([]); setAddMode(null) }}>
          <div className="modal" onClick={e => e.stopPropagation()} style={{ minWidth: 420 }}>
            <div className="modal-header">
              <h3>{addMode === 'add'
                ? `为 ${ALL_DAYS[(showAdd.day || showAdd.day_of_week) - 1]}${showAdd.slot || ''} 添加值班人`
                : `为 ${showAdd.slot} 选择替补`}</h3>
              <button className="modal-close" onClick={() => { setShowAdd(null); setCandidates([]); setAddMode(null) }}>✕</button>
            </div>
            {addMode === 'replace' && (
              <p style={{ fontSize: 14, color: '#999', marginBottom: 16 }}>
                原值班人：<strong>{showAdd.members?.name}</strong>（不计时长，下周补排）
              </p>
            )}
            <div className="table-wrapper">
              <table>
                <thead><tr><th>姓名</th><th>角色</th><th>课表</th><th>操作</th></tr></thead>
                <tbody>
                  {candidates.length === 0 ? (
                    <tr><td colSpan={4} style={{ padding: 20, color: '#999' }}>暂无可选人员</td></tr>
                  ) : candidates.slice(0, 20).map(c => {
                    const noScheduleAtAll = c._noSchedule
                    return (
                    <tr key={c.id} style={noScheduleAtAll ? { background: '#f1f8e9' } : {}}>
                      <td>
                        <strong>{c.name}</strong>
                        {noScheduleAtAll && (
                          <span style={{
                            marginLeft: 6, fontSize: 10, color: '#2E7D32',
                            background: '#C8E6C9', padding: '1px 5px', borderRadius: 3,
                            fontWeight: 600
                          }}>空课表</span>
                        )}
                      </td>
                      <td><span className={`badge ${c.role === '部员' ? 'badge-red' : c.role === '部长' ? 'badge-gold' : 'badge-green'}`}>{c.role}</span></td>
                      <td>
                        {noScheduleAtAll ? (
                          <span style={{ fontSize: 12, color: '#2E7D32', fontWeight: 600 }}>✅ 优先</span>
                        ) : (
                          <span style={{ fontSize: 12, color: '#666' }}>该时段空闲</span>
                        )}
                      </td>
                      <td>
                        <button className="btn btn-small btn-primary"
                          onClick={() => confirmAddReplace(c.id)}>
                          {addMode === 'add' ? '添加' : '选为替补'}
                        </button>
                      </td>
                    </tr>
                  )})}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
