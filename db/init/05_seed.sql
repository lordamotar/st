-- =====================================================================
-- 05_seed.sql — начальные данные (взяты из таблиц Google).
-- Только справочники: категории, источники, способы оплаты, руководитель.
-- =====================================================================
\set ON_ERROR_STOP on

-- Города (филиалы), товары и остатки заводятся в CRM.

INSERT INTO categories (name, slug, sort_order) VALUES
  ('Столы-трансформеры', 'stoly-transformery', 1),
  ('Столы',              'stoly',              2),
  ('Стулья',             'stulya',             3);

INSERT INTO sources (name) VALUES
  ('Instagram'), ('TikTok'), ('WhatsApp'), ('Сайт'), ('Шоурум (зашёл сам)'), ('Рекомендация'), ('Повторный клиент'), ('Другое');

INSERT INTO payment_methods (name) VALUES
  ('Наличные'), ('Kaspi Pay'), ('Kaspi Red (рассрочка)'), ('Kaspi перевод'), ('Безналичный (счёт)');

INSERT INTO settings (key, value, note) VALUES
  ('discount_approval_pct', '10', 'Скидка больше этого % от прайса требует подтверждения руководителя');

-- Руководитель (логин и пароль — из .env). Менеджеров добавляйте в CRM.
INSERT INTO users (full_name, role, city_id) VALUES ('Руководитель', 'owner', NULL);
