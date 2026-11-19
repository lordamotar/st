-- =====================================================================
-- 11_refs.sql — справочники «Способ доставки» и «Город клиента».
-- Город клиента — где живёт покупатель (любой город, не только города складов).
-- Справочники меняет руководитель, выбирают из них все сотрудники.
-- =====================================================================
\set ON_ERROR_STOP on

CREATE TABLE delivery_methods (
  id      serial PRIMARY KEY,
  name    text NOT NULL UNIQUE,
  active  boolean NOT NULL DEFAULT true
);
CREATE TABLE client_cities (
  id      serial PRIMARY KEY,
  name    text NOT NULL UNIQUE,
  active  boolean NOT NULL DEFAULT true
);
INSERT INTO delivery_methods (name) VALUES ('Самовывоз'), ('Доставка по городу'), ('Доставка в другой город');
INSERT INTO client_cities (name) SELECT name FROM cities ORDER BY id;

ALTER TABLE orders  ADD COLUMN delivery_method_id int REFERENCES delivery_methods(id);  -- у старых заказов пусто
ALTER TABLE clients ADD COLUMN client_city_id int REFERENCES client_cities(id);
-- Уже заведённым клиентам ставим город, где их завели
UPDATE clients c SET client_city_id = cc.id
FROM cities ci JOIN client_cities cc ON cc.name = ci.name
WHERE ci.id = c.city_id;

GRANT SELECT, INSERT, UPDATE ON delivery_methods, client_cities TO st_app;
GRANT USAGE ON SEQUENCE delivery_methods_id_seq, client_cities_id_seq TO st_app;
ALTER TABLE delivery_methods ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_cities    ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['delivery_methods', 'client_cities'] LOOP
    EXECUTE format('CREATE POLICY read_all ON %I FOR SELECT TO st_app USING (has_app_user())', t);
    EXECUTE format('CREATE POLICY owner_insert ON %I FOR INSERT TO st_app WITH CHECK (is_owner())', t);
    EXECUTE format('CREATE POLICY owner_update ON %I FOR UPDATE TO st_app USING (is_owner()) WITH CHECK (is_owner())', t);
  END LOOP;
END $$;

-- Заказы: добавляем доставку и город клиента в конец (прежние колонки не меняются)
CREATE OR REPLACE VIEW v_orders WITH (security_invoker = true) AS
SELECT o.id, o.order_date, o.status, c.name AS city, u.full_name AS manager,
       cl.phone AS client_phone, cl.last_name AS client_last_name, cl.first_name AS client_first_name,
       s.name AS source, pm.name AS payment_method,
       sum(i.qty)::int AS items_qty,
       sum(i.qty * i.sale_price) AS total,
       sum(i.qty * (i.list_price - i.sale_price)) AS discount_total,
       o.comment, o.cancel_reason, o.created_at,
       o.city_id, o.manager_id, o.client_id,
       dm.name AS delivery_method, cc.name AS client_city
FROM orders o
JOIN cities c ON c.id = o.city_id
JOIN users u ON u.id = o.manager_id
JOIN clients cl ON cl.id = o.client_id
JOIN sources s ON s.id = o.source_id
JOIN payment_methods pm ON pm.id = o.payment_method_id
JOIN order_items i ON i.order_id = o.id
LEFT JOIN delivery_methods dm ON dm.id = o.delivery_method_id
LEFT JOIN client_cities cc ON cc.id = cl.client_city_id
GROUP BY o.id, c.name, u.full_name, cl.phone, cl.last_name, cl.first_name, s.name, pm.name, dm.name, cc.name;
