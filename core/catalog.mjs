import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// One row per provider and login, each with all of its models; `provider_id` is the provider or starts with it and a colon.
const MODEL = `
	SELECT json_extract(m.value, '$.name') AS name, json_extract(m.value, '$.contextWindow') AS max
	FROM model_cache, json_each(models) AS m
	WHERE instr(provider_id || ':', ? || ':') = 1 AND json_extract(m.value, '$.id') = ?
	ORDER BY updated_at DESC
	LIMIT 1`;

/** Name and context size of a model as omp's own catalog has them; empty while omp has not listed it. */
export function modelInfo(dir, provider, id) {
	let db;
	try {
		db = new DatabaseSync(join(dir, "models.db"), { readOnly: true, timeout: 100 });
		const { name, max } = db.prepare(MODEL).get(provider, id) ?? {};
		return { ...(name && { name }), ...(max > 0 && { max }) };
	} catch (error) {
		if (error.code !== "ERR_SQLITE_ERROR") throw error;
		return {};
	} finally {
		db?.close();
	}
}
