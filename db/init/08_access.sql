-- =====================================================================
-- 08_access.sql — уровни доступа менеджеров (настраивает руководитель).
--   orders_scope: own  — только свои заказы (по умолчанию)
--                 city — все заказы своего города
--                 all  — заказы всех городов
--   stock_scope:  city — остатки и движения склада только своего города (по умолчанию)
--                 all  — все города
-- Отменять менеджер может только свои заказы, даже если видит чужие.
-- Руководитель видит и может всё.
-- =====================================================================
\set ON_ERROR_STOP on

ALTER TABLE users
  ADD COLUMN orders_scope text NOT NULL DEFAULT 'own' CHECK (orders_scope IN ('own', 'city', 'all')),
  ADD COLUMN stock_scope  text NOT NULL DEFAULT 'city' CHECK (stock_scope IN ('city', 'all'));

CREATE FUNCTION can_see_order(p_manager int, p_city int) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT is_owner() OR EXISTS (
    SELECT 1 FROM users u WHERE u.id = current_app_user_id() AND u.active
      AND (u.id = p_manager OR u.orders_scope = 'all' OR (u.orders_scope = 'city' AND u.city_id = p_city)))
$$;

CREATE FUNCTION can_see_stock(p_city int) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT is_owner() OR EXISTS (
    SELECT 1 FROM users u WHERE u.id = current_app_user_id() AND u.active
      AND (u.stock_scope = 'all' OR u.city_id = p_city))
$$;

REVOKE EXECUTE ON FUNCTION can_see_order(int, int), can_see_stock(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION can_see_order(int, int), can_see_stock(int) TO st_app;

-- Заказы (позиции, продажи, отчёты и дашборд строятся на них и наследуют это правило)
DROP POLICY city_read ON orders;
DROP POLICY city_update ON orders;
CREATE POLICY scope_read ON orders FOR SELECT TO st_app USING (can_see_order(manager_id, city_id));
CREATE POLICY own_update ON orders FOR UPDATE TO st_app
  USING (is_owner() OR manager_id = current_app_user_id())
  WITH CHECK (is_owner() OR manager_id = current_app_user_id());

-- Клиенты: заведённые самим сотрудником или из видимых ему заказов
DROP POLICY city_read ON clients;
DROP POLICY city_update ON clients;
CREATE POLICY scope_read ON clients FOR SELECT TO st_app
  USING (is_owner() OR created_by = current_app_user_id()
         OR EXISTS (SELECT 1 FROM orders o WHERE o.client_id = clients.id));
CREATE POLICY scope_update ON clients FOR UPDATE TO st_app
  USING (is_owner() OR created_by = current_app_user_id()
         OR EXISTS (SELECT 1 FROM orders o WHERE o.client_id = clients.id))
  WITH CHECK (true);

-- Склад: движения и остатки только видимых городов
DROP POLICY read_all ON stock_movements;
CREATE POLICY scope_read ON stock_movements FOR SELECT TO st_app USING (can_see_stock(city_id));

-- Невидимые города убираем из остатков совсем, а не показываем нулями
CREATE OR REPLACE VIEW v_stock WITH (security_invoker = true) AS
SELECT c.id AS city_id, c.name AS city,
       p.id AS product_id, p.name AS product, v.id AS variant_id, v.name AS variant, v.sku,
       cat.name AS category, coalesce(v.retail_price, p.retail_price) AS retail_price,
       coalesce(sum(m.qty), 0)::int AS qty
FROM cities c
CROSS JOIN product_variants v
JOIN products p ON p.id = v.product_id
JOIN categories cat ON cat.id = p.category_id
LEFT JOIN stock_movements m ON m.city_id = c.id AND m.variant_id = v.id
WHERE c.active AND p.active AND v.active AND can_see_stock(c.id)
GROUP BY c.id, c.name, p.id, p.name, v.id, v.name, v.sku, cat.name, v.retail_price, p.retail_price;
