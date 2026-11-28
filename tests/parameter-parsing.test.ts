import { test, expect } from "@playwright/test";

import { step, stepResult } from "../src/playwright-step-decorator";

import { collectedSteps, setupMockStep } from "./helpers";

test.describe("step decorator - parameter parsing", () => {
	setupMockStep();

	test("should match parameters that follow line comments", async () => {
		class MyTestClass {
			@step("{{first}} / {{second}}")
			myMethod(
				// The first value
				first: string,
				// The second value, with a comma and a ) in this comment
				second: string
			): Promise<void> {
				void first;
				void second;
				return stepResult();
			}
		}

		await new MyTestClass().myMethod("a", "b");
		expect(collectedSteps[0]).toBe("a / b");
	});

	test("should match parameters with block comments and trailing line comments", async () => {
		class MyTestClass {
			@step("{{first}} / {{second}} / {{third}}")
			myMethod(
				first /* before the type */ : string,
				/* before the name */ second: string, // trailing
				third: string
			): Promise<void> {
				void first;
				void second;
				void third;
				return stepResult();
			}
		}

		await new MyTestClass().myMethod("a", "b", "c");
		expect(collectedSteps[0]).toBe("a / b / c");
	});

	test("should keep comment-like text and repeated spaces in a string default", async () => {
		class MyTestClass {
			@step("{{val}}")
			myMethod(val = "a  // b /* c */"): Promise<void> {
				void val;
				return stepResult();
			}
		}

		await new MyTestClass().myMethod();
		expect(collectedSteps[0]).toBe("a  // b /* c */");
	});

	test("should match parameter names with non-ASCII letters", async () => {
		class MyTestClass {
			@step("{{naïve}} / {{名前}} / {{$a_1}}")
			myMethod(naïve: string, 名前: string, $a_1: string): Promise<void> {
				void naïve;
				void 名前;
				void $a_1;
				return stepResult();
			}
		}

		await new MyTestClass().myMethod("a", "b", "c");
		expect(collectedSteps[0]).toBe("a / b / c");
	});

	test("should print hexadecimal, octal, binary and leading-dot number defaults", async () => {
		class MyTestClass {
			@step("{{hex}} {{octal}} {{binary}} {{fraction}} {{negative}} {{exponent}}")
			myMethod(
				hex = 0x10,
				octal = 0o7,
				binary = 0b11,
				fraction = 0.5,
				negative = -0x10,
				exponent = 1e3
			): Promise<void> {
				void hex;
				void octal;
				void binary;
				void fraction;
				void negative;
				void exponent;
				return stepResult();
			}
		}

		await new MyTestClass().myMethod();
		expect(collectedSteps[0]).toBe("16 7 3 0.5 -16 1000");
	});

	test("should print number defaults whose source keeps numeric separators or a leading dot", async () => {
		// Playwright's transpiler normalises some number literals. `tsc` keeps them, so read the raw source here.
		// oxlint-disable-next-line no-implied-eval
		const rawFn = new Function("return async function myMethod(big = 15_000, dot = .5, hex = 0xFF_FF) {}")() as (
			big?: number,
			dot?: number,
			hex?: number
		) => Promise<void>;
		class MyTestClass {}

		const decorated = step("{{big}} {{dot}} {{hex}}")(rawFn, {
			kind: "method",
			name: "myMethod",
			addInitializer: () => {},
			// oxlint-disable-next-line typescript-eslint/no-explicit-any
			access: {} as any,
			metadata: {},
			static: false,
			private: false,
		});

		await decorated.call(new MyTestClass());
		expect(collectedSteps[0]).toBe("15000 0.5 65535");
	});
});

type RawMethod = (this: unknown, ...args: unknown[]) => Promise<void>;

/**
 * Evaluates raw JavaScript so that Playwright's transpiler can't rewrite it. Babel's decorator transform can put the
 * decorator calls of a whole class into a computed key of its first method, such as
 * `async [(_aDecs = step("..."), "a")](text) {}`, so the method's source starts with that key.
 */
const evaluate = <T>(expression: string): T =>
	// oxlint-disable-next-line no-implied-eval
	new Function(`const step = description => description;
let _ref, _aDecs, _bDecs;
return (${expression});`)() as T;

const decorateRaw = (description: string, method: RawMethod, name: string): RawMethod =>
	step(description)(method, {
		kind: "method",
		name,
		addInitializer: () => {},
		// oxlint-disable-next-line typescript-eslint/no-explicit-any
		access: {} as any,
		metadata: {},
		static: false,
		private: false,
	});

