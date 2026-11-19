-- =====================================================================
-- 05_seed.sql — начальные данные (взяты из таблиц Google).
-- Товары, цены, описания и остатки — ПРИМЕРЫ. Замените на реальные.
-- =====================================================================
\set ON_ERROR_STOP on

INSERT INTO cities (name) VALUES ('Алматы'), ('Павлодар'), ('Астана'), ('Семей');

INSERT INTO categories (name, slug, sort_order) VALUES
  ('Столы-трансформеры', 'stoly-transformery', 1),
  ('Столы',              'stoly',              2),
  ('Стулья',             'stulya',             3);

INSERT INTO products (name, slug, category_id, retail_price, short_description, attributes,
                      width_cm, depth_cm, height_cm, published, sort_order)
SELECT v.name, v.slug, c.id, v.price, v.short, v.attrs::jsonb, v.w, v.d, v.h, true, v.sort
FROM (VALUES
  ('Стол-трансформер Milano', 'stol-transformer-milano', 'Столы-трансформеры', 290000,
   'Раскладной обеденный стол: из 4 мест в 8', '{"Механизм":"раздвижной","Столешница":"МДФ"}', 120, 80, 76, 1),
  ('Стол обеденный Oslo', 'stol-obedennyj-oslo', 'Столы', 195000,
   'Обеденный стол в скандинавском стиле', '{"Столешница":"шпон дуба","Ножки":"массив"}', 140, 85, 75, 2),
  ('Стул Verona (ткань)', 'stul-verona-tkan', 'Стулья', 49000,
   'Мягкий стул с тканевой обивкой', '{"Обивка":"ткань","Каркас":"металл"}', 46, 55, 88, 3),
  ('Стул Roma (экокожа)', 'stul-roma-ekokozha', 'Стулья', 55000,
   'Стул с обивкой из экокожи', '{"Обивка":"экокожа","Каркас":"металл"}', 45, 52, 90, 4),
  ('Журнальный стол-трансформер Lite', 'zhurnalnyj-stol-transformer-lite', 'Столы-трансформеры', 120000,
   'Журнальный стол, поднимается до высоты обеденного', '{"Механизм":"газлифт"}', 100, 60, 75, 5)
) v(name, slug, cat, price, short, attrs, w, d, h, sort)
JOIN categories c ON c.name = v.cat;

-- Варианты. У Verona два цвета — для примера; у остальных один вариант «Стандарт».
INSERT INTO product_variants (product_id, sku, name, color_hex, sort_order)
SELECT p.id, v.sku, v.name, v.hex, v.sort
FROM (VALUES
  ('Стол-трансформер Milano',          'MIL-STD', 'Стандарт', NULL,      1),
  ('Стол обеденный Oslo',              'OSL-STD', 'Стандарт', NULL,      1),
  ('Стул Verona (ткань)',              'VER-GRY', 'Серый',    '#8A8A8A', 1),
  ('Стул Verona (ткань)',              'VER-BEI', 'Бежевый',  '#D8C7A8', 2),
  ('Стул Roma (экокожа)',              'ROM-STD', 'Стандарт', NULL,      1),
  ('Журнальный стол-трансформер Lite', 'LIT-STD', 'Стандарт', NULL,      1)
) v(product, sku, name, hex, sort)
JOIN products p ON p.name = v.product;

INSERT INTO product_costs (variant_id, valid_from, cost)
SELECT pv.id, DATE '2026-11-01', v.cost
FROM (VALUES ('MIL-STD', 180000), ('OSL-STD', 120000), ('VER-GRY', 28000), ('VER-BEI', 28000),
             ('ROM-STD', 32000), ('LIT-STD', 70000)) v(sku, cost)
JOIN product_variants pv ON pv.sku = v.sku;

INSERT INTO sources (name) VALUES
  ('Instagram'), ('TikTok'), ('WhatsApp'), ('Сайт'), ('Шоурум (зашёл сам)'), ('Рекомендация'), ('Повторный клиент'), ('Другое');

INSERT INTO payment_methods (name) VALUES
  ('Наличные'), ('Kaspi Pay'), ('Kaspi Red (рассрочка)'), ('Kaspi перевод'), ('Безналичный (счёт)');

INSERT INTO settings (key, value, note) VALUES
  ('discount_approval_pct', '10', 'Скидка больше этого % от прайса требует подтверждения руководителя');

-- Сотрудники. Поменяйте имена, добавьте остальных менеджеров.
INSERT INTO users (full_name, role, city_id) VALUES
  ('Руководитель', 'owner', NULL),
  ('Айдар', 'manager', (SELECT id FROM cities WHERE name = 'Алматы'));

-- Стартовые остатки (приход 01.11.2026, как в таблицах; 40 стульев Verona разделены на 20 серых и 20 бежевых)
INSERT INTO stock_movements (moved_at, city_id, variant_id, qty, type, comment)
SELECT TIMESTAMPTZ '2026-11-01 09:00:00+05', c.id, pv.id, v.qty, 'receipt', 'Начальный остаток'
FROM cities c
CROSS JOIN (VALUES ('MIL-STD', 10), ('OSL-STD', 8), ('VER-GRY', 20), ('VER-BEI', 20),
                   ('ROM-STD', 30), ('LIT-STD', 12)) v(sku, qty)
JOIN product_variants pv ON pv.sku = v.sku;
