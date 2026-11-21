-- =====================================================================
-- 20_audit.sql — журнал действий сотрудников (раздел «🧾 Журнал», только руководитель).
--  * Изменения данных пишут триггеры audit_row (было/стало) — добавлены разделы, которых в журнале не было.
--  * Входы, выходы и неудачные попытки входа пишет сервер через log_event.
--  * Пароли в журнал не попадают: при смене пароля пишется только сам факт.
--  * Журнал нельзя ни изменить, ни удалить (no_change из 02_logic.sql), читает только руководитель.
-- =====================================================================
\set ON_ERROR_STOP on

CREATE INDEX audit_log_user_idx ON audit_log (app_user_id, at);

-- Разделы, которые раньше не попадали в журнал
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON cities            FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON pages             FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON faq               FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON slides            FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER UPDATE OR DELETE           ON reviews           FOR EACH ROW EXECUTE FUNCTION audit_row(); -- новые пишет покупатель
CREATE TRIGGER audit AFTER UPDATE                     ON leads             FOR EACH ROW EXECUTE FUNCTION audit_row(); -- новые пишет покупатель
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON sources           FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON payment_methods   FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON delivery_methods  FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON suppliers         FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON purchases         FOR EACH ROW EXECUTE FUNCTION audit_row();
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON supplier_payments FOR EACH ROW EXECUTE FUNCTION audit_row();
-- Ручные складские операции (продажи и их отмены уже видны по заказам)
CREATE TRIGGER audit AFTER INSERT ON stock_movements FOR EACH ROW
  WHEN (NEW.type NOT IN ('sale', 'sale_cancel')) EXECUTE FUNCTION audit_row();

-- Логины и пароли: только факт изменения, без хеша
CREATE FUNCTION audit_login() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO audit_log (app_user_id, db_user, table_name, row_id, action, new_data)
    VALUES (current_app_user_id(), session_user, 'user_logins', NEW.user_id::text, 'LOGIN_CREATED', jsonb_build_object('login', NEW.login));
  ELSE
    IF NEW.login IS DISTINCT FROM OLD.login THEN
      INSERT INTO audit_log (app_user_id, db_user, table_name, row_id, action, old_data, new_data)
      VALUES (current_app_user_id(), session_user, 'user_logins', NEW.user_id::text, 'LOGIN_CHANGED',
              jsonb_build_object('login', OLD.login), jsonb_build_object('login', NEW.login));
    END IF;
    IF NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
      INSERT INTO audit_log (app_user_id, db_user, table_name, row_id, action)
      VALUES (current_app_user_id(), session_user, 'user_logins', NEW.user_id::text,
              CASE WHEN current_app_user_id() = NEW.user_id THEN 'PASSWORD_CHANGED' ELSE 'PASSWORD_RESET' END);
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER audit AFTER INSERT OR UPDATE ON user_logins FOR EACH ROW EXECUTE FUNCTION audit_login();

-- Вход, выход, неудачная попытка — пишет сервер (у st_app нет права писать в журнал напрямую)
CREATE FUNCTION log_event(p_user_id int, p_action text, p_data jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_action NOT IN ('LOGIN', 'LOGIN_FAILED', 'LOGOUT') THEN RAISE EXCEPTION 'Неизвестное событие %', p_action; END IF;
  INSERT INTO audit_log (app_user_id, db_user, table_name, row_id, action, new_data)
  VALUES (p_user_id, session_user, 'session', p_user_id::text, p_action, p_data);
END $$;
REVOKE EXECUTE ON FUNCTION log_event(int, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION log_event(int, text, jsonb) TO st_app;