test.describe("step decorator - computed method keys", () => {
	setupMockStep();

	test("should skip an inline computed key that holds the class's decorator calls", async () => {
		const method = evaluate<Record<string, RawMethod>>(
			`{ async [(_aDecs = step("Verify '{{text}}' (a) [b]"), _bDecs = step(\`Font "{{name}}" ) ] (\`), "verifyA")](text) {} }`
		).verifyA;

		await decorateRaw("Verify '{{text}}'", method, "verifyA")("abc");
		expect(collectedSteps[0]).toBe("Verify 'abc'");
	});

	test("should skip a hoisted computed key", async () => {
		const method = evaluate<Record<string, RawMethod>>(`(_ref = "verifyA", { async [_ref](text) {} })`).verifyA;

		await decorateRaw("Verify {{text}}", method, "verifyA")("abc");
		expect(collectedSteps[0]).toBe("Verify abc");
	});

	test("should still parse methods with a plain or quoted name", async () => {
		const methods = evaluate<Record<string, RawMethod>>(`{ async verifyA(text) {}, async "a(b[c"(name) {} }`);

		await decorateRaw("Verify {{text}}", methods.verifyA, "verifyA")("abc");
		await decorateRaw("Name {{name}}", methods["a(b[c"], "a(b[c")("def");
		expect(collectedSteps).toEqual(["Verify abc", "Name def"]);
	});

	test("should check index placeholders against the real parameters behind a computed key", async () => {
		const method = evaluate<Record<string, RawMethod>>(
			`{ async [(_aDecs = step("[[0]]"), _bDecs = step("[[1]]"), "verifyA")](text) {} }`
		).verifyA;

		await decorateRaw("Verify [[0]]", method, "verifyA")("abc");
		expect(collectedSteps[0]).toBe("Verify abc");
		expect(() => decorateRaw("Verify [[1]]", method, "verifyA")).toThrow(
			"Parameter index '1' is out of bounds in method 'verifyA'. This method declares 1 parameter(s)"
		);
	});

	test("should not treat 'arguments' in a computed key as a use of arguments", () => {
		const method = evaluate<Record<string, RawMethod>>(
			`{ async [(_aDecs = step("Pass the arguments"), "verifyA")](text) {} }`
		).verifyA;

		expect(() => decorateRaw("Verify [[1]]", method, "verifyA")).toThrow(
			"Parameter index '1' is out of bounds in method 'verifyA'"
		);
	});

	test("should read rest and default parameters behind a computed key", async () => {
		const method = evaluate<Record<string, RawMethod>>(
			`{ async [(_aDecs = step("(x)"), "verifyA")](first = "x(y)", ...rest) {} }`
		).verifyA;

		await decorateRaw("{{first}} {{rest}}", method, "verifyA")(undefined, "a", "b");
		expect(collectedSteps[0]).toBe('x(y) ["a","b"]');
	});

	test("should read static, generator and setter methods behind a computed key", async () => {
		const MyClass = evaluate<{ verifyA: RawMethod; prototype: Record<string, RawMethod> }>(`class {
			static async [(_aDecs = step("(a)"), "verifyA")](text) {}
			async *[(_bDecs = step("(b)"), "generate")](count) {}
			set [(_ref = "(c)", "value")](next) {}
		}`);
		// oxlint-disable-next-line typescript-eslint/unbound-method -- the decorator receives the setter unbound.
		const setter = Object.getOwnPropertyDescriptor(MyClass.prototype, "value")?.set as RawMethod;

		await decorateRaw("Static {{text}}", MyClass.verifyA, "verifyA")("a");
		await decorateRaw("Generate {{count}}", MyClass.prototype.generate, "generate")(2);
		await decorateRaw("Set {{next}}", setter, "value")("c");
		expect(collectedSteps).toEqual(["Static a", "Generate 2", "Set c"]);
	});

	test("should skip regex literals in a computed key", async () => {
		const methods = evaluate<Record<string, RawMethod>>(`{
			async [/]/.source](text) {},
			async [(_aDecs = step(url => url.replace(/^https?:\\/\\//u, "")), "open")](url) {},
			async [(_bDecs = step(text => /["'\`[(]/.test(text)), "quoted")](text) {}
		}`);

		await decorateRaw("Bracket {{text}}", methods["]"], "]")("a");
		await decorateRaw("Open {{url}}", methods.open, "open")("b");
		await decorateRaw("Quoted {{text}}", methods.quoted, "quoted")("c");
		expect(collectedSteps).toEqual(["Bracket a", "Open b", "Quoted c"]);
	});

	test("should skip regex literals in parameter defaults and still treat / after a value as division", async () => {
		const method = evaluate<Record<string, RawMethod>>(
			`{ async verifyA(pattern = /[)\\/,]/u, half = 4 / 2, name, ratio = half / 2 /* ) */) {} }`
		).verifyA;

		await decorateRaw("{{name}} {{ratio}}", method, "verifyA")(undefined, undefined, "a", 0.5);
		expect(collectedSteps[0]).toBe("a 0.5");
	});

	test("should tell a regex from a division by the code before a comment", async () => {
		const methods = evaluate<Record<string, RawMethod>>(`{
			async blockComment(half = 4 /* note */ / 2, name = "/") {},
			async lineComment(half = 4 // note (
				/ 2, name = "/") {},
			async regexAfterComment(pattern = /* note */ /[)]/u, name) {},
			async regexInTemplate(label = \`\${/* ( */ /[)\`]/u.source}\`, name) {}
		}`);

		await decorateRaw("Block {{name}}", methods.blockComment, "blockComment")(undefined, "a");
		await decorateRaw("Line {{name}}", methods.lineComment, "lineComment")(undefined, "b");
		await decorateRaw("Regex {{name}}", methods.regexAfterComment, "regexAfterComment")(undefined, "c");
		await decorateRaw("Template {{name}}", methods.regexInTemplate, "regexInTemplate")(undefined, "d");
		expect(collectedSteps).toEqual(["Block a", "Line b", "Regex c", "Template d"]);
	});

	test("should find the parameter list when the scanner mistakes a division for a regex", async () => {
		// After `++` a `/` divides, but the scanner reads it as the start of a regex.
		const method = evaluate<Record<string, RawMethod>>(`{ async verify(half = count++ / 2, name = "/") {} }`).verify;

		await decorateRaw("Name {{name}}", method, "verify")(1, "a");
		expect(collectedSteps[0]).toBe("Name a");
	});

	test("should not shift parameters when the scanner hides a comma in a mistaken regex", async () => {
		// The scanner alone reads `/ 2, b = 1 /` as one regex, so it sees two parameters and maps `name` to `b`.
		const method = evaluate<Record<string, RawMethod>>(`{ async verify(a = x++ / 2, b = 1 / 3, name) {} }`).verify;

		await decorateRaw("Name {{name}}", method, "verify")("a", "b", "c");
		expect(collectedSteps[0]).toBe("Name c");
	});

	test("should not split parameters at a comma inside a line comment", async () => {
		// A line comment that is still open at the end of a prefix is closed by the line break the engine adds after a
		// parameter list, so `first // note` compiles on its own. The comma inside the comment must still not split.
		const methods = evaluate<Record<string, RawMethod>>(`{
			async lineComment(first // note, extra
				, name) {},
			async htmlComment(first <!-- note, extra
				, name) {},
			async closingInComment(first // ) {, extra
				, name) {}
		}`);

		await decorateRaw("Line {{name}}", methods.lineComment, "lineComment")("a", "b");
		await decorateRaw("Html {{name}}", methods.htmlComment, "htmlComment")("a", "c");
		await decorateRaw("Closing {{name}}", methods.closingInComment, "closingInComment")("a", "d");
		expect(collectedSteps).toEqual(["Line b", "Html c", "Closing d"]);
		expect(() => decorateRaw("[[2]]", methods.lineComment, "lineComment")).toThrow(
			"Parameter index '2' is out of bounds in method 'lineComment'. This method declares 2 parameter(s)"
		);
	});

	test("should read an arrow function parameter without parentheses", async () => {
		const method = evaluate<RawMethod>(`user => ((first, second) => first + second)(user, "")`);

		await decorateRaw("User {{user}}", method, "user")("a");
		expect(collectedSteps[0]).toBe("User a");
	});

	test("should fall back to the scanner for parameters that only compile inside their class", async () => {
		const MyClass = evaluate<{ prototype: Record<string, RawMethod> }>(`class {
			#secret = 1;
			async verify(secret = this.#secret, name) {}
		}`);
		const methods = evaluate<Record<string, RawMethod>>(`{ async verify(parent = super.name, name) {} }`);

		await decorateRaw("Private {{name}}", MyClass.prototype.verify, "verify")(1, "a");
		await decorateRaw("Super {{name}}", methods.verify, "verify")(1, "b");
		expect(collectedSteps).toEqual(["Private a", "Super b"]);
	});

	test("should fall back to the scanner when the runtime can't compile strings", async () => {
		const methods = evaluate<Record<string, RawMethod>>(`{
			async [(_aDecs = step("Open (x) [y]"), "open")](url, /* ( */ tab = ",") {}
		}`);
		const originalFunction = globalThis.Function;
		const blockedFunction = function (): never {
			throw new EvalError("Code generation from strings disallowed for this context");
		};

		Object.defineProperty(globalThis, "Function", { configurable: true, writable: true, value: blockedFunction });
		try {
			await decorateRaw("Open {{url}} in {{tab}}", methods.open, "open")("a", "b");
		} finally {
			Object.defineProperty(globalThis, "Function", { configurable: true, writable: true, value: originalFunction });
		}
		expect(collectedSteps[0]).toBe("Open a in b");
	});
});

test.describe("step decorator - unreadable signatures", () => {
	setupMockStep();

	test("should reject calls of a method whose parameter list can't be read, without failing the class", async () => {
		// Stands in for any signature the parser can't read. The class must still load, so other methods keep working.
		const unreadable = function (this: unknown, value: string): Promise<void> {
			void value;
			return stepResult();
		};
		unreadable.toString = (): string => "not a function source";
		const working = function (this: unknown, value: string): Promise<void> {
			void value;
			return stepResult();
		};

		const decorateUnreadable = (): RawMethod => decorateRaw("Value {{value}}", unreadable as RawMethod, "unreadable");
		expect(decorateUnreadable).not.toThrow();
		await expect(decorateUnreadable()("a")).rejects.toThrow(
			"Unable to parse the parameter list for method 'unreadable' while resolving named @step placeholders (value)"
		);

		await decorateRaw("Value {{value}}", working as RawMethod, "working")("b");
		expect(collectedSteps).toEqual(["Value b"]);
	});
});
