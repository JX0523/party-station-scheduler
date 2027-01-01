-- =============================================
-- 迁移 v9：学期「值班截止周」duty_end_week（2027-01-01）
-- 用途：管理员可随时把「本学期值班截止到第几周」调到某一周：
--       截止周当周仍正常排班；之后的周不再自动/手动生成排班，
--       不会产生新的值班记录，因此不影响值班时长统计。
--       留空（NULL）= 不限制（一直排到 total_weeks）。
-- 幂等：可重复执行。
-- 执行方式：Supabase SQL Editor 手动执行（沙盒库 + 正式库各一次）
-- =============================================

ALTER TABLE semester_config ADD COLUMN IF NOT EXISTS duty_end_week INTEGER;

COMMENT ON COLUMN semester_config.duty_end_week IS '本学期最后需要排班的周；NULL = 不限制（按 total_weeks）';

-- 说明：semester_config 的 RLS 策略与 GRANT 是表级的，新列自动沿用，无需额外授权。
