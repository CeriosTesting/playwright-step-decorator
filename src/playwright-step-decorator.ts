import { AsyncLocalStorage } from "node:async_hooks";
import { inspect } from "node:util";

import { test, TestStepInfo } from "@playwright/test";
import type { Location } from "@playwright/test";

// Shared through the global symbol registry because a process can load both the CJS and ESM builds of this package,
// and `getStepInfo()` in one build must see steps started by the other.
const STEP_CONTEXT_KEY = Symbol.for("@cerios/playwright-step-decorator.stepContext");
const globalStore = globalThis as unknown as Record<symbol, AsyncLocalStorage<TestStepInfo> | undefined>;
const stepContext = (globalStore[STEP_CONTEXT_KEY] ??= new AsyncLocalStorage<TestStepInfo>());

type StepMethod<This, Args extends unknown[], ReturnType> = (this: This, ...args: Args) => Promise<ReturnType>;
type NonFunctionValue<T> = T extends ((...args: never[]) => unknown) | (abstract new (...args: never[]) => unknown)
	? never
	: T;
/**
 * Playwright `test.step()` options forwarded by the `@step` decorator.
 */
export type StepOptions = {
	box?: boolean;
	location?: Location;
	timeout?: number;
};
/**
 * Blocks inference from a position (polyfill for the built-in `NoInfer`, which requires TypeScript 5.4+).
 */
type NoInferArgs<T> = [T][T extends unknown ? 0 : never];
/**
 * A lambda that receives the decorated method's arguments and returns the value printed for a `__key__` placeholder.
 */
export type StepValueSelector<Args extends unknown[]> = (...args: NoInferArgs<Args>) => unknown;
/**
 * Extracts the keys of all `__key__` placeholders from a literal description type.
 * Empty keys and keys containing whitespace, braces or square brackets are skipped (their closing `__` may open the
 * next placeholder), matching the runtime behaviour.
 */
export type ValuePlaceholderKeys<Description extends string> =
	Description extends `${string}__${infer Key}__${infer Rest}`
		? Key extends "" | `${string}${" " | "\t" | "\n" | "{" | "}" | "[" | "]"}${string}`
			? ValuePlaceholderKeys<`__${Rest}`>
			: Key | ValuePlaceholderKeys<Rest>
		: never;
/**
 * The `values` option for a given description: one selector per `__key__` placeholder.
 */
export type StepValues<Description extends string, Args extends unknown[]> = string extends Description
	? Record<string, StepValueSelector<Args>>
	: { [Key in ValuePlaceholderKeys<Description>]: StepValueSelector<Args> };
/**
 * Step options including the `values` selectors for `__key__` placeholders.
 */
export type StepOptionsWithValues<Description extends string, Args extends unknown[]> = StepOptions & {
	values: StepValues<Description, Args>;
};
type StepDecorator<Args extends unknown[]> = <This, ReturnType>(
	target: StepMethod<This, Args, ReturnType>,
	context: ClassMethodDecoratorContext<This, StepMethod<This, Args, ReturnType>>
) => StepMethod<This, Args, ReturnType>;
type GenericStepDecorator = <This, Args extends unknown[], ReturnType>(
	target: StepMethod<This, Args, ReturnType>,
	context: ClassMethodDecoratorContext<This, StepMethod<This, Args, ReturnType>>
) => StepMethod<This, Args, ReturnType>;
type RuntimeStepOptions = StepOptions & { values?: Record<string, (...args: unknown[]) => unknown> };
type StepDescriptionOrOptions = string | RuntimeStepOptions;
type ParsedDefaultValue = { kind: "resolved"; value: unknown } | { kind: "unresolved"; source: string };
type ParsedParameter =
	| { kind: "named"; defaultValue?: ParsedDefaultValue; index: number; isRest: boolean; name: string }
	| { kind: "unsupported"; index: number; source: string };
type PlaceholderToken = { end: number; start: number } & (
	| { kind: "named"; path: string }
	| { index: number; kind: "index" }
	| { key: string; kind: "value" }
);
type NamedParameterLookup = ReadonlyMap<string, { defaultValue?: ParsedDefaultValue; index: number; isRest: boolean }>;

/**
 * The most values `formatPlaceholderValue` serializes as JSON. Objects that share references are expanded at every
 * use, so a heavily shared graph could otherwise grow exponentially. Larger values use the depth-limited formatter.
 */
const MAX_SERIALIZED_VALUES = 10_000;
const INSPECT_OPTIONS = { breakLength: Infinity, depth: 2 };
/**
 * The most characters a single placeholder adds to a step title. Longer values are cut off with a note.
 */
const MAX_PLACEHOLDER_LENGTH = 1_000;

let decoratorModulePath: string | undefined;

/**
 * Returns a resolved promise for non-async `@step` methods.
 */
export function stepResult(): Promise<void>;
export function stepResult<T>(factory: () => T): Promise<Awaited<T>>;
export function stepResult<T>(value: NonFunctionValue<T>): Promise<Awaited<T>>;
export function stepResult(valueOrFactory?: unknown): Promise<unknown> {
	if (typeof valueOrFactory === "function") {
		return Promise.resolve().then(valueOrFactory as () => unknown);
	}
	return Promise.resolve(valueOrFactory);
}
/**
 * Decorator to wrap a promise-returning method in a Playwright step with a dynamic description.
 *
 * If no description is provided, the step will use the format: `ClassName.methodName`.
 *
 * Placeholders in the description (e.g. `{{user.name}}` or `[[0]]`) will be replaced with actual argument values at runtime.
 *
 * When the `values` option is passed, `__key__` placeholders are replaced with the result of the matching lambda.
 * Each lambda receives the decorated method's arguments with their real types, and the compiler checks that every
 * `__key__` in a literal description has exactly one matching selector. Without `values`, `__key__` is literal text.
 *
 * @template This The type of the class instance.
 * @template Args The argument types of the decorated method.
 * @template ReturnType The return type of the decorated method.
 * @param descriptionOrOptions Optional step description, or Playwright step options when no description is needed.
 * @param options Optional Playwright step options when a description string is provided. If `location` is omitted, the decorator captures the current call site automatically.
 * @returns A decorator function that wraps the target method in a Playwright step.
 *
 * @example
 * ```typescript
 * class MyTest {
 *   @step("Login as {{user.name}}")
 *   async login(user: { name: string }) { ... }
 *
 *   @step("Click button [[0]] times")
 *   async clickButton(times: number) { ... }
 *
 *   @step("Reset the form")
 *   resetForm(): Promise<void> { return stepResult(); } // No `async` keyword needed (avoids require-await)
 *
 *   @step("Build greeting for {{name}}")
 *   buildGreeting(name: string): Promise<string> {
 *     return stepResult(`Hello ${name}`);
 *   }
 *
 *   @step("Prepare greeting for {{name}}")
 *   prepareGreeting(name: string): Promise<string> {
 *     return stepResult(() => {
 *       const greeting = `Hello ${name}`;
 *       return greeting.toUpperCase();
 *     });
 *   }
 *
 *   @step("Login as __name__ (contact: __second__)", {
 *     values: {
 *       name: (user) => user.name,                 // user: { name: string } (inferred)
 *       second: (_user, contacts) => contacts[1],  // contacts: string[] (inferred)
 *     },
 *   })
 *   async loginWithContacts(user: { name: string }, contacts: string[]) { ... }
 *
 *   @step()
 *   async defaultStep() { ... } // Step will be "MyTest.defaultStep"
 * }
 * ```
 *
 * The decorator throws when the class is defined if a description can never be resolved:
 * - A named placeholder doesn't match a parameter.
 * - An index placeholder is beyond the declared parameters of a method without rest parameters.
 * - A `__key__` placeholder has no selector in `values`.
 *
 * The decorated method's promise rejects, before the step starts, if a description can't be resolved for a call:
 * - An index placeholder is beyond the arguments that were passed.
 * - A property in a placeholder doesn't exist, or an omitted default value can't be printed.
 * - A selector throws or returns a promise. Selectors must be synchronous.
 * - The method uses named placeholders, but its parameter list uses syntax the decorator can't read.
 */
