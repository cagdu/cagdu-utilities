/**
 * ============================================================
 *  util.createFileLogger  —  DÖNDÜRMELİ DOSYA LOGGER'I
 * ============================================================
 * Uzun süre bakımsız çalışan servisler için bağımlılıksız logger:
 *
 *   const logger = util.createFileLogger({ dir: "log", prefix: "agent", retentionDays: 30 });
 *   util.setLogger(logger);          // paketin kendi logları da buraya
 *   logger.recent(100, "warn");      // son uyarı/hatalar (ör. yönetim paneli için)
 *
 * - Her satır bir JSON kaydıdır: {"time":"2026-10-21T12:00:00.000+03:00","level":"info","message":"..."}.
 *   Dosyaya EKLENİR (dosya baştan okunup yazılmaz); dosya büyüdükçe yazma yavaşlamaz.
 * - Dosya adı yerel güne göre: `<dir>/<prefix>-YYYY-MM-DD.log`. Gün değişince yeni dosyaya geçilir ve
 *   `retentionDays`'ten eski `<prefix>-*.log` dosyaları silinir.
 * - Yazılamazsa (disk dolu, izin yok) hata fırlatmaz; console'a bir kez uyarır, kayıt bellek tamponunda kalır.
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
}

export interface FileLoggerOptions {
	/** Log dizini (yoksa oluşturulur). Göreli yollar çalışma dizinine göre. */
	dir: string;
	/** Dosya adı öneki. Varsayılan: "app". */
	prefix?: string;
	/** Kaç günlük dosya tutulsun. Varsayılan: 30. */
	retentionDays?: number;
	/** Bu seviyenin altındakiler yazılmaz ve tampona girmez. Varsayılan: "info". */
	level?: LogLevel;
	/** Console'a da yazılsın mı? Varsayılan: true. */
	console?: boolean;
	/** Bellekte tutulan son kayıt sayısı (`recent()`). Varsayılan: 500. */
	bufferSize?: number;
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
const DAY_FILE = /^(.+)-(\d{4}-\d{2}-\d{2})\.log$/;

const INSPECT = { depth: 5, breakLength: Infinity } as const;
/** Nesnelerin içinde en fazla bu derinliğe inilir (inspect zaten 5'ten derini göstermez). */
const MAX_DEPTH = 8;
/** `cause` zincirinde en fazla bu kadar seviye yazılır. */
const MAX_CAUSE_DEPTH = 3;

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
function createSanitizer(fromError: (err: Error, causeDepth: number, walk: (value: unknown, causeDepth: number) => unknown) => unknown) {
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
const textErrorOf = (err: Error, causeDepth: number, walk: (value: unknown, causeDepth: number) => unknown): Error => {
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

const sanitizeText = createSanitizer(textErrorOf);

const format = (args: unknown[]): string => args.map(a => (typeof a === "string" ? a : inspect(sanitizeText(a), INSPECT))).join(" ");

export function createFileLogger(options: FileLoggerOptions): FileLogger {
	const dir = path.resolve(options.dir);
	const prefix = options.prefix ?? "app";
	const retentionDays = options.retentionDays ?? 30;
	const minLevel = ORDER[options.level ?? "info"];
	const toConsole = options.console ?? true;
	const bufferSize = Math.max(1, options.bufferSize ?? 500);
	const now = options.now ?? (() => new Date());

	const buffer: LogEntry[] = [];
	let currentDay: string | null = null;
	let warned = false;

	const cleanup = (today: Date) => {
		const cutoff = new Date(today);
		cutoff.setDate(cutoff.getDate() - retentionDays);
		const cutoffDay = getLocalDay(cutoff);
		for (const name of fs.readdirSync(dir)) {
			const match = DAY_FILE.exec(name);
			if (match && match[1] === prefix && match[2] < cutoffDay) fs.rmSync(path.join(dir, name), { force: true });
		}
	};

	const write = (entry: LogEntry, date: Date) => {
		try {
			const day = getLocalDay(date);
			if (day !== currentDay) {
				fs.mkdirSync(dir, { recursive: true });
				cleanup(date);
				currentDay = day;
			}
			fs.appendFileSync(path.join(dir, `${prefix}-${day}.log`), `${JSON.stringify(entry)}\n`, "utf8");
		} catch (err) {
			currentDay = null; // sonraki satırda dizini yeniden dene
			if (!warned) {
				warned = true;
				console.warn(`[cagdu-utilities] log dosyasına yazılamadı (${dir}):`, err instanceof Error ? err.message : err);
			}
		}
	};

	const emit =
		(level: LogLevel) =>
		(...args: unknown[]) => {
			if (ORDER[level] < minLevel) return;
			const date = now();
			const entry: LogEntry = { time: getLocalISO(date), level, message: format(args) };
			buffer.push(entry);
			if (buffer.length > bufferSize) buffer.splice(0, buffer.length - bufferSize);
			write(entry, date);
			if (toConsole) (level === "error" ? console.error : level === "warn" ? console.warn : console.log)(`[${entry.time}] ${level.toUpperCase()} ${entry.message}`);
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
