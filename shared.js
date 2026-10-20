import process from 'node:process';
import v8 from 'node:v8';
import {inspect, types} from 'node:util';

const isError = Error.isError ?? types.isNativeError;

function createErrorResponse(error) {
	return {
		ok: false,
		error,
		// Serialization flattens custom error subclasses to plain errors. Carry the name explicitly. V8 serialization also drops the message of some built-in errors (for example `DOMException`).
		errorProperties: isError(error) ? {name: error.name, message: error.message} : undefined,
	};
}

export async function sendResult(run, send) {
	try {
		send({ok: true, result: await run()});
	} catch (error) {
		try {
			send(createErrorResponse(error));
		} catch (transferError) {
			// The thrown value cannot be cloned (for example a symbol), so send the clone error instead.
			send(createErrorResponse(transferError));
		}
	}
}

export function unwrapResult({ok, result, error, errorProperties = {}}) {
	if (ok) {
		return result;
	}

	if (error instanceof Error) {
		for (const [property, value] of Object.entries(errorProperties)) {
			// Restore the name and message that serialization dropped. Only assign when they differ, as an error such as `DOMException` can have getter-only properties.
			if (typeof value === 'string' && error[property] !== value) {
				error[property] = value;
			}
		}
	}

	throw error;
}

// Serialize the arguments or a response for the subprocess variant.
export function serialize(values) {
	// `structuredClone` rejects host objects such as `URL`, which `v8.serialize` would silently turn into empty objects. This matches the worker variant.
	const clonedValues = structuredClone(values);

	// Check only direct arguments, results, and thrown values. V8 still serializes nested Blobs as empty objects.
	for (const value of Object.values(clonedValues)) {
		// A cloned Blob or File has a built-in tag. Structured cloning discards custom tags from ordinary objects.
		const tag = Object.prototype.toString.call(value);
		if (tag === '[object Blob]' || tag === '[object File]') {
			throw new TypeError('A Blob cannot be transferred by the subprocess variant, as V8 serialization writes it as an empty object. Convert it to an ArrayBuffer or Uint8Array first.');
		}
	}

	return v8.serialize(clonedValues);
}

// A semicolon can end the source when everything after it is whitespace or comments. Try these positions only if the source does not already parse, so a semicolon inside a string or comment cannot change valid code.
const terminatingSemicolon = /;(?=(?:\s|\/\/[^\n\r\u{2028}\u{2029}]*(?:[\n\r\u{2028}\u{2029}]|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)*$)/gv;

function parseFunction(source, evaluate) {
	// Parse without running the source, so a runtime error does not cause another evaluation. The newline keeps a final line comment from consuming the closing delimiter.
	try {
		return evaluate(`() => (${source}\n)`);
	} catch (error) {
		try {
			// A method shorthand such as “async foo() {}” is not a valid expression on its own.
			return evaluate(`() => Object.values({${source}\n})[0]`);
		} catch {
			// Neither form worked. Report the error from the expression attempt, as it points at the real problem.
			throw error;
		}
	}
}

export function compileFunction(source, evaluate) {
	let createFunction;
	try {
		createFunction = parseFunction(source, evaluate);
	} catch (error) {
		for (const {index} of source.matchAll(terminatingSemicolon)) {
			try {
				createFunction = parseFunction(source.slice(0, index) + source.slice(index + 1), evaluate);
				break;
			} catch {}
		}

		if (!createFunction) {
			throw error;
		}
	}

	return createFunction();
}

export function reportBackgroundError(error) {
	// A thrown value is not always an error. Converting a symbol to a string with interpolation throws. Disable custom inspect functions and handle formatting failures so they cannot escape the uncaught exception handler.
	let message = 'A background error could not be formatted.';
	try {
		message = inspect(error, {customInspect: false});
	} catch {}

	process.stderr.write(`${message}\n`);
}

export function installBackgroundErrorHandlers() {
	// A leftover rejection or throwing timer must not kill the child before the result is flushed or kill the cached worker and block later calls.
	process.on('unhandledRejection', reportBackgroundError);
	process.on('uncaughtException', reportBackgroundError);
}
