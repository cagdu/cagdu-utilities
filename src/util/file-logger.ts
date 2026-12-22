/**
 * ============================================================
 *  util.createFileLogger: DÖNDÜRMELİ DOSYA LOGGER'I
 * ============================================================
 * Uzun süre bakımsız çalışan servisler için bağımlılıksız logger:
 *
 *   const logger = util.createFileLogger({ dir: "log", prefix: "agent", retentionDays: 30 });
 *   util.setLogger(logger);          // paketin kendi logları da buraya
 *   logger.recent(100, "warn");      // son uyarı/hatalar (ör. yönetim paneli için)
 *
 * - Her satır bir JSON kaydıdır: {"time":"2026-10-21T12:00:00.000+03:00","level":"info","message":"..."}.
 *   `structured: true` iken {"time","level","message","data":[...]}: ilk metin argümanı `message`, kalanlar `data`.
 *   Dosyaya EKLENİR (dosya baştan okunup yazılmaz); dosya büyüdükçe yazma yavaşlamaz.
 * - Dosya adı yerel güne göre: `<dir>/<prefix>-YYYY-MM-DD.log`. Gün değişince yeni dosyaya geçilir ve
 *   `retentionDays`'ten eski `<prefix>-*.log` dosyaları (parçalar dahil) silinir.
 * - `maxBytes` verilirse gün içinde de bölünür: `<prefix>-YYYY-MM-DD.1.log`, `.2.log` ... Boyut bellekte tutulur
 *   (gün açılırken bir kez okunur); süreç yeniden başlarsa o günün son parçasından devam edilir.
 *   `maxFilesPerDay` aşılırsa o günün en eski parçası silinir.
 * - `Error` nesneleri (iç içe olanlar dahil) yalnızca `name`, `message`, `code`, `status`, `stack` ve `cause` ile yazılır;
 *   `AxiosError.config.headers` gibi gizli bilgi taşıyan alanlar dosyaya, tampona ve konsola düşmez (`serializeError` ile değiştirilebilir).
 * - Yazılamazsa (disk dolu, izin yok) hata fırlatmaz; console'a bir kez uyarır, kayıt bellek tamponunda kalır.
 * - Modülü yüklemek yan etkisizdir: dosya/dizin yalnızca ilk log satırında oluşturulur.
 */
import fs from "node:fs";
import path from "node:path";
import { inspect } from "node:util";

import { getLocalDay, getLocalISO } from "./date";
import type { Logger } from "./logger";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
	/** Yerel saat, ofsetli ISO 8601. */
	time: string;
	level: LogLevel;
	message: string;
	/** Yalnızca `structured: true` iken: mesajdan sonraki argümanlar, JSON'a çevrilmiş halde (boşsa yok). */
	data?: unknown[];
}

export interface FileLoggerOptions {
	/** Log dizini (yoksa ilk yazımda oluşturulur). Göreli yollar çalışma dizinine göre. */
	dir: string;
	/** Dosya adı öneki. Varsayılan: "app". */
	prefix?: string;
	/** Kaç günlük dosya tutulsun (gün içi parçalar dahil). Varsayılan: 30. */
	retentionDays?: number;
	/** Bu seviyenin altındakiler yazılmaz ve tampona girmez. Varsayılan: "info". */
	level?: LogLevel;
	/**
	 * Console'a da yazılsın mı? Varsayılan: true.
	 * - `true`: `level` ve üstü console'a da gider.
	 * - `false`: console'a hiç yazılmaz.
	 * - Bir seviye (ör. `"warn"`): console'a yalnızca o seviye ve üstü gider; dosya ve tampon `level`'a göre çalışır.
	 *   `level` bundan yüksekse yüksek olan geçerlidir.
	 */
	console?: boolean | LogLevel;
	/** Bellekte tutulan son kayıt sayısı (`recent()`). Varsayılan: 500. */
	bufferSize?: number;
	/**
	 * Bir günlük dosyanın en fazla bayt boyutu. Sınır aşılacaksa sıradaki parça açılır:
	 * `<prefix>-YYYY-MM-DD.log`, `<prefix>-YYYY-MM-DD.1.log`, `.2.log` ... Varsayılan: sınırsız.
	 * Tek başına sınırdan büyük bir satır boş bir parçaya yine yazılır.
	 */
	maxBytes?: number;
	/** `maxBytes` ile birlikte: bir günde en fazla kaç parça tutulsun; aşılırsa o günün en eski parçası silinir. Varsayılan: sınırsız. */
	maxFilesPerDay?: number;
	/**
	 * Kayıt biçimi. Varsayılan: false (tüm argümanlar `message` metninde).
	 * `true` iken kayıt `{ time, level, message, data }` olur: ilk argüman metinse `message`, kalan argümanlar `data` dizisi.
	 * `bigint` metne çevrilir, `Error` güvenli alanlarıyla yazılır; JSON'a çevrilemeyen (döngüsel) değer `inspect` metnine düşer.
	 * Console çıktısı her iki durumda da tek satır metindir.
	 */
	structured?: boolean;
	/**
	 * `Error` nesnelerinin nasıl yazılacağı. Varsayılan: yalnızca `name`, `message`, `code`, `status`, `stack`
	 * ve `cause` (aynı kuralla, en çok 3 seviye). Döndürülen değer olduğu gibi yazılır; içine gizli alan koymamak çağıranın sorumluluğundadır.
	 * Fırlatırsa varsayılana düşülür.
	 */
	serializeError?: (err: Error) => unknown;
	/** Saat kaynağı (testler için). */
	now?: () => Date;
}