export function step(): GenericStepDecorator;
export function step(options: StepOptions): GenericStepDecorator;
export function step<const Description extends string, Args extends unknown[]>(
	description: Description,
	options: StepOptionsWithValues<Description, Args>
): StepDecorator<Args>;
export function step(description: string, options?: StepOptions): GenericStepDecorator;
export function step(
	descriptionOrOptions?: StepDescriptionOrOptions,
	options?: RuntimeStepOptions
): GenericStepDecorator {
	const description = typeof descriptionOrOptions === "string" ? descriptionOrOptions : undefined;
	const resolvedOptions = typeof descriptionOrOptions === "string" ? options : (descriptionOrOptions ?? options);

	return createStepDecorator(description, resolvedOptions);
}

function createStepDecorator(description?: string, options?: RuntimeStepOptions): GenericStepDecorator {
	const { values, ...stepOptions } = options ?? {};

	return function <This, Args extends unknown[], ReturnType>(
		target: StepMethod<This, Args, ReturnType>,
		context: ClassMethodDecoratorContext<This, StepMethod<This, Args, ReturnType>>
	): StepMethod<This, Args, ReturnType> {
		// Everything that depends only on the source runs here, once, so a broken description fails when the class is
		// defined. The class name isn't available yet, so these errors name only the method.
		const definitionName = String(context.name);
		const tokens = description ? tokenizeDescription(description, values !== undefined) : [];
		const parameterLookup = createNamedParameterLookup(target, definitionName, tokens);
		validateIndexPlaceholders(target, definitionName, tokens);
		validateValueSelectors(definitionName, tokens, values);

		// Async so that a description that can't be resolved for this call rejects instead of throwing synchronously.
		return async function replacementMethod(this: This, ...args: Args) {
			const methodName = getMethodName(this, context);
			if (isUnparseableSignature(parameterLookup)) {
				throw unparseableSignatureError(methodName, parameterLookup);
			}
			const formattedDescription = description
				? formatDescription(methodName, description, tokens, parameterLookup, args, values)
				: methodName;

			const location = stepOptions.location ?? captureCallSiteLocation();

			return test.step(
				formattedDescription,
				async step => {
					return await stepContext.run(step, async () => {
						try {
							return await target.call(this, ...args);
						} catch (error) {
							if (error instanceof Error && error.stack) {
								error.stack = filterDecoratorFrames(error.stack);
							}
							throw error;
						}
					});
				},
				{ ...stepOptions, location }
			);
		};
	};
}

/**
 * Builds the `ClassName.methodName` label. A static method's `this` is the class itself, and a detached call has no
 * `this`, in which case the label is just the method name.
 */
function getMethodName(instance: unknown, context: { name: string | symbol; static: boolean }): string {
	const owner: unknown =
		context.static && typeof instance === "function"
			? instance.name
			: (instance as { constructor?: { name?: unknown } } | null | undefined)?.constructor?.name;
	const name = String(context.name);

	return typeof owner === "string" && owner ? `${owner}.${name}` : name;
}

/**
 * Retrieves the `TestStepInfo` associated with the current Step Decorator call.
 *
 * This function reads the step context from async-local storage. The optional instance parameter
 * is retained for backwards compatibility with earlier versions that stored the step on `this`.
 * If the step context is not found, it throws an error indicating that the method should be decorated with `@step`.
 *
 * @returns The `TestStepInfo` associated with the instance.
 * @throws {Error} If no Playwright step context is found on the instance.
 */
export function getStepInfo(): TestStepInfo;
export function getStepInfo(instance: unknown): TestStepInfo;
export function getStepInfo(_instance?: unknown): TestStepInfo {
	const step = stepContext.getStore();
	if (!step) {
		throw new Error("No Playwright step context found. Make sure this method is decorated with @step.");
	}
	return step;
}

/**
 * Captures the call site location from the stack trace.
 *
 * This function parses the Error stack to find the location where the decorated method
 * was called (not where the decorator is defined). This location is used by Playwright
 * to display accurate source locations in test reports and trace viewer.
 *
 * @returns Location object with file, line, and column, or undefined if parsing fails
 */
function captureCallSiteLocation(): { file: string; line: number; column: number } | undefined {
	const stack = new Error().stack;
	if (!stack) return undefined;
	const currentDecoratorModulePath = getDecoratorModulePath();

	const lines = stack.split("\n");
	// Skip the first few stack frames:
	// 0: Error
	// 1: captureCallSiteLocation
	// 2: replacementMethod (the decorator wrapper)
	// 3: actual call site (what we want)
	for (let i = 3; i < lines.length; i++) {
		const location = extractStackFrameLocation(lines[i]);
		if (location && !isIgnoredCallSitePath(location.file, currentDecoratorModulePath)) {
			return location;
		}
	}
	return undefined;
}

function extractStackFrameLocation(stackLine: string): { file: string; line: number; column: number } | undefined {
	const match = stackLine.match(/\((.+):(\d+):(\d+)\)$/) ?? stackLine.match(/at\s+(?:async\s+)?(.+):(\d+):(\d+)$/);
	if (!match) {
		return undefined;
	}

	const [, file, line, column] = match;
	return {
		file: normalizeStackPath(file),
		line: parseInt(line, 10),
		column: parseInt(column, 10),
	};
}

