-- =====================================================================
-- 22_site_settings.sql — общие настройки сайта (раздел «🌐 Сайт → Общие»).
--  * maintenance — заглушка: страницы сайта отвечают «ведутся технические работы» (503). CRM и API работают.
--  * gtm_id — контейнер Google Tag Manager (GTM-XXXXXXX); Analytics, Метрику и прочее подключают уже в GTM.
--  * Одна строка. Читают все сотрудники, меняют руководитель и сотрудники с правом «Сайт».
-- =====================================================================
\set ON_ERROR_STOP on

CREATE TABLE site_settings (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  maintenance boolean NOT NULL DEFAULT false,
  gtm_id      text CHECK (gtm_id ~ '^GTM-[A-Z0-9]{4,12}$'),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO site_settings DEFAULT VALUES;
CREATE TRIGGER site_settings_touch BEFORE UPDATE ON site_settings FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER audit AFTER UPDATE ON site_settings FOR EACH ROW EXECUTE FUNCTION audit_row();

GRANT SELECT, UPDATE (maintenance, gtm_id) ON site_settings TO st_app;
ALTER TABLE site_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_all ON site_settings FOR SELECT TO st_app USING (has_app_user());
CREATE POLICY perm_update ON site_settings FOR UPDATE TO st_app USING (has_perm('site')) WITH CHECK (has_perm('site'));

-- Для сайта (без входа)
CREATE VIEW v_site_settings AS SELECT maintenance, gtm_id FROM site_settings;
GRANT SELECT ON v_site_settings TO st_app;
