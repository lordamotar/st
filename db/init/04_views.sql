-- =====================================================================
-- 04_views.sql — отчёты и каталог для сайта.
-- Отчёты работают с учётом прав (security_invoker): менеджер видит в них
-- только свой город и без закупа/маржи.
-- Каталог (v_catalog*) публичный: только опубликованные товары, без закупа
-- и без точных остатков — только «есть в наличии в городе».
-- =====================================================================
\set ON_ERROR_STOP on

-- ---------- Остатки ----------
-- По городам и вариантам товара
CREATE VIEW v_stock WITH (security_invoker = true) AS
SELECT c.id AS city_id, c.name AS city,
       p.id AS product_id, p.name AS product, v.id AS variant_id, v.name AS variant, v.sku,
       cat.name AS category, coalesce(v.retail_price, p.retail_price) AS retail_price,
       coalesce(sum(m.qty), 0)::int AS qty
FROM cities c
CROSS JOIN product_variants v
JOIN products p ON p.id = v.product_id
JOIN categories cat ON cat.id = p.category_id
LEFT JOIN stock_movements m ON m.city_id = c.id AND m.variant_id = v.id
WHERE c.active AND p.active AND v.active
GROUP BY c.id, c.name, p.id, p.name, v.id, v.name, v.sku, cat.name, v.retail_price, p.retail_price;

-- Варианты по строкам, города по колонкам — как лист «Остатки все»
CREATE VIEW v_stock_total WITH (security_invoker = true) AS
SELECT product_id, product, variant_id, variant, sku, category, sum(qty)::int AS total,
       jsonb_object_agg(city, qty ORDER BY city) AS by_city
FROM v_stock
GROUP BY product_id, product, variant_id, variant, sku, category;

-- ---------- Продажи ----------
CREATE VIEW v_orders WITH (security_invoker = true) AS
SELECT o.id, o.order_date, o.status, c.name AS city, u.full_name AS manager,
       cl.phone AS client_phone, cl.last_name AS client_last_name, cl.first_name AS client_first_name,
       s.name AS source, pm.name AS payment_method,
       sum(i.qty)::int AS items_qty,
       sum(i.qty * i.sale_price) AS total,
       sum(i.qty * (i.list_price - i.sale_price)) AS discount_total,
       o.comment, o.cancel_reason, o.created_at,
       o.city_id, o.manager_id, o.client_id
FROM orders o
JOIN cities c ON c.id = o.city_id
JOIN users u ON u.id = o.manager_id
JOIN clients cl ON cl.id = o.client_id
JOIN sources s ON s.id = o.source_id
JOIN payment_methods pm ON pm.id = o.payment_method_id
JOIN order_items i ON i.order_id = o.id
GROUP BY o.id, c.name, u.full_name, cl.phone, cl.last_name, cl.first_name, s.name, pm.name;

-- Строки продаж с маржой. У менеджера unit_cost и margin будут пустыми.
CREATE VIEW v_sales_lines WITH (security_invoker = true) AS
SELECT o.id AS order_id, o.order_date, o.status, o.city_id, c.name AS city,
       o.manager_id, u.full_name AS manager, s.name AS source, pm.name AS payment_method,
       i.id AS order_item_id, p.id AS product_id, p.name AS product, v.id AS variant_id, v.name AS variant, v.sku,
       cat.name AS category,
       i.qty, i.list_price, i.sale_price, i.qty * i.sale_price AS revenue,
       ic.unit_cost,
       i.qty * (i.sale_price - ic.unit_cost) AS margin
FROM orders o
JOIN order_items i ON i.order_id = o.id
JOIN product_variants v ON v.id = i.variant_id
JOIN products p ON p.id = v.product_id
JOIN categories cat ON cat.id = p.category_id
JOIN cities c ON c.id = o.city_id
JOIN users u ON u.id = o.manager_id
JOIN sources s ON s.id = o.source_id
JOIN payment_methods pm ON pm.id = o.payment_method_id
LEFT JOIN order_item_costs ic ON ic.order_item_id = i.id;

-- Сводка по городам за месяц (без отменённых) — как лист «Сводка»
CREATE VIEW v_summary_month WITH (security_invoker = true) AS
SELECT date_trunc('month', order_date)::date AS month, city,
       count(DISTINCT order_id) AS orders,
       sum(qty)::int AS sold_qty,
       sum(revenue) AS revenue,
       sum(margin) AS margin,
       round(100 * sum(margin) / nullif(sum(revenue), 0), 1) AS margin_pct