function normalizeStackPath(value: string): string {
	let result = value.trim();
	result = result.replace(/^(webpack|vite|rollup):\/\//, "");
	if (result.startsWith("file:///") && /^[A-Za-z]:/.test(result.slice("file:///".length))) {
		result = result.slice("file:///".length);
	} else {
		result = result.replace(/^file:\/\//, "");
	}
	try {
		result = decodeURIComponent(result);
	} catch {
		// Leave undecodable stack paths untouched.
	}
	result = result.replace(/\\/g, "/");
	return result;
}

function isIgnoredCallSitePath(normalizedPath: string, currentDecoratorModulePath?: string): boolean {
	return (
		normalizedPath.startsWith("node:") ||
		normalizedPath.includes("/node_modules/") ||
		isDecoratorInternalPath(normalizedPath, currentDecoratorModulePath)
	);
}

function isDecoratorInternalPath(normalizedPath: string, currentDecoratorModulePath?: string): boolean {
	return normalizedPath === currentDecoratorModulePath || matchesKnownDecoratorArtifactPath(normalizedPath);
}

function matchesKnownDecoratorArtifactPath(normalizedPath: string): boolean {
	return [
		/\/node_modules\/@cerios\/playwright-step-decorator\/(?:src|dist)\/playwright-step-decorator(?:\.(?:ts|js|cjs|mjs))?$/u,
		/\/node_modules\/playwright-step-decorator\/(?:src|dist)\/playwright-step-decorator(?:\.(?:ts|js|cjs|mjs))?$/u,
		/\/packages\/playwright-step-decorator\/(?:src|dist)\/playwright-step-decorator(?:\.(?:ts|js|cjs|mjs))?$/u,
		/\/playwright-step-decorator\/src\/playwright-step-decorator\.ts$/u,
		/\/playwright-step-decorator\/dist\/playwright-step-decorator\.(?:js|cjs|mjs)$/u,
	].some(pattern => pattern.test(normalizedPath));
}

function getDecoratorModulePath(): string | undefined {
	if (decoratorModulePath) {
		return decoratorModulePath;
	}

	const stack = new Error().stack;
	if (!stack) {
		return undefined;
	}

	for (const line of stack.split("\n").slice(1)) {
		const location = extractStackFrameLocation(line);
		if (location) {
			decoratorModulePath = location.file;
			return decoratorModulePath;
		}
	}

	return undefined;
}

/**
 * Splits a description into placeholder tokens, ordered by position.
 *
 * `__key__` spans are located first using the same rule as the `ValuePlaceholderKeys` type: find the next `__`,
 * take everything up to the following `__` as the key, and accept it when it is non-empty and has no whitespace.
 * An invalid span is skipped and its closing `__` may open the next span.
 * `{{path}}` and `[[index]]` placeholders that overlap a `__key__` span are ignored.
 * Without the `values` option there are no `__key__` spans, so double underscores stay literal text.
 */
function tokenizeDescription(description: string, hasValues: boolean): PlaceholderToken[] {
	const valueTokens: PlaceholderToken[] = [];
	let searchFrom = 0;
	while (hasValues && searchFrom < description.length) {
		const open = description.indexOf("__", searchFrom);
		if (open === -1) break;
		const close = description.indexOf("__", open + 2);
		if (close === -1) break;

		const key = description.slice(open + 2, close);
		if (isValidValuePlaceholderKey(key)) {
			valueTokens.push({ kind: "value", key, start: open, end: close + 2 });
			searchFrom = close + 2;
		} else {
			searchFrom = close;
		}
	}

	const overlapsValueToken = (start: number, end: number): boolean =>
		valueTokens.some(token => start < token.end && token.start < end);

	const argumentTokens: PlaceholderToken[] = [];
	for (const match of description.matchAll(/\{\{(.*?)\}\}|\[\[(\d+)\]\]/g)) {
		const start = match.index ?? 0;
		const end = start + match[0].length;
		if (overlapsValueToken(start, end)) continue;

		if (match[1] !== undefined) {
			argumentTokens.push({ kind: "named", path: match[1], start, end });
		} else {
			argumentTokens.push({ kind: "index", index: parseInt(match[2], 10), start, end });
		}
	}

	return [...valueTokens, ...argumentTokens].sort((a, b) => a.start - b.start);
}

function isValidValuePlaceholderKey(key: string): boolean {
	return key !== "" && !/[ \t\n{}[\]]/u.test(key);
}

/** Named placeholders of a method whose parameter list couldn't be parsed. Each call of the method rejects. */
type UnparseableSignature = { unparseablePlaceholders: string[] };

function isUnparseableSignature(lookup: NamedParameterLookup | UnparseableSignature): lookup is UnparseableSignature {
	return "unparseablePlaceholders" in lookup;
}

function unparseableSignatureError(methodName: string, { unparseablePlaceholders }: UnparseableSignature): Error {
	return new Error(
		`Unable to parse the parameter list for method '${methodName}' while resolving named @step placeholders (${unparseablePlaceholders.join(", ")}). ` +
			`Named placeholders support identifier parameters, default values, and rest parameters. ` +
			`Use index placeholders like [[0]] when the signature uses destructuring or other unsupported syntax.`
	);
}

function createNamedParameterLookup(
	target: Function,
	methodName: string,
	tokens: PlaceholderToken[]
): Map<string, { defaultValue?: ParsedDefaultValue; index: number; isRest: boolean }> | UnparseableSignature {
	const namedPlaceholderRoots = Array.from(
		new Set(tokens.flatMap(token => (token.kind === "named" ? [token.path.split(".")[0]] : [])))
	);
	if (namedPlaceholderRoots.length === 0) {
		return new Map();
	}

	const parsedParameters = parseFunctionParameters(target.toString());
	if (!parsedParameters) {
		// Not a mistake in the description but a signature this parser can't read. Failing here would stop every spec
		// that imports the class from loading, so only calls of this method fail.
		return { unparseablePlaceholders: namedPlaceholderRoots };
	}

	const parameterLookup = new Map<string, { defaultValue?: ParsedDefaultValue; index: number; isRest: boolean }>();
	const unsupportedParameters: string[] = [];

	for (const parameter of parsedParameters) {
		if (parameter.kind === "named") {
			parameterLookup.set(parameter.name, {
				defaultValue: parameter.defaultValue,
				index: parameter.index,
				isRest: parameter.isRest,
			});
		} else {
			unsupportedParameters.push(parameter.source);
		}
	}

	const missingParams = namedPlaceholderRoots.filter(param => !parameterLookup.has(param));
	if (missingParams.length > 0) {
		if (unsupportedParameters.length > 0) {
			throw new Error(
				`Unable to resolve named @step placeholders (${missingParams.join(", ")}) in method '${methodName}' because this signature contains parameters that cannot be matched by name (${unsupportedParameters.join(", ")}). ` +
					`Named placeholders support identifier parameters, default values, and rest parameters. ` +
					`Use index placeholders like [[0]] for destructured or unsupported parameters.`
			);
		}

		const onlyRestParameter =
			parsedParameters.length === 1 && parsedParameters[0].kind === "named" && parsedParameters[0].isRest;
		throw new Error(
			`Missing function parameters (${missingParams.join(", ")}) in method '${methodName}'. Please check your @step decorator placeholders.` +
				(onlyRestParameter
					? ` If another decorator sits below @step, move @step directly above the method so it can read the real parameters.`
					: "")
		);
	}

	return parameterLookup;
}

/**
 * Rejects index placeholders that no call could satisfy. Rest parameters, `arguments` and native or bound functions
 * can all receive more arguments than the source declares, so those are left to the check at call time.
 */
function validateIndexPlaceholders(target: Function, methodName: string, tokens: PlaceholderToken[]): void {
	const indexes = tokens.flatMap(token => (token.kind === "index" ? [token.index] : []));
	if (indexes.length === 0) {
		return;
	}

	const source = target.toString();
	if (source.includes("[native code]")) {
		return;
	}

	// A computed key before the parameter list can hold other step descriptions, so it is left out of this check.
	const parameterListStart = locateParameterList(source)?.open;
	if (/\barguments\b/u.test(parameterListStart === undefined ? source : source.slice(parameterListStart))) {
		return;
	}

	const parameters = parseFunctionParameters(source);
	if (!parameters || parameters.some(isRestParameter)) {
		return;
	}

	const outOfBounds = indexes.find(index => index >= parameters.length);
	if (outOfBounds !== undefined) {
		throw new Error(
			`Parameter index '${outOfBounds}' is out of bounds in method '${methodName}'. ` +
				`This method declares ${parameters.length} parameter(s), but the @step decorator references index ${outOfBounds}. ` +
				`Please check your @step decorator placeholders.`
		);
	}
}

function isRestParameter(parameter: ParsedParameter): boolean {
	return parameter.kind === "named" ? parameter.isRest : parameter.source.startsWith("...");
}

function validateValueSelectors(
	methodName: string,
	tokens: PlaceholderToken[],
	values?: Record<string, (...args: unknown[]) => unknown>
): void {
	for (const token of tokens) {
		if (token.kind !== "value") {
			continue;
		}

		const selector = values && Object.prototype.hasOwnProperty.call(values, token.key) ? values[token.key] : undefined;
		if (typeof selector !== "function") {
			throw new Error(
				`Missing value selector for placeholder '__${token.key}__' in method '${methodName}'. ` +
					`Add a '${token.key}' entry to the "values" option of the @step decorator.`
			);
		}
	}
}

function parseFunctionParameters(fnStr: string): ParsedParameter[] | undefined {
	const bareArrowParameter = BARE_ARROW_PARAMETER.exec(fnStr)?.[1];
	if (bareArrowParameter !== undefined) {
		return [{ kind: "named", index: 0, isRest: false, name: bareArrowParameter }];
	}

	const span = locateParameterList(fnStr);
	if (!span) {
		return undefined;
	}

	const rawParameters = splitParameters(fnStr.slice(span.open + 1, span.close));
	if (!rawParameters) {
		return undefined;
	}

	return rawParameters
		.map((parameter, index) => parseFunctionParameter(parameter, index))
		.filter((parameter): parameter is ParsedParameter => parameter !== undefined);
}

// An arrow function whose only parameter has no parentheses, such as `user => user.name`.
const BARE_ARROW_PARAMETER = /^\s*(?:async\s+)?([\p{ID_Start}_$][\p{ID_Continue}$‌‍]*)\s*=>/u;
// What may follow a parameter list: whitespace and comments, then a function body or an arrow.
const AFTER_PARAMETER_LIST = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$))*(\{|=>)/u;
// Caps the compiles spent searching one method's source, so that a pathological source can't stall class definition.
const PARAMETER_LIST_SEARCH_LIMIT = 2000;

type ParameterListSpan = { open: number; close: number };

/**
 * Asks the JavaScript engine whether source text is valid by compiling it into a function that is never called, so no
 * code from the decorated method runs. The engine parses `parameters` on its own, so it can't reach into `body`.
 *
 * @returns `true` if it compiles, `false` for a syntax error, or `undefined` if the runtime forbids compiling strings,
 * for example under `--disallow-code-generation-from-strings`.
 */
function compiles(parameters: string, body: string): boolean | undefined {
	try {
		// oxlint-disable-next-line no-implied-eval, no-new-func -- compiled to check syntax, never called.
		return typeof new Function(parameters, body) === "function";
	} catch (error) {
		return error instanceof SyntaxError ? false : undefined;
	}
}

/**
 * Whether `text` is exactly a parameter list. The first compile parses it on its own, so nothing in it can close the
 * list early and reach outside it. But the engine ends that list with a line break, which closes a line comment still
 * open at the end of `text`, so `first // note` would pass. The second compile has no such line break, so the open
 * comment swallows the closing `){})` and fails.
 */
function isParameterListText(text: string): boolean | undefined {
	const prepared = prepareForEngine(text);
	const alone = compiles(prepared, "");
	return alone === true ? compiles("", `(function(${prepared}){})`) : alone;
}

/**
 * Rewrites syntax that only compiles in its original place, so that the engine can check it on its own: private names
 * (`#secret`) become plain names, `super` becomes `this` and `import.meta` an identifier. Every character keeps its
 * index, so positions found in the result apply to the original. Text inside strings and comments changes too, which
 * doesn't change whether the text compiles.
 */
function prepareForEngine(text: string): string {
	return text
		.replace(/#/gu, "_")
		.replace(/\bsuper\b/gu, "this ")
		.replace(/\bimport[ \t]*\.[ \t]*meta\b/gu, match => "_".repeat(match.length));
}

/**
 * Finds the parentheses around a function's parameter list. The scanner can't always tell a `/` that divides from one
 * that starts a regex, so its answer is checked with the engine. If the engine rejects it, the engine searches for the
 * split instead. The scanner's answer is the last resort, for parameters that only compile inside their class, such as
 * a default that reads a private field, and for runtimes that can't compile strings.
 */
function locateParameterList(source: string): ParameterListSpan | undefined {
	const open = findParameterListStart(source);
	const close = open === -1 ? -1 : findMatchingClosingParen(source, open);
	const guess = close === -1 ? undefined : { open, close };

	if (guess && checkParameterList(source, guess) !== false) {
		return guess;
	}
	return searchParameterList(source) ?? guess;
}

/**
 * Checks with the engine that `span` is the parameter list of `source`: the text before it is a complete function or
 * method head, the text inside is a valid parameter list, and a body or arrow follows.
 *
 * @returns Whether it is, or `undefined` if the engine can't be asked.
 */
function checkParameterList(source: string, { open, close }: ParameterListSpan): boolean | undefined {
	const body = AFTER_PARAMETER_LIST.exec(source.slice(close + 1))?.[1];
	if (body === undefined) {
		return false;
	}

	const parameters = source.slice(open + 1, close);
	const listCompiles = isParameterListText(parameters);
	if (listCompiles !== true) {
		return listCompiles;
	}

	const head = source.slice(0, open);
	const signature = prepareForEngine(`${head}(${parameters})`);
	// Method sources only compile inside an object literal, private methods only inside a class.
	const forms =
		body === "{" ? [`({${signature}{}})`, `(class{${signature}{}})`, `(${signature}{})`] : [`(${signature}=>{})`];
	let unknown = false;
	for (const form of forms) {
		const result = compiles("", form);
		if (result === true) {
			return true;
		}
		unknown ||= result === undefined;
	}
	return unknown ? undefined : false;
}

/**
 * Tries every `(` and `)` pair, in source order, until the engine accepts one as the parameter list. A `(` before the
 * real one sits inside the method name, so the text before it is never a complete head. A `)` before the real one
 * leaves an unbalanced or unterminated list, which never compiles. So the first pair the engine accepts is the right one.
 */
function searchParameterList(source: string): ParameterListSpan | undefined {
	const closes: number[] = [];
	for (let i = source.indexOf(")"); i !== -1; i = source.indexOf(")", i + 1)) {
		closes.push(i);
	}

	let budget = PARAMETER_LIST_SEARCH_LIMIT;
	for (let open = source.indexOf("("); open !== -1; open = source.indexOf("(", open + 1)) {
		for (const close of closes) {
			if (close < open) {
				continue;
			}
			budget -= 1;
			const result = budget < 0 ? undefined : checkParameterList(source, { open, close });
			if (result === undefined) {
				return undefined;
			}
			if (result) {
				return { open, close };
			}
		}
	}
	return undefined;
}

/**
 * Splits a parameter list into its parameters. With the engine, each parameter ends at the first comma whose prefix
 * is a parameter list: a comma inside a parameter always sits in brackets, a literal or a comment, so the text before
 * it is unbalanced or ends inside that literal or comment. Without the engine, or for a parameter that only compiles
 * inside its class, it falls back to the scanner.
 */
function splitParameters(parameterList: string): string[] | undefined {
	const parts: string[] = [];
	let start = 0;

	for (let comma = parameterList.indexOf(","); comma !== -1; comma = parameterList.indexOf(",", comma + 1)) {
		const result = isParameterListText(parameterList.slice(start, comma));
		if (result === undefined) {
			return splitTopLevel(parameterList, ",");
		}
		if (result) {
			parts.push(parameterList.slice(start, comma));
			start = comma + 1;
		}
	}

	const last = parameterList.slice(start);
	if (isParameterListText(last) === false) {
		return splitTopLevel(parameterList, ",");
	}
	parts.push(last);
	return parts;
}

// Whitespace and comments. Before a parameter's `=` no `/` can divide, so every `/` there starts a comment.
const SPACE_OR_COMMENTS = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n\r]*(?:\r?\n|$))*`;
// A parameter bound to a name: optional `...`, the name, then optionally `=` and its default value.
const NAMED_PARAMETER = new RegExp(
	String.raw`^${SPACE_OR_COMMENTS}(\.\.\.)?${SPACE_OR_COMMENTS}([\p{ID_Start}_$][\p{ID_Continue}$‌‍]*)${SPACE_OR_COMMENTS}(?:=([\s\S]*))?$`,
	"u"
);

function parseFunctionParameter(parameterSource: string, index: number): ParsedParameter | undefined {
	const normalizedSource = normalizeParameterSource(parameterSource);
	if (!normalizedSource) {
		return undefined;
	}

	// The name is read from the start, so a default value the scanner misreads can't hide it.
	const match = NAMED_PARAMETER.exec(parameterSource);
	if (!match) {
		return { kind: "unsupported", index, source: summarizeParameterSource(normalizedSource) };
	}

	const [, rest, name, defaultValueSource] = match;
	const isRest = rest !== undefined;
	return {
		kind: "named",
		defaultValue:
			isRest || defaultValueSource === undefined
				? undefined
				: parseDefaultValue(normalizeParameterSource(defaultValueSource)),
		index,
		isRest,
		name,
	};
}

function isIdentifier(source: string): boolean {
	return /^[\p{ID_Start}_$][\p{ID_Continue}$\u200c\u200d]*$/u.test(source);
}

function normalizeParameterSource(source: string): string {
	return stripComments(source).trim();
}

function parseDefaultValue(defaultValueSource?: string): ParsedDefaultValue | undefined {
	if (!defaultValueSource) {
		return undefined;
	}

	const parsedDefaultValue = parseLiteralDefaultValue(defaultValueSource);
	if (parsedDefaultValue !== undefined || defaultValueSource === "undefined") {
		return { kind: "resolved", value: parsedDefaultValue };
	}

	return { kind: "unresolved", source: summarizeParameterSource(defaultValueSource) };
}

function parseLiteralDefaultValue(source: string): unknown {
	if (source === "undefined") {
		return undefined;
	}

	if (source === "null") {
		return null;
	}

	if (source === "true") {
		return true;
	}

	if (source === "false") {
		return false;
	}

	if (
		/^-?(?:0[xX][\da-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)$/u.test(
			source
		)
	) {
		// `Number()` rejects a sign on hex, octal and binary literals, so the sign is applied separately.
		const magnitude = Number(source.replace(/^-/u, "").replace(/_/gu, ""));
		return source.startsWith("-") ? -magnitude : magnitude;
	}

	if (/^-?(?:0|[1-9]\d*)n$/u.test(source)) {
		return BigInt(source.slice(0, -1));
	}

	if (source.startsWith("{") && source.endsWith("}")) {
		return parseObjectLiteral(source);
	}

	if (source.startsWith("[") && source.endsWith("]")) {
		return parseArrayLiteral(source);
	}

	return parseQuotedStringLiteral(source);
}

/**
 * Parses an object literal built only from literals. Returns `undefined` for anything that needs evaluating, such as
 * a variable, spread, shorthand, method or computed key.
 */
function parseObjectLiteral(source: string): Record<string, unknown> | undefined {
	const members = splitLiteralMembers(source);
	if (!members) {
		return undefined;
	}

	const result: Record<string, unknown> = {};
	for (const member of members) {
		const colonIndex = findTopLevelCharacters(member, ":")?.[0];
		if (colonIndex === undefined) {
			return undefined;
		}

		const key = parseObjectLiteralKey(member.slice(0, colonIndex).trim());
		const valueSource = member.slice(colonIndex + 1).trim();
		const value = parseLiteralDefaultValue(valueSource);
		if (key === undefined || (value === undefined && valueSource !== "undefined")) {
			return undefined;
		}
		result[key] = value;
	}
	return result;
}

function parseObjectLiteralKey(source: string): string | undefined {
	const key = isIdentifier(source) ? source : parseQuotedStringLiteral(source);
	if (key !== undefined) {
		// In a literal, `__proto__` sets the prototype rather than a property.
		return key === "__proto__" ? undefined : key;
	}

	const numericKey = parseLiteralDefaultValue(source);
	return typeof numericKey === "number" ? String(numericKey) : undefined;
}

/**
 * Parses an array literal built only from literals. Returns `undefined` for anything that needs evaluating, and for
 * arrays with holes.
 */
function parseArrayLiteral(source: string): unknown[] | undefined {
	const members = splitLiteralMembers(source);
	if (!members) {
		return undefined;
	}

	const result: unknown[] = [];
	for (const member of members) {
		const value = parseLiteralDefaultValue(member);
		if (value === undefined && member !== "undefined") {
			return undefined;
		}
		result.push(value);
	}
	return result;
}

/**
 * Splits the contents of an object or array literal on its top-level commas, allowing a trailing comma.
 * Returns `undefined` if the source isn't one balanced literal or has an empty member.
 */
function splitLiteralMembers(source: string): string[] | undefined {
	const members = splitTopLevel(source.slice(1, -1), ",")?.map(member => member.trim());
	if (!members) {
		return undefined;
	}

	if (members[members.length - 1] === "") {
		members.pop();
	}
	return members.includes("") ? undefined : members;
}

const SIMPLE_STRING_ESCAPES: Readonly<Record<string, string>> = {
	"'": "'",
	'"': '"',
	"\\": "\\",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
	0: "\0",
};
const HEX_STRING_ESCAPE_LENGTHS: Readonly<Record<string, number>> = { u: 4, x: 2 };

function parseQuotedStringLiteral(source: string): string | undefined {
	if (source.length < 2) {
		return undefined;
	}

	const quote = source[0];
	if ((quote !== '"' && quote !== "'") || source[source.length - 1] !== quote) {
		return undefined;
	}

	let result = "";
	for (let i = 1; i < source.length - 1; i++) {
		const char = source[i];
		if (char !== "\\") {
			result += char;
			continue;
		}

		i += 1;
		if (i >= source.length - 1) {
			return undefined;
		}

		const escape = parseStringEscape(source, i);
		if (!escape) {
			return undefined;
		}
		result += escape.value;
		i += escape.extraLength;
	}

	return result;
}

/**
 * Parses the escape sequence whose character after the backslash is at `index`.
 *
 * @returns The escaped value and how many characters it uses beyond `index`, or `undefined` if it isn't supported.
 */
function parseStringEscape(source: string, index: number): { extraLength: number; value: string } | undefined {
	const escape = source[index];
	const simple = SIMPLE_STRING_ESCAPES[escape];
	if (simple !== undefined) {
		return { extraLength: 0, value: simple };
	}

	const length = HEX_STRING_ESCAPE_LENGTHS[escape];
	if (length === undefined) {
		return undefined;
	}

	const hexValue = source.slice(index + 1, index + 1 + length);
	if (hexValue.length !== length || !/^[0-9A-Fa-f]+$/u.test(hexValue)) {
		return undefined;
	}
	return { extraLength: length, value: String.fromCodePoint(parseInt(hexValue, 16)) };
}

/**
 * Finds the end of a comment, string, template or regular expression literal that starts at `start`. The scanners below
 * use this to skip text whose punctuation has no syntactic meaning, such as a `)` inside a string or a `]` inside a regex.
 *
 * @param previousCodeIndex The index of the last code character before `start`, skipping comments and whitespace, or
 * `-1` if there is none. It tells a `/` that starts a regex from one that divides.
 * @returns The index of the span's last character, `-1` if the span is unterminated, or `undefined` if `start` is ordinary code.
 */
function findOpaqueSpanEnd(source: string, start: number, previousCodeIndex: number): number | undefined {
	const char = source[start];
	const next = source[start + 1];

	if (char === "/" && next === "/") {
		const newline = source.indexOf("\n", start + 2);
		return newline === -1 ? source.length - 1 : newline;
	}

	if (char === "/" && next === "*") {
		const close = source.indexOf("*/", start + 2);
		return close === -1 ? -1 : close + 1;
	}

	if (char === "'" || char === '"') {
		return findQuotedStringEnd(source, start);
	}

	if (char === "`") {
		return findTemplateLiteralEnd(source, start);
	}

	if (char === "/" && canStartRegexLiteral(source, previousCodeIndex)) {
		return findRegexLiteralEnd(source, start);
	}

	return undefined;
}

