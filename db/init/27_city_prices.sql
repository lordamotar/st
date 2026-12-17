-- =====================================================================
-- 27_city_prices.sql — РРЦ по городам и акции.
--  * product_city_prices: у товара в городе своя РРЦ. Нет строки — базовая цена товара.
--    Вариант со своей ценой стоит одинаково во всех городах.
--  * promotions + promotion_items: акция с датами начала и окончания (включительно, по времени Алматы),
--    скидкой в % от РРЦ и списком товаров; у товара в акции может быть своя цена со скидкой.
--    Города акции: пусто — все. Выключенная акция не действует, даже если даты подходят.
--    Товар в нескольких идущих акциях — действует бо́льшая скидка.
--  * Цена по прайсу (в заказе и на сайте) = РРЦ города со скидкой идущей акции; на сайте РРЦ зачёркнута.
--  * site_settings.price_city_id — чьи цены показывает сайт (на всех страницах). Пусто — базовые цены.
--  * РРЦ и акции меняют руководитель и право «Товары», город сайта — право «Сайт». Читают все сотрудники.
-- =====================================================================
\set ON_ERROR_STOP on

CREATE TABLE product_city_prices (
  product_id int NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  city_id    int NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  price      numeric(12,0) NOT NULL CHECK (price > 0),   -- РРЦ в городе
  PRIMARY KEY (product_id, city_id)
);

CREATE TABLE promotions (
  id           serial PRIMARY KEY,
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  starts_on    date NOT NULL,
  ends_on      date NOT NULL,
  discount_pct numeric(4,1) CHECK (discount_pct > 0 AND discount_pct < 100), -- NULL — только свои цены товаров
  city_ids     int[] NOT NULL DEFAULT '{}',                                 -- пусто — все города
  active       boolean NOT NULL DEFAULT true,                               -- выключить досрочно
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on)
);

CREATE TABLE promotion_items (
  promotion_id int NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
  product_id   int NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sale_price   numeric(12,0) CHECK (sale_price > 0),   -- своя цена по акции для всех вариантов; NULL — скидка акции в %
  PRIMARY KEY (promotion_id, product_id)
);

CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON product_city_prices FOR EACH ROW EXECUTE FUNCTION audit_row('product_id');
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON promotions          FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON promotion_items     FOR EACH ROW EXECUTE FUNCTION audit_row('promotion_id');

GRANT SELECT, INSERT, UPDATE, DELETE ON product_city_prices, promotions, promotion_items TO st_app;
GRANT USAGE ON SEQUENCE promotions_id_seq TO st_app;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['product_city_prices', 'promotions', 'promotion_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY read_all ON %I FOR SELECT TO st_app USING (has_app_user())', t);
    EXECUTE format('CREATE POLICY perm_insert ON %I FOR INSERT TO st_app WITH CHECK (has_perm(''products''))', t);
    EXECUTE format('CREATE POLICY perm_update ON %I FOR UPDATE TO st_app USING (has_perm(''products'')) WITH CHECK (has_perm(''products''))', t);
    EXECUTE format('CREATE POLICY perm_delete ON %I FOR DELETE TO st_app USING (has_perm(''products''))', t);
  END LOOP;
END $$;

ALTER TABLE site_settings ADD COLUMN price_city_id int REFERENCES cities(id) ON DELETE SET NULL;
GRANT UPDATE (price_city_id) ON site_settings TO st_app;
CREATE OR REPLACE VIEW v_site_settings AS SELECT maintenance, gtm_id, site_name, price_city_id FROM site_settings;

-- РРЦ варианта в городе: своя цена варианта → РРЦ товара в городе → базовая цена товара
CREATE OR REPLACE FUNCTION variant_rrp(p_variant int, p_city int) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(v.retail_price, cp.price, p.retail_price)
  FROM product_variants v JOIN products p ON p.id = v.product_id
  LEFT JOIN product_city_prices cp ON cp.product_id = p.id AND cp.city_id = p_city
  WHERE v.id = p_variant
$$;

