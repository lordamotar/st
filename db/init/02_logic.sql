-- =====================================================================
-- 02_logic.sql — правила: кто действует, проверка остатков, скидки,
-- отмены, журнал действий, функции для бэкенда.
--
-- Как бэкенд сообщает базе, кто работает:
--   BEGIN;
--   SET LOCAL app.user_id = '5';   -- id сотрудника из таблицы users
--   ... запросы ...
--   COMMIT;
-- =====================================================================
\set ON_ERROR_STOP on

-- ---------- Кто сейчас действует ----------
CREATE FUNCTION current_app_user_id() RETURNS int
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.user_id', true), '')::int
$$;

-- Данные текущего сотрудника (только активного).
CREATE FUNCTION current_app_user() RETURNS users
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT u.* FROM users u WHERE u.id = current_app_user_id() AND u.active
$$;

-- Руководитель? Также true для администратора базы (Adminer, обслуживание),
-- который подключился не как st_app и не указал app.user_id.
CREATE FUNCTION is_owner() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN current_app_user_id() IS NULL THEN session_user <> 'st_app'
    ELSE coalesce((SELECT role = 'owner' FROM users WHERE id = current_app_user_id() AND active), false)
  END
$$;

-- Есть ли активный сотрудник в текущей сессии.
CREATE FUNCTION has_app_user() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM users WHERE id = current_app_user_id() AND active)
$$;

CREATE FUNCTION my_city_id() RETURNS int
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT city_id FROM users WHERE id = current_app_user_id() AND active
$$;

-- Бросает ошибку, если сотрудник не указан, не найден или уволен.
CREATE FUNCTION require_app_user() RETURNS users
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE u users;
BEGIN
  IF current_app_user_id() IS NULL AND session_user <> 'st_app' THEN
    RETURN NULL;  -- администратор базы
  END IF;
  SELECT * INTO u FROM users WHERE id = current_app_user_id() AND active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Сотрудник не указан или отключён (app.user_id = %)', current_setting('app.user_id', true)
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN u;
END $$;

CREATE FUNCTION require_owner() RETURNS void
LANGUAGE plpgsql STABLE AS $$
BEGIN
  PERFORM require_app_user();
  IF NOT is_owner() THEN
    RAISE EXCEPTION 'Действие доступно только руководителю' USING ERRCODE = 'insufficient_privilege';
  END IF;
END $$;

