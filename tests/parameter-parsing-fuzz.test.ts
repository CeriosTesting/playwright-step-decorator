import { test, expect } from "@playwright/test";

import { step } from "../src/playwright-step-decorator";

import { collectedSteps, resetCollected, setupMockStep } from "./helpers";

/*
 * Generates thousands of valid signatures with known parameter names and checks that every named and index
 * placeholder resolves to the right argument. The generator is seeded, so failures are reproducible: the failing
 * case's source is printed.
 */

type GeneratedParameter = { kind: "named"; name: string } | { kind: "rest"; name: string } | { kind: "destructured" };
type GeneratedCase = { id: number; form: string; params: GeneratedParameter[]; source: string; target: RawMethod };
type RawMethod = (this: unknown, ...args: unknown[]) => Promise<void>;
type Scope = "any" | "method" | "class";

const CASE_COUNT = 3000;
const SEED = 20261128;

// Default values, and where each is valid: anywhere, in a method (super) or in a class that declares #secret.
const DEFAULTS: ReadonlyArray<[string, Scope]> = [
	["1", "any"],
	["-0x1F", "any"],
	["1_000", "any"],
	[".5", "any"],
	["null", "any"],
	[String.raw`'/'`, "any"],
	[String.raw`"a,b"`, "any"],
	[String.raw`"// no comment"`, "any"],
	[String.raw`'/* no */'`, "any"],
	[String.raw`")"`, "any"],
	["`t,${1}`", "any"],
	["`${/[)]/u.source}`", "any"],
	["`a${`b${')'}`}`", "any"],
	["{ a: 1, b: [2, 3] }", "any"],
	[String.raw`[1, "x", ]`, "any"],
	["4 / 2", "any"],
	["x / y", "any"],
	["(1, 2) / 3", "any"],
	[String.raw`/[)\]]/u`, "any"],
	[String.raw`/\/\//`, "any"],
	[String.raw`/"/`, "any"],
	["/a/g.source", "any"],
	[String.raw`/[/,]/.test(s)`, "any"],
	["(a, b) => a / b", "any"],
	["x => x", "any"],
	["() => { return [1, 2]; }", "any"],
	["count++ / 2", "any"],
	["count-- / 2 / 1", "any"],
	["of / 2", "any"],
	["a ? b : c", "any"],
	["typeof x / 2", "any"],
	["x.return / 2", "any"],
	["f(1, 2) / g(3)", "any"],
	["a /= 2", "any"],
	["4 /* note */ / 2", "any"],
	["4 // note (\n / 2", "any"],
	["/* note */ /[)]/u", "any"],
	["super.x / 2", "method"],
	["this.#secret / 2", "class"],
	["#secret in this", "class"],
	["this.#secret++ / 2", "class"],
];
const COMMENTS = ["/* , ) */", "/* ( [ { */", "// x, y ) {\n", "/* \"q' */", "// /re/ \n", "/**/"];
const NAMES = ["p", "value", "naïve", "$a", "_b", "名前"];

// Method heads, and the scope their defaults may use.
const FORMS: ReadonlyArray<{ name: string; scope: Scope; wrap: (params: string) => string }> = [
	{ name: "object method", scope: "method", wrap: p => `({ async m(${p}) {} }).m` },
	{ name: "generator", scope: "method", wrap: p => `({ async *m(${p}) {} }).m` },
	{ name: "quoted name", scope: "method", wrap: p => `({ "q(u[o]te"(${p}) {} })["q(u[o]te"]` },
	{
		name: "Babel inline key",
		scope: "method",
		wrap: p =>
			`({ async [(_aDecs = step("Open {{x}} (y) [z] '\\"\`"), _bDecs = step("v", { values: { k: u => u.replace(/^https?:\\/\\//u, "").split(/[?#\\]]/u)[0] } }), "m")](${p}) {} }).m`,
	},
	{ name: "hoisted key", scope: "method", wrap: p => `(_ref = "m", { async [_ref](${p}) {} }).m` },
	{
		name: "static",
		scope: "class",
		wrap: p => `(() => { class C { #secret = 1; static async m(${p}) {} } return C.m; })()`,
	},
	{
		name: "private",
		scope: "class",
		wrap: p =>
			`(() => { class C { #secret = 1; async #m(${p}) {} static grab(o) { return o.#m; } } return C.grab(new C()); })()`,
	},
	{ name: "function", scope: "any", wrap: p => `(async function m(${p}) {})` },
	{ name: "arrow", scope: "any", wrap: p => `(async (${p}) => {})` },
];

