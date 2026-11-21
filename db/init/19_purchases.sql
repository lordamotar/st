-- =====================================================================
-- 19_purchases.sql — закупки: поставщики, приходы (накладные), оплаты поставщикам.
--  * Приход — документ: поставщик, номер и дата накладной, строки «товар — цена закупа — количество по городам».
--    Статусы: draft (черновик) → ordered (заказан, в пути) → received (проведён) | cancelled (отменён).
--  * Проведение: товар приходит на склады городов (движения receipt с purchase_id),
--    цена закупа товара обновляется с даты накладной (product_costs), прежняя запоминается в prev_cost.
--  * Отмена проведённого прихода: обратные движения, если товар ещё есть на складе; прежняя цена закупа возвращается.
--    Удалить приход нельзя — только отменить с причиной.
--  * Долг поставщику = сумма проведённых приходов − оплаты.
--  * Право «Закупки» (purchases): видит закупочные цены в приходах. Маржа в отчётах — по-прежнему только руководителю.
--    Что сейчас «в пути» (без цен), видят все сотрудники — колонка на складе.
-- =====================================================================
\set ON_ERROR_STOP on

-- ---------- Право «Закупки» ----------
ALTER TABLE users DROP CONSTRAINT users_perms_check;
ALTER TABLE users ADD CONSTRAINT users_perms_check
  CHECK (perms <@ ARRAY['products', 'stock', 'discounts', 'reviews', 'site', 'branches', 'refs', 'purchases']);

CREATE OR REPLACE FUNCTION require_perm(p text) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT has_perm(p) THEN
    RAISE EXCEPTION 'Нет права «%»: его выдаёт руководитель в разделе «Сотрудники»', CASE p
      WHEN 'products' THEN 'Товары' WHEN 'stock' THEN 'Склад' WHEN 'discounts' THEN 'Скидки' WHEN 'reviews' THEN 'Отзывы'
      WHEN 'site' THEN 'Сайт' WHEN 'branches' THEN 'Филиалы' WHEN 'refs' THEN 'Справочники' WHEN 'purchases' THEN 'Закупки' ELSE p END
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END $$;

-- ---------- Таблицы ----------
CREATE TABLE suppliers (
  id         serial PRIMARY KEY,
  name       text NOT NULL UNIQUE CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  phone      text CHECK (length(phone) <= 30),
  contact    text CHECK (length(contact) <= 120),   -- контактное лицо
  comment    text CHECK (length(comment) <= 1000),  -- реквизиты, условия, сроки поставки
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE purchases (
  id            serial PRIMARY KEY,
  supplier_id   int NOT NULL REFERENCES suppliers(id),
  doc_number    text CHECK (length(doc_number) <= 50),       -- номер накладной поставщика
  doc_date      date NOT NULL DEFAULT current_date,           -- дата накладной: с неё действует цена закупа
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'ordered', 'received', 'cancelled')),
  expected_date date,                                         -- когда ждём (для «в пути»)
  comment       text CHECK (length(comment) <= 1000),
  created_by    int REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  received_at   timestamptz, received_by int REFERENCES users(id),
  cancelled_at  timestamptz, cancelled_by int REFERENCES users(id), cancel_reason text
);
CREATE INDEX purchases_status_idx ON purchases (status, doc_date DESC);

CREATE TABLE purchase_items (
  id          serial PRIMARY KEY,
  purchase_id int NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  variant_id  int NOT NULL REFERENCES product_variants(id),
  city_id     int NOT NULL REFERENCES cities(id),
  qty         int NOT NULL CHECK (qty > 0),
  cost        numeric(12,0) NOT NULL CHECK (cost >= 0),      -- цена закупа за штуку
  prev_cost   numeric(12,0),                                  -- цена закупа до проведения (для отмены)
  UNIQUE (purchase_id, variant_id, city_id)
);