function isCommentStart(source: string, index: number): boolean {
	return source[index] === "/" && (source[index + 1] === "/" || source[index + 1] === "*");
}

const IDENTIFIER_PART = /[\p{ID_Continue}$‌‍]/u;
// Keywords after which a `/` starts a regular expression instead of dividing. `of`, `await` and `yield` can also be
// variable names, but only `of` is common enough as one to leave out.
const KEYWORDS_BEFORE_EXPRESSION: ReadonlySet<string> = new Set([
	"await",
	"case",
	"delete",
	"do",
	"else",
	"in",
	"instanceof",
	"new",
	"return",
	"throw",
	"typeof",
	"void",
	"yield",
]);

/**
 * Tells a regular expression from a division by the code before the `/`, ignoring comments. After a value, such as a
 * name, number, literal or closing bracket, it divides. Anywhere else, such as after `(`, `,`, `=`, `=>` or `return`, it
 * starts a regex.
 */
function canStartRegexLiteral(source: string, previousCodeIndex: number): boolean {
	if (previousCodeIndex < 0) {
		return true;
	}

	const end = previousCodeIndex;
	const previous = source[end];
	if (/[)\]}"'`]/u.test(previous)) {
		return false;
	}
	// After `++` or `--` a `/` always divides, since a regex can't follow them.
	if ((previous === "+" || previous === "-") && source[end - 1] === previous) {
		return false;
	}
	if (!IDENTIFIER_PART.test(previous)) {
		return true;
	}

	let wordStart = end;
	while (wordStart > 0 && IDENTIFIER_PART.test(source[wordStart - 1])) {
		wordStart -= 1;
	}
	return source[wordStart - 1] !== "." && KEYWORDS_BEFORE_EXPRESSION.has(source.slice(wordStart, end + 1));
}

