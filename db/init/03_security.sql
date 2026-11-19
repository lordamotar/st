-- =====================================================================
-- 03_security.sql — пользователь бэкенда st_app и правила доступа (RLS)
--
-- Сайт (витрина) берёт товары только из представлений v_catalog*, где нет
-- закупа и точных остатков, поэтому может работать без app.user_id.
--
-- Бэкенд подключается к базе как st_app и в каждой транзакции указывает
-- сотрудника: SET LOCAL app.user_id = '<id>'. Дальше база сама решает,
-- что этому сотруднику видно:
--   руководитель — всё;
--   менеджер     — заказы и клиенты своего города, остатки всех городов;
--                  закупочные цены, маржа и журнал действий скрыты.
-- Без app.user_id пользователь st_app не видит ни одного заказа.
-- =====================================================================
\set ON_ERROR_STOP on

\getenv app_pw APP_DB_PASSWORD
\if :{?app_pw}
\else
  DO $$ BEGIN RAISE EXCEPTION 'Не задана переменная окружения APP_DB_PASSWORD'; END $$;
\endif
SELECT format('CREATE ROLE st_app LOGIN PASSWORD %L', :'app_pw') \gexec
\unset app_pw

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO st_app;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;

-- ---------- Права на таблицы ----------
GRANT SELECT, INSERT, UPDATE ON cities, categories, products, product_variants, product_images,
                                sources, payment_methods, settings, users TO st_app;
GRANT DELETE ON product_images TO st_app;
GRANT SELECT, INSERT, UPDATE ON product_costs TO st_app;
GRANT SELECT, UPDATE ON clients TO st_app;           -- создание клиента только через get_or_create_client
GRANT SELECT, INSERT, UPDATE ON orders TO st_app;
GRANT SELECT, INSERT ON order_items TO st_app;
GRANT SELECT ON order_item_costs, stock_movements, audit_log TO st_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO st_app;

GRANT EXECUTE ON FUNCTION
  current_app_user_id(), current_app_user(), has_app_user(), is_owner(), my_city_id(), require_app_user(), require_owner(),
  normalize_phone(text), stock_qty(int, int), variant_price(int), variant_title(int), setting_num(text, numeric), lock_stock(int, int),
  get_or_create_client(text, text, text, int),
  create_order(text, text, text, int, int, jsonb, date, text, int, int),
  cancel_order(bigint, text), approve_order(bigint),
  add_receipt(int, int, int, text), transfer_stock(int, int, int, int, text),
  write_off(int, int, int, text), set_stock_after_count(int, int, int, text)
TO st_app;

-- ---------- Row Level Security ----------
ALTER TABLE cities            ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories        ENABLE ROW LEVEL SECURITY;
ALTER TABLE products          ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_variants  ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_images    ENABLE ROW LEVEL SECURITY;
ALTER TABLE sources           ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_methods   ENABLE ROW LEVEL SECURITY;
ALTER TABLE settings          ENABLE ROW LEVEL SECURITY;
ALTER TABLE users             ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_costs     ENABLE ROW LEVEL SECURITY;
ALTER TABLE clients           ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders            ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items       ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_item_costs  ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements   ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log         ENABLE ROW LEVEL SECURITY;

-- Справочники: читают все сотрудники, меняет руководитель
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cities', 'categories', 'products', 'product_variants', 'product_images',
                           'sources', 'payment_methods', 'settings', 'users'] LOOP
    EXECUTE format('CREATE POLICY read_all ON %I FOR SELECT TO st_app USING (has_app_user())', t);
    EXECUTE format('CREATE POLICY owner_insert ON %I FOR INSERT TO st_app WITH CHECK (is_owner())', t);
    EXECUTE format('CREATE POLICY owner_update ON %I FOR UPDATE TO st_app USING (is_owner()) WITH CHECK (is_owner())', t);
  END LOOP;
END $$;

CREATE POLICY owner_delete ON product_images FOR DELETE TO st_app USING (is_owner());

-- Закуп: только руководитель
CREATE POLICY owner_only ON product_costs    FOR ALL    TO st_app USING (is_owner()) WITH CHECK (is_owner());
CREATE POLICY owner_only ON order_item_costs FOR SELECT TO st_app USING (is_owner());
CREATE POLICY owner_only ON audit_log        FOR SELECT TO st_app USING (is_owner());

-- Остатки: видят все сотрудники (нужно, чтобы подсказать клиенту наличие в другом городе)
CREATE POLICY read_all ON stock_movements FOR SELECT TO st_app USING (has_app_user());

-- Заказы: руководитель — все, менеджер — своего города
CREATE POLICY city_read ON orders FOR SELECT TO st_app
  USING (is_owner() OR city_id = my_city_id());
CREATE POLICY city_insert ON orders FOR INSERT TO st_app
  WITH CHECK (is_owner() OR (city_id = my_city_id() AND manager_id = current_app_user_id()));
CREATE POLICY city_update ON orders FOR UPDATE TO st_app
  USING (is_owner() OR city_id = my_city_id())
  WITH CHECK (is_owner() OR city_id = my_city_id());

-- Позиции: видны, если виден сам заказ
CREATE POLICY via_order_read ON order_items FOR SELECT TO st_app
  USING (EXISTS (SELECT 1 FROM orders o WHERE o.id = order_id));
CREATE POLICY via_order_insert ON order_items FOR INSERT TO st_app
  WITH CHECK (EXISTS (SELECT 1 FROM orders o WHERE o.id = order_id));

-- Клиенты: менеджер видит заведённых в его городе и тех, кто покупал в его городе
CREATE POLICY city_read ON clients FOR SELECT TO st_app
  USING (is_owner() OR city_id = my_city_id()
         OR EXISTS (SELECT 1 FROM orders o WHERE o.client_id = clients.id));
CREATE POLICY city_update ON clients FOR UPDATE TO st_app
  USING (is_owner() OR city_id = my_city_id()
         OR EXISTS (SELECT 1 FROM orders o WHERE o.client_id = clients.id))
  WITH CHECK (true);

-- Телефон клиента менять может только руководитель (иначе можно «перепривязать» историю покупок)
CREATE FUNCTION clients_before_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.phone IS DISTINCT FROM OLD.phone AND NOT is_owner() THEN
    RAISE EXCEPTION 'Телефон клиента меняет только руководитель';
  END IF;
  NEW.phone := normalize_phone(NEW.phone);
  NEW.id := OLD.id; NEW.created_at := OLD.created_at; NEW.created_by := OLD.created_by;
  IF NOT is_owner() THEN NEW.city_id := OLD.city_id; NEW.first_source_id := OLD.first_source_id; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER clients_before_update BEFORE UPDATE ON clients
  FOR EACH ROW EXECUTE FUNCTION clients_before_update();

-- Пользователи: менеджер не может сделать себя руководителем (политика owner_update выше),
-- а руководитель не может случайно отключить последнего активного руководителя.
CREATE FUNCTION users_keep_one_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE role = 'owner' AND active) THEN
    RAISE EXCEPTION 'Должен остаться хотя бы один активный руководитель';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER users_keep_one_owner AFTER UPDATE ON users
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION users_keep_one_owner();
