"use strict";
/**
 * Uygulamalar logger'ı ortam değişkenleri ve config yüklenmeden önce kurar
 * (`util.createFileLogger` + `util.setLogger`). Bu yüzden kök paketi ve `cagdu-utilities/util`'i
 * içe aktarmak config dosyası okumamalı, dosya/dizin oluşturmamalı ve `process.env`'e bakmamalı.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { tmpDir } = require("./helpers");

const ROOT = path.join(__dirname, "..");

/** Yalnızca dist içeren tüketici projesi; çalışma dizininde geçerli bir config.jsonc var. */
function consumerProject() {
	const dir = tmpDir("cagd-import-");
	const pkgDir = path.join(dir, "node_modules", "cagdu-utilities");
	fs.mkdirSync(pkgDir, { recursive: true });
	fs.cpSync(path.join(ROOT, "dist"), path.join(pkgDir, "dist"), { recursive: true });
	fs.copyFileSync(path.join(ROOT, "package.json"), path.join(pkgDir, "package.json"));
	fs.writeFileSync(path.join(dir, "package.json"), '{ "name": "consumer", "version": "1.0.0" }');
	fs.writeFileSync(path.join(dir, "config.jsonc"), '{ "services": {} }\n');
	return { dir, pkgDir };
}

/**
 * Alt süreçte `process.env` erişimlerini ve paket dışındaki dosya sistemi çağrılarını kaydederek içe aktarır.
 * Paketin kendi dosyalarını okumak (modül yükleyici) kayda girmez.
 */
const PROBE = `
const fs = require("node:fs");
const path = require("node:path");
const pkgDir = path.resolve(process.argv[2]);
const ids = process.argv.slice(3);
const touched = { env: [], fs: [] };
const realEnv = process.env;
process.env = new Proxy(realEnv, {
	get: (t, k) => (typeof k === "string" && touched.env.push(k), t[k]),
	has: (t, k) => (typeof k === "string" && touched.env.push(k), k in t),
	ownKeys: t => (touched.env.push("*"), Reflect.ownKeys(t)),
});
const names = ["readFileSync", "readFile", "existsSync", "statSync", "lstatSync", "readdirSync", "openSync", "writeFileSync", "appendFileSync", "mkdirSync", "mkdtempSync", "rmSync", "watch", "watchFile", "createWriteStream"];
const original = {};
for (const name of names) {
	original[name] = fs[name];
	fs[name] = function (p, ...rest) {
		const file = typeof p === "string" || p instanceof URL || Buffer.isBuffer(p) ? path.resolve(String(p instanceof URL ? p.pathname : p)) : String(p);
		if (!file.startsWith(pkgDir + path.sep)) touched.fs.push(name + " " + file);
		return original[name].call(this, p, ...rest);
	};
}
for (const id of ids) require(id);
Object.assign(fs, original);
process.env = realEnv;
process.stdout.write(JSON.stringify(touched));
`;

test("kök paket ve cagdu-utilities/util içe aktarılınca config okunmaz, dosya oluşmaz, process.env'e bakılmaz", () => {
	const { dir, pkgDir } = consumerProject();
	try {
		fs.writeFileSync(path.join(dir, "probe.js"), PROBE);
		const before = fs.readdirSync(dir).sort();
		for (const ids of [["cagdu-utilities"], ["cagdu-utilities/util"], ["cagdu-utilities", "cagdu-utilities/util"]]) {
			const out = execFileSync(process.execPath, ["probe.js", pkgDir, ...ids], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
			const touched = JSON.parse(out);
			assert.deepEqual(touched, { env: [], fs: [] }, `${ids.join(" + ")}: ${out}`);
		}
		assert.deepEqual(fs.readdirSync(dir).sort(), before);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("createFileLogger kurulduğunda dosya/dizin oluşturmaz; ilk satırda oluşturur", () => {
	const dir = tmpDir("cagd-import-");
	try {
		const { createFileLogger } = require(path.join(ROOT, "dist", "util"));
		const logDir = path.join(dir, "log");
		const logger = createFileLogger({ dir: logDir, console: false });
		assert.equal(fs.existsSync(logDir), false);
		logger.info("ilk");
		assert.equal(fs.existsSync(logDir), true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
