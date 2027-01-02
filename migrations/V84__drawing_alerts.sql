-- Price alerts set on a drawing: a level, a line between two points or the
-- band between two edges. `drawing` is the one it is on: moved, the alert
-- follows it; deleted, the alert goes with it. `price` is the level or the
-- band's lower edge and `price2` its upper one; `line` is a slanted one's
-- `[time, price, time, price, on a log scale 0 or 1]`, read at the time of each
-- trade, and both prices are then those at its second point.
-- The log keeps the edge as it was when it fired, and whether it slanted.
ALTER TABLE alert DROP CONSTRAINT alert_condition_check;
ALTER TABLE alert ADD CONSTRAINT alert_condition_check CHECK (condition IN ('crossing', 'crossing_up', 'crossing_down', 'greater', 'less', 'entering', 'exiting', 'inside', 'outside', 'rule', 'script'));
ALTER TABLE alert ADD COLUMN drawing BIGINT REFERENCES drawing (id) ON DELETE CASCADE;
ALTER TABLE alert ADD COLUMN price2 DOUBLE PRECISION;
ALTER TABLE alert ADD COLUMN line DOUBLE PRECISION[];
CREATE INDEX alert_drawing_idx ON alert (drawing) WHERE drawing IS NOT NULL;
ALTER TABLE alert_log ADD COLUMN price2 DOUBLE PRECISION;
ALTER TABLE alert_log ADD COLUMN slanted BOOLEAN NOT NULL DEFAULT FALSE;
