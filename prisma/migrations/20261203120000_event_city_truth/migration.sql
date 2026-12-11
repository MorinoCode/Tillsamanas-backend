-- Events must not inherit Stockholm from the schema. The API now requires a
-- controlled city on every create; this keeps direct writes honest too.
ALTER TABLE "Event" ALTER COLUMN "city" SET DEFAULT '';

-- Normalize known aliases and clear anything that is not in the controlled
-- list. An event with no known city is displayed as unknown, never as Stockholm.
UPDATE "Event" e
SET "city" = c.name
FROM (VALUES
  ('stockholm','Stockholm'),
  ('göteborg','Göteborg'),
  ('goteborg','Göteborg'),
  ('malmö','Malmö'),
  ('malmo','Malmö'),
  ('uppsala','Uppsala'),
  ('västerås','Västerås'),
  ('vasteras','Västerås'),
  ('örebro','Örebro'),
  ('linköping','Linköping'),
  ('helsingborg','Helsingborg'),
  ('jönköping','Jönköping'),
  ('norrköping','Norrköping'),
  ('lund','Lund'),
  ('umeå','Umeå'),
  ('gävle','Gävle'),
  ('borås','Borås'),
  ('södertälje','Södertälje'),
  ('eskilstuna','Eskilstuna'),
  ('halmstad','Halmstad'),
  ('växjö','Växjö'),
  ('karlstad','Karlstad'),
  ('sundsvall','Sundsvall'),
  ('luleå','Luleå'),
  ('trollhättan','Trollhättan'),
  ('östersund','Östersund'),
  ('borlänge','Borlänge'),
  ('falun','Falun'),
  ('kalmar','Kalmar'),
  ('kristianstad','Kristianstad'),
  ('skellefteå','Skellefteå'),
  ('karlskrona','Karlskrona'),
  ('visby','Visby')
) AS c(lower_name, name)
WHERE lower(trim(e."city")) = c.lower_name;

UPDATE "Event" e
SET "city" = ''
WHERE NOT EXISTS (
  SELECT 1 FROM (VALUES
    ('stockholm'),('göteborg'),('goteborg'),('malmö'),('malmo'),('uppsala'),
    ('västerås'),('vasteras'),('örebro'),('linköping'),('helsingborg'),
    ('jönköping'),('norrköping'),('lund'),('umeå'),('gävle'),('borås'),
    ('södertälje'),('eskilstuna'),('halmstad'),('växjö'),('karlstad'),
    ('sundsvall'),('luleå'),('trollhättan'),('östersund'),('borlänge'),
    ('falun'),('kalmar'),('kristianstad'),('skellefteå'),('karlskrona'),('visby')
  ) AS known(lower_name)
  WHERE lower(trim(e."city")) = known.lower_name
);
