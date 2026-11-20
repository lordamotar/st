-- =====================================================================
-- 12_site.sql — публичный сайт: казахский язык, салоны в городах, заявки.
--  * У товаров, категорий, цветов, городов и справочников появились поля *_kk.
--    Пустое поле *_kk = сайт покажет русский текст.
--  * У города — адрес салона, телефон, WhatsApp, часы работы и точка на карте
--    (сайт показывает только заполненное, ничего не выдумывает).
--  * Заявки с сайта (leads): создаёт только функция create_lead (без входа),
--    видит и обрабатывает руководитель и менеджеры города заявки.
--  * Сайт читает только представления v_catalog*, v_site_* — без закупа и точных остатков.
-- =====================================================================
\set ON_ERROR_STOP on

-- ---------- Казахский язык ----------
ALTER TABLE categories
  ADD COLUMN name_kk  text,
  ADD COLUMN intro    text,      -- текст над товарами категории (для покупателя и поиска)
  ADD COLUMN intro_kk text;
ALTER TABLE products
  ADD COLUMN name_kk              text,
  ADD COLUMN short_description_kk text,
  ADD COLUMN description_kk       text,
  ADD COLUMN attributes_kk        jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN seo_title_kk         text,
  ADD COLUMN seo_description_kk   text;
ALTER TABLE product_variants ADD COLUMN name_kk text;
ALTER TABLE payment_methods  ADD COLUMN name_kk text;
ALTER TABLE delivery_methods ADD COLUMN name_kk text;

-- ---------- Салоны в городах ----------
ALTER TABLE cities
  ADD COLUMN slug          text UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),  -- /almaty/
  ADD COLUMN name_kk       text,
  ADD COLUMN name_in       text,        -- «в Павлодаре»: падеж для заголовков сайта (без «в»)
  ADD COLUMN name_kk_in    text,        -- «Павлодарда»
  ADD COLUMN address       text,        -- «ул. Абая 10, ТЦ …»
  ADD COLUMN address_kk    text,
  ADD COLUMN phone         text CHECK (phone ~ '^7[0-9]{10}$'),
  ADD COLUMN whatsapp      text CHECK (whatsapp ~ '^7[0-9]{10}$'),
  ADD COLUMN opening_hours text,        -- формат schema.org: «Mo-Su 10:00-20:00»
  ADD COLUMN lat           numeric(9,6),
  ADD COLUMN lng           numeric(9,6),
  ADD COLUMN map_url       text CHECK (map_url ~ '^https://');  -- ссылка на 2ГИС / Google Maps

-- Начальные переводы и адреса страниц для данных из 05_seed.sql
UPDATE cities c SET slug = v.slug, name_kk = v.kk, name_in = v.name_in, name_kk_in = v.kk_in
FROM (VALUES ('Алматы', 'almaty', 'Алматы', 'Алматы', 'Алматыда'), ('Павлодар', 'pavlodar', 'Павлодар', 'Павлодаре', 'Павлодарда'),
             ('Астана', 'astana', 'Астана', 'Астане', 'Астанада'), ('Семей', 'semey', 'Семей', 'Семее', 'Семейде')) v(name, slug, kk, name_in, kk_in)
WHERE c.name = v.name;

UPDATE categories c SET name_kk = v.kk, intro = v.intro, intro_kk = v.intro_kk
FROM (VALUES
  ('stoly-transformery', 'Трансформер үстелдер',
   'Столы, которые меняют размер или высоту: обеденные раскладные и журнальные с подъёмом до обеденной высоты. Подходят для небольших квартир.',
   'Өлшемі немесе биіктігі өзгеретін үстелдер: жиналмалы ас үстелдері және ас үстелінің биіктігіне дейін көтерілетін журнал үстелдері. Шағын пәтерлерге ыңғайлы.'),
  ('stoly', 'Үстелдер',
   'Обеденные столы для кухни и гостиной.',
   'Ас үй мен қонақ бөлмеге арналған ас үстелдері.'),
  ('stulya', 'Орындықтар',
   'Стулья для кухни и столовой: мягкая обивка из ткани или экокожи, металлический каркас.',
   'Ас үй мен асханаға арналған орындықтар: мата немесе экобылғары жұмсақ қаптама, металл қаңқа.')
) v(slug, kk, intro, intro_kk)
WHERE c.slug = v.slug;

