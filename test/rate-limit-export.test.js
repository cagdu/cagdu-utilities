"use strict";
/**
 * express-rate-limit 8.x varsayılan dışa aktarımı `util.deprecate` ile sarar; çağrıldığı ilk seferde
 * `DeprecationWarning` basılır. Uyarı süreç başına bir kez çıktığı için test ayrı dosyada (ayrı süreçte) koşar.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { dist } = require("./helpers");

test("rate limit açıkken createExpressApp process.emitWarning çağırmaz", () => {
	const warnings = [];
	const original = process.emitWarning;
	process.emitWarning = (...args) => warnings.push(args.map(String).join(" "));
	try {
		const { config, services } = dist("index");
		config.manager.setConfig({ services: { web: { rateLimit: { enabled: true, limit: 10 } } } });
		const app = services.createExpressApp({ routers: [] });
		assert.equal(typeof app, "function");
	} finally {
		process.emitWarning = original;
	}
	assert.deepEqual(warnings, []);
});
