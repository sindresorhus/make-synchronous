import type {AsyncReturnType} from 'type-fest';

// TODO: Move these to https://github.com/sindresorhus/type-fest
type AnyAsyncFunction = (...argumentsList: any[]) => Promise<unknown | void>;
type ReplaceReturnType<T extends (...arguments_: any) => unknown, NewReturnType> = (...arguments_: Parameters<T>) => NewReturnType;
export type {AnyAsyncFunction, ReplaceReturnType};

// The subprocess can copy a shared view into an ordinary ArrayBuffer.
type ClonedReturnValue<Value> = Value extends Uint8Array<infer BackingBuffer> ? Uint8Array<BackingBuffer | ArrayBuffer> : Value;

/**
Returns a wrapped version of the given async function or a string representation of an async function which executes synchronously. This means no other code will execute (not even async code) until the given async function is done.

The function is executed in a worker or subprocess, so you cannot access variables or imports from outside its scope. Use `await import(…)` to import dependencies inside the function. Those imports resolve from the working directory at the time the worker started, or at the time of the call in the subprocess variant. `import.meta` is not available inside the function, as it is compiled outside of a module.

In the worker variant, calling `process.exit()` inside the function throws, and the caller can remain blocked if the worker stops unexpectedly during a call. The worker is reused, so module state (for example a cached dynamic import) persists between calls. The subprocess variant starts a fresh process every time.

In the worker variant, `stdout` and `stderr` write callbacks during a call only confirm that the bytes are queued. The output is forwarded before the call returns. Between calls, each stream sends one batch at a time and waits for the caller's stream if its buffer is full. A new call releases any pending writes. A preload that writes to the worker's standard streams before setup can still block later writes.

Uses [`MessagePort#postMessage()`](https://nodejs.org/api/worker_threads.html#portpostmessagevalue-transferlist) or the V8 serialization API to transfer arguments, return values, and errors between the worker or subprocess and the current process. Most values are supported, except functions and symbols.

Values are transferred using the structured clone algorithm, so host objects (for example `URL`) and non-cloneable values throw an error rather than being transferred. A `Buffer` arrives as a `Uint8Array`, which the TypeScript signature reflects for direct return values. Custom error classes are flattened to plain errors, but a thrown error keeps its `name`.

The subprocess variant does not support `Blob` and `File`. It throws if one is passed, returned, or thrown directly, but silently transfers a nested one as an empty object. In this variant, the function's output and result have a combined limit of about 1 GB.

@example
```
import makeSynchronous from 'make-synchronous';

const fn = makeSynchronous(async number => {
	const {default: delay} = await import('delay');

	await delay(100);

	return number * 2;
});

console.log(fn(2));
//=> 4
```

@example
```
import makeSynchronous from 'make-synchronous/subprocess';

makeSynchronous(async () => {
	// Runs in a subprocess.
});
```
*/
export default function makeSynchronous<T extends AnyAsyncFunction = AnyAsyncFunction>(asyncFunction: T | string): ReplaceReturnType<T, ClonedReturnValue<AsyncReturnType<T>>>;
