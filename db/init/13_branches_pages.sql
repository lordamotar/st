-- =====================================================================
-- 13_branches_pages.sql — филиалы, заявка → заказ, область клиента, страницы и FAQ сайта.
--  * Филиал (cities): «работает» (active) — продажи и склад; «на сайте» (on_site) — страница города.
--    Выключить филиал с товаром на складе нельзя: сначала переместите остатки.
--  * Заявка запоминает заказ, который из неё оформили (leads.order_id).
--  * Клиент: область (закрытый список из 20) + населённый пункт (client_cities, пополняется сам).
--  * Страницы сайта (pages) и вопросы-ответы (faq) правит руководитель в разделе «🌐 Сайт».
--    «Доставка», «Контакты» и «Политика» — системные: их нельзя удалить или переименовать адрес.
-- =====================================================================
\set ON_ERROR_STOP on

-- ---------- Филиалы ----------
ALTER TABLE cities ADD COLUMN on_site boolean NOT NULL DEFAULT true;

CREATE OR REPLACE VIEW v_site_cities AS
SELECT id, slug, name, name_kk, coalesce(name_in, name) AS name_in, coalesce(name_kk_in, name_kk, name) AS name_kk_in, address, address_kk, phone, whatsapp, opening_hours, lat, lng, map_url
FROM cities WHERE active AND on_site AND slug IS NOT NULL;

-- ---------- Заявка → заказ ----------
ALTER TABLE leads ADD COLUMN order_id int REFERENCES orders(id);
GRANT UPDATE (order_id) ON leads TO st_app;

-- ---------- Область и населённый пункт клиента ----------
CREATE TABLE regions (
  id         serial PRIMARY KEY,
  name       text NOT NULL UNIQUE,
  is_city    boolean NOT NULL DEFAULT false,   -- город республиканского значения: населённый пункт не нужен
  sort_order int NOT NULL DEFAULT 100
);
INSERT INTO regions (name, is_city, sort_order) VALUES
  ('г. Алматы', true, 1), ('г. Астана', true, 2), ('г. Шымкент', true, 3),
  ('Абайская область', false, 100), ('Акмолинская область', false, 100), ('Актюбинская область', false, 100),
  ('Алматинская область', false, 100), ('Атырауская область', false, 100), ('Восточно-Казахстанская область', false, 100),
  ('Жамбылская область', false, 100), ('Жетысуская область', false, 100), ('Западно-Казахстанская область', false, 100),
  ('Карагандинская область', false, 100), ('Костанайская область', false, 100), ('Кызылординская область', false, 100),
  ('Мангистауская область', false, 100), ('Павлодарская область', false, 100), ('Северо-Казахстанская область', false, 100),
  ('Туркестанская область', false, 100), ('Улытауская область', false, 100);

-- Населённый пункт теперь привязан к области; одно название может быть в разных областях
ALTER TABLE client_cities ADD COLUMN region_id int REFERENCES regions(id);
ALTER TABLE client_cities DROP CONSTRAINT client_cities_name_key;
CREATE UNIQUE INDEX client_cities_name_region ON client_cities (lower(name), coalesce(region_id, 0));
UPDATE client_cities cc SET region_id = r.id
FROM (VALUES ('Алматы', 'г. Алматы'), ('Астана', 'г. Астана'), ('Шымкент', 'г. Шымкент'),
             ('Павлодар', 'Павлодарская область'), ('Семей', 'Абайская область'), ('Караганда', 'Карагандинская область')) v(city, region)
JOIN regions r ON r.name = v.region
WHERE cc.name = v.city;

ALTER TABLE clients ADD COLUMN region_id int REFERENCES regions(id);
UPDATE clients c SET region_id = cc.region_id FROM client_cities cc WHERE cc.id = c.client_city_id;
-- В городах республиканского значения населённый пункт не нужен: область = город
UPDATE clients c SET client_city_id = NULL FROM regions r WHERE r.id = c.region_id AND r.is_city;