/**
 * Finds the closing `/` of a regular expression literal, skipping escapes and character classes such as `[/\]]`.
 *
 * @returns Its index, or `undefined` if the line ends first, in which case the `/` is treated as ordinary code.
 */
function findRegexLiteralEnd(source: string, start: number): number | undefined {
	let inCharacterClass = false;

	for (let i = start + 1; i < source.length; i++) {
		const char = source[i];
		if (char === "\n" || char === "\r") {
			return undefined;
		}

		if (char === "\\") {
			i += 1;
		} else if (char === "[") {
			inCharacterClass = true;
		} else if (char === "]") {
			inCharacterClass = false;
		} else if (char === "/" && !inCharacterClass) {
			return i;
		}
	}

	return undefined;
}

function findQuotedStringEnd(source: string, start: number): number {
	for (let i = start + 1; i < source.length; i++) {
		if (source[i] === "\\") {
			i += 1;
		} else if (source[i] === source[start]) {
			return i;
		}
	}
	return -1;
}

function findTemplateLiteralEnd(source: string, start: number): number {
	for (let i = start + 1; i < source.length; i++) {
		if (source[i] === "\\") {
			i += 1;
		} else if (source[i] === "`") {
			return i;
		} else if (source[i] === "$" && source[i + 1] === "{") {
			const close = findInterpolationEnd(source, i + 1);
			if (close === -1) {
				return -1;
			}
			i = close;
		}
	}
	return -1;
}