-- ---------- Вспомогательные ----------
-- Телефон к виду 7XXXXXXXXXX: "+7 (701) 123-45-67", "87011234567", "7011234567" → 77011234567
CREATE FUNCTION normalize_phone(p text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE d text := regexp_replace(coalesce(p, ''), '\D', '', 'g');
BEGIN
  IF length(d) = 10 THEN d := '7' || d; END IF;
  IF length(d) = 11 AND left(d, 1) = '8' THEN d := '7' || substr(d, 2); END IF;
  IF d !~ '^7[0-9]{10}$' THEN
    RAISE EXCEPTION 'Неверный телефон: "%". Нужен казахстанский номер из 11 цифр', p;
  END IF;
  RETURN d;
END $$;

CREATE FUNCTION stock_qty(p_city int, p_variant int) RETURNS int
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(sum(qty), 0)::int FROM stock_movements WHERE city_id = p_city AND variant_id = p_variant
$$;

-- Цена варианта: своя или базовая цена товара
CREATE FUNCTION variant_price(p_variant int) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(v.retail_price, p.retail_price)
  FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.id = p_variant
$$;

-- Полное название для сообщений: «Стул Verona (ткань) — Серый»
CREATE FUNCTION variant_title(p_variant int) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT p.name || ' — ' || v.name
  FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.id = p_variant
$$;

CREATE FUNCTION setting_num(p_key text, p_default numeric) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce((SELECT value::numeric FROM settings WHERE key = p_key), p_default)
$$;

-- Блокировка по (город, вариант товара): две одновременные продажи последней единицы
-- выполнятся по очереди, и вторая получит ошибку «недостаточно остатка».
CREATE FUNCTION lock_stock(p_city int, p_variant int) RETURNS void
LANGUAGE sql AS $$ SELECT pg_advisory_xact_lock(p_city, p_variant) $$;

-- Дата изменения карточки
CREATE FUNCTION touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TRIGGER touch BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Запрет изменения/удаления (для журналов и позиций заказа)
CREATE FUNCTION forbid_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Строки таблицы % нельзя изменять или удалять. %', TG_TABLE_NAME,
    CASE TG_TABLE_NAME
      WHEN 'order_items' THEN 'Отмените заказ и оформите новый.'
      WHEN 'orders' THEN 'Заказ можно только отменить с указанием причины.'
      ELSE 'Внесите новую строку-корректировку.'
    END;
END $$;

-- ---------- Журнал действий ----------
CREATE FUNCTION audit_row() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r_old jsonb; r_new jsonb; rid text;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN r_old := to_jsonb(OLD); END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN r_new := to_jsonb(NEW); END IF;
  IF TG_OP = 'UPDATE' AND r_old = r_new THEN RETURN NULL; END IF;
  rid := coalesce(r_new, r_old) ->> coalesce(TG_ARGV[0], 'id');
  INSERT INTO audit_log (app_user_id, db_user, table_name, row_id, action, old_data, new_data)
  VALUES (current_app_user_id(), session_user, TG_TABLE_NAME, rid, TG_OP, r_old, r_new);
  RETURN NULL;
END $$;

CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON users           FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON products        FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON product_variants FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON product_images  FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON product_costs   FOR EACH ROW EXECUTE FUNCTION audit_row('variant_id');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON categories      FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON settings        FOR EACH ROW EXECUTE FUNCTION audit_row('key');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON clients         FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON orders          FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT                     ON order_items     FOR EACH ROW EXECUTE FUNCTION audit_row();

CREATE TRIGGER no_change BEFORE UPDATE OR DELETE ON order_items      FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_change BEFORE UPDATE OR DELETE ON order_item_costs FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_change BEFORE UPDATE OR DELETE ON stock_movements  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_change BEFORE UPDATE OR DELETE ON audit_log        FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER no_delete BEFORE DELETE           ON orders           FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- ---------- Заказ: создание ----------
CREATE FUNCTION orders_before_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE u users; m users;
BEGIN
  u := require_app_user();
  NEW.created_by := u.id;
  NEW.manager_id := coalesce(NEW.manager_id, u.id);
  NEW.city_id    := coalesce(NEW.city_id, u.city_id);
  NEW.created_at := now();
  NEW.approved_by := NULL; NEW.approved_at := NULL;
  NEW.cancelled_by := NULL; NEW.cancelled_at := NULL; NEW.cancel_reason := NULL;

  IF NEW.status <> 'confirmed' THEN
    RAISE EXCEPTION 'Новый заказ создаётся со статусом confirmed';
  END IF;

  IF NOT is_owner() THEN
    IF NEW.manager_id <> u.id OR NEW.city_id IS DISTINCT FROM u.city_id THEN
      RAISE EXCEPTION 'Менеджер оформляет заказы только на себя и только в своём городе';
    END IF;
    IF NEW.order_date NOT BETWEEN current_date - 3 AND current_date THEN
      RAISE EXCEPTION 'Дату заказа можно поставить не раньше чем 3 дня назад и не в будущем';
    END IF;
  END IF;

  SELECT * INTO m FROM users WHERE id = NEW.manager_id;
  IF NOT m.active OR m.city_id IS DISTINCT FROM NEW.city_id AND m.role = 'manager' THEN
    RAISE EXCEPTION 'Менеджер % не активен или работает в другом городе', m.full_name;
  END IF;
  IF NOT (SELECT active FROM cities WHERE id = NEW.city_id) THEN
    RAISE EXCEPTION 'Город отключён';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER orders_before_insert BEFORE INSERT ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_before_insert();

-- ---------- Заказ: изменение (подтверждение скидки, отмена, комментарий) ----------
CREATE FUNCTION orders_before_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE u users; owner boolean;
BEGIN
  u := require_app_user();
  owner := is_owner();

  -- Неизменяемые поля
  IF (NEW.id, NEW.city_id, NEW.manager_id, NEW.client_id, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.city_id, OLD.manager_id, OLD.client_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'Город, менеджера и клиента в заказе менять нельзя. Отмените заказ и оформите новый';
  END IF;
  IF NOT owner AND (NEW.order_date, NEW.source_id, NEW.payment_method_id)
                   IS DISTINCT FROM (OLD.order_date, OLD.source_id, OLD.payment_method_id) THEN
    RAISE EXCEPTION 'Дату, источник и оплату в заказе может менять только руководитель';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'cancelled' THEN
      RAISE EXCEPTION 'Отменённый заказ нельзя восстановить. Оформите новый';
    ELSIF NEW.status = 'cancelled' THEN
      -- Менеджер может отменить только сегодняшний заказ. Более старые отменяет руководитель:
      -- иначе можно продать за наличные, а потом «отменить» продажу.
      IF NOT owner AND OLD.created_at < date_trunc('day', now()) THEN
        RAISE EXCEPTION 'Заказ прошлых дней отменяет только руководитель';
      END IF;
      NEW.cancelled_by := u.id;
      NEW.cancelled_at := now();
    ELSIF OLD.status = 'pending_approval' AND NEW.status = 'confirmed' THEN
      IF NOT owner THEN
        RAISE EXCEPTION 'Скидку выше порога подтверждает только руководитель';
      END IF;
      NEW.approved_by := u.id;
      NEW.approved_at := now();
    ELSIF OLD.status = 'confirmed' AND NEW.status = 'pending_approval' THEN
      NULL;  -- ставится автоматически при большой скидке
    ELSE
      RAISE EXCEPTION 'Недопустимая смена статуса: % → %', OLD.status, NEW.status;
    END IF;
  ELSE
    -- служебные поля руками не меняются
    NEW.approved_by := OLD.approved_by;   NEW.approved_at := OLD.approved_at;
    NEW.cancelled_by := OLD.cancelled_by; NEW.cancelled_at := OLD.cancelled_at;
    NEW.cancel_reason := OLD.cancel_reason;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER orders_before_update BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_before_update();

-- При отмене возвращаем товар на остаток
CREATE FUNCTION orders_after_cancel() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO stock_movements (city_id, variant_id, qty, type, order_item_id, comment, created_by)
  SELECT NEW.city_id, i.variant_id, i.qty, 'sale_cancel', i.id,
         'Отмена заказа №' || NEW.id || ': ' || NEW.cancel_reason, current_app_user_id()
  FROM order_items i WHERE i.order_id = NEW.id;
  RETURN NULL;
END $$;

CREATE TRIGGER orders_after_cancel AFTER UPDATE OF status ON orders
  FOR EACH ROW WHEN (NEW.status = 'cancelled' AND OLD.status <> 'cancelled')
  EXECUTE FUNCTION orders_after_cancel();

-- ---------- Позиция заказа: цены, остаток, себестоимость, скидка ----------
CREATE FUNCTION order_items_before_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE o orders; p products; v product_variants; have int;
BEGIN
  PERFORM require_app_user();
  SELECT * INTO o FROM orders WHERE id = NEW.order_id FOR UPDATE;
  IF o.status = 'cancelled' THEN
    RAISE EXCEPTION 'Заказ №% отменён, в него нельзя добавлять товары', o.id;
  END IF;
  IF o.created_at < now() - interval '1 hour' AND NOT is_owner() THEN
    RAISE EXCEPTION 'Добавлять товары в заказ можно только в течение часа после создания';
  END IF;

  SELECT * INTO v FROM product_variants WHERE id = NEW.variant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Вариант товара id=% не найден', NEW.variant_id;
  END IF;
  SELECT * INTO p FROM products WHERE id = v.product_id;
  IF NOT (p.active AND v.active) THEN
    RAISE EXCEPTION 'Товар «%» снят с продажи', variant_title(v.id);
  END IF;

  NEW.list_price := variant_price(v.id);               -- прайс берётся из базы, а не из формы
  NEW.sale_price := coalesce(NEW.sale_price, NEW.list_price);
  NEW.created_at := now();

  PERFORM lock_stock(o.city_id, NEW.variant_id);
  have := stock_qty(o.city_id, NEW.variant_id);
  IF have < NEW.qty THEN
    RAISE EXCEPTION 'Недостаточно остатка: «%» в наличии % шт., в заказе % шт.', variant_title(v.id), have, NEW.qty
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER order_items_before_insert BEFORE INSERT ON order_items
  FOR EACH ROW EXECUTE FUNCTION order_items_before_insert();

CREATE FUNCTION order_items_after_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE o orders; limit_pct numeric;
BEGIN
  SELECT * INTO o FROM orders WHERE id = NEW.order_id;

  INSERT INTO stock_movements (city_id, variant_id, qty, type, order_item_id, comment, created_by)
  VALUES (o.city_id, NEW.variant_id, -NEW.qty, 'sale', NEW.id, 'Заказ №' || o.id, current_app_user_id());

  INSERT INTO order_item_costs (order_item_id, unit_cost)
  VALUES (NEW.id, (SELECT c.cost FROM product_costs c
                   WHERE c.variant_id = NEW.variant_id AND c.valid_from <= o.order_date
                   ORDER BY c.valid_from DESC LIMIT 1));

  -- Скидка больше порога → заказ ждёт подтверждения руководителя
  limit_pct := setting_num('discount_approval_pct', 10);
  IF NEW.sale_price < NEW.list_price * (1 - limit_pct / 100) AND o.status = 'confirmed' AND NOT is_owner() THEN
    UPDATE orders SET status = 'pending_approval' WHERE id = o.id;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER order_items_after_insert AFTER INSERT ON order_items
  FOR EACH ROW EXECUTE FUNCTION order_items_after_insert();

-- Заказ без единой позиции не сохранится (проверка в конце транзакции)
CREATE FUNCTION orders_must_have_items() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM order_items WHERE order_id = NEW.id) THEN
    RAISE EXCEPTION 'Заказ №% без товаров', NEW.id;
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER orders_must_have_items AFTER INSERT ON orders
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION orders_must_have_items();

-- =====================================================================
-- Функции для бэкенда
-- =====================================================================

-- Найти клиента по телефону или создать нового. Возвращает id клиента.
CREATE FUNCTION get_or_create_client(p_phone text, p_first_name text, p_last_name text DEFAULT NULL,
                                     p_source_id int DEFAULT NULL)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE u users; ph text := normalize_phone(p_phone); cid int;
BEGIN
  u := require_app_user();
  IF coalesce(trim(p_first_name), '') = '' THEN
    RAISE EXCEPTION 'Укажите имя клиента';
  END IF;
  SELECT id INTO cid FROM clients WHERE phone = ph;
  IF FOUND THEN
    UPDATE clients SET last_name = coalesce(last_name, nullif(trim(p_last_name), '')) WHERE id = cid;
    RETURN cid;
  END IF;
  INSERT INTO clients (phone, first_name, last_name, first_source_id, city_id, created_by)
  VALUES (ph, trim(p_first_name), nullif(trim(p_last_name), ''), p_source_id, u.city_id, u.id)
  RETURNING id INTO cid;
  RETURN cid;
END $$;

-- Оформить продажу одним вызовом.
-- p_items: '[{"variant_id":1,"qty":1,"sale_price":280000},{"variant_id":3,"qty":6}]'
-- sale_price можно не указывать — возьмётся цена по прайсу.
-- p_city_id и p_manager_id нужны только руководителю; менеджеру подставятся его данные.
CREATE FUNCTION create_order(
  p_client_phone text, p_client_first_name text, p_client_last_name text,
  p_source_id int, p_payment_method_id int, p_items jsonb,
  p_order_date date DEFAULT current_date, p_comment text DEFAULT NULL,
  p_city_id int DEFAULT NULL, p_manager_id int DEFAULT NULL
) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE cid int; oid bigint; it jsonb;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'В заказе нет товаров';
  END IF;
  cid := get_or_create_client(p_client_phone, p_client_first_name, p_client_last_name, p_source_id);

  INSERT INTO orders (order_date, city_id, manager_id, client_id, source_id, payment_method_id, comment)
  VALUES (p_order_date, p_city_id, p_manager_id, cid, p_source_id, p_payment_method_id, nullif(trim(p_comment), ''))
  RETURNING id INTO oid;

  FOR it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    INSERT INTO order_items (order_id, variant_id, qty, list_price, sale_price)
    VALUES (oid, (it->>'variant_id')::int, (it->>'qty')::int, 1, (it->>'sale_price')::numeric);
  END LOOP;
  RETURN oid;
END $$;

CREATE FUNCTION cancel_order(p_order_id bigint, p_reason text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'Укажите причину отмены'; END IF;
  UPDATE orders SET status = 'cancelled', cancel_reason = trim(p_reason) WHERE id = p_order_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Заказ №% не найден или нет доступа', p_order_id; END IF;
END $$;

CREATE FUNCTION approve_order(p_order_id bigint) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM require_owner();
  UPDATE orders SET status = 'confirmed' WHERE id = p_order_id AND status = 'pending_approval';
  IF NOT FOUND THEN RAISE EXCEPTION 'Заказ №% не ждёт подтверждения', p_order_id; END IF;
END $$;

-- Приход товара (руководитель)
CREATE FUNCTION add_receipt(p_city_id int, p_variant_id int, p_qty int, p_comment text DEFAULT NULL)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE mid bigint;
BEGIN
  PERFORM require_owner();
  IF p_qty <= 0 THEN RAISE EXCEPTION 'Количество прихода должно быть больше нуля'; END IF;
  INSERT INTO stock_movements (city_id, variant_id, qty, type, comment, created_by)
  VALUES (p_city_id, p_variant_id, p_qty, 'receipt', p_comment, current_app_user_id())
  RETURNING id INTO mid;
  RETURN mid;
END $$;

-- Перемещение между городами (руководитель)
CREATE FUNCTION transfer_stock(p_from_city int, p_to_city int, p_variant_id int, p_qty int, p_comment text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE tid uuid := gen_random_uuid(); have int;
BEGIN
  PERFORM require_owner();
  IF p_qty <= 0 THEN RAISE EXCEPTION 'Количество должно быть больше нуля'; END IF;
  IF p_from_city = p_to_city THEN RAISE EXCEPTION 'Города отправки и получения совпадают'; END IF;
  PERFORM lock_stock(p_from_city, p_variant_id);
  have := stock_qty(p_from_city, p_variant_id);
  IF have < p_qty THEN RAISE EXCEPTION 'Недостаточно остатка для перемещения: есть % шт.', have; END IF;
  INSERT INTO stock_movements (city_id, variant_id, qty, type, transfer_id, comment, created_by) VALUES
    (p_from_city, p_variant_id, -p_qty, 'transfer_out', tid, p_comment, current_app_user_id()),
    (p_to_city,   p_variant_id,  p_qty, 'transfer_in',  tid, p_comment, current_app_user_id());
  RETURN tid;
END $$;

-- Списание (брак, повреждение) и корректировка после инвентаризации (руководитель)
CREATE FUNCTION write_off(p_city_id int, p_variant_id int, p_qty int, p_reason text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE mid bigint; have int;
BEGIN
  PERFORM require_owner();
  IF p_qty <= 0 THEN RAISE EXCEPTION 'Количество должно быть больше нуля'; END IF;
  IF coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'Укажите причину списания'; END IF;
  PERFORM lock_stock(p_city_id, p_variant_id);
  have := stock_qty(p_city_id, p_variant_id);
  IF have < p_qty THEN RAISE EXCEPTION 'Нельзя списать % шт., в наличии %', p_qty, have; END IF;
  INSERT INTO stock_movements (city_id, variant_id, qty, type, comment, created_by)
  VALUES (p_city_id, p_variant_id, -p_qty, 'writeoff', p_reason, current_app_user_id())
  RETURNING id INTO mid;
  RETURN mid;
END $$;

-- Привести остаток к фактическому после пересчёта
CREATE FUNCTION set_stock_after_count(p_city_id int, p_variant_id int, p_actual int, p_comment text DEFAULT 'Инвентаризация')
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE have int; diff int;
BEGIN
  PERFORM require_owner();
  IF p_actual < 0 THEN RAISE EXCEPTION 'Фактический остаток не может быть отрицательным'; END IF;
  PERFORM lock_stock(p_city_id, p_variant_id);
  have := stock_qty(p_city_id, p_variant_id);
  diff := p_actual - have;
  IF diff <> 0 THEN
    INSERT INTO stock_movements (city_id, variant_id, qty, type, comment, created_by)
    VALUES (p_city_id, p_variant_id, diff, 'adjustment', p_comment, current_app_user_id());
  END IF;
  RETURN diff;
END $$;
