import { useState, useEffect } from 'react'
import { supabase } from '../lib/supabase.js'
import { normalizeDutyEndWeek } from '../lib/duty-end.js'
import ShareLinksPanel from '../components/ShareLinksPanel.jsx'

export default function SemesterConfig() {
  const [config, setConfig] = useState(null)
  const [form, setForm] = useState({
    name: '', first_week_is_odd: true, total_weeks: 20,
    current_week: 1, current_mode: '一般', duty_end_week: ''
  })
  const [saving, setSaving] = useState(false)
  const [toast, setToast] = useState(null)

  useEffect(() => { loadConfig() }, [])

  async function loadConfig() {
    const { data } = await supabase.from('semester_config').select('*').limit(1).single()
    if (data) {
      setConfig(data)
      setForm({
        name: data.name,
        first_week_is_odd: data.first_week_is_odd,
        total_weeks: data.total_weeks,
        current_week: data.current_week || 1,
        current_mode: data.current_mode || '一般',
        duty_end_week: data.duty_end_week == null ? '' : String(data.duty_end_week)
      })
    }
  }

  async function handleSave() {
    setSaving(true)
    // 保存前兜底钳制，防止「当前周 > 总周数」这类非法配置写入
    const totalWeeks = Math.min(Math.max(parseInt(form.total_weeks) || 20, 1), 30)
    const payload = {
      ...form,
      total_weeks: totalWeeks,
      current_week: Math.min(Math.max(parseInt(form.current_week) || 1, 1), totalWeeks),
      // 值班截止周：留空 → null（不限制，一直排到总周数）；否则钳制到 1~totalWeeks 的整数
      duty_end_week: normalizeDutyEndWeek(form.duty_end_week, totalWeeks),
    }
    if (!payload.name || !String(payload.name).trim()) { setSaving(false); return showToast('请填写学期名称', 'error') }
    if (config) {
      const { error } = await supabase.from('semester_config').update(payload).eq('id', config.id)
      if (error) {
        const hint = String(error.message || '').includes('duty_end_week') ? '（请先在 Supabase 执行 database/migration-v9-duty-end-week.sql）' : ''
        setSaving(false); return showToast('保存失败：' + error.message + hint, 'error')
      }
    } else {
      const { data, error } = await supabase.from('semester_config').insert(payload).select()
      if (error) {
        const hint = String(error.message || '').includes('duty_end_week') ? '（请先在 Supabase 执行 database/migration-v9-duty-end-week.sql）' : ''
        setSaving(false); return showToast('保存失败：' + error.message + hint, 'error')
      }
      if (data) setConfig(data[0])
    }
    setSaving(false)
    loadConfig()
    showToast('学期配置保存成功', 'success')
  }

  async function handleClearSchedules() {
    if (!confirm('确定清空所有课表数据吗？此操作不可恢复！\n\n（成员信息会保留，课表需要重新录入）')) return
    const { error } = await supabase.from('course_schedules').delete().neq('id', '00000000-0000-0000-0000-000000000000')
    if (error) return showToast('清空失败：' + error.message, 'error')
    showToast('课表已清空', 'success')
  }

  // 清理「截止周之后」已生成的排班：这些周不再需要值班，留着会虚增值班时长统计
  async function handleCleanBeyondEnd() {
    const totalWeeks = Math.min(Math.max(parseInt(form.total_weeks) || 20, 1), 30)
    const end = normalizeDutyEndWeek(form.duty_end_week, totalWeeks)
    if (end === null) return showToast('请先填写「值班截止周」并保存，再清理', 'error')
    if (end >= totalWeeks) return showToast('当前没有超过截止周的排班需要清理', 'error')
    if (!confirm(`确定删除第 ${end + 1} 周 ～ 第 ${totalWeeks} 周的所有排班记录吗？\n\n这些周已超过值班截止周（第 ${end} 周），删除后不再计入值班时长，操作不可恢复。`)) return
    const { error } = await supabase.from('assignments').delete().gt('week_number', end)
    if (error) return showToast('清理失败：' + error.message, 'error')
    showToast(`已清理第 ${end + 1} 周之后的排班记录`, 'success')
  }

  function showToast(msg, type) {
    setToast({ msg, type })
    setTimeout(() => setToast(null), 3000)
  }

  return (
    <div className="page-container">
      {toast && <div className={`toast toast-${toast.type}`}>{toast.msg}</div>}

      <div className="page-header">
        <h2 className="page-title">学期设置</h2>
        <button className="btn btn-primary" onClick={handleSave} disabled={saving}>
          {saving ? '保存中...' : '💾 保存设置'}
        </button>
      </div>

      <div className="card" style={{ maxWidth: 600, marginBottom: 24 }}>
        <div className="card-title">学期基本配置</div>
        <div className="form-group">
          <label className="form-label">学期名称</label>
          <input className="form-input" value={form.name}
            onChange={e => setForm({ ...form, name: e.target.value })}
            placeholder="例如：2026-2027学年秋季学期" />
        </div>
        <div className="form-group">
          <label className="form-label">总周数</label>
          <input className="form-input" type="number" min="1" max="30"
            value={form.total_weeks}
            onChange={e => { const v = parseInt(e.target.value) || 1; setForm({ ...form, total_weeks: Math.min(Math.max(v, 1), 30) }) }} />
        </div>
        <div className="form-group">
          <label className="form-label">值班截止周（第几周后不再排班）</label>
          <input className="form-input" type="number" min="1" max={form.total_weeks || 30}
            placeholder={`留空 = 不限制（一直排到第 ${form.total_weeks || 20} 周）`}
            value={form.duty_end_week}
            onChange={e => setForm({ ...form, duty_end_week: e.target.value })} />
          <p style={{ fontSize: 12, color: '#999', marginTop: 4 }}>
            期末周（如第 17 周）之后不再需要值班时，把截止周设为 17：<strong>截止周当周照常排班</strong>，
            之后的周不会自动生成、也不会手动生成排班，不计入值班时长统计。留空表示不限制。修改后请点右上角「保存设置」。
          </p>
        </div>
        <div className="form-group">
          <label className="form-label">当前是第几周？</label>
          <input className="form-input" type="number" min="1" max={form.total_weeks || 30}
            value={form.current_week}
            onChange={e => { const v = parseInt(e.target.value) || 1; const maxW = form.total_weeks || 30; setForm({ ...form, current_week: Math.min(Math.max(v, 1), maxW) }) }} />
          <p style={{ fontSize: 12, color: '#999', marginTop: 4 }}>
            当前周及之前的排班将被锁定，不可重新生成。当前周已由系统每周一自动更新，无需手动操作。
          </p>
        </div>
        <div className="form-group">
          <label className="form-label">排班模式</label>
          <select className="form-select" value={form.current_mode}
            onChange={e => setForm({ ...form, current_mode: e.target.value })}>
            <option value="一般">一般模式（默认，避免同一人连续两周值班）</option>
            <option value="紧急">紧急模式（允许连续值班，确保每天每时段都有人）</option>
          </select>
          <p style={{ fontSize: 12, color: '#999', marginTop: 4 }}>
            一般模式会排除上周已值班的同学，让排班更公平；人手紧张时切换为紧急模式，
            系统将不再限制连续值班，并在排班记录中标记 is_emergency。
          </p>
        </div>
        <div className="form-group">
          <label className="form-label">第一周是单周还是双周？</label>
          <select className="form-select" value={form.first_week_is_odd}
            onChange={e => setForm({ ...form, first_week_is_odd: e.target.value === 'true' })}>
            <option value="true">单周</option>
            <option value="false">双周</option>
          </select>
          <p style={{ fontSize: 12, color: '#999', marginTop: 4 }}>
            按学校教学周历设置。例如：第1教学周是单周则选"单周"。
          </p>
        </div>
      </div>

      <div className="card" style={{ maxWidth: 600 }}>
        <div className="card-title" style={{ color: '#C62828' }}>⚠️ 危险操作</div>
        <p style={{ fontSize: 14, color: '#999', marginBottom: 16 }}>
          如果已经生成过「截止周之后」的排班（例如先排了第 18 周才发现不需要值班），
          可以一键清理，避免这些无意义的排班记录计入值班时长统计。
        </p>
        <button className="btn btn-danger" onClick={handleCleanBeyondEnd} style={{ marginBottom: 20 }}>
          🧹 清理截止周之后的排班
        </button>
        <p style={{ fontSize: 14, color: '#999', marginBottom: 16 }}>
          新学期开始时，可以清空所有旧课表数据。成员信息会保留。
        </p>
        <button className="btn btn-danger" onClick={handleClearSchedules}>
          🗑 清空所有课表
        </button>
      </div>

      <ShareLinksPanel currentWeek={form.current_week || 1} totalWeeks={form.total_weeks || 20} />
    </div>
  )
}
