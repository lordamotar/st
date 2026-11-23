-- =====================================================================
-- 23_admin_role.sql — роль «Администратор»: те же права, что у руководителя, только другое название.
--  * Везде, где проверялся «руководитель», теперь проверяется «не менеджер» (is_owner и город менеджера).
--  * «Должен остаться хотя бы один активный руководитель» — по-прежнему про роль owner:
--    администратор не может быть последним, кто управляет программой.
--  * Новое значение 'admin' здесь нигде не упоминается в условиях: в одной транзакции с ADD VALUE
--    PostgreSQL не даёт его использовать (поэтому «role <> 'manager'»).
-- =====================================================================
\set ON_ERROR_STOP on

ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'admin';

CREATE OR REPLACE FUNCTION is_owner() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN current_app_user_id() IS NULL THEN session_user <> 'st_app'
    ELSE coalesce((SELECT role <> 'manager' FROM users WHERE id = current_app_user_id() AND active), false)
  END
$$;

ALTER TABLE users DROP CONSTRAINT manager_has_city;
ALTER TABLE users ADD CONSTRAINT manager_has_city CHECK (role <> 'manager' OR city_id IS NOT NULL);