export interface FileLogger extends Logger {
	/** Son kayıtlar, eskiden yeniye. `minLevel` verilirse yalnızca o seviye ve üstü. */
	recent(limit?: number, minLevel?: LogLevel): LogEntry[];
	/** Kaynakları bırakır (şimdilik açık dosya tutulmuyor; ileriye dönük). */
	close(): void;
}

const ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
/** `<prefix>-YYYY-MM-DD.log` ve gün içi parçalar `<prefix>-YYYY-MM-DD.<n>.log`. */
const DAY_FILE = /^(.+)-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log$/;

const INSPECT = { depth: 5, breakLength: Infinity } as const;
/** Nesnelerin içinde en fazla bu derinliğe inilir (inspect zaten 5'ten derini göstermez). */
const MAX_DEPTH = 8;
/** `cause` zincirinde en fazla bu kadar seviye yazılır. */
const MAX_CAUSE_DEPTH = 3;

type Walk = (value: unknown, causeDepth: number) => unknown;
type ErrorMapper = (err: Error, causeDepth: number, walk: Walk) => unknown;

/**
 * Nesne içine inilir mi? Düz nesne, dizi, Map, Set ve kendi JSON/inspect biçimi olmayan sınıf örnekleri.
 * Date, Buffer, RegExp, Decimal gibi kendine özgü değerlere dokunulmaz.
 */
function isWalkable(value: object): boolean {
	if (Array.isArray(value) || value instanceof Map || value instanceof Set) return true;
	const proto = Object.getPrototypeOf(value);
	if (proto === Object.prototype || proto === null) return true;
	if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Date || value instanceof RegExp || value instanceof Promise) return false;
	if (value instanceof WeakMap || value instanceof WeakSet) return false;
	const v = value as { toJSON?: unknown; [inspect.custom]?: unknown };
	return typeof v.toJSON !== "function" && typeof v[inspect.custom] !== "function";
}

const readKey = (obj: object, key: PropertyKey): unknown => {
	try {
		return (obj as Record<PropertyKey, unknown>)[key];
	} catch {
		return "[okunamadı]";
	}
};

/**
 * Argümanlardaki `Error` örneklerini (iç içe olanlar dahil) güvenli kopyalarıyla değiştirir.
 * `AxiosError` gibi hatalar `config.headers` (Authorization, API anahtarı) ve istek gövdesi taşır;
 * kopyada yalnızca `name`, `message`, `code`, `status`, `stack` ve `cause` (aynı kuralla, en çok 3 seviye) kalır.
 * Döngüsel yapılar kopyada da döngüsel kalır.
 */
function createSanitizer(fromError: ErrorMapper) {
	const walk = (value: unknown, depth: number, causeDepth: number, seen: Map<object, unknown>): unknown => {
		if (value === null || typeof value !== "object") return value;
		if (value instanceof Error) return fromError(value, causeDepth, (v, c) => walk(v, 0, c, new Map()));
		const done = seen.get(value);
		if (done !== undefined) return done;
		if (!isWalkable(value)) return value;
		if (depth >= MAX_DEPTH) return inspect(value, { depth: -1 });

		if (Array.isArray(value)) {
			const out: unknown[] = [];
			seen.set(value, out);
			for (let i = 0; i < value.length; i++) out.push(walk(readKey(value, i), depth + 1, causeDepth, seen));
			return out;
		}
		if (value instanceof Map) {
			const out = new Map<unknown, unknown>();
			seen.set(value, out);
			for (const [k, v] of value) out.set(walk(k, depth + 1, causeDepth, seen), walk(v, depth + 1, causeDepth, seen));
			return out;
		}
		if (value instanceof Set) {
			const out = new Set<unknown>();
			seen.set(value, out);
			for (const v of value) out.add(walk(v, depth + 1, causeDepth, seen));
			return out;
		}
		const out = Object.create(Object.getPrototypeOf(value)) as Record<PropertyKey, unknown>;
		seen.set(value, out);
		for (const key of Reflect.ownKeys(value)) {
			if (Object.prototype.propertyIsEnumerable.call(value, key)) out[key] = walk(readKey(value, key), depth + 1, causeDepth, seen);
		}
		return out;
	};
	return (value: unknown): unknown => walk(value, 0, 0, new Map());
}

