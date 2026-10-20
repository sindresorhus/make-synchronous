# make-synchronous

> Make an asynchronous function synchronous

**This is the wrong tool for most tasks!** Prefer async APIs whenever possible.

The benefit of this package over packages like [`deasync`](https://github.com/abbr/deasync) is that this one is not a native Node.js addon (which comes with a lot of problems). Instead, this package executes the given function synchronously in a [`worker`](https://nodejs.org/api/worker_threads.html) or [`subprocess`](https://nodejs.org/api/child_process.html).

Works in Node.js only — not the browser.

## Install

```sh
npm install make-synchronous
```

## Usage

Runs in a worker thread by default:

```js
import makeSynchronous from 'make-synchronous';

const fn = makeSynchronous(async number => {
	const {default: delay} = await import('delay');

	await delay(100);

	return number * 2;
});

console.log(fn(2));
//=> 4
```

To run in a subprocess instead:

```js
import makeSynchronous from 'make-synchronous/subprocess';

makeSynchronous(async () => {
	// Runs in a subprocess.
});
```

Subprocess execution is slower, but has the benefit of full process isolation.

## API

### makeSynchronous(asyncFunction | string)

Returns a wrapped version of the given async function or a string representation of an async function which executes synchronously. This means no other code will execute (not even async code) until the given async function is done.

The function is executed in a worker or subprocess, so you cannot access variables or imports from outside its scope. Use `await import(…)` to import dependencies inside the function. Those imports resolve from the working directory at the time the worker started, or at the time of the call in the subprocess variant. `import.meta` is not available inside the function, as it is compiled outside of a module.

In the worker variant, calling `process.exit()` inside the function throws, and the caller can remain blocked if the worker stops unexpectedly during a call. The worker is reused, so module state (for example a cached dynamic import) persists between calls. The subprocess variant starts a fresh process every time.

In the worker variant, `stdout` and `stderr` write callbacks during a call only confirm that the bytes are queued. The output is forwarded before the call returns. Between calls, each stream sends one batch at a time and waits for the caller's stream if its buffer is full. A new call releases any pending writes. A preload that writes to the worker's standard streams before setup can still block later writes.

Uses [`MessagePort#postMessage()`](https://nodejs.org/api/worker_threads.html#portpostmessagevalue-transferlist) or the V8 serialization API to transfer arguments, return values, and errors between the worker or subprocess and the current process. Most values are supported, except functions and symbols.

Values are transferred using the structured clone algorithm, so host objects (for example `URL`) and non-cloneable values throw an error rather than being transferred. A `Buffer` arrives as a `Uint8Array`, which the TypeScript signature reflects for direct return values. Custom error classes are flattened to plain errors, but a thrown error keeps its `name`.

The subprocess variant does not support `Blob` and `File`. It throws if one is passed, returned, or thrown directly, but silently transfers a nested one as an empty object. In this variant, the function's output and result have a combined limit of about 1 GB.

## Related

- [make-asynchronous](https://github.com/sindresorhus/make-asynchronous) - Make a synchronous function asynchronous by running it in a worker
- [sleep-synchronously](https://github.com/sindresorhus/sleep-synchronously) - Block the main thread for a given amount of time
- [make-synchronized](https://github.com/fisker/make-synchronized) - For advanced cases like fully synchronizing an existing module or needing top-level imports
