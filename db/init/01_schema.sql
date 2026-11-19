-- =====================================================================
-- 01_schema.sql — таблицы учёта продаж
-- Выполняется автоматически при первом запуске контейнера.
-- =====================================================================
\set ON_ERROR_STOP on

SELECT format('ALTER DATABASE %I SET timezone TO %L', current_database(), 'Asia/Almaty') \gexec
SET timezone TO 'Asia/Almaty';

-- ---------- Перечисления ----------
CREATE TYPE user_role AS ENUM ('owner', 'manager');          -- руководитель, менеджер
-- Статусы заказа. Позже сюда добавятся 'lead' (заявка), 'thinking' (думает) и т.п.:
--   ALTER TYPE order_status ADD VALUE 'lead';
CREATE TYPE order_status AS ENUM ('confirmed', 'pending_approval', 'cancelled');
CREATE TYPE movement_type AS ENUM (
  'receipt',       -- приход
  'sale',          -- продажа (минус)
  'sale_cancel',   -- отмена продажи (плюс)
  'transfer_out',  -- перемещение: ушло из города (минус)
  'transfer_in',   -- перемещение: пришло в город (плюс)
  'writeoff',      -- списание (минус)
  'adjustment'     -- корректировка после инвентаризации (±)
);

-- ---------- Справочники ----------
CREATE TABLE cities (
  id         serial PRIMARY KEY,
  name       text NOT NULL UNIQUE,
  active     boolean NOT NULL DEFAULT true
);

CREATE TABLE users (
  id         serial PRIMARY KEY,
  full_name  text NOT NULL,
  phone      text,
  role       user_role NOT NULL,
  city_id    int REFERENCES cities(id),          -- у менеджера обязателен
  active     boolean NOT NULL DEFAULT true,      -- уволен = false, доступ пропадает сразу
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT manager_has_city CHECK (role = 'owner' OR city_id IS NOT NULL)
);

CREATE TABLE categories (
  id          serial PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),   -- для адреса на сайте
  sort_order  int NOT NULL DEFAULT 0
);

-- Карточка товара (модель). Её показывает сайт, её же продают менеджеры через варианты.
CREATE TABLE products (
  id                 serial PRIMARY KEY,
  name               text NOT NULL UNIQUE,
  slug               text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),  -- /catalog/stol-milano
  category_id        int NOT NULL REFERENCES categories(id),
  retail_price       numeric(12,0) NOT NULL CHECK (retail_price > 0),   -- базовая цена, ₸
  short_description  text,                                     -- 1–2 строки для каталога
  description        text,                                     -- полное описание
  attributes         jsonb NOT NULL DEFAULT '{}'::jsonb,       -- {"Материал столешницы":"МДФ", "Механизм":"раскладной"}
  width_cm           int CHECK (width_cm > 0),
  depth_cm           int CHECK (depth_cm > 0),
  height_cm          int CHECK (height_cm > 0),
  model_glb_url      text,                                     -- 3D-модель для сайта (Android/браузер)
  model_usdz_url     text,                                     -- 3D/AR для iPhone
  published          boolean NOT NULL DEFAULT false,           -- показывать на сайте
  sort_order         int NOT NULL DEFAULT 0,
  seo_title          text,
  seo_description    text,
  active             boolean NOT NULL DEFAULT true,            -- false = снят с продажи везде
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- Вариант товара (SKU): цвет, обивка, отделка. Остатки, продажи и закуп ведутся по вариантам:
-- серый и бежевый стул — разные единицы на складе.
-- Если у товара нет вариантов, у него один вариант «Стандарт».
CREATE TABLE product_variants (
  id            serial PRIMARY KEY,
  product_id    int NOT NULL REFERENCES products(id),
  sku           text NOT NULL UNIQUE,                         -- артикул
  name          text NOT NULL,                                -- «Серый велюр», «Дуб / белый»
  color_hex     text CHECK (color_hex ~ '^#[0-9a-fA-F]{6}$'),  -- кружок цвета на сайте
  retail_price  numeric(12,0) CHECK (retail_price > 0),       -- NULL = цена товара
  active        boolean NOT NULL DEFAULT true,
  sort_order    int NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, name),
  UNIQUE (product_id, id)
);

-- Фото товара. variant_id заполняется, если фото конкретного цвета.
CREATE TABLE product_images (
  id          serial PRIMARY KEY,
  product_id  int NOT NULL REFERENCES products(id),
  variant_id  int,
  url         text NOT NULL,
  alt         text,
  sort_order  int NOT NULL DEFAULT 0,      -- первое по порядку = главное фото
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (product_id, variant_id) REFERENCES product_variants (product_id, id)
);
CREATE INDEX product_images_product_idx ON product_images (product_id, sort_order);

-- Закупочная цена ОТДЕЛЬНО от товара, по вариантам и с датой действия.
-- Менеджеры и сайт эту таблицу не видят (см. 03_security.sql).
CREATE TABLE product_costs (
  variant_id  int NOT NULL REFERENCES product_variants(id),
  valid_from  date NOT NULL DEFAULT current_date,
  cost        numeric(12,0) NOT NULL CHECK (cost >= 0),
  PRIMARY KEY (variant_id, valid_from)
);

