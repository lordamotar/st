-- =====================================================================
-- 15_stock_bulk.sql — остатки снятых с продажи товаров и закрытие филиала.
--  * Товар, снятый с продажи, остаётся в остатках, пока на складах что-то числится:
--    иначе его нельзя ни переместить, ни списать (и филиал с ним не закрыть).
--    Колонка product_active — чтобы мастер заказа такие товары не предлагал.
--  * Закрыть филиал нельзя, пока там есть товар; сообщение называет, какой именно.
-- =====================================================================
\set ON_ERROR_STOP on

CREATE OR REPLACE VIEW v_stock WITH (security_invoker = true) AS
SELECT c.id AS city_id, c.name AS city,
       p.id AS product_id, p.name AS product, v.id AS variant_id, v.name AS variant, v.sku,
       cat.name AS category, coalesce(v.retail_price, p.retail_price) AS retail_price,
       coalesce(sum(m.qty), 0)::int AS qty,
       p.active AS product_active
FROM cities c
CROSS JOIN product_variants v
JOIN products p ON p.id = v.product_id
JOIN categories cat ON cat.id = p.category_id
LEFT JOIN stock_movements m ON m.city_id = c.id AND m.variant_id = v.id
WHERE c.active AND v.active AND can_see_stock(c.id)
  AND (p.active OR EXISTS (SELECT 1 FROM stock_movements s WHERE s.variant_id = v.id
                           GROUP BY s.city_id HAVING sum(s.qty) <> 0))
GROUP BY c.id, c.name, p.id, p.name, v.id, v.name, v.sku, cat.name, v.retail_price, p.retail_price, p.active;

CREATE OR REPLACE VIEW v_stock_total WITH (security_invoker = true) AS
SELECT product_id, product, variant_id, variant, sku, category,
       sum(qty)::int AS total,
       jsonb_object_agg(city, qty ORDER BY city) AS by_city,
       product_active
FROM v_stock
GROUP BY product_id, product, variant_id, variant, sku, category, product_active;

CREATE OR REPLACE FUNCTION cities_before_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE left_items text;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.active AND NOT NEW.active THEN
    SELECT string_agg(format('%s — %s (%s): %s шт.', p.name, v.name, v.sku, x.qty), '; ' ORDER BY p.name)
      INTO left_items
    FROM (SELECT variant_id, sum(qty) AS qty FROM stock_movements WHERE city_id = NEW.id
          GROUP BY variant_id HAVING sum(qty) <> 0) x
    JOIN product_variants v ON v.id = x.variant_id JOIN products p ON p.id = v.product_id;
    IF left_items IS NOT NULL THEN
      RAISE EXCEPTION 'На складе «%» ещё числится товар — переместите или спишите его, затем закройте филиал: %', NEW.name, left_items;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.slug IS DISTINCT FROM OLD.slug THEN PERFORM check_site_slug(NEW.slug, 'cities', NEW.id); END IF;
  RETURN NEW;
END $$;
