-- =====================================================================
-- 26_site_name.sql — название компании как настройка (раздел «🌐 Сайт → Общие»).
--  * Раньше имя бралось только из .env (SITE_NAME); если не задано — подставлялось слово «Мебель».
--  * Теперь его можно вписать в CRM. Пусто — сайт берёт SITE_NAME из .env, затем запасное значение в коде.
--  * Меняют руководитель и сотрудники с правом «Сайт» (та же политика, что у заглушки и GTM).
-- =====================================================================
\set ON_ERROR_STOP on

ALTER TABLE site_settings
  ADD COLUMN site_name text CHECK (site_name IS NULL OR length(btrim(site_name)) BETWEEN 1 AND 60);

GRANT UPDATE (site_name) ON site_settings TO st_app;

-- Публичное представление (без входа) — добавляем имя
CREATE OR REPLACE VIEW v_site_settings AS SELECT maintenance, gtm_id, site_name FROM site_settings;