CREATE TABLE sources (            -- откуда пришёл клиент
  id      serial PRIMARY KEY,
  name    text NOT NULL UNIQUE,
  active  boolean NOT NULL DEFAULT true
);

CREATE TABLE payment_methods (
  id      serial PRIMARY KEY,
  name    text NOT NULL UNIQUE,
  active  boolean NOT NULL DEFAULT true
);

CREATE TABLE settings (
  key    text PRIMARY KEY,
  value  text NOT NULL,
  note   text
);

-- ---------- Клиенты ----------
-- Один клиент = один телефон (формат 7XXXXXXXXXX). Повторные покупки привязываются к нему.
CREATE TABLE clients (
  id               serial PRIMARY KEY,
  phone            text NOT NULL UNIQUE CHECK (phone ~ '^7[0-9]{10}$'),
  last_name        text,
  first_name       text NOT NULL,
  first_source_id  int REFERENCES sources(id),   -- откуда пришёл впервые
  city_id          int REFERENCES cities(id),    -- город, где клиента завели
  created_by       int REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- ---------- Заказы ----------
CREATE TABLE orders (
  id                 bigserial PRIMARY KEY,
  order_date         date NOT NULL DEFAULT current_date,
  city_id            int NOT NULL REFERENCES cities(id),
  manager_id         int NOT NULL REFERENCES users(id),
  client_id          int NOT NULL REFERENCES clients(id),
  source_id          int NOT NULL REFERENCES sources(id),
  payment_method_id  int NOT NULL REFERENCES payment_methods(id),
  status             order_status NOT NULL DEFAULT 'confirmed',
  comment            text,
  cancel_reason      text,
  cancelled_at       timestamptz,
  cancelled_by       int REFERENCES users(id),
  approved_by        int REFERENCES users(id),   -- кто подтвердил большую скидку
  approved_at        timestamptz,
  created_by         int REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cancel_needs_reason CHECK (status <> 'cancelled' OR coalesce(trim(cancel_reason), '') <> '')
);
CREATE INDEX orders_city_date_idx ON orders (city_id, order_date);
CREATE INDEX orders_client_idx    ON orders (client_id);
CREATE INDEX orders_manager_idx   ON orders (manager_id, order_date);

-- Позиции заказа: один заказ может содержать стол + 6 стульев.
-- Позицию нельзя изменить или удалить: ошибся — отмени заказ и оформи заново.
CREATE TABLE order_items (
  id          bigserial PRIMARY KEY,
  order_id    bigint NOT NULL REFERENCES orders(id),
  variant_id  int NOT NULL REFERENCES product_variants(id),
  qty         int NOT NULL CHECK (qty > 0),
  list_price  numeric(12,0) NOT NULL CHECK (list_price > 0),  -- цена по прайсу на момент продажи
  sale_price  numeric(12,0) NOT NULL CHECK (sale_price > 0),  -- фактическая цена за 1 шт.
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_items_order_idx ON order_items (order_id);

-- Себестоимость позиции на момент продажи. Только для руководителя.
-- Если закуп потом поменяется, старая маржа не пересчитается.
CREATE TABLE order_item_costs (
  order_item_id  bigint PRIMARY KEY REFERENCES order_items(id),
  unit_cost      numeric(12,0)          -- NULL, если закуп для товара не был заведён
);

-- ---------- Остатки как журнал движений ----------
-- Остаток = сумма qty по (город, вариант товара). Строки не меняются и не удаляются.
CREATE TABLE stock_movements (
  id             bigserial PRIMARY KEY,
  moved_at       timestamptz NOT NULL DEFAULT now(),
  city_id        int NOT NULL REFERENCES cities(id),
  variant_id     int NOT NULL REFERENCES product_variants(id),
  qty            int NOT NULL CHECK (qty <> 0),      -- плюс = пришло, минус = ушло
  type           movement_type NOT NULL,
  order_item_id  bigint REFERENCES order_items(id),
  transfer_id    uuid,                               -- общий для пары transfer_out / transfer_in
  comment        text,
  created_by     int REFERENCES users(id),
  CONSTRAINT sign_matches_type CHECK (
    (type IN ('receipt', 'sale_cancel', 'transfer_in') AND qty > 0) OR
    (type IN ('sale', 'transfer_out', 'writeoff')      AND qty < 0) OR
    (type = 'adjustment')
  )
);
CREATE INDEX stock_movements_city_variant_idx ON stock_movements (city_id, variant_id);

-- ---------- Журнал действий ----------
CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  app_user_id  int,              -- сотрудник (из app.user_id)
  db_user      text NOT NULL DEFAULT current_user,
  table_name   text NOT NULL,
  row_id       text,
  action       text NOT NULL,    -- INSERT / UPDATE / DELETE
  old_data     jsonb,
  new_data     jsonb
);
CREATE INDEX audit_log_table_row_idx ON audit_log (table_name, row_id);
CREATE INDEX audit_log_at_idx        ON audit_log (at);