/** Hatanın güvenli alanları. */
function errorFields(err: Error) {
	const code = readKey(err, "code");
	const status = readKey(err, "status");
	return {
		name: String(readKey(err, "name") ?? "Error"),
		message: String(readKey(err, "message") ?? ""),
		code: typeof code === "string" || typeof code === "number" ? code : undefined,
		status: typeof status === "string" || typeof status === "number" ? status : undefined,
		stack: typeof readKey(err, "stack") === "string" ? (readKey(err, "stack") as string) : undefined,
		cause: readKey(err, "cause"),
	};
}

const hidden = (target: object, key: string, value: unknown) => Object.defineProperty(target, key, { value, enumerable: false, writable: true, configurable: true });

/** Metin çıktısı için: inspect'in hatayı bugünkü gibi (yığınla) göstermesi için yeni bir `Error` kopyası. */
const textErrorOf: ErrorMapper = (err, causeDepth, walk) => {
	const f = errorFields(err);
	const out = new Error(f.message);
	hidden(out, "name", f.name);
	if (f.stack === undefined) delete out.stack;
	else hidden(out, "stack", f.stack);
	if (f.code !== undefined) (out as Error & { code?: unknown }).code = f.code;
	if (f.status !== undefined) (out as Error & { status?: unknown }).status = f.status;
	if (f.cause !== undefined && causeDepth < MAX_CAUSE_DEPTH) hidden(out, "cause", walk(f.cause, causeDepth + 1));
	return out;
};

/** JSON kaydı için: hatanın güvenli alanlarından düz nesne. */
const jsonErrorOf: ErrorMapper = (err, causeDepth, walk) => {
	const f = errorFields(err);
	const out: Record<string, unknown> = { name: f.name, message: f.message };
	if (f.code !== undefined) out.code = f.code;
	if (f.status !== undefined) out.status = f.status;
	if (f.stack !== undefined) out.stack = f.stack;
	if (f.cause !== undefined && causeDepth < MAX_CAUSE_DEPTH) out.cause = walk(f.cause, causeDepth + 1);
	return out;
};

/** `serializeError` verildiyse onu kullanır; fırlatırsa varsayılana düşer. */
const withCustom =
	(fallback: ErrorMapper, custom?: (err: Error) => unknown): ErrorMapper =>
	(err, causeDepth, walk) => {
		if (custom) {
			try {
				return custom(err);
			} catch {
				/* varsayılana düş */
			}
		}
		return fallback(err, causeDepth, walk);
	};

const bigintToString = (_key: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value);