/**
 * Calls `visit` with each index of `source`, from `start`, that holds code rather than a comment or a string, template
 * or regex literal, until `visit` returns `true`. Along the way it tracks the last code character, so that a `/` after
 * a comment is still told apart correctly as a regex or a division.
 *
 * @returns `false` if a comment or literal is unterminated, otherwise `true`.
 */
function scanCode(source: string, start: number, visit: (index: number) => boolean): boolean {
	let previousCodeIndex = -1;

	for (let i = start; i < source.length; i++) {
		const spanEnd = findOpaqueSpanEnd(source, i, previousCodeIndex);
		if (spanEnd === -1) {
			return false;
		}
		if (spanEnd !== undefined) {
			if (!isCommentStart(source, i)) {
				previousCodeIndex = spanEnd;
			}
			i = spanEnd;
			continue;
		}

		if (visit(i)) {
			return true;
		}
		if (!/\s/u.test(source[i])) {
			previousCodeIndex = i;
		}
	}

	return true;
}

function findInterpolationEnd(source: string, openBraceIndex: number): number {
	let depth = 0;
	let end = -1;
	const complete = scanCode(source, openBraceIndex, i => {
		if (source[i] === "{") {
			depth += 1;
		} else if (source[i] === "}") {
			depth -= 1;
			if (depth === 0) {
				end = i;
				return true;
			}
		}
		return false;
	});
	return complete ? end : -1;
}