function createRandom(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function generateCases(): GeneratedCase[] {
	const random = createRandom(SEED);
	const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
	const comment = (): string => (random() < 0.25 ? ` ${pick(COMMENTS)} ` : random() < 0.5 ? " " : "");
	const cases: GeneratedCase[] = [];

	while (cases.length < CASE_COUNT) {
		const form = pick(FORMS);
		const params: GeneratedParameter[] = [];
		const parts: string[] = [];
		const count = 1 + Math.floor(random() * 4);

		for (let i = 0; i < count; i++) {
			if (i === count - 1 && random() < 0.15) {
				params.push({ kind: "rest", name: "rest" });
				parts.push(`${comment()}...rest${comment()}`);
				break;
			}
			if (random() < 0.1) {
				params.push({ kind: "destructured" });
				parts.push(`${comment()}{ a${i}, b${i} } = {}${comment()}`);
				continue;
			}
			const name = `${pick(NAMES)}${i}`;
			params.push({ kind: "named", name });
			let text = `${comment()}${name}${comment()}`;
			if (random() < 0.7) {
				const choices = DEFAULTS.filter(
					([, scope]) => scope === "any" || form.scope === "class" || scope === form.scope
				);
				text += `=${comment()}${pick(choices)[0]}${comment()}`;
			}
			parts.push(text);
		}

		const trailingComma = params[params.length - 1].kind !== "rest" && random() < 0.1 ? "," : "";
		const source = form.wrap(parts.join(",") + trailingComma);
		// oxlint-disable-next-line no-implied-eval -- builds the generated source without Playwright's transpiler.
		const target = new Function(`const step = d => d; let _ref, _aDecs, _bDecs; return ${source};`)() as RawMethod;
		cases.push({ id: cases.length, form: form.name, params, source, target });
	}
	return cases;
}

const context = {
	kind: "method",
	name: "m",
	addInitializer: () => {},
	static: false,
	private: false,
} as unknown as ClassMethodDecoratorContext<unknown, RawMethod>;

/** Returns what went wrong for one case, or an empty list. */
async function checkCase({ params, target }: GeneratedCase): Promise<string[]> {
	const problems: string[] = [];
	const placeholders = params.flatMap(p => (p.kind === "destructured" ? [] : [`{{${p.name}}}`]));
	const expected = params.flatMap((p, i) => (p.kind === "named" ? [`v${i}`] : p.kind === "rest" ? [`["v${i}"]`] : []));
	const args = params.map((p, i) => (p.kind === "destructured" ? {} : `v${i}`));

	if (placeholders.length > 0) {
		try {
			resetCollected();
			await step(placeholders.join("|"))(target, context).call(undefined, ...args);
			if (collectedSteps[0] !== expected.join("|")) {
				problems.push(`title ${JSON.stringify(collectedSteps[0])}, expected ${JSON.stringify(expected.join("|"))}`);
			}
		} catch (error) {
			problems.push(`named placeholders: ${(error as Error).message}`);
		}
	}

	if (!params.some(p => p.kind === "rest")) {
		expect.soft(() => step(`[[${params.length}]]`)(target, context), `[[${params.length}]] is out of bounds`).toThrow();
		try {
			step(`[[${params.length - 1}]]`)(target, context);
		} catch (error) {
			problems.push(`[[${params.length - 1}]] rejected: ${(error as Error).message}`);
		}
	}
	return problems;
}

async function findFailures(cases: GeneratedCase[]): Promise<string[]> {
	const failures: string[] = [];
	for (const generated of cases) {
		const problems = await checkCase(generated);
		if (problems.length > 0) {
			failures.push(`#${generated.id} (${generated.form}) ${problems.join("; ")}\n${generated.source}`);
		}
	}
	return failures;
}

test.describe("step decorator - generated signatures", () => {
	setupMockStep();
	const cases = generateCases();

	test("should resolve every placeholder to the right argument", async () => {
		expect((await findFailures(cases)).slice(0, 5)).toEqual([]);
	});

	test("should resolve every placeholder when the runtime can't compile strings", async () => {
		const originalFunction = globalThis.Function;
		const blockedFunction = function (): never {
			throw new EvalError("Code generation from strings disallowed for this context");
		};

		Object.defineProperty(globalThis, "Function", { configurable: true, writable: true, value: blockedFunction });
		let failures: string[];
		try {
			failures = await findFailures(cases);
		} finally {
			Object.defineProperty(globalThis, "Function", { configurable: true, writable: true, value: originalFunction });
		}
		expect(failures.slice(0, 5)).toEqual([]);
	});
});
