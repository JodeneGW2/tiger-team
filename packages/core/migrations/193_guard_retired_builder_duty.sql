CREATE TRIGGER members_duties_no_builder_insert BEFORE INSERT ON members
WHEN json_valid(NEW.duties) = 1
  AND EXISTS (SELECT 1 FROM json_each(NEW.duties) WHERE type = 'text' AND value = 'builder')
BEGIN
  SELECT RAISE(ABORT, 'builder is a retired duty');
END;

CREATE TRIGGER members_duties_no_builder_update BEFORE UPDATE OF duties ON members
WHEN json_valid(NEW.duties) = 1
  AND EXISTS (SELECT 1 FROM json_each(NEW.duties) WHERE type = 'text' AND value = 'builder')
BEGIN
  SELECT RAISE(ABORT, 'builder is a retired duty');
END;

CREATE TRIGGER applications_acceptance_duty_no_builder_insert BEFORE INSERT ON applications
WHEN NEW.acceptance_duty = 'builder'
BEGIN
  SELECT RAISE(ABORT, 'builder is a retired duty');
END;

CREATE TRIGGER applications_acceptance_duty_no_builder_update BEFORE UPDATE OF acceptance_duty ON applications
WHEN NEW.acceptance_duty = 'builder'
BEGIN
  SELECT RAISE(ABORT, 'builder is a retired duty');
END;