-- Найти или завести населённый пункт. Менеджер вводит название в заказе — новое добавляется само.
CREATE FUNCTION settlement_id(p_region int, p_name text) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
  v_id int;
BEGIN
  IF NOT has_app_user() THEN RAISE EXCEPTION 'Войдите в систему'; END IF;
  IF v_name = '' OR p_region IS NULL OR (SELECT is_city FROM regions WHERE id = p_region) THEN RETURN NULL; END IF;
  IF length(v_name) > 80 THEN RAISE EXCEPTION 'Слишком длинное название населённого пункта'; END IF;
  SELECT id INTO v_id FROM client_cities WHERE lower(name) = lower(v_name) AND region_id = p_region;
  IF v_id IS NULL THEN
    INSERT INTO client_cities (name, region_id) VALUES (upper(left(v_name, 1)) || substr(v_name, 2), p_region) RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END $$;
REVOKE EXECUTE ON FUNCTION settlement_id(int, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION settlement_id(int, text) TO st_app;

GRANT SELECT ON regions TO st_app;
ALTER TABLE regions ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_all ON regions FOR SELECT TO st_app USING (has_app_user());

-- Город клиента в заказах: «Экибастуз, Павлодарская область» или «г. Алматы»
CREATE OR REPLACE VIEW v_orders WITH (security_invoker = true) AS
SELECT o.id, o.order_date, o.status, c.name AS city, u.full_name AS manager,
       cl.phone AS client_phone, cl.last_name AS client_last_name, cl.first_name AS client_first_name,
       s.name AS source, pm.name AS payment_method,
       sum(i.qty)::int AS items_qty,
       sum(i.qty * i.sale_price) AS total,
       sum(i.qty * (i.list_price - i.sale_price)) AS discount_total,
       o.comment, o.cancel_reason, o.created_at,
       o.city_id, o.manager_id, o.client_id,
       dm.name AS delivery_method, nullif(concat_ws(', ', cc.name, r.name), '') AS client_city
FROM orders o
JOIN cities c ON c.id = o.city_id
JOIN users u ON u.id = o.manager_id
JOIN clients cl ON cl.id = o.client_id
JOIN sources s ON s.id = o.source_id
JOIN payment_methods pm ON pm.id = o.payment_method_id
JOIN order_items i ON i.order_id = o.id
LEFT JOIN delivery_methods dm ON dm.id = o.delivery_method_id
LEFT JOIN client_cities cc ON cc.id = cl.client_city_id
LEFT JOIN regions r ON r.id = cl.region_id
GROUP BY o.id, c.name, u.full_name, cl.phone, cl.last_name, cl.first_name, s.name, pm.name, dm.name, cc.name, r.name;

-- ---------- Страницы сайта ----------
CREATE TABLE pages (
  id                 serial PRIMARY KEY,
  slug               text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),  -- /o-nas/
  title              text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 150),
  title_kk           text,
  body               text,                       -- абзацы через пустую строку, «## » — подзаголовок, «- » — список
  body_kk            text,
  seo_title          text,
  seo_title_kk       text,
  seo_description    text,
  seo_description_kk text,
  published          boolean NOT NULL DEFAULT true,
  in_footer          boolean NOT NULL DEFAULT true,
  system             boolean NOT NULL DEFAULT false,  -- доставка, контакты, политика: адрес не меняется, удалить нельзя
  sort_order         int NOT NULL DEFAULT 100,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- Начальные тексты — те, что были в коде сайта. {site} заменяется названием магазина.
