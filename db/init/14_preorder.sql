-- =====================================================================
-- 14_preorder.sql — предзаказ товара (настраивается в карточке товара).
--  * preorder: off — нет; always — всегда (новинка ещё едет); no_stock — для цветов, которых нет ни в одном салоне.
--  * Дата поступления и условия (например «предоплата 30%») показываются на сайте.
--  * Заявка запоминает, что это предзаказ (решает база по товару и цвету, а не сайт).
--  Склад и заказы не меняются: заказ оформляется, когда товар поступил.
-- =====================================================================
\set ON_ERROR_STOP on

ALTER TABLE products
  ADD COLUMN preorder         text NOT NULL DEFAULT 'off' CHECK (preorder IN ('off', 'always', 'no_stock')),
  ADD COLUMN preorder_date    date,          -- ожидаемое поступление
  ADD COLUMN preorder_note    text CHECK (length(preorder_note) <= 300),
  ADD COLUMN preorder_note_kk text CHECK (length(preorder_note_kk) <= 300);

ALTER TABLE leads ADD COLUMN preorder boolean NOT NULL DEFAULT false;

-- Тот же create_lead, плюс отметка предзаказа
CREATE OR REPLACE FUNCTION create_lead(p_name text, p_phone text, p_city_slug text, p_product_slug text, p_sku text,
                                       p_message text, p_lang text, p_page text, p_utm jsonb)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_phone text := normalize_phone(p_phone);
  v_product int;
  v_mode text;
  v_variant int;
  v_preorder boolean := false;
  v_id int;
BEGIN
  IF coalesce(btrim(p_name), '') = '' THEN RAISE EXCEPTION 'Укажите имя'; END IF;
  -- Защита от повторной отправки и перебора: не больше 3 заявок с номера за 10 минут
  IF (SELECT count(*) FROM leads WHERE phone = v_phone AND created_at > now() - interval '10 minutes') >= 3 THEN
    RAISE EXCEPTION 'Заявка с этого номера уже получена, менеджер скоро перезвонит';
  END IF;
  SELECT id, preorder INTO v_product, v_mode FROM products WHERE slug = p_product_slug AND published AND active;
  SELECT id INTO v_variant FROM product_variants WHERE sku = p_sku AND product_id = v_product AND active;
  IF v_mode = 'always' THEN
    v_preorder := true;
  ELSIF v_mode = 'no_stock' THEN
    -- Нет ни в одном работающем салоне (выбранный цвет, а если цвет не пришёл — весь товар)
    v_preorder := NOT EXISTS (
      SELECT 1 FROM stock_movements m JOIN product_variants v ON v.id = m.variant_id JOIN cities c ON c.id = m.city_id AND c.active
      WHERE v.product_id = v_product AND v.active AND (v_variant IS NULL OR v.id = v_variant)
      GROUP BY m.variant_id, m.city_id HAVING sum(m.qty) > 0);
  END IF;
  INSERT INTO leads (name, phone, city_id, product_id, variant_id, message, lang, page, utm, preorder)
  VALUES (left(btrim(p_name), 100), v_phone,
          (SELECT id FROM cities WHERE slug = p_city_slug AND active),
          v_product, v_variant, nullif(left(btrim(coalesce(p_message, '')), 1000), ''),
          CASE WHEN p_lang = 'kk' THEN 'kk' ELSE 'ru' END, left(p_page, 500), coalesce(p_utm, '{}'::jsonb), v_preorder)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- Представления сайта: прежние колонки без изменений, предзаказ — в конце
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
       (SELECT coalesce(array_agg(DISTINCT x.city_id), '{}') FROM (
          SELECT m.city_id FROM stock_movements m JOIN product_variants v3 ON v3.id = m.variant_id
          WHERE v3.product_id = p.id AND v3.active GROUP BY m.city_id, m.variant_id HAVING sum(m.qty) > 0) x) AS city_ids,
       (SELECT i.alt FROM product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.id LIMIT 1) AS main_image_alt,
       p.updated_at,
       p.preorder, p.preorder_date, p.preorder_note, p.preorder_note_kk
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
       cat.name_kk AS category_kk,
       p.preorder, p.preorder_date, p.preorder_note, p.preorder_note_kk
FROM products p
JOIN categories cat ON cat.id = p.category_id
WHERE p.published AND p.active;