export function createFileLogger(options: FileLoggerOptions): FileLogger {
	const dir = path.resolve(options.dir);
	const prefix = options.prefix ?? "app";
	const retentionDays = options.retentionDays ?? 30;
	const minLevel = ORDER[options.level ?? "info"];
	const consoleOption = options.console ?? true;
	const consoleLevel = consoleOption === false ? Infinity : consoleOption === true ? minLevel : Math.max(ORDER[consoleOption], minLevel);
	const bufferSize = Math.max(1, options.bufferSize ?? 500);
	const maxBytes = options.maxBytes !== undefined && options.maxBytes > 0 ? options.maxBytes : undefined;
	const maxFilesPerDay = options.maxFilesPerDay !== undefined && options.maxFilesPerDay > 0 ? Math.max(1, Math.floor(options.maxFilesPerDay)) : undefined;
	const structured = options.structured ?? false;
	const now = options.now ?? (() => new Date());

	const sanitizeText = createSanitizer(withCustom(textErrorOf, options.serializeError));
	const sanitizeJson = createSanitizer(withCustom(jsonErrorOf, options.serializeError));
	const inspectSafe = (value: unknown) => inspect(sanitizeText(value), INSPECT);
	const format = (args: unknown[]): string => args.map(a => (typeof a === "string" ? a : inspectSafe(a))).join(" ");
	/** Tek bir `data` öğesi: JSON'a çevrilebiliyorsa JSON değeri, değilse (döngüsel, fonksiyon, undefined) inspect metni. */
	const toData = (value: unknown): unknown => {
		try {
			const json = JSON.stringify(sanitizeJson(value), bigintToString);
			if (json !== undefined) return JSON.parse(json);
		} catch {
			/* döngüsel ya da toJSON fırlattı */
		}
		return inspectSafe(value);
	};

	const buffer: LogEntry[] = [];
	let currentDay: string | null = null;
	let part = 0;
	let size = 0;
	let warned = false;

	const fileName = (day: string, n: number) => (n === 0 ? `${prefix}-${day}.log` : `${prefix}-${day}.${n}.log`);

	/** O günün mevcut parça numaraları, küçükten büyüğe. */
	const dayParts = (day: string): number[] => {
		const parts: number[] = [];
		for (const name of fs.readdirSync(dir)) {
			const match = DAY_FILE.exec(name);
			if (match && match[1] === prefix && match[2] === day) parts.push(Number(match[3] ?? 0));
		}
		return parts.sort((a, b) => a - b);
	};

	const pruneDay = (day: string) => {
		if (maxFilesPerDay === undefined) return;
		const parts = dayParts(day);
		while (parts.length > maxFilesPerDay) fs.rmSync(path.join(dir, fileName(day, parts.shift()!)), { force: true });
	};

	const cleanup = (today: Date) => {
		const cutoff = new Date(today);
		cutoff.setDate(cutoff.getDate() - retentionDays);
		const cutoffDay = getLocalDay(cutoff);
		for (const name of fs.readdirSync(dir)) {
			const match = DAY_FILE.exec(name);
			if (match && match[1] === prefix && match[2] < cutoffDay) fs.rmSync(path.join(dir, name), { force: true });
		}
	};

	/** Günü açar: dizin, temizlik ve (maxBytes varsa) o günün son parçası ile boyutu. */
	const openDay = (day: string, date: Date) => {
		fs.mkdirSync(dir, { recursive: true });
		cleanup(date);
		part = 0;
		size = 0;
		if (maxBytes !== undefined) {
			part = dayParts(day).at(-1) ?? 0;
			try {
				size = fs.statSync(path.join(dir, fileName(day, part))).size;
			} catch {
				size = 0; // henüz yok
			}
			pruneDay(day);
		}
		currentDay = day;
	};

	const write = (entry: LogEntry, date: Date) => {
		try {
			const day = getLocalDay(date);
			if (day !== currentDay) openDay(day, date);
			const line = `${JSON.stringify(entry)}\n`;
			let rotated = false;
			if (maxBytes !== undefined) {
				const bytes = Buffer.byteLength(line, "utf8");
				if (size > 0 && size + bytes > maxBytes) {
					part++;
					size = 0;
					rotated = true;
				}
				size += bytes;
			}
			fs.appendFileSync(path.join(dir, fileName(day, part)), line, "utf8");
			if (rotated) pruneDay(day);
		} catch (err) {
			currentDay = null; // sonraki satırda dizini ve boyutu yeniden oku
			if (!warned) {
				warned = true;
				console.warn(`[cagdu-utilities] log dosyasına yazılamadı (${dir}):`, err instanceof Error ? err.message : err);
			}
		}
	};

	const toEntry = (level: LogLevel, time: string, args: unknown[]): LogEntry => {
		if (!structured) return { time, level, message: format(args) };
		const [first, ...rest] = args;
		const message = typeof first === "string" ? first : "";
		const data = (typeof first === "string" ? rest : args).map(toData);
		return data.length ? { time, level, message, data } : { time, level, message };
	};

	const emit =
		(level: LogLevel) =>
		(...args: unknown[]) => {
			if (ORDER[level] < minLevel) return;
			const date = now();
			const entry = toEntry(level, getLocalISO(date), args);
			buffer.push(entry);
			if (buffer.length > bufferSize) buffer.splice(0, buffer.length - bufferSize);
			write(entry, date);
			if (ORDER[level] >= consoleLevel) {
				const text = structured ? format(args) : entry.message;
				(level === "error" ? console.error : level === "warn" ? console.warn : console.log)(`[${entry.time}] ${level.toUpperCase()} ${text}`);
			}
		};

	return {
		debug: emit("debug"),
		info: emit("info"),
		warn: emit("warn"),
		error: emit("error"),
		recent(limit = bufferSize, level?: LogLevel) {
			const filtered = level ? buffer.filter(e => ORDER[e.level] >= ORDER[level]) : buffer;
			return filtered.slice(-Math.max(0, limit));
		},
		close() {
			currentDay = null;
		},
	};
}
