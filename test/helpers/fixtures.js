// Test fixtures: build accumulated schemas the way the worker does, by feeding
// real sample shapes through the real inference engine.
import { buildShape } from "../../extension/src/lib/shape.js";
import { observe } from "../../extension/src/lib/inference.js";

// Accumulate `count` observations of the same JSON value into a schema.
export function schemaFromSamples(values, opts = {}) {
  let schema = null;
  let ts = opts.startTs || 1_000_000;
  for (const v of values) {
    schema = observe(schema, buildShape(v, 0), ts);
    ts += opts.step || 1000;
  }
  return schema;
}

// Repeat a single value N times (the common "field promoted to expected" case).
export function schemaFromRepeated(value, count, opts = {}) {
  return schemaFromSamples(Array.from({ length: count }, () => value), opts);
}

// A learned, confident user endpoint: id(int), name(string), email, active(bool),
// role(enum), seen 15× (>enumMax distinct names/emails so they stay plain
// strings while the 3-value role is promoted to an enum).
export function learnedUserSchema(count = 15) {
  return schemaFromSamples(
    Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      name: `User ${i}`,
      email: `user${i}@example.com`,
      active: i % 2 === 0,
      role: ["admin", "member", "guest"][i % 3],
    })),
  );
}
