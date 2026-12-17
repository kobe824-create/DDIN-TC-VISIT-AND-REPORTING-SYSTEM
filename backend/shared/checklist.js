function parseChecklistSchema(value) {
  if (value == null || value === '') return [];
  let parsed = value;
  for (let depth = 0; typeof parsed === 'string' && depth < 3; depth += 1) {
    parsed = JSON.parse(parsed);
  }
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.questions)) return parsed.questions;
  if (Array.isArray(parsed?.schema)) return parsed.schema;
  return [];
}

module.exports = { parseChecklistSchema };