CREATE TABLE supplier_payments (
  id          serial PRIMARY KEY,
  supplier_id int NOT NULL REFERENCES suppliers(id),
  paid_on     date NOT NULL DEFAULT current_date,
  amount      numeric(12,0) NOT NULL CHECK (amount > 0),
  purchase_id int REFERENCES purchases(id),                   -- необязательно: оплата за конкретный приход
  comment     text CHECK (length(comment) <= 500),
  created_by  int DEFAULT current_app_user_id() REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Движение склада знает, каким приходом оно создано
ALTER TABLE stock_movements ADD COLUMN purchase_id int REFERENCES purchases(id);

-- ---------- Права ----------
GRANT SELECT ON suppliers, purchases, purchase_items, supplier_payments TO st_app;
GRANT INSERT, UPDATE ON suppliers TO st_app;
GRANT INSERT, DELETE ON supplier_payments TO st_app;
GRANT USAGE ON SEQUENCE suppliers_id_seq, supplier_payments_id_seq TO st_app;
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchases ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY perm_read ON suppliers FOR SELECT TO st_app USING (has_perm('purchases'));
CREATE POLICY perm_insert ON suppliers FOR INSERT TO st_app WITH CHECK (has_perm('purchases'));
CREATE POLICY perm_update ON suppliers FOR UPDATE TO st_app USING (has_perm('purchases')) WITH CHECK (has_perm('purchases'));
CREATE POLICY perm_read ON purchases FOR SELECT TO st_app USING (has_perm('purchases'));
CREATE POLICY perm_read ON purchase_items FOR SELECT TO st_app USING (has_perm('purchases'));
CREATE POLICY perm_read ON supplier_payments FOR SELECT TO st_app USING (has_perm('purchases'));
CREATE POLICY perm_insert ON supplier_payments FOR INSERT TO st_app WITH CHECK (has_perm('purchases') AND created_by = current_app_user_id());
CREATE POLICY perm_delete ON supplier_payments FOR DELETE TO st_app USING (has_perm('purchases'));

-- ---------- Сохранить приход (черновик или «заказан, в пути») ----------
-- p: {supplier_id, doc_number, doc_date, expected_date, comment, status: draft|ordered, items: [{variant_id, city_id, qty, cost}]}
CREATE FUNCTION purchase_save(p_id int, p jsonb) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE pu purchases; v_id int := p_id; st text := coalesce(p->>'status', 'draft'); bad text;
BEGIN
  PERFORM require_perm('purchases');
  IF st NOT IN ('draft', 'ordered') THEN RAISE EXCEPTION 'Сохранить можно черновик или «заказан»; провести — отдельной кнопкой'; END IF;
  IF NOT EXISTS (SELECT 1 FROM suppliers WHERE id = (p->>'supplier_id')::int AND active) THEN
    RAISE EXCEPTION 'Выберите поставщика';
  END IF;
  IF jsonb_typeof(coalesce(p->'items', '[]')) <> 'array' THEN RAISE EXCEPTION 'Неверный список товаров'; END IF;

  CREATE TEMP TABLE IF NOT EXISTS _pi (variant_id int, city_id int, qty int, cost numeric) ON COMMIT DROP;
  TRUNCATE _pi;
  INSERT INTO _pi SELECT (i->>'variant_id')::int, (i->>'city_id')::int, (i->>'qty')::int, (i->>'cost')::numeric
  FROM jsonb_array_elements(coalesce(p->'items', '[]')) i;
  IF EXISTS (SELECT 1 FROM _pi WHERE variant_id IS NULL OR city_id IS NULL OR qty IS NULL OR qty <= 0 OR cost IS NULL OR cost < 0) THEN
    RAISE EXCEPTION 'В каждой строке нужны товар, город, количество больше нуля и цена закупа не меньше нуля';
  END IF;
  SELECT string_agg(DISTINCT variant_title(variant_id), ', ') INTO bad FROM (
    SELECT variant_id FROM _pi GROUP BY variant_id HAVING count(DISTINCT cost) > 1) x;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'У товара в одном приходе одна цена закупа: %', bad; END IF;
  SELECT string_agg(DISTINCT variant_title(variant_id), ', ') INTO bad FROM (
    SELECT variant_id FROM _pi GROUP BY variant_id, city_id HAVING count(*) > 1) x;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Товар повторяется в одном городе — объедините строки: %', bad; END IF;
  SELECT string_agg(c.name, ', ') INTO bad FROM (SELECT DISTINCT city_id FROM _pi) x JOIN cities c ON c.id = x.city_id WHERE NOT c.active;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Филиал закрыт: %', bad; END IF;
  IF st = 'ordered' AND NOT EXISTS (SELECT 1 FROM _pi) THEN RAISE EXCEPTION 'Добавьте товары в приход'; END IF;

  IF v_id IS NULL THEN
    INSERT INTO purchases (supplier_id, created_by) VALUES ((p->>'supplier_id')::int, current_app_user_id()) RETURNING id INTO v_id;
  ELSE
    SELECT * INTO pu FROM purchases WHERE id = v_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Приход №% не найден', v_id; END IF;
    IF pu.status NOT IN ('draft', 'ordered') THEN
      RAISE EXCEPTION 'Приход №% уже %: его можно только посмотреть', v_id, CASE pu.status WHEN 'received' THEN 'проведён' ELSE 'отменён' END;
    END IF;
  END IF;

  UPDATE purchases SET supplier_id = (p->>'supplier_id')::int,
         doc_number = nullif(btrim(coalesce(p->>'doc_number', '')), ''),
         doc_date = coalesce((p->>'doc_date')::date, current_date),
         expected_date = (p->>'expected_date')::date,
         comment = nullif(btrim(coalesce(p->>'comment', '')), ''),
         status = st, updated_at = now()
  WHERE id = v_id;
  DELETE FROM purchase_items WHERE purchase_id = v_id;
  INSERT INTO purchase_items (purchase_id, variant_id, city_id, qty, cost) SELECT v_id, variant_id, city_id, qty, cost FROM _pi;
  RETURN v_id;
END $$;

-- ---------- Провести: товар пришёл ----------
CREATE FUNCTION purchase_receive(p_id int) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE pu purchases; s suppliers; it record; note text; bad text;
BEGIN
  PERFORM require_perm('purchases');
  SELECT * INTO pu FROM purchases WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Приход №% не найден', p_id; END IF;
  IF pu.status NOT IN ('draft', 'ordered') THEN RAISE EXCEPTION 'Приход №% уже проведён или отменён', p_id; END IF;
  IF NOT EXISTS (SELECT 1 FROM purchase_items WHERE purchase_id = p_id) THEN RAISE EXCEPTION 'В приходе нет товаров'; END IF;
  IF pu.doc_date > current_date THEN RAISE EXCEPTION 'Дата накладной в будущем — проведите приход, когда товар придёт'; END IF;
  SELECT string_agg(DISTINCT c.name, ', ') INTO bad FROM purchase_items i JOIN cities c ON c.id = i.city_id
  WHERE i.purchase_id = p_id AND NOT c.active;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Филиал закрыт: % — перенесите строки в работающий город', bad; END IF;

  SELECT * INTO s FROM suppliers WHERE id = pu.supplier_id;
  note := format('Приход №%s · %s%s', pu.id, s.name, coalesce(' · накл. ' || pu.doc_number, ''));
  INSERT INTO stock_movements (city_id, variant_id, qty, type, comment, created_by, purchase_id)
  SELECT city_id, variant_id, qty, 'receipt', note, current_app_user_id(), p_id FROM purchase_items WHERE purchase_id = p_id;

  -- Цена закупа с даты накладной; прежнюю запоминаем для отмены
  FOR it IN SELECT DISTINCT variant_id, cost FROM purchase_items WHERE purchase_id = p_id LOOP
    UPDATE purchase_items SET prev_cost = (
      SELECT c.cost FROM product_costs c WHERE c.variant_id = it.variant_id AND c.valid_from <= pu.doc_date
      ORDER BY c.valid_from DESC LIMIT 1)
    WHERE purchase_id = p_id AND variant_id = it.variant_id;
    INSERT INTO product_costs (variant_id, valid_from, cost) VALUES (it.variant_id, pu.doc_date, it.cost)
    ON CONFLICT (variant_id, valid_from) DO UPDATE SET cost = EXCLUDED.cost;
  END LOOP;

  UPDATE purchases SET status = 'received', received_at = now(), received_by = current_app_user_id(), updated_at = now()
  WHERE id = p_id;
END $$;

-- ---------- Отменить ----------
-- Черновик или «в пути» — просто отменяется. Проведённый — обратными движениями, если товар ещё на складе.
CREATE FUNCTION purchase_cancel(p_id int, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE pu purchases; it record; bad text := ''; have int; before numeric;
BEGIN
  PERFORM require_perm('purchases');
  IF coalesce(btrim(p_reason), '') = '' THEN RAISE EXCEPTION 'Укажите причину отмены'; END IF;
  SELECT * INTO pu FROM purchases WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Приход №% не найден', p_id; END IF;
  IF pu.status = 'cancelled' THEN RAISE EXCEPTION 'Приход №% уже отменён', p_id; END IF;

  IF pu.status = 'received' THEN
    FOR it IN SELECT * FROM purchase_items WHERE purchase_id = p_id ORDER BY city_id, variant_id LOOP
      PERFORM lock_stock(it.city_id, it.variant_id);
      have := stock_qty(it.city_id, it.variant_id);
      IF have < it.qty THEN
        bad := bad || format('%s%s в %s: есть %s, пришло %s', CASE WHEN bad = '' THEN '' ELSE '; ' END,
                             variant_title(it.variant_id), (SELECT name FROM cities WHERE id = it.city_id), have, it.qty);
      END IF;
    END LOOP;
    IF bad <> '' THEN
      RAISE EXCEPTION 'Нельзя отменить: часть товара уже продана или перемещена (%). Верните товар или спишите разницу и отмените снова', bad;
    END IF;
    INSERT INTO stock_movements (city_id, variant_id, qty, type, comment, created_by, purchase_id)
    SELECT city_id, variant_id, -qty, 'adjustment', format('Отмена прихода №%s: %s', p_id, btrim(p_reason)), current_app_user_id(), p_id
    FROM purchase_items WHERE purchase_id = p_id;

    -- Цена закупа: возвращаем ту, что была до проведения (если её с тех пор не меняли вручную)
    FOR it IN SELECT DISTINCT variant_id, cost, prev_cost FROM purchase_items WHERE purchase_id = p_id LOOP
      IF EXISTS (SELECT 1 FROM product_costs WHERE variant_id = it.variant_id AND valid_from = pu.doc_date AND cost = it.cost) THEN
        SELECT c.cost INTO before FROM product_costs c WHERE c.variant_id = it.variant_id AND c.valid_from < pu.doc_date
        ORDER BY c.valid_from DESC LIMIT 1;
        IF it.prev_cost IS NOT DISTINCT FROM before THEN
          DELETE FROM product_costs WHERE variant_id = it.variant_id AND valid_from = pu.doc_date;
        ELSE
          UPDATE product_costs SET cost = it.prev_cost WHERE variant_id = it.variant_id AND valid_from = pu.doc_date;
        END IF;
      END IF;
    END LOOP;
  END IF;

  UPDATE purchases SET status = 'cancelled', cancelled_at = now(), cancelled_by = current_app_user_id(),
         cancel_reason = btrim(p_reason), updated_at = now()
  WHERE id = p_id;
END $$;

REVOKE EXECUTE ON FUNCTION purchase_save(int, jsonb), purchase_receive(int), purchase_cancel(int, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purchase_save(int, jsonb), purchase_receive(int), purchase_cancel(int, text) TO st_app;

-- ---------- Представления ----------
-- Приходы списком: суммы, количество, города
CREATE VIEW v_purchases WITH (security_invoker = true) AS
SELECT p.id, p.supplier_id, s.name AS supplier, p.doc_number, p.doc_date, p.status, p.expected_date, p.comment,
       p.created_at, uc.full_name AS created_by_name, p.received_at, ur.full_name AS received_by_name,
       p.cancelled_at, p.cancel_reason,
       coalesce(t.lines, 0) AS lines, coalesce(t.qty, 0) AS qty, coalesce(t.total, 0) AS total, t.cities,
       coalesce((SELECT sum(amount) FROM supplier_payments sp WHERE sp.purchase_id = p.id), 0) AS paid
FROM purchases p
JOIN suppliers s ON s.id = p.supplier_id
LEFT JOIN users uc ON uc.id = p.created_by
LEFT JOIN users ur ON ur.id = p.received_by
LEFT JOIN LATERAL (
  SELECT count(DISTINCT i.variant_id)::int AS lines, sum(i.qty)::int AS qty, sum(i.qty * i.cost) AS total,
         string_agg(DISTINCT c.name, ', ') AS cities
  FROM purchase_items i JOIN cities c ON c.id = i.city_id WHERE i.purchase_id = p.id) t ON true;

-- Поставщики: закуплено (проведённые приходы), оплачено, долг
CREATE VIEW v_supplier_balance WITH (security_invoker = true) AS
SELECT s.*, coalesce(b.bought, 0) AS bought, coalesce(pa.paid, 0) AS paid,
       coalesce(b.bought, 0) - coalesce(pa.paid, 0) AS debt, b.last_date
FROM suppliers s
LEFT JOIN (SELECT p.supplier_id, sum(i.qty * i.cost) AS bought, max(p.doc_date) AS last_date
           FROM purchases p JOIN purchase_items i ON i.purchase_id = p.id WHERE p.status = 'received' GROUP BY 1) b ON b.supplier_id = s.id
LEFT JOIN (SELECT supplier_id, sum(amount) AS paid FROM supplier_payments GROUP BY 1) pa ON pa.supplier_id = s.id;

-- Что едет (заказано, не проведено): без цен, видят все сотрудники — колонка «В пути» на складе
CREATE VIEW v_in_transit AS
SELECT i.variant_id, i.city_id, c.name AS city, sum(i.qty)::int AS qty, min(p.expected_date) AS expected_date
FROM purchase_items i JOIN purchases p ON p.id = i.purchase_id JOIN cities c ON c.id = i.city_id
WHERE p.status = 'ordered'
GROUP BY i.variant_id, i.city_id, c.name;

GRANT SELECT ON v_purchases, v_supplier_balance, v_in_transit TO st_app;