/**
 * Finds the `(` that opens a function's parameter list, skipping a computed method key. Babel's decorator transform,
 * as used by Playwright when `useDefineForClassFields` is on, can put the decorator calls of a whole class into a
 * computed key of its first method: `async [(_aDecs = step("Open {{url}}"), "a")](url) {}`.
 *
 * @returns The index of the `(`, or `-1` if there is none or the source is unterminated.
 */
function findParameterListStart(source: string): number {
	let bracketDepth = 0;
	let start = -1;
	const complete = scanCode(source, 0, i => {
		if (source[i] === "[") {
			bracketDepth += 1;
		} else if (source[i] === "]") {
			bracketDepth -= 1;
		} else if (source[i] === "(" && bracketDepth === 0) {
			start = i;
			return true;
		}
		return false;
	});
	return complete ? start : -1;
}

function findMatchingClosingParen(source: string, openParenIndex: number): number {
	let depth = 0;
	let end = -1;
	const complete = scanCode(source, openParenIndex, i => {
		if (source[i] === "(") {
			depth += 1;
		} else if (source[i] === ")") {
			depth -= 1;
			if (depth === 0) {
				end = i;
				return true;
			}
		}
		return false;
	});
	return complete ? end : -1;
}

/**
 * Returns the positions of `character` outside any parentheses, braces, brackets, comments and literals,
 * or `undefined` if `source` is unbalanced.
 */
function findTopLevelCharacters(source: string, character: string): number[] | undefined {
	const positions: number[] = [];
	let depth = 0;
	const complete = scanCode(source, 0, i => {
		const char = source[i];
		if (char === character && depth === 0) {
			positions.push(i);
		} else if (char === "(" || char === "{" || char === "[") {
			depth += 1;
		} else if (char === ")" || char === "}" || char === "]") {
			depth -= 1;
		}
		// A closing bracket without an opening one makes the source unbalanced, so stop there.
		return depth < 0;
	});

	return complete && depth === 0 ? positions : undefined;
}

function splitTopLevel(source: string, delimiter: string): string[] | undefined {
	const positions = findTopLevelCharacters(source, delimiter);
	if (!positions) {
		return undefined;
	}

	const parts: string[] = [];
	let start = 0;
	for (const position of positions) {
		parts.push(source.slice(start, position));
		start = position + 1;
	}
	parts.push(source.slice(start));
	return parts;
}

function stripComments(source: string): string {
	let result = "";
	let previousCodeIndex = -1;

	for (let i = 0; i < source.length; i++) {
		const spanEnd = findOpaqueSpanEnd(source, i, previousCodeIndex);
		if (spanEnd === undefined) {
			result += source[i];
			if (!/\s/u.test(source[i])) {
				previousCodeIndex = i;
			}
			continue;
		}

		const lastIndex = spanEnd === -1 ? source.length - 1 : spanEnd;
		const isComment = isCommentStart(source, i);
		// A comment still separates tokens, so it becomes a space. Literals are copied unchanged.
		result += isComment ? " " : source.slice(i, lastIndex + 1);
		if (!isComment) {
			previousCodeIndex = lastIndex;
		}
		i = lastIndex;
	}
	return result;
}

function summarizeParameterSource(source: string): string {
	const summary = source.replace(/\s+/g, " ").trim();
	return summary.length > 60 ? `${summary.slice(0, 57)}...` : summary;
}

function formatDescription(
	methodName: string,
	description: string,
	tokens: PlaceholderToken[],
	parameterLookup: NamedParameterLookup,
	args: unknown[],
	values: Record<string, (...args: unknown[]) => unknown> = {}
): string {
	// Resolve named placeholders first, then index placeholders, then value placeholders, so error precedence
	// stays the same as before. The description is then assembled in a single pass over the original string,
	// which means substituted values are never scanned for placeholders again.
	const kindOrder: Record<PlaceholderToken["kind"], number> = { named: 0, index: 1, value: 2 };
	const resolved = new Map<PlaceholderToken, string>();
	for (const token of [...tokens].sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind])) {
		resolved.set(
			token,
			truncatePlaceholderValue(
				formatPlaceholderValue(resolvePlaceholderToken(methodName, token, parameterLookup, args, values))
			)
		);
	}

	let result = "";
	let cursor = 0;
	for (const token of tokens) {
		result += description.slice(cursor, token.start) + resolved.get(token);
		cursor = token.end;
	}
	return result + description.slice(cursor);
}

function truncatePlaceholderValue(value: string): string {
	if (value.length <= MAX_PLACEHOLDER_LENGTH) {
		return value;
	}

	return `${value.slice(0, MAX_PLACEHOLDER_LENGTH)}… (${value.length - MAX_PLACEHOLDER_LENGTH} more characters)`;
}

