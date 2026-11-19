-- =====================================================================
-- 07_catalog.sql — менеджеры тоже ведут ассортимент: заводят товары,
-- варианты (цвета), категории и фото.
-- Цену при создании указывает тот, кто заводит товар; менять цену потом
-- может только руководитель. Закуп (product_costs) по-прежнему только у руководителя.
-- Складские операции (приход, списание, перемещение) — только руководитель (см. 02_logic.sql).
-- =====================================================================
\set ON_ERROR_STOP on

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['categories', 'products', 'product_variants', 'product_images'] LOOP
    EXECUTE format('CREATE POLICY staff_insert ON %I FOR INSERT TO st_app WITH CHECK (has_app_user())', t);
    EXECUTE format('CREATE POLICY staff_update ON %I FOR UPDATE TO st_app USING (has_app_user()) WITH CHECK (has_app_user())', t);
  END LOOP;
END $$;
CREATE POLICY staff_delete ON product_images FOR DELETE TO st_app USING (has_app_user());

CREATE FUNCTION price_change_owner_only() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.retail_price IS DISTINCT FROM OLD.retail_price AND NOT is_owner() THEN
    RAISE EXCEPTION 'Цену меняет только руководитель' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER price_owner_only BEFORE UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION price_change_owner_only();
CREATE TRIGGER price_owner_only BEFORE UPDATE ON product_variants
  FOR EACH ROW EXECUTE FUNCTION price_change_owner_only();
