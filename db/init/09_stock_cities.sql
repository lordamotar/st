-- =====================================================================
-- 09_stock_cities.sql — остатки каких городов видит менеджер.
-- Вместо «свой город / все города» (stock_scope) руководитель отмечает
-- конкретные города. Свой город менеджер видит всегда.
-- =====================================================================
\set ON_ERROR_STOP on

ALTER TABLE users ADD COLUMN stock_cities int[] NOT NULL DEFAULT '{}';
-- Кому раньше были открыты все города — открываем все нынешние
UPDATE users SET stock_cities = (SELECT array_agg(id ORDER BY id) FROM cities) WHERE stock_scope = 'all';

CREATE OR REPLACE FUNCTION can_see_stock(p_city int) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT is_owner() OR EXISTS (
    SELECT 1 FROM users u WHERE u.id = current_app_user_id() AND u.active
      AND (u.city_id = p_city OR p_city = ANY (u.stock_cities)))
$$;

ALTER TABLE users DROP COLUMN stock_scope;