-- Цена по прайсу в городе: РРЦ, а при идущей сегодня акции города — лучшая цена акции
-- (своя цена товара в акции или РРЦ минус % акции, до тенге). Выше РРЦ цена не бывает.
CREATE OR REPLACE FUNCTION variant_city_price(p_variant int, p_city int) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT least(r.rrp, (SELECT min(coalesce(pi.sale_price, round(r.rrp * (1 - pr.discount_pct / 100))))
                       FROM promotion_items pi JOIN promotions pr ON pr.id = pi.promotion_id
                       WHERE pi.product_id = r.product_id AND pr.active
                         AND current_date BETWEEN pr.starts_on AND pr.ends_on
                         AND (pr.city_ids = '{}' OR p_city = ANY (pr.city_ids))))
  FROM (SELECT v.product_id, variant_rrp(v.id, p_city) AS rrp FROM product_variants v WHERE v.id = p_variant) r
$$;

REVOKE EXECUTE ON FUNCTION variant_rrp(int, int), variant_city_price(int, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION variant_rrp(int, int), variant_city_price(int, int) TO st_app;

-- ---------- Заказ: прайс позиции — по городу заказа, с акцией ----------
CREATE FUNCTION pg_temp.swap(fn text, old text, new text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE def text;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO def FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = fn;
  IF def IS NULL OR position(old IN def) = 0 THEN RAISE EXCEPTION 'В функции % не найдено: %', fn, old; END IF;
  EXECUTE replace(def, old, new);
END $$;

SELECT pg_temp.swap('order_items_before_insert', 'NEW.list_price := variant_price(v.id);',
                    'NEW.list_price := variant_city_price(v.id, o.city_id);');

-- ---------- Сайт: цены города сайта, old_price — зачёркнутая РРЦ (только при акции) ----------
CREATE OR REPLACE VIEW v_catalog AS
SELECT p.id, p.slug, p.name, cat.name AS category, cat.slug AS category_slug,
       p.short_description,
       min(variant_city_price(v.id, s.city)) AS price_from,
       max(variant_city_price(v.id, s.city)) AS price_to,
       (SELECT i.url FROM product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.id LIMIT 1) AS main_image,
       count(v.id)::int AS variants_count,
       EXISTS (SELECT 1 FROM stock_movements m JOIN product_variants v2 ON v2.id = m.variant_id
               WHERE v2.product_id = p.id AND v2.active
               GROUP BY m.variant_id, m.city_id HAVING sum(m.qty) > 0) AS in_stock,
       p.sort_order, cat.sort_order AS category_sort,
       p.name_kk, p.short_description_kk, cat.name_kk AS category_kk,
       (SELECT coalesce(array_agg(DISTINCT x.city_id), '{}') FROM (
          SELECT m.city_id FROM stock_movements m JOIN product_variants v3 ON v3.id = m.variant_id
          WHERE v3.product_id = p.id AND v3.active GROUP BY m.city_id, m.variant_id HAVING sum(m.qty) > 0) x) AS city_ids,
       (SELECT i.alt FROM product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.id LIMIT 1) AS main_image_alt,
       p.updated_at,
       p.preorder, p.preorder_date, p.preorder_note, p.preorder_note_kk,
       CASE WHEN min(variant_rrp(v.id, s.city)) > min(variant_city_price(v.id, s.city))
            THEN min(variant_rrp(v.id, s.city)) END AS old_price_from
FROM products p
JOIN categories cat ON cat.id = p.category_id
JOIN product_variants v ON v.product_id = p.id AND v.active
CROSS JOIN (SELECT price_city_id AS city FROM site_settings) s
WHERE p.published AND p.active
GROUP BY p.id, cat.id, s.city;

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
                 'price', variant_city_price(v.id, s.city),
                 'old_price', CASE WHEN variant_rrp(v.id, s.city) > variant_city_price(v.id, s.city)
                                   THEN variant_rrp(v.id, s.city) END,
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
       cat.name_kk AS category_kk,
       p.preorder, p.preorder_date, p.preorder_note, p.preorder_note_kk
FROM products p
JOIN categories cat ON cat.id = p.category_id
CROSS JOIN (SELECT price_city_id AS city FROM site_settings) s
WHERE p.published AND p.active;