function resolveIndexPlaceholder(methodName: string, index: number, args: unknown[]): unknown {
	if (isNaN(index) || index < 0 || index >= args.length) {
		throw new Error(
			`Parameter index '${index}' is out of bounds in method '${methodName}'. ` +
				`This method received ${args.length} argument(s), but the @step decorator references index ${index}. ` +
				`Please check your @step decorator placeholders.`
		);
	}
	return args[index];
}

function resolvePlaceholderToken(
	methodName: string,
	token: PlaceholderToken,
	parameterLookup: NamedParameterLookup,
	args: unknown[],
	values: Record<string, (...args: unknown[]) => unknown>
): unknown {
	if (token.kind === "index") {
		return resolveIndexPlaceholder(methodName, token.index, args);
	}

	if (token.kind === "value") {
		return resolveValuePlaceholder(methodName, token.key, args, values[token.key]);
	}

	const placeholder = token.path;
	const parts = placeholder.split(".");
	const parameter = parameterLookup.get(parts[0]);
	if (!parameter) {
		throw new Error(
			`Missing function parameters (${parts[0]}) in method '${methodName}'. Please check your @step decorator placeholders.`
		);
	}
	let value: unknown = resolveNamedParameterValue(methodName, parts[0], placeholder, parameter, args);
	// An omitted `options = {}` is the usual way to make properties optional, so a missing one prints `undefined`.
	const isOmittedObjectDefault =
		!parameter.isRest &&
		args[parameter.index] === undefined &&
		parameter.defaultValue?.kind === "resolved" &&
		typeof parameter.defaultValue.value === "object";

	for (let i = 1; i < parts.length; i++) {
		if (value === undefined || value === null) {
			// Short-circuit like optional chaining and print the nullish value itself.
			break;
		}
		// `Object()` boxes primitives, so properties such as a string's `length` can be read.
		const holder = Object(value) as Record<string, unknown>;
		if (parts[i] in holder) {
			value = holder[parts[i]];
		} else if (isOmittedObjectDefault) {
			value = undefined;
		} else {
			throw new Error(
				`Invalid @step placeholder '{{${placeholder}}}' in method '${methodName}': ` +
					`Property '${parts[i]}' does not exist on parameter '${parts[0]}'. ` +
					`Please check your @step decorator placeholders.`
			);
		}
	}

	return value;
}

function resolveValuePlaceholder(
	methodName: string,
	key: string,
	args: unknown[],
	selector: (...args: unknown[]) => unknown
): unknown {
	let value: unknown;
	try {
		value = selector(...args);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const wrapped = new Error(
			`Value selector for placeholder '__${key}__' in method '${methodName}' threw: ${message}`
		);
		// Set `cause` manually: the `Error(message, { cause })` overload is not part of the ES2019 lib this package targets.
		Object.defineProperty(wrapped, "cause", { configurable: true, enumerable: false, value: error, writable: true });
		throw wrapped;
	}

	if (isThenable(value)) {
		// Nothing else will ever await this promise, so a later failure must not become an unhandled rejection.
		Promise.resolve(value).catch(() => {});
		throw new Error(
			`Value selector for placeholder '__${key}__' in method '${methodName}' returned a promise. ` +
				`Selectors run before the step starts and must be synchronous.`
		);
	}

	return value;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

function resolveNamedParameterValue(
	methodName: string,
	parameterName: string,
	placeholder: string,
	parameter: { defaultValue?: ParsedDefaultValue; index: number; isRest: boolean },
	args: unknown[]
): unknown {
	if (parameter.isRest) {
		return args.slice(parameter.index);
	}

	if (args[parameter.index] !== undefined) {
		return args[parameter.index];
	}

	if (parameter.defaultValue?.kind === "resolved") {
		return parameter.defaultValue.value;
	}

	if (parameter.defaultValue?.kind === "unresolved") {
		throw new Error(
			`Unable to resolve the default value for parameter '${parameterName}' in method '${methodName}' while formatting @step placeholder '{{${placeholder}}}'. ` +
				`Only literal default values can be printed when the argument is omitted. ` +
				`Pass the argument explicitly or use an index placeholder instead.`
		);
	}

	return args[parameter.index];
}

function formatPlaceholderValue(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}

	if (
		typeof value === "number" ||
		typeof value === "boolean" ||
		typeof value === "bigint" ||
		typeof value === "undefined" ||
		value === null
	) {
		return String(value);
	}

	if (typeof value === "function") {
		return value.name ? `[Function ${value.name}]` : "[Function anonymous]";
	}

	const specialObject = formatSpecialObject(value);
	if (specialObject !== undefined) {
		return specialObject;
	}

	try {
		// The objects currently being serialized, outermost first. An object that is used twice is only circular
		// if it contains itself, so finished branches are removed from this list.
		const ancestors: object[] = [];
		let serializedValues = 0;
		const serialized = JSON.stringify(value, function (this: unknown, _key: string, nestedValue: unknown) {
			serializedValues += 1;
			if (serializedValues > MAX_SERIALIZED_VALUES) {
				throw new Error("Value is too large to serialize as JSON.");
			}

			while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
				ancestors.pop();
			}

			if (typeof nestedValue === "bigint") {
				return nestedValue.toString();
			}

			if (typeof nestedValue === "function") {
				return nestedValue.name ? `[Function ${nestedValue.name}]` : "[Function anonymous]";
			}

			if (typeof nestedValue === "symbol") {
				return nestedValue.toString();
			}

			if (nestedValue && typeof nestedValue === "object") {
				const specialNestedObject = formatSpecialObject(nestedValue);
				if (specialNestedObject !== undefined) {
					return specialNestedObject;
				}

				if (ancestors.includes(nestedValue)) {
					return "[Circular]";
				}

				ancestors.push(nestedValue);
			}

			return nestedValue;
		});

		if (serialized !== undefined) {
			return serialized;
		}
	} catch {
		// Fall back to the built-in formatter when JSON serialization fails.
	}

	return inspect(value, INSPECT_OPTIONS);
}

/**
 * Formats objects that `JSON.stringify` would otherwise reduce to `{}`.
 */
function formatSpecialObject(value: unknown): string | undefined {
	if (value instanceof Error) {
		return `${value.name}: ${value.message}`;
	}

	if (value instanceof RegExp) {
		return String(value);
	}

	if (value instanceof Map || value instanceof Set) {
		return inspect(value, INSPECT_OPTIONS);
	}

	return undefined;
}

function filterDecoratorFrames(stack: string): string {
	const currentDecoratorModulePath = getDecoratorModulePath();
	const lines = stack.split("\n");
	const filtered = lines.filter((line, index) => {
		if (index === 0) {
			return true;
		}

		const location = extractStackFrameLocation(line);
		return !location || !isDecoratorInternalPath(location.file, currentDecoratorModulePath);
	});
	return filtered.join("\n");
}
