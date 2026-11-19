-- =====================================================================
-- Примеры: так бэкенд будет работать с базой.
-- Подключение: пользователь st_app. Каждый блок — отдельная транзакция.
-- Продаётся и учитывается ВАРИАНТ товара (variant_id), например «Стул Verona — Серый».
-- =====================================================================

-- ---------- Сайт: каталог (без входа, app.user_id не нужен) ----------
SELECT * FROM v_catalog_categories ORDER BY sort_order;
SELECT slug, name, price_from, price_to, main_image, in_stock
FROM v_catalog WHERE category_slug = 'stulya' ORDER BY sort_order;
SELECT * FROM v_catalog_product WHERE slug = 'stul-verona-tkan';   -- карточка товара

-- ---------- Менеджер (id=2, Алматы) оформляет продажу ----------
BEGIN;
SET LOCAL app.user_id = '2';
SELECT create_order(
  '+7 (701) 123-45-67',         -- телефон клиента (любой формат)
  'Сергей', 'Иванов',           -- имя, фамилия
  (SELECT id FROM sources WHERE name = 'Instagram'),
  (SELECT id FROM payment_methods WHERE name = 'Kaspi Red (рассрочка)'),
  jsonb_build_array(
    jsonb_build_object('variant_id', (SELECT id FROM product_variants WHERE sku = 'MIL-STD'), 'qty', 1, 'sale_price', 280000),
    jsonb_build_object('variant_id', (SELECT id FROM product_variants WHERE sku = 'VER-GRY'), 'qty', 6)
  )                             -- без sale_price берётся цена по прайсу
) AS order_id;
COMMIT;

-- ---------- Менеджер: списки для формы ----------
BEGIN;
SET LOCAL app.user_id = '2';
SELECT variant_id, product, variant, sku, retail_price, qty FROM v_stock WHERE city_id = my_city_id() AND qty > 0;
SELECT id, name FROM sources WHERE active;
SELECT id, name FROM payment_methods WHERE active;
SELECT * FROM v_orders WHERE order_date >= current_date - 7 ORDER BY id DESC;
COMMIT;

-- ---------- Менеджер отменяет сегодняшний заказ ----------
BEGIN;
SET LOCAL app.user_id = '2';
SELECT cancel_order(1, 'Клиент передумал');
COMMIT;

-- ---------- Руководитель (id=1): отчёты ----------
BEGIN;
SET LOCAL app.user_id = '1';
SELECT * FROM v_pending_approval;                 -- заказы с большой скидкой
-- SELECT approve_order(5);                       -- подтвердить скидку
SELECT * FROM v_summary_month ORDER BY month DESC, city;
SELECT * FROM v_manager_month ORDER BY month DESC, revenue DESC;
SELECT * FROM v_sources_month ORDER BY month DESC, revenue DESC;
SELECT * FROM v_top_variants_month ORDER BY month DESC, revenue DESC;
SELECT product, variant, total, by_city FROM v_stock_total;
COMMIT;

-- ---------- Руководитель: склад (город, вариант, кол-во) ----------
BEGIN;
SET LOCAL app.user_id = '1';
SELECT add_receipt(1, (SELECT id FROM product_variants WHERE sku = 'MIL-STD'), 10, 'Поставка от поставщика');
SELECT transfer_stock(1, 4, (SELECT id FROM product_variants WHERE sku = 'OSL-STD'), 3, 'Под заказ клиента в Семее');
SELECT write_off(1, (SELECT id FROM product_variants WHERE sku = 'OSL-STD'), 1, 'Брак: скол на столешнице');
SELECT set_stock_after_count(1, (SELECT id FROM product_variants WHERE sku = 'VER-BEI'), 18, 'Инвентаризация');
COMMIT;

-- ---------- Руководитель: новая карточка товара с двумя цветами ----------
BEGIN;
SET LOCAL app.user_id = '1';
INSERT INTO products (name, slug, category_id, retail_price, short_description, description,
                      attributes, width_cm, depth_cm, height_cm, published)
VALUES ('Стул Bern (велюр)', 'stul-bern-velyur', (SELECT id FROM categories WHERE slug = 'stulya'), 52000,
        'Мягкий стул с велюровой обивкой', 'Полное описание для сайта...',
        '{"Обивка":"велюр","Каркас":"металл, порошковая покраска"}', 47, 56, 89, false);  -- опубликуете, когда будут фото
INSERT INTO product_variants (product_id, sku, name, color_hex, sort_order) VALUES
  ((SELECT id FROM products WHERE slug = 'stul-bern-velyur'), 'BRN-GRN', 'Изумрудный', '#2E6B4F', 1),
  ((SELECT id FROM products WHERE slug = 'stul-bern-velyur'), 'BRN-BLU', 'Синий',      '#2B3A67', 2);
INSERT INTO product_costs (variant_id, cost)
SELECT id, 30000 FROM product_variants WHERE sku IN ('BRN-GRN', 'BRN-BLU');
INSERT INTO product_images (product_id, variant_id, url, alt, sort_order) VALUES
  ((SELECT id FROM products WHERE slug = 'stul-bern-velyur'), NULL, '/media/bern/main.jpg', 'Стул Bern', 0),
  ((SELECT id FROM products WHERE slug = 'stul-bern-velyur'),
   (SELECT id FROM product_variants WHERE sku = 'BRN-GRN'), '/media/bern/green.jpg', 'Стул Bern изумрудный', 1);
UPDATE products SET published = true WHERE slug = 'stul-bern-velyur';
COMMIT;

-- ---------- Руководитель: новый менеджер ----------
BEGIN;
SET LOCAL app.user_id = '1';
INSERT INTO users (full_name, phone, role, city_id)
VALUES ('Ерлан', '77010000000', 'manager', (SELECT id FROM cities WHERE name = 'Павлодар'));
COMMIT;

-- Уволить сотрудника: доступ пропадёт сразу
-- BEGIN; SET LOCAL app.user_id = '1'; UPDATE users SET active = false WHERE id = 3; COMMIT;

-- Кто менял цены и заказы за неделю
BEGIN;
SET LOCAL app.user_id = '1';
SELECT at, app_user_id, table_name, row_id, action, old_data, new_data
FROM audit_log WHERE at > now() - interval '7 days' ORDER BY at DESC;
COMMIT;