UPDATE products p SET name_kk = v.kk, short_description_kk = v.short_kk, attributes_kk = v.attrs::jsonb
FROM (VALUES
  ('stol-transformer-milano', 'Milano трансформер үстелі', 'Жиналмалы ас үстелі: 4 орыннан 8 орынға дейін',
   '{"Механизм":"жылжымалы","Үстел беті":"МДФ"}'),
  ('stol-obedennyj-oslo', 'Oslo ас үстелі', 'Скандинав стиліндегі ас үстелі',
   '{"Үстел беті":"емен шпоны","Аяқтары":"массив"}'),
  ('stul-verona-tkan', 'Verona орындығы (мата)', 'Мата қаптамалы жұмсақ орындық',
   '{"Қаптамасы":"мата","Қаңқасы":"металл"}'),
  ('stul-roma-ekokozha', 'Roma орындығы (экобылғары)', 'Экобылғары қаптамалы орындық',
   '{"Қаптамасы":"экобылғары","Қаңқасы":"металл"}'),
  ('zhurnalnyj-stol-transformer-lite', 'Lite журнал үстелі-трансформер', 'Журнал үстелі, ас үстелінің биіктігіне дейін көтеріледі',
   '{"Механизм":"газлифт"}')
) v(slug, kk, short_kk, attrs)
WHERE p.slug = v.slug;

UPDATE product_variants SET name_kk = CASE name WHEN 'Стандарт' THEN 'Стандарт' WHEN 'Серый' THEN 'Сұр' WHEN 'Бежевый' THEN 'Беж' END
WHERE name IN ('Стандарт', 'Серый', 'Бежевый');

UPDATE payment_methods p SET name_kk = v.kk
FROM (VALUES ('Наличные', 'Қолма-қол'), ('Kaspi Pay', 'Kaspi Pay'), ('Kaspi Red (рассрочка)', 'Kaspi Red (бөліп төлеу)'),
             ('Kaspi перевод', 'Kaspi аударым'), ('Безналичный (счёт)', 'Қолма-қолсыз (шот бойынша)')) v(name, kk)
WHERE p.name = v.name;
UPDATE delivery_methods d SET name_kk = v.kk
FROM (VALUES ('Самовывоз', 'Өзі алып кету'), ('Доставка по городу', 'Қала бойынша жеткізу'),
             ('Доставка в другой город', 'Басқа қалаға жеткізу')) v(name, kk)
WHERE d.name = v.name;

-- ---------- Заявки с сайта ----------
CREATE TYPE lead_status AS ENUM ('new', 'in_work', 'done', 'rejected');