INSERT INTO pages (slug, title, title_kk, body, body_kk, system, sort_order) VALUES
  ('delivery', 'Доставка и оплата', 'Жеткізу және төлеу',
   'Стоимость и сроки доставки зависят от города и размера заказа — менеджер назовёт их при оформлении. Товар из наличия можно забрать в салоне.',
   'Жеткізу құны мен мерзімі қала мен тапсырыс көлеміне байланысты — менеджер рәсімдеу кезінде айтады. Қоймадағы тауарды салоннан алып кетуге болады.',
   true, 10),
  ('contacts', 'Салоны и контакты', 'Салондар мен байланыс', '', NULL, true, 20),
  ('privacy', 'Политика конфиденциальности', 'Құпиялылық саясаты',
   E'{site} обрабатывает имя, номер телефона, город и комментарий, которые вы отправили через форму заявки, только чтобы связаться с вами и оформить заказ.\n\nДанные не продаются и не передаются третьим лицам. Чтобы удалить свои данные, обратитесь в любой из наших салонов.',
   E'{site} сайттағы өтінім арқылы жіберілген атыңызды, телефон нөміріңізді, қалаңызды және пікіріңізді тек сізбен байланысу және тапсырысты рәсімдеу үшін өңдейді.\n\nДеректер үшінші тұлғаларға сатылмайды және берілмейді. Деректерді жою үшін кез келген салонымызға хабарласыңыз.',
   true, 90);

-- Адрес страницы не должен совпасть с адресом города (/almaty/) или служебным адресом сайта
CREATE FUNCTION check_site_slug(p_slug text, p_table text, p_id int) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_slug IS NULL THEN RETURN; END IF;
  IF p_slug IN ('catalog', 'product', 'kk', 'crm', 'api', 'assets', 'media', 'thanks', 'health') THEN
    RAISE EXCEPTION 'Адрес «/%/» занят сайтом, выберите другой', p_slug;
  END IF;
  IF EXISTS (SELECT 1 FROM cities WHERE slug = p_slug AND (p_table <> 'cities' OR id <> p_id))
  OR EXISTS (SELECT 1 FROM pages WHERE slug = p_slug AND (p_table <> 'pages' OR id <> p_id)) THEN
    RAISE EXCEPTION 'Адрес «/%/» уже занят городом или страницей сайта', p_slug;
  END IF;
END $$;

CREATE FUNCTION pages_before_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.system THEN RAISE EXCEPTION 'Эту страницу нельзя удалить: на неё ссылается сайт'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.system := false;
  ELSIF OLD.system AND (NEW.slug <> OLD.slug OR NOT NEW.published OR NOT NEW.system) THEN
    RAISE EXCEPTION 'У этой страницы нельзя менять адрес и скрывать её: на неё ссылается сайт';
  ELSIF NEW.system <> OLD.system THEN
    RAISE EXCEPTION 'Нельзя сделать страницу системной';
  END IF;
  PERFORM check_site_slug(NEW.slug, 'pages', NEW.id);
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER pages_before_change BEFORE INSERT OR UPDATE OR DELETE ON pages FOR EACH ROW EXECUTE FUNCTION pages_before_change();

-- Филиал: проверка адреса страницы и остатков при выключении
CREATE FUNCTION cities_before_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n numeric;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.active AND NOT NEW.active THEN
    SELECT coalesce(sum(qty), 0) INTO n FROM stock_movements WHERE city_id = NEW.id;
    IF n > 0 THEN
      RAISE EXCEPTION 'На складе «%» ещё % шт. товара: сначала переместите остатки в другой филиал', NEW.name, n;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.slug IS DISTINCT FROM OLD.slug THEN PERFORM check_site_slug(NEW.slug, 'cities', NEW.id); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cities_before_change BEFORE INSERT OR UPDATE ON cities FOR EACH ROW EXECUTE FUNCTION cities_before_change();