FROM v_sales_lines
WHERE status <> 'cancelled'
GROUP BY 1, 2;

-- Продажи по менеджерам за месяц (база для расчёта зарплаты)
CREATE VIEW v_manager_month WITH (security_invoker = true) AS
SELECT date_trunc('month', order_date)::date AS month, city, manager_id, manager,
       count(DISTINCT order_id) AS orders, sum(revenue) AS revenue, sum(margin) AS margin
FROM v_sales_lines
WHERE status <> 'cancelled'
GROUP BY 1, 2, 3, 4;

-- Откуда приходят покупатели (для оценки рекламы)
CREATE VIEW v_sources_month WITH (security_invoker = true) AS
SELECT date_trunc('month', order_date)::date AS month, city, source,
       count(DISTINCT order_id) AS orders, sum(revenue) AS revenue
FROM v_sales_lines
WHERE status <> 'cancelled'
GROUP BY 1, 2, 3;

-- Что продаётся лучше (товар и цвет)
CREATE VIEW v_top_variants_month WITH (security_invoker = true) AS
SELECT date_trunc('month', order_date)::date AS month, product, variant, sku,
       sum(qty)::int AS sold_qty, sum(revenue) AS revenue, sum(margin) AS margin
FROM v_sales_lines
WHERE status <> 'cancelled'
GROUP BY 1, 2, 3, 4;

-- Заказы, ждущие подтверждения скидки
CREATE VIEW v_pending_approval WITH (security_invoker = true) AS
SELECT * FROM v_orders WHERE status = 'pending_approval';

-- ---------- Каталог для сайта (публичный) ----------
-- Эти представления работают от имени владельца базы и сами отбирают только
-- публичные поля. Закупа, точных остатков, клиентов здесь нет.

-- Список товаров для страницы каталога
CREATE VIEW v_catalog AS
SELECT p.id, p.slug, p.name, cat.name AS category, cat.slug AS category_slug,
       p.short_description,
       min(coalesce(v.retail_price, p.retail_price)) AS price_from,
       max(coalesce(v.retail_price, p.retail_price)) AS price_to,
       (SELECT i.url FROM product_images i WHERE i.product_id = p.id ORDER BY i.sort_order, i.id LIMIT 1) AS main_image,
       count(v.id)::int AS variants_count,
       EXISTS (SELECT 1 FROM stock_movements m JOIN product_variants v2 ON v2.id = m.variant_id
               WHERE v2.product_id = p.id AND v2.active
               GROUP BY m.variant_id, m.city_id HAVING sum(m.qty) > 0) AS in_stock,
       p.sort_order, cat.sort_order AS category_sort
FROM products p
JOIN categories cat ON cat.id = p.category_id
JOIN product_variants v ON v.product_id = p.id AND v.active
WHERE p.published AND p.active
GROUP BY p.id, cat.id;

-- Карточка товара целиком: описание, размеры, характеристики, 3D, фото,
-- варианты с ценой и городами, где вариант есть в наличии.
CREATE VIEW v_catalog_product AS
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
                 'id', v.id, 'sku', v.sku, 'name', v.name, 'color_hex', v.color_hex,
                 'price', coalesce(v.retail_price, p.retail_price),
                 'available_in', (SELECT coalesce(jsonb_agg(c.name ORDER BY c.name), '[]'::jsonb)
                                  FROM cities c
                                  WHERE c.active
                                    AND (SELECT coalesce(sum(m.qty), 0) FROM stock_movements m
                                         WHERE m.city_id = c.id AND m.variant_id = v.id) > 0))
               ORDER BY v.sort_order, v.id), '[]'::jsonb)
        FROM product_variants v WHERE v.product_id = p.id AND v.active) AS variants,
       p.updated_at
FROM products p
JOIN categories cat ON cat.id = p.category_id
WHERE p.published AND p.active;

-- Категории, в которых есть опубликованные товары
CREATE VIEW v_catalog_categories AS
SELECT cat.id, cat.slug, cat.name, cat.sort_order, count(*)::int AS products_count
FROM categories cat
JOIN products p ON p.category_id = cat.id AND p.published AND p.active
GROUP BY cat.id;

GRANT SELECT ON v_stock, v_stock_total, v_orders, v_sales_lines, v_summary_month,
                v_manager_month, v_sources_month, v_top_variants_month, v_pending_approval,
                v_catalog, v_catalog_product, v_catalog_categories TO st_app;