CREATE TABLE leads (
  id          serial PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now(),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  phone       text NOT NULL CHECK (phone ~ '^7[0-9]{10}$'),
  city_id     int REFERENCES cities(id),              -- пусто = город не выбран, видят все менеджеры
  product_id  int REFERENCES products(id),
  variant_id  int REFERENCES product_variants(id),
  message     text CHECK (length(message) <= 1000),
  lang        text NOT NULL DEFAULT 'ru' CHECK (lang IN ('ru', 'kk')),
  page        text CHECK (length(page) <= 500),       -- страница, с которой пришла заявка
  utm         jsonb NOT NULL DEFAULT '{}'::jsonb,     -- метки рекламы: utm_source, utm_campaign …
  status      lead_status NOT NULL DEFAULT 'new',
  manager_id  int REFERENCES users(id),               -- кто взял в работу
  comment     text,                                   -- заметка менеджера
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX leads_status_idx ON leads (status, created_at DESC);

-- Заявка создаётся без входа: сайт вызывает эту функцию от st_app без app.user_id.
-- Город, товар и цвет — по адресам страниц (slug, артикул), их присылает сайт.
CREATE FUNCTION create_lead(p_name text, p_phone text, p_city_slug text, p_product_slug text, p_sku text,
                            p_message text, p_lang text, p_page text, p_utm jsonb)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_phone text := normalize_phone(p_phone);
  v_product int;
  v_variant int;
  v_id int;
BEGIN
  IF coalesce(btrim(p_name), '') = '' THEN RAISE EXCEPTION 'Укажите имя'; END IF;
  -- Защита от повторной отправки и перебора: не больше 3 заявок с номера за 10 минут
  IF (SELECT count(*) FROM leads WHERE phone = v_phone AND created_at > now() - interval '10 minutes') >= 3 THEN
    RAISE EXCEPTION 'Заявка с этого номера уже получена, менеджер скоро перезвонит';
  END IF;
  SELECT id INTO v_product FROM products WHERE slug = p_product_slug AND published AND active;
  SELECT id INTO v_variant FROM product_variants WHERE sku = p_sku AND product_id = v_product AND active;
  INSERT INTO leads (name, phone, city_id, product_id, variant_id, message, lang, page, utm)
  VALUES (left(btrim(p_name), 100), v_phone,
          (SELECT id FROM cities WHERE slug = p_city_slug AND active),
          v_product, v_variant, nullif(left(btrim(coalesce(p_message, '')), 1000), ''),
          CASE WHEN p_lang = 'kk' THEN 'kk' ELSE 'ru' END, left(p_page, 500), coalesce(p_utm, '{}'::jsonb))
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- Заявку видит руководитель; менеджер — заявки своего города, без города, или все, если ему открыты все города
CREATE FUNCTION can_see_lead(p_city int) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT is_owner() OR EXISTS (
    SELECT 1 FROM users u WHERE u.id = current_app_user_id() AND u.active
      AND (p_city IS NULL OR u.city_id = p_city OR u.orders_scope = 'all'))
$$;

CREATE FUNCTION leads_before_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  -- Взял в работу — запоминаем, кто
  IF NEW.status <> OLD.status AND NEW.manager_id IS NULL THEN NEW.manager_id := current_app_user_id(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER leads_before_update BEFORE UPDATE ON leads FOR EACH ROW EXECUTE FUNCTION leads_before_update();

REVOKE EXECUTE ON FUNCTION create_lead(text, text, text, text, text, text, text, text, jsonb), can_see_lead(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION create_lead(text, text, text, text, text, text, text, text, jsonb), can_see_lead(int) TO st_app;
GRANT SELECT ON leads TO st_app;
GRANT UPDATE (status, comment, manager_id) ON leads TO st_app;   -- текст заявки не меняется
ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
CREATE POLICY scope_read ON leads FOR SELECT TO st_app USING (can_see_lead(city_id));
CREATE POLICY scope_update ON leads FOR UPDATE TO st_app USING (can_see_lead(city_id)) WITH CHECK (can_see_lead(city_id));

-- ---------- Представления для сайта ----------
-- Новые колонки добавлены в конец: прежние потребители v_catalog* не ломаются.
CREATE OR REPLACE VIEW v_catalog AS
SELECT p.id, p.slug, p.name, cat.name AS category, cat.slug AS category_slug,
       p.short_description,
       min(coalesce(v.retail_price, p.retail_price)) AS price_from,
       max(coalesce(v.retail_price, p.retail_price)) AS price_to,
       (SELECT i.url FROM product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.id LIMIT 1) AS main_image,
       count(v.id)::int AS variants_count,
       EXISTS (SELECT 1 FROM stock_movements m JOIN product_variants v2 ON v2.id = m.variant_id
               WHERE v2.product_id = p.id AND v2.active
               GROUP BY m.variant_id, m.city_id HAVING sum(m.qty) > 0) AS in_stock,
       p.sort_order, cat.sort_order AS category_sort,
       p.name_kk, p.short_description_kk, cat.name_kk AS category_kk,
       -- Города, где есть хоть один цвет товара (для страниц городов)
       (SELECT coalesce(array_agg(DISTINCT x.city_id), '{}') FROM (
          SELECT m.city_id FROM stock_movements m JOIN product_variants v3 ON v3.id = m.variant_id
          WHERE v3.product_id = p.id AND v3.active GROUP BY m.city_id, m.variant_id HAVING sum(m.qty) > 0) x) AS city_ids,
       (SELECT i.alt FROM product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.id LIMIT 1) AS main_image_alt,
       p.updated_at
FROM products p
JOIN categories cat ON cat.id = p.category_id
JOIN product_variants v ON v.product_id = p.id AND v.active
WHERE p.published AND p.active
GROUP BY p.id, cat.id;

CREATE OR REPLACE VIEW v_catalog_product AS
SELECT p.id, p.slug, p.name, cat.name AS category, cat.slug AS category_slug,
       p.retail_price, p.short_description, p.description, p.attributes,
       p.width_cm, p.depth_cm, p.height_cm, p.model_glb_url, p.model_usdz_url,
       coalesce(p.seo_title, p.name) AS seo_title,
       coalesce(p.seo_description, p.short_description) AS seo_description,
       (SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'url', i.url, 'alt', coalesce(i.alt, p.name), 'variant_id', i.variant_id)
               ORDER BY i.sort_order, i.id), '[]'::jsonb)
        FROM product_images i WHERE i.product_id = p.id) AS images,
       (SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'id', v.id, 'sku', v.sku, 'name', v.name, 'name_kk', v.name_kk, 'color_hex', v.color_hex,
                 'price', coalesce(v.retail_price, p.retail_price),
                 'available_in', (SELECT coalesce(jsonb_agg(c.name ORDER BY c.name), '[]'::jsonb)
                                  FROM cities c
                                  WHERE c.active
                                    AND (SELECT coalesce(sum(m.qty), 0) FROM stock_movements m
                                         WHERE m.city_id = c.id AND m.variant_id = v.id) > 0),
                 'city_ids', (SELECT coalesce(jsonb_agg(c.id ORDER BY c.id), '[]'::jsonb)
                              FROM cities c
                              WHERE c.active
                                AND (SELECT coalesce(sum(m.qty), 0) FROM stock_movements m
                                     WHERE m.city_id = c.id AND m.variant_id = v.id) > 0))
               ORDER BY v.sort_order, v.id), '[]'::jsonb)
        FROM product_variants v WHERE v.product_id = p.id AND v.active) AS variants,
       p.updated_at,
       p.name_kk, p.short_description_kk, p.description_kk, p.attributes_kk,
       coalesce(p.seo_title_kk, p.name_kk) AS seo_title_kk,
       coalesce(p.seo_description_kk, p.short_description_kk) AS seo_description_kk,
       cat.name_kk AS category_kk
FROM products p
JOIN categories cat ON cat.id = p.category_id
WHERE p.published AND p.active;

CREATE OR REPLACE VIEW v_catalog_categories AS
SELECT cat.id, cat.slug, cat.name, cat.sort_order, count(*)::int AS products_count,
       cat.name_kk, cat.intro, cat.intro_kk
FROM categories cat
JOIN products p ON p.category_id = cat.id AND p.published AND p.active
GROUP BY cat.id;

-- Салоны: только активные города с адресом страницы
CREATE VIEW v_site_cities AS
SELECT id, slug, name, name_kk, coalesce(name_in, name) AS name_in, coalesce(name_kk_in, name_kk, name) AS name_kk_in, address, address_kk, phone, whatsapp, opening_hours, lat, lng, map_url
FROM cities WHERE active AND slug IS NOT NULL;

-- Оплата и доставка для страницы «Доставка и оплата»
CREATE VIEW v_site_refs AS
SELECT 'payment' AS kind, id, name, name_kk FROM payment_methods WHERE active
UNION ALL
SELECT 'delivery', id, name, name_kk FROM delivery_methods WHERE active;

GRANT SELECT ON v_site_cities, v_site_refs TO st_app;