-- ---------- Вопросы и ответы ----------
CREATE TABLE faq (
  id          serial PRIMARY KEY,
  page_id     int REFERENCES pages(id) ON DELETE CASCADE,   -- пусто = общие: главная, товары, «Доставка и оплата»
  question    text NOT NULL CHECK (length(btrim(question)) BETWEEN 1 AND 300),
  answer      text NOT NULL CHECK (length(btrim(answer)) BETWEEN 1 AND 3000),
  question_kk text,
  answer_kk   text,
  published   boolean NOT NULL DEFAULT true,
  sort_order  int NOT NULL DEFAULT 100,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Начальные вопросы — те, что сайт собирал сам. Списки оплаты и доставки взяты из справочников на сегодня:
-- поменяли справочник — поправьте и ответ.
INSERT INTO faq (question, answer, question_kk, answer_kk, sort_order)
SELECT 'Как оформить заказ?',
       'Оставьте заявку на сайте или напишите в WhatsApp салона. Менеджер перезвонит, уточнит цвет и количество и оформит заказ.',
       'Тапсырысты қалай рәсімдеуге болады?',
       'Сайтта өтінім қалдырыңыз немесе салонның WhatsApp-ына жазыңыз. Менеджер хабарласып, түсі мен санын нақтылап, тапсырысты рәсімдейді.', 10
UNION ALL
SELECT 'Где посмотреть столы и стулья вживую?',
       'В наших салонах' || coalesce(': ' || string_agg(name, ', ' ORDER BY id), '') || '. Адреса и часы работы — на странице «Салоны и контакты».',
       'Үстелдер мен орындықтарды қайдан көруге болады?',
       'Біздің салондарда' || coalesce(': ' || string_agg(coalesce(name_kk, name), ', ' ORDER BY id), '') || '. Мекенжайлар мен жұмыс уақыты — «Салондар мен байланыс» бетінде.', 20
FROM cities WHERE active AND slug IS NOT NULL
UNION ALL
SELECT 'Как можно оплатить?', 'Способы оплаты: ' || string_agg(name, ', ' ORDER BY id) || '.',
       'Қалай төлеуге болады?', 'Төлеу тәсілдері: ' || string_agg(coalesce(name_kk, name), ', ' ORDER BY id) || '.', 30
FROM payment_methods WHERE active
UNION ALL
SELECT 'Есть ли доставка?', 'Да: ' || string_agg(lower(name), ', ' ORDER BY id) || '. Стоимость и сроки назовёт менеджер.',
       'Жеткізу бар ма?', 'Иә: ' || string_agg(lower(coalesce(name_kk, name)), ', ' ORDER BY id) || '. Құны мен мерзімін менеджер айтады.', 40
FROM delivery_methods WHERE active;

CREATE TRIGGER faq_touch BEFORE UPDATE ON faq FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ---------- Права: читают все сотрудники, меняет руководитель ----------
GRANT SELECT, INSERT, UPDATE, DELETE ON pages, faq TO st_app;
GRANT USAGE ON SEQUENCE pages_id_seq, faq_id_seq TO st_app;
ALTER TABLE pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE faq   ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pages', 'faq'] LOOP
    EXECUTE format('CREATE POLICY read_all ON %I FOR SELECT TO st_app USING (has_app_user())', t);
    EXECUTE format('CREATE POLICY owner_insert ON %I FOR INSERT TO st_app WITH CHECK (is_owner())', t);
    EXECUTE format('CREATE POLICY owner_update ON %I FOR UPDATE TO st_app USING (is_owner()) WITH CHECK (is_owner())', t);
    EXECUTE format('CREATE POLICY owner_delete ON %I FOR DELETE TO st_app USING (is_owner())', t);
  END LOOP;
END $$;

-- ---------- Представления для сайта (без входа) ----------
CREATE VIEW v_site_pages AS
SELECT id, slug, title, title_kk, body, body_kk, seo_title, seo_title_kk, seo_description, seo_description_kk,
       in_footer, system, sort_order, updated_at
FROM pages WHERE published;

CREATE VIEW v_site_faq AS
SELECT f.id, f.page_id, f.question, f.answer, f.question_kk, f.answer_kk, f.sort_order
FROM faq f LEFT JOIN pages p ON p.id = f.page_id
WHERE f.published AND (f.page_id IS NULL OR p.published);

GRANT SELECT ON v_site_pages, v_site_faq TO st_app;
